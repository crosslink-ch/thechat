import { and, eq, inArray } from "drizzle-orm";
import type { Transaction } from "../async/queue";
import { attachments, messageAttachments } from "../db/schema";
import { enqueueDomainEvent } from "../events/outbox";
import {
  ATTACHMENT_DELETION_REQUESTED,
  createAttachmentLifecycleEvent,
} from "./events";

/** Call before deleting the messages: their attachment links cascade away. */
export async function queueMessageAttachmentDeletion(
  tx: Transaction,
  messageIds: readonly string[],
  actorId: string,
): Promise<void> {
  if (!messageIds.length) return;

  const linkedIds = tx
    .select({ id: messageAttachments.attachmentId })
    .from(messageAttachments)
    .where(inArray(messageAttachments.messageId, [...messageIds]));
  const now = new Date();
  const deleting = await tx
    .update(attachments)
    .set({ status: "deleting", deletingAt: now, updatedAt: now })
    .where(and(eq(attachments.status, "attached"), inArray(attachments.id, linkedIds)))
    .returning({ id: attachments.id });

  for (const { id } of deleting) {
    await enqueueDomainEvent(
      tx,
      createAttachmentLifecycleEvent(ATTACHMENT_DELETION_REQUESTED, id, actorId),
      { partitionKey: `attachment:${id}` },
    );
  }
}
