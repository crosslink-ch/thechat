import { createHash, randomUUID } from "node:crypto";
import { asc, eq, inArray } from "drizzle-orm";
import type { Transaction } from "../async/queue";
import { db } from "../db";
import { attachments, messageAttachments } from "../db/schema";
import { enqueueDomainEvent } from "../events/outbox";
import { ServiceError } from "../services/errors";
import { loadAttachmentConfig } from "./config";
import {
  ATTACHMENT_DELETION_REQUESTED,
  ATTACHMENT_VALIDATION_REQUESTED,
  createAttachmentLifecycleEvent,
} from "./events";
import { getAttachmentObjectStore, requireAttachmentActor } from "./service";

// Keep these server-only receipts outside both transactions. An acknowledged
// PUT survives a staging rollback; a promoted draft survives a send rollback.
export type ForwardAttachmentCopy = {
  sourceId: string;
  sourceVersionId: string;
  draft: typeof attachments.$inferInsert & {
    id: string;
    quarantineVersionId: string;
    cleanKey: string;
  };
};

function sourceFiles(tx: Transaction, sourceMessageId: string) {
  return tx.select({ file: attachments })
    .from(messageAttachments)
    .innerJoin(attachments, eq(messageAttachments.attachmentId, attachments.id))
    .where(eq(messageAttachments.messageId, sourceMessageId))
    .orderBy(asc(messageAttachments.position))
    .for("share", { of: attachments });
}

/** Called after authorizing both conversations and locking the source message.
 * Stage only on a new command. No message, message link, or chat event yet.
 */
export async function stageForwardAttachments(
  tx: Transaction,
  input: { sourceMessageId: string; conversationId: string; senderId: string },
  copies: ForwardAttachmentCopy[],
) {
  const sources = await sourceFiles(tx, input.sourceMessageId);
  if (!sources.length) return;
  await requireAttachmentActor(input.senderId, tx);
  const config = loadAttachmentConfig();
  if (sources.length > config.maxPerMessage) {
    throw new ServiceError("Too many attachments to forward", 409);
  }
  const store = getAttachmentObjectStore();
  // Read one bounded file at a time; bound total storage I/O under the locks.
  const signal = AbortSignal.timeout(30_000);
  for (const { file } of sources) {
    if (file.status !== "attached" || !file.cleanKey || !file.cleanVersionId || file.cleanVersionId === "null" ||
        !file.verifiedMediaType || !file.verifiedSizeBytes || file.verifiedSizeBytes > config.maxBytes ||
        !file.verifiedChecksumSha256) {
      throw new ServiceError("Source attachment content is not available", 409);
    }
    const id = randomUUID();
    const quarantineKey = `quarantine/${id}`;
    let versionId: string | null;
    try {
      const bytes = await store.getObject({
        key: file.cleanKey, versionId: file.cleanVersionId, maxBytes: file.verifiedSizeBytes, signal,
      });
      if (bytes.byteLength !== file.verifiedSizeBytes ||
          createHash("sha256").update(bytes).digest("hex") !== file.verifiedChecksumSha256) {
        throw new ServiceError("Source attachment failed integrity verification", 409);
      }
      // Same one-shot, checksum-bound non-copy PUT as an ordinary reservation.
      // The API is not allowed to write clean objects or copy *to* quarantine.
      const upload = await store.createUploadRequest({
        key: quarantineKey, mediaType: file.declaredMediaType, sizeBytes: bytes.byteLength,
        checksumSha256Base64: Buffer.from(file.verifiedChecksumSha256, "hex").toString("base64"),
        expiresInSeconds: config.uploadTtlSeconds, serverSide: true,
      });
      const response = await fetch(upload.url, {
        method: "PUT", headers: upload.headers, body: new Uint8Array(bytes), redirect: "error", signal,
      });
      versionId = response.headers.get("x-amz-version-id");
      void response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error("Quarantine PUT failed");
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      // Never put signed URLs, storage coordinates, or provider errors on the wire.
      throw new ServiceError("Could not stage every attachment; message was not forwarded", 503);
    }
    const now = new Date();
    const draft: ForwardAttachmentCopy["draft"] = {
      id, conversationId: input.conversationId, uploaderId: input.senderId,
      fileName: file.fileName, declaredMediaType: file.declaredMediaType,
      declaredSizeBytes: file.verifiedSizeBytes, declaredChecksumSha256: file.verifiedChecksumSha256,
      quarantineKey, quarantineVersionId: versionId ?? "null", cleanKey: `clean/${id}`,
      status: "processing", processingAt: now, uploadExpiresAt: now,
      // Reap abandoned preparations through the ordinary draft sweeper if the
      // API process dies after staging and before the send or its cleanup.
      expiresAt: new Date(now.getTime() + config.uploadTtlSeconds * 1000),
    };
    copies.push({ sourceId: file.id, sourceVersionId: file.cleanVersionId, draft });
    if (!versionId || versionId === "null") {
      throw new ServiceError("Forwarding attachments requires versioned storage", 503);
    }
    await tx.insert(attachments).values(draft);
    await enqueueDomainEvent(tx,
      createAttachmentLifecycleEvent(ATTACHMENT_VALIDATION_REQUESTED, id, input.senderId),
      { partitionKey: `attachment:${id}` },
    );
  }
}

/** After staging commits, wait without holding a connection or source lock.
 * A busy, failed or unavailable worker must not publish a text-only forward.
 */
export async function waitForForwardAttachmentCopies(copies: readonly ForwardAttachmentCopy[]) {
  if (!copies.length) return;
  const ids = copies.map(({ draft }) => draft.id);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const rows = await db.select({ status: attachments.status, versionId: attachments.cleanVersionId })
      .from(attachments).where(inArray(attachments.id, ids));
    if (rows.length !== ids.length || rows.some(({ status }) => status !== "processing" && status !== "ready")) {
      throw new ServiceError("A forwarded attachment could not be validated; message was not forwarded", 409);
    }
    if (rows.every(({ status }) => status === "ready")) {
      if (rows.some(({ versionId }) => !versionId || versionId === "null")) {
        throw new ServiceError("A forwarded attachment is missing its clean version", 503);
      }
      return;
    }
    if (Date.now() >= deadline) {
      throw new ServiceError("Attachment validation timed out; message was not forwarded. Please retry.", 503);
    }
    await Bun.sleep(200);
  }
}

/** In the final send transaction (source authorized and locked again), pass
 * these IDs to the normal ready/ownership check and atomic message binding.
 * Keep generated IDs out of client-command idempotency comparisons.
 */
export async function forwardAttachmentIdsForSend(
  tx: Transaction, sourceMessageId: string, senderId: string, copies: readonly ForwardAttachmentCopy[],
) {
  const sources = await sourceFiles(tx, sourceMessageId);
  if (sources.length !== copies.length || sources.some(({ file }, i) =>
    file.status !== "attached" || file.id !== copies[i].sourceId || file.cleanVersionId !== copies[i].sourceVersionId,
  )) {
    throw new ServiceError("Source attachments changed; message was not forwarded", 409);
  }
  if (sources.length) await requireAttachmentActor(senderId, tx);
  return copies.map(({ draft }) => draft.id);
}

/** On staging failure, final send failure, or losing an idempotency race.
 * Update only draft states. A worker may have promoted a draft already: keep
 * its clean version for deletion. Never delete an ambiguously committed send.
 */
export async function cleanupForwardAttachmentCopies(copies: readonly ForwardAttachmentCopy[]) {
  if (!copies.length) return;
  await db.transaction(async (tx) => {
    const now = new Date();
    for (const { draft } of copies) {
      const deleting = { status: "deleting" as const, deletingAt: now, updatedAt: now };
      const [orphan] = await tx.insert(attachments).values({ ...draft, ...deleting })
        .onConflictDoUpdate({
          target: attachments.id, set: deleting,
          setWhere: inArray(attachments.status, ["processing", "ready"]),
        }).returning({ id: attachments.id });
      // Rejection cleans the pinned objects itself; deleting/deleted already
      // has a cleanup owner; attached belongs to a successful send.
      if (!orphan) continue;
      await enqueueDomainEvent(tx,
        createAttachmentLifecycleEvent(ATTACHMENT_DELETION_REQUESTED, orphan.id, draft.uploaderId),
        { partitionKey: `attachment:${orphan.id}` },
      );
    }
  });
}
