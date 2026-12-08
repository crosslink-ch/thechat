import { and, count, eq, inArray, max, or, sql } from "drizzle-orm";
import type { MessageDeletion } from "@thechat/shared";
import { pendingChatJobs } from "../async/queue";
import { queueMessageAttachmentDeletion } from "../attachments/message-deletion";
import { db } from "../db";
import { botInvocations, deletedMessageKeys, messages, users } from "../db/schema";
import { withSpan } from "../observability";
import { botInvocationIsActive } from "./bot-runtime";
import { requireConversationMutationAccess } from "./conversation-mutation-access";
import { ServiceError } from "./errors";
import { threadSummariesForRows } from "./message-threads";
import { publishToConversation } from "./task-project-records";

const identity = {
  id: messages.id,
  senderId: messages.senderId,
  clientMessageId: messages.clientMessageId,
  parentMessageId: messages.parentMessageId,
  threadId: messages.threadId,
};

export async function deleteMessage(conversationId: string, messageId: string, userId: string) {
  return withSpan("message.delete", { "messaging.operation": "delete" }, async (span) => {
    const deletion: MessageDeletion = await db.transaction(async (tx) => {
      await requireConversationMutationAccess(tx, conversationId, userId);
      const [target] = await tx.select(identity).from(messages)
        .where(and(eq(messages.conversationId, conversationId), eq(messages.id, messageId)));
      if (!target) throw new ServiceError("Message not found", 404);
      if (target.senderId !== userId) throw new ServiceError("Only the author can delete this message", 403);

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
      return { conversationId, messageId, deletedMessageIds: ids, threadId: target.threadId, parentMessageId, rootThread };
    });
    span.setAttribute("thechat.message.deleted_count", deletion.deletedMessageIds.length);
    await publishToConversation(conversationId, { type: "message_deleted", ...deletion });
    return { ok: true as const, ...deletion };
  });
}
