import { and, count, eq, inArray, isNull, max, or, sql } from "drizzle-orm";
import { DEFAULT_TASK_TITLE, taskTitleFromMessage, type MessageDeletion } from "@thechat/shared";
import { pendingChatJobs } from "../async/queue";
import { queueMessageAttachmentDeletion } from "../attachments/message-deletion";
import { db } from "../db";
import { botInvocations, conversationThreads, deletedMessageKeys, messages, users } from "../db/schema";
import { withSpan } from "../observability";
import { botInvocationIsActive } from "./bot-runtime";
import { requireConversationMutationAccess } from "./conversation-mutation-access";
import { ServiceError } from "./errors";
import { threadSummariesForRows } from "./message-threads";
import { publishToConversation, toPublicConversationThread } from "./task-project-records";

const identity = {
  id: messages.id,
  senderId: messages.senderId,
  clientMessageId: messages.clientMessageId,
  parentMessageId: messages.parentMessageId,
  threadId: messages.threadId,
};

// Tasks store a title, not a source message ID. Only the earliest top-level
// human message can be the naming prompt; a later repeat is not its source.
async function resetPromptTitle(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  threadId: string,
  messageId: string,
) {
  const [first] = await tx.select({ id: messages.id, content: messages.content }).from(messages)
    .innerJoin(users, eq(users.id, messages.senderId))
    .where(and(eq(messages.threadId, threadId), isNull(messages.parentMessageId), eq(users.type, "human")))
    .orderBy(messages.createdAt, messages.id).limit(1);
  if (first?.id !== messageId) return null;
  const title = taskTitleFromMessage(first.content);
  if (title === DEFAULT_TASK_TITLE) return null;

  // Compare in the write itself: don't undo a user or bot rename.
  const [updated] = await tx.update(conversationThreads).set({ title: DEFAULT_TASK_TITLE })
    .where(and(eq(conversationThreads.id, threadId), eq(conversationThreads.title, title)))
    .returning();
  return updated ? toPublicConversationThread(updated) : null;
}

export async function deleteMessage(conversationId: string, messageId: string, userId: string) {
  return withSpan("message.delete", { "messaging.operation": "delete" }, async (span) => {
    const { deletion, updatedThread } = await db.transaction(async (tx) => {
      const access = await requireConversationMutationAccess(tx, conversationId, userId);
      const [target] = await tx.select(identity).from(messages)
        .where(and(eq(messages.conversationId, conversationId), eq(messages.id, messageId)));
      if (!target) throw new ServiceError("Message not found", 404);
      if (target.senderId !== userId) throw new ServiceError("Only the author can delete this message", 403);

      // Task deletion also locks the task before its messages. Any refusal
      // below rolls this title change back with the rest of the transaction.
      const updatedThread = target.threadId && !target.parentMessageId && access.senderType === "human"
        ? await resetPromptTitle(tx, target.threadId, messageId)
        : null;

      // Lock root before replies for both kinds of delete. A new reply's FK
      // needs a key-share lock on the root: it commits before this scan or
      // cannot attach. Concurrent deletes of siblings also serialize here.
      const parentMessageId = target.parentMessageId;
      const [root] = await tx.select(identity).from(messages)
        .where(eq(messages.id, parentMessageId ?? messageId)).for("update");
      if (!root) throw new ServiceError("Message not found", 404);
      let doomed: (typeof root)[];
      if (parentMessageId) {
        doomed = await tx.select(identity).from(messages).where(eq(messages.id, messageId)).for("update");
        if (!doomed.length) throw new ServiceError("Message not found", 404);
      } else {
        const replies = await tx.select({ ...identity, senderType: users.type }).from(messages)
          .innerJoin(users, eq(users.id, messages.senderId))
          .where(eq(messages.parentMessageId, messageId)).for("update", { of: messages });
        if (replies.some(reply => reply.senderId !== userId && reply.senderType !== "bot")) {
          throw new ServiceError(
            "Others have replied in this thread, so it cannot be deleted. You can edit it instead.",
            409, "THREAD_HAS_OTHER_REPLIES",
          );
        }
        doomed = [root, ...replies];
      }
      const ids = doomed.map(row => row.id);

      // Check dispatch first: a job can finish by creating an invocation.
      const [pending] = await pendingChatJobs(tx, conversationId, { messageIds: ids });
      const [active] = await tx.select({ id: botInvocations.id }).from(botInvocations)
        .where(and(or(
          inArray(botInvocations.triggerMessageId, ids),
          // The run can still write its last answer back into responseJson.
          inArray(botInvocations.responseMessageId, ids),
        ), botInvocationIsActive())).limit(1);
      if (pending || active) {
        throw new ServiceError("Wait for the bot to finish responding before deleting this message", 409);
      }

      const keys = doomed.flatMap(({ senderId, clientMessageId }) =>
        clientMessageId === null ? [] : [{ senderId, clientMessageId }]);
      if (keys.length) await tx.insert(deletedMessageKeys).values(keys).onConflictDoNothing();
      await queueMessageAttachmentDeletion(tx, ids, userId);
      // A bot's reply can also be present as output in the run inspector.
      // Retain completion state (not its output) so a retry can't finish twice.
      await tx.update(botInvocations).set({
        error: null,
        responseJson: sql`(${botInvocations.responseJson} - 'output') #- '{completion,error}'`,
      }).where(inArray(botInvocations.responseMessageId, ids));
      // ON DELETE CASCADE removes replies, reactions, attachment links, unread
      // and follow rows. Search and Activity read these same live rows.
      await tx.delete(messages).where(eq(messages.id, messageId));

      let rootThread: MessageDeletion["rootThread"] = null;
      if (parentMessageId) {
        const [summary] = await tx.select({ replyCount: count(), lastReplyAt: max(messages.createdAt) })
          .from(messages).where(and(eq(messages.parentMessageId, parentMessageId), eq(messages.interim, false)));
        await tx.update(messages).set(summary).where(eq(messages.id, parentMessageId));
        rootThread = (await threadSummariesForRows([{ id: parentMessageId, ...summary }], tx)).get(parentMessageId) ?? null;
      }
      const deletion: MessageDeletion = { conversationId, messageId, deletedMessageIds: ids, threadId: target.threadId, parentMessageId, rootThread };
      return { deletion, updatedThread };
    });
    span.setAttribute("thechat.message.deleted_count", deletion.deletedMessageIds.length);
    if (updatedThread) {
      await publishToConversation(conversationId, {
        type: "conversation_thread_updated", conversationId, thread: updatedThread,
      });
    }
    await publishToConversation(conversationId, { type: "message_deleted", ...deletion });
    return { ok: true as const, ...deletion };
  });
}
