import type {
  ActivityItem,
  ActivitySnapshot,
  ActivityThreadItem,
  UnreadAnchor,
} from "@thechat/shared";
import { channelDisplayName } from "@thechat/shared";
import {
  and,
  desc,
  eq,
  inArray,
  ne,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { isNull, or } from "drizzle-orm";
import { db } from "../db";
import {
  conversationParticipants,
  conversationThreads,
  conversations,
  messages,
  messageUnreads,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema";
import { publishWsEventToUsers } from "../realtime";
import { mainTimelineCondition } from "./message-threads";
import { quotesForMessages } from "./message-quotes";
import { ServiceError } from "./errors";

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Stage durable unread rows in the same transaction as a newly created message.
 * Only human recipients get rows; bots do not have an Activity inbox.
 */
export async function recordMessageUnreads(
  tx: DbTransaction,
  message: { id: string; conversationId: string; senderId: string },
) {
  const recipients = await tx
    .select({ userId: conversationParticipants.userId })
    .from(conversationParticipants)
    .innerJoin(
      conversations,
      eq(conversations.id, conversationParticipants.conversationId),
    )
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, conversations.workspaceId),
        eq(workspaceMembers.userId, conversationParticipants.userId),
      ),
    )
    .innerJoin(users, eq(users.id, conversationParticipants.userId))
    .where(
      and(
        eq(conversationParticipants.conversationId, message.conversationId),
        ne(conversationParticipants.userId, message.senderId),
        eq(users.type, "human"),
      ),
    );

  if (recipients.length === 0) return;
  await tx
    .insert(messageUnreads)
    .values(
      recipients.map(({ userId }) => ({
        messageId: message.id,
        conversationId: message.conversationId,
        userId,
      })),
    )
    .onConflictDoNothing();
}

const rootMessages = alias(messages, "root_messages");
const rootSenders = alias(users, "root_senders");

export async function listActivity(userId: string): Promise<ActivitySnapshot> {
  const rows = await db
    .select({
      conversationId: messageUnreads.conversationId,
      conversationType: conversations.type,
      conversationName: conversations.name,
      conversationTitle: conversations.title,
      workspaceId: workspaces.id,
      workspaceName: workspaces.name,
      messageId: messages.id,
      manualAnchor: messageUnreads.manualAnchor,
      threadId: messages.threadId,
      threadTitle: conversationThreads.title,
      senderId: messages.senderId,
      senderName: users.name,
      senderType: users.type,
      content: messages.content,
      forwarded: messages.forwarded,
      editedAt: messages.editedAt,
      quoteSourceId: messages.quoteSourceId,
      quoteSelectionHash: messages.quoteSelectionHash,
      createdAt: messages.createdAt,
      parentMessageId: messages.parentMessageId,
      alsoSentToConversation: messages.alsoSentToConversation,
      rootSenderId: rootMessages.senderId,
      rootSenderName: rootSenders.name,
      rootContent: rootMessages.content,
      rootForwarded: rootMessages.forwarded,
      rootCreatedAt: rootMessages.createdAt,
      rootEditedAt: rootMessages.editedAt,
      rootQuoteSourceId: rootMessages.quoteSourceId,
      rootQuoteSelectionHash: rootMessages.quoteSelectionHash,
    })
    .from(messageUnreads)
    .innerJoin(messages, eq(messages.id, messageUnreads.messageId))
    .leftJoin(rootMessages, eq(rootMessages.id, messages.parentMessageId))
    .leftJoin(rootSenders, eq(rootSenders.id, rootMessages.senderId))
    .innerJoin(
      conversations,
      eq(conversations.id, messageUnreads.conversationId),
    )
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, conversations.workspaceId),
        eq(workspaceMembers.userId, messageUnreads.userId),
      ),
    )
    .innerJoin(workspaces, eq(workspaces.id, conversations.workspaceId))
    .innerJoin(users, eq(users.id, messages.senderId))
    .leftJoin(conversationThreads, eq(conversationThreads.id, messages.threadId))
    .where(eq(messageUnreads.userId, userId))
    .orderBy(desc(messages.createdAt), desc(messages.id));

  const quotes = await quotesForMessages(rows.flatMap(row => [
    { id: row.messageId, quoteSourceId: row.quoteSourceId, quoteSelectionHash: row.quoteSelectionHash },
    ...(row.parentMessageId && row.rootQuoteSourceId ? [{ id: row.parentMessageId,
      quoteSourceId: row.rootQuoteSourceId, quoteSelectionHash: row.rootQuoteSelectionHash }] : []),
  ]));
  const grouped = new Map<string, ActivityItem & { unreadThreadIds: (string | null)[] }>();
  const unreadScopes = new Map<string, Set<string | null>>();
  const threads = new Map<string, ActivityThreadItem>();
  const directNames = await directConversationNames(
    userId,
    [...new Set(rows.filter((row) => row.conversationType === "direct").map((row) => row.conversationId))],
  );
  const unreadAnchors: UnreadAnchor[] = [];
  for (const row of rows) {
    if (row.manualAnchor) {
      unreadAnchors.push({ conversationId: row.conversationId, messageId: row.messageId,
        threadId: row.threadId, parentMessageId: row.parentMessageId });
    }
    // A reply that stayed in its thread is a thread item, not a channel unread.
    if (row.parentMessageId && !row.alsoSentToConversation) {
      const thread = threads.get(row.parentMessageId);
      if (thread) {
        thread.unreadCount += 1;
        continue;
      }
      threads.set(row.parentMessageId, {
        conversationId: row.conversationId,
        conversationType: row.conversationType,
        conversationName:
          row.conversationType === "direct"
            ? (directNames.get(row.conversationId) ?? row.senderName)
            : channelDisplayName({ name: row.conversationName, title: row.conversationTitle }, "Channel"),
        workspaceId: row.workspaceId,
        workspaceName: row.workspaceName,
        rootMessageId: row.parentMessageId,
        root: {
          senderId: row.rootSenderId ?? row.senderId,
          senderName: row.rootSenderName ?? row.senderName,
          content: row.rootContent ?? "",
          forwarded: row.rootForwarded,
          quote: quotes.get(row.parentMessageId) ?? null,
          editedAt: row.rootEditedAt?.toISOString() ?? null,
          createdAt: (row.rootCreatedAt ?? row.createdAt).toISOString(),
        },
        unreadCount: 1,
        latestMessage: {
          id: row.messageId,
          threadId: row.threadId,
          threadTitle: row.threadTitle,
          senderId: row.senderId,
          senderName: row.senderName,
          senderType: row.senderType,
          content: row.content,
          forwarded: row.forwarded,
          quote: quotes.get(row.messageId) ?? null,
          editedAt: row.editedAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        },
      });
      continue;
    }
    const existing = grouped.get(row.conversationId);
    if (existing) {
      existing.unreadCount += 1;
      const scopes = unreadScopes.get(row.conversationId)!;
      if (!scopes.has(row.threadId)) {
        scopes.add(row.threadId);
        existing.unreadThreadIds.push(row.threadId);
      }
      continue;
    }

    unreadScopes.set(row.conversationId, new Set([row.threadId]));
    grouped.set(row.conversationId, {
      conversationId: row.conversationId,
      conversationType: row.conversationType,
      conversationName:
        row.conversationType === "direct"
          ? (directNames.get(row.conversationId) ?? row.senderName)
          : channelDisplayName({ name: row.conversationName, title: row.conversationTitle }, "Channel"),
      workspaceId: row.workspaceId,
      workspaceName: row.workspaceName,
      unreadCount: 1,
      unreadThreadIds: [row.threadId],
      latestMessage: {
        id: row.messageId,
        threadId: row.threadId,
        threadTitle: row.threadTitle,
        senderId: row.senderId,
        senderName: row.senderName,
        senderType: row.senderType,
        content: row.content,
        forwarded: row.forwarded,
        quote: quotes.get(row.messageId) ?? null,
        editedAt: row.editedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      },
    });
  }

  return {
    items: [...grouped.values()],
    threads: [...threads.values()],
    totalUnreadMessages: rows.length,
    ...(unreadAnchors.length ? { unreadAnchors } : {}),
  };
}

/** The other person's name for each direct conversation. */
async function directConversationNames(userId: string, conversationIds: string[]) {
  if (conversationIds.length === 0) return new Map<string, string>();
  const rows = await db
    .select({ conversationId: conversationParticipants.conversationId, name: users.name })
    .from(conversationParticipants)
    .innerJoin(users, eq(users.id, conversationParticipants.userId))
    .where(
      and(
        inArray(conversationParticipants.conversationId, conversationIds),
        ne(conversationParticipants.userId, userId),
      ),
    );
  return new Map(rows.map((row) => [row.conversationId, row.name]));
}

async function requireActivityConversationAccess(
  conversationId: string,
  userId: string,
) {
  const [access] = await db
    .select({
      participantUserId: conversationParticipants.userId,
      workspaceId: conversations.workspaceId,
      workspaceMemberUserId: workspaceMembers.userId,
    })
    .from(conversationParticipants)
    .innerJoin(
      conversations,
      eq(conversations.id, conversationParticipants.conversationId),
    )
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, conversations.workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    )
    .where(
      and(
        eq(conversationParticipants.conversationId, conversationId),
        eq(conversationParticipants.userId, userId),
      ),
    )
    .limit(1);
  if (!access || (access.workspaceId && !access.workspaceMemberUserId)) {
    throw new ServiceError("You are not a participant of this conversation", 403);
  }
}

/** Mark the visible suffix, not every message stored under the conversation ID. */
export async function markMessagesUnread(conversationId: string, userId: string, messageId: string): Promise<UnreadAnchor> {
  const anchor = await db.transaction(async (tx) => {
    // Activity belongs to human workspace participants. Serialize two marks by
    // this member, and keep both memberships valid until the write commits.
    const [access] = await tx.select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .innerJoin(conversations, eq(conversations.id, conversationParticipants.conversationId))
      .innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, conversations.workspaceId),
        eq(workspaceMembers.userId, conversationParticipants.userId)))
      .innerJoin(users, eq(users.id, conversationParticipants.userId))
      .where(and(eq(conversationParticipants.conversationId, conversationId),
        eq(conversationParticipants.userId, userId), eq(users.type, "human")))
      .for("no key update", { of: [conversationParticipants, workspaceMembers] });
    if (!access) throw new ServiceError("A human conversation member is required", 403);

    const [target] = await tx.select({ messageId: messages.id, conversationId: messages.conversationId,
      threadId: messages.threadId, parentMessageId: messages.parentMessageId,
      // A JS Date would round Postgres microseconds and could mark an earlier message.
      createdAt: sql<string>`${messages.createdAt}::text`,
    }).from(messages).where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId)))
      .for("key share");
    if (!target) throw new ServiceError("Message not found", 404);
    const task = target.threadId ? eq(messages.threadId, target.threadId) : isNull(messages.threadId);
    const sameParent = target.parentMessageId ? eq(messages.parentMessageId, target.parentMessageId) : isNull(messages.parentMessageId);
    const scope = and(eq(messages.conversationId, conversationId), task);

    // Move only the divider. Older unreads, and anchors in other scopes, survive.
    await tx.update(messageUnreads).set({ manualAnchor: false }).where(and(
      eq(messageUnreads.userId, userId), eq(messageUnreads.conversationId, conversationId), eq(messageUnreads.manualAnchor, true),
      inArray(messageUnreads.messageId, tx.select({ id: messages.id }).from(messages).where(and(scope, sameParent))),
    ));
    await tx.execute(sql`
      INSERT INTO message_unreads (message_id, conversation_id, user_id, manual_only)
      SELECT id, conversation_id, ${userId}::uuid, true FROM ${messages}
      WHERE ${scope} AND ${target.parentMessageId ? sameParent : mainTimelineCondition()}
        AND (${messages.createdAt}, ${messages.id}) >= (${target.createdAt}::timestamptz, ${messageId}::uuid)
      ORDER BY ${messages.createdAt}, ${messages.id}
      FOR KEY SHARE
      ON CONFLICT DO NOTHING
    `);
    await tx.update(messageUnreads).set({ manualAnchor: true }).where(and(
      eq(messageUnreads.userId, userId), eq(messageUnreads.messageId, messageId),
    ));
    return { conversationId: target.conversationId, messageId: target.messageId,
      threadId: target.threadId, parentMessageId: target.parentMessageId };
  });
  await publishWsEventToUsers([userId], { type: "messages_marked_unread", ...anchor });
  return anchor;
}

export type ConversationReadSelection =
  | { messageIds: string[]; threadId?: string | null }
  /** Everything in the main timeline, or every reply of one thread. */
  | { all: true; rootMessageId?: string };

// Only manual marks need this extra invalidation. In particular a visible
// client's repeated read of already-read IDs must not cause a refresh loop.
const readFlags = { manualOnly: messageUnreads.manualOnly, manualAnchor: messageUnreads.manualAnchor };
async function notifyManualRead(userId: string, conversationId: string | null, removed: { manualOnly: boolean; manualAnchor: boolean }[]) {
  if (removed.some(row => row.manualOnly || row.manualAnchor)) {
    await publishWsEventToUsers([userId], { type: "manual_unreads_read", conversationId });
  }
}

export async function markConversationRead(
  conversationId: string,
  userId: string,
  selection: ConversationReadSelection,
): Promise<ActivitySnapshot> {
  await requireActivityConversationAccess(conversationId, userId);

  if ("all" in selection) {
    // Followed threads keep their own unread state, like Slack: marking a
    // channel read does not mark its threads read, and vice versa.
    const scope = selection.rootMessageId
      ? eq(messages.parentMessageId, selection.rootMessageId)
      : or(isNull(messages.parentMessageId), eq(messages.alsoSentToConversation, true));
    const removed = await db
      .delete(messageUnreads)
      .where(
        and(
          eq(messageUnreads.userId, userId),
          eq(messageUnreads.conversationId, conversationId),
          inArray(
            messageUnreads.messageId,
            db
              .select({ id: messages.id })
              .from(messages)
              .where(and(eq(messages.conversationId, conversationId), scope)),
          ),
        ),
      ).returning(readFlags);
    await notifyManualRead(userId, conversationId, removed);
    return listActivity(userId);
  }

  const requestedIds = [...new Set(selection.messageIds)];
  const renderedMessages = await db
    .select({ id: messages.id, conversationId: messages.conversationId, threadId: messages.threadId })
    .from(messages)
    .where(inArray(messages.id, requestedIds));
  if (
    renderedMessages.some((message) => message.conversationId !== conversationId)
  ) {
    throw new ServiceError(
      "Rendered message does not belong to this conversation",
      400,
    );
  }

  if (selection.threadId !== undefined && renderedMessages.some(
    (message) => message.threadId !== selection.threadId,
  )) {
    throw new ServiceError("Message does not belong to this task", 400);
  }

  // Deleted IDs are harmless (their unread rows cascade away). Only acknowledge
  // exact captured backlog/rendered IDs, never a timestamp/read-cursor range:
  // a range can consume an earlier transaction that committed after the snapshot
  // but before this request, losing an unread message the user never saw.
  if (renderedMessages.length === 0) return listActivity(userId);
  const removed = await db
    .delete(messageUnreads)
    .where(
      and(
        eq(messageUnreads.userId, userId),
        eq(messageUnreads.conversationId, conversationId),
        inArray(messageUnreads.messageId, renderedMessages.map((message) => message.id)),
      ),
    ).returning(readFlags);
  await notifyManualRead(userId, conversationId, removed);
  return listActivity(userId);
}

export async function markAllActivityRead(
  userId: string,
): Promise<ActivitySnapshot> {
  const removed = await db.delete(messageUnreads).where(eq(messageUnreads.userId, userId)).returning(readFlags);
  await notifyManualRead(userId, null, removed);
  return listActivity(userId);
}
