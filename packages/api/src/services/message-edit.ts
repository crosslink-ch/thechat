import { and, eq, sql } from "drizzle-orm";
import type { MessageEdit } from "@thechat/shared";
import { db } from "../db";
import { conversationParticipants, messages, users } from "../db/schema";
import { withSpan } from "../observability";
import { requireConversationMutationAccess } from "./conversation-mutation-access";
import { ServiceError } from "./errors";
import { canonicalizeMessageBody, messageBodyHasText, sendBodyHash, storedPartsSignature, type MessageBody } from "./message-parts";
import { messageMentionsUser } from "./message-threads";
import { publishToConversation } from "./task-project-records";

export async function editMessage(conversationId: string, messageId: string, userId: string, body: MessageBody) {
  return withSpan("message.edit", { "messaging.operation": "edit" }, async () => {
    const edit: MessageEdit = await db.transaction(async (tx) => {
      await requireConversationMutationAccess(tx, conversationId, userId);
      // A delete which wins this lock (including a root cascade) leaves no
      // row. No insert/upsert, unread marking, thread following or send event.
      const target = and(eq(messages.conversationId, conversationId), eq(messages.id, messageId));
      const [row] = await tx.select().from(messages).where(target).for("update");
      if (!row) throw new ServiceError("Message not found", 404);
      if (row.senderId !== userId) throw new ServiceError("Only the author can edit this message", 403);
      if (!messageBodyHasText(body)) throw new ServiceError("Message text is required", 400);
      const { content, contentFormat, parts } = await canonicalizeMessageBody(tx, conversationId, body);

      // Pending push jobs still need the old mention audience, and an
      // idempotent retry of the original send must return the edited row.
      let originalMentionIds = row.originalMentionIds;
      if (originalMentionIds === null) {
        const members = await tx.select({ userId: users.id, name: users.name })
          .from(conversationParticipants).innerJoin(users, eq(users.id, conversationParticipants.userId))
          .where(and(eq(conversationParticipants.conversationId, conversationId), eq(users.type, "human")));
        originalMentionIds = members.filter(member => messageMentionsUser(row, member)).map(member => member.userId);
      }
      const originalBodyHash = row.originalBodyHash ?? sendBodyHash(row.contentFormat, storedPartsSignature(row) ?? row.content);
      const [updated] = await tx.update(messages).set({
        content, contentFormat, parts, originalBodyHash, originalMentionIds,
        // Strict order even if two edits land in one JS clock tick. Clients
        // can discard older responses/events by their ISO millisecond time.
        editedAt: sql`greatest(clock_timestamp(), ${messages.editedAt} + interval '1 millisecond')`,
      }).where(target).returning({ editedAt: messages.editedAt });
      // The stored IDs, not the path's spelling (a client may send uppercase
      // UUIDs): clients match the event against the IDs history gave them.
      return {
        conversationId: row.conversationId, messageId: row.id, threadId: row.threadId, parentMessageId: row.parentMessageId,
        content, contentFormat, parts, editedAt: updated!.editedAt!.toISOString(),
      };
    });
    await publishToConversation(edit.conversationId, { type: "message_edited", ...edit });
    return edit;
  });
}
