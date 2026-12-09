import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import {
  context,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  type Context,
  type ContextManager,
} from "@opentelemetry/api";
import { Elysia } from "elysia";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { and, eq, inArray, sql } from "drizzle-orm";
import { authRoutes } from "../auth";
import { botRoutes } from "../bots";
import { hermesPlatformRoutes } from "../hermes-platform";
import { conversationRoutes } from "../conversations";
import { db } from "../db";
import { queueJobs as eventOutbox } from '../async/job-schema';
import {
  attachments,

  messageAttachments,
  messages,
  users,
  workspaces,
} from "../db/schema";
import { inviteRoutes } from "../invites";
import { messageRoutes } from "../messages";
import { setTracerForTests } from "../observability";
import { attachReadyAttachments } from "../services/messages";
import {
  closeRealtimeBusForTests,
  LocalRealtimeBus,
  setRealtimeBusForTests,
} from "../realtime";
import { workspaceRoutes } from "../workspaces";
import { attachmentRoutes } from "./index";
import type {
  ObjectStore,
  PresignedRequest,
  StoredObjectMetadata,
} from "./object-store";
import {
  deleteAttachmentObjects,
  validateAndPromoteAttachment,
} from "./handler";
import { ATTACHMENT_VALIDATION_REQUESTED } from "./events";
import {
  cleanupForwardAttachmentCopies,
  forwardAttachmentIdsForSend,
  stageForwardAttachments,
  waitForForwardAttachmentCopies,
  type ForwardAttachmentCopy,
} from "./forward";
import { createS3ObjectStoreFromEnv } from "./s3-object-store";
import {
  reserveAttachment,
  setAttachmentObjectStoreForTests,
} from "./service";
import { removeMember } from "../services/workspaces";

const app = new Elysia()
  .use(authRoutes)
  .use(workspaceRoutes)
  .use(inviteRoutes)
  .use(conversationRoutes)
  .use(messageRoutes)
  .use(attachmentRoutes)
  .use(botRoutes)
  .use(hermesPlatformRoutes);

const createdWorkspaceIds: string[] = [];
const createdConversationIds: string[] = [];
const createdUserIds: string[] = [];
let store: ReturnType<typeof createFakeObjectStore>;
let testContextManager: AsyncLocalContextManager;

beforeAll(async () => {
  testContextManager = new AsyncLocalContextManager();
  context.disable();
  context.setGlobalContextManager(testContextManager.enable());
  store = createFakeObjectStore();
  setAttachmentObjectStoreForTests(store);
  await setRealtimeBusForTests(new LocalRealtimeBus());
});

afterAll(async () => {
  setAttachmentObjectStoreForTests(null);
  await closeRealtimeBusForTests();
  if (createdUserIds.length) await db.delete(eventOutbox).where(inArray(eventOutbox.actorId,createdUserIds));
  if (createdConversationIds.length > 0) {
    const createdAttachmentIds = await db
      .select({ id: attachments.id })
      .from(attachments)
      .where(inArray(attachments.conversationId, createdConversationIds));
    if (createdAttachmentIds.length > 0) {
      await db.delete(messageAttachments).where(
        inArray(
          messageAttachments.attachmentId,
          createdAttachmentIds.map(({ id }) => id),
        ),
      );
    }
  }
  if (createdWorkspaceIds.length > 0) {
    await db
      .delete(workspaces)
      .where(inArray(workspaces.id, createdWorkspaceIds));
  }
  if (createdUserIds.length > 0) {
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  testContextManager.disable();
  context.disable();
});

async function request(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
  additionalHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...additionalHeaders };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const text = await response.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Keep non-JSON bodies visible in assertion failures.
  }
  return { status: response.status, body: parsed };
}

async function captureSpans<T>(
  operation: () => Promise<T>,
): Promise<{ result: T; spans: ReadableSpan[] }> {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  setTracerForTests(provider.getTracer("attachment-integration-test"));
  try {
    const result = await operation();
    await provider.forceFlush();
    return { result, spans: exporter.getFinishedSpans() };
  } finally {
    setTracerForTests(null);
    await provider.shutdown();
  }
}

async function register(name: string) {
  const response = await request("POST", "/auth/register", {
    name,
    email: `${crypto.randomUUID()}@attachments.test`,
    password: "password123",
  });
  expect(response.status).toBe(200);
  createdUserIds.push(response.body.user.id);
  return {
    token: response.body.accessToken as string,
    user: response.body.user as { id: string; email: string },
  };
}

async function workspaceWithMembers(
  owner: Awaited<ReturnType<typeof register>>,
  ...members: Awaited<ReturnType<typeof register>>[]
) {
  const created = await request(
    "POST",
    "/workspaces/create",
    { name: `Attachments ${crypto.randomUUID()}` },
    owner.token,
  );
  expect(created.status).toBe(200);
  createdWorkspaceIds.push(created.body.id);
  for (const member of members) {
    const invitation = await request(
      "POST",
      "/invites/create",
      { workspaceId: created.body.id, email: member.user.email },
      owner.token,
    );
    expect(invitation.status).toBe(200);
    expect(
      (
        await request(
          "POST",
          "/invites/accept",
          { inviteId: invitation.body.id },
          member.token,
        )
      ).status,
    ).toBe(200);
  }
  const detail = await request(
    "GET",
    `/workspaces/${created.body.id}`,
    undefined,
    owner.token,
  );
  expect(detail.status).toBe(200);
  createdConversationIds.push(detail.body.channels[0].id);
  return {
    workspaceId: created.body.id as string,
    conversationId: detail.body.channels[0].id as string,
  };
}

async function waitForStatus(id: string, expected: "ready" | "deleted") {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [row] = await db.select().from(attachments).where(eq(attachments.id, id));
    if (row?.status === expected) return row;
    if (Date.now() >= deadline) {
      throw new Error(`Attachment ${id}: expected ${expected}, got ${row?.status}`);
    }
    await Bun.sleep(100);
  }
}

async function uploadRealFile(conversationId: string, token: string, fileName: string, mediaType: string, bytes: Buffer) {
  const reservation = await request("POST", "/attachments", {
    conversationId, fileName, mediaType, sizeBytes: bytes.length,
    checksumSha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  }, token);
  expect(reservation.status).toBe(200);
  const { attachment, upload } = reservation.body;
  expect((await fetch(upload.url, { method: "PUT", headers: upload.headers, body: new Uint8Array(bytes) })).status).toBe(200);
  expect((await request("POST", `/attachments/${attachment.id}/complete`, {}, token)).status).toBe(200);
  const row = await waitForStatus(attachment.id, "ready");
  const { cleanKey, cleanVersionId, quarantineVersionId } = row;
  if (!cleanKey || !cleanVersionId || !quarantineVersionId) {
    throw new Error("Ready attachment is missing pinned versions");
  }
  return { ...row, cleanKey, cleanVersionId, quarantineVersionId };
}

async function cleanRemainingVersions(s3: ObjectStore, conversationIds: string[]) {
  const remaining = await db.select().from(attachments).where(inArray(attachments.conversationId, conversationIds));
  for (const row of remaining) {
    if (row.cleanKey && row.cleanVersionId) await s3.deleteObject({ key: row.cleanKey, versionId: row.cleanVersionId });
    if (row.quarantineVersionId) await s3.deleteObject({ key: row.quarantineKey, versionId: row.quarantineVersionId });
  }
}

// Source the running scripts/e2e/web/stack.sh environment for these cases:
// its worker consumes real pg-boss jobs against its versioned S3 bucket.
const storageTest = test.skipIf(process.env.THECHAT_E2E_RUN_ID !== "web-e2e");
function localStackStore() {
  expect(process.env.ATTACHMENT_S3_ENDPOINT).toBe("http://127.0.0.1:19000");
  expect(process.env.ATTACHMENT_S3_PUBLIC_ENDPOINT || "").toBe("");
  return createS3ObjectStoreFromEnv();
}

describe("attachment lifecycle", () => {
  storageTest(
    "message deletion removes root and reply file versions from storage",
    async () => {
      const s3 = localStackStore();
      const author = await register("File deletion author");
      const member = await register("File deletion replier");
      const { conversationId } = await workspaceWithMembers(author, member);
      const messagePath = `/messages/${conversationId}`;

      async function attach(fileName: string, token: string, parentMessageId?: string, alsoSendToConversation = false) {
        const bytes = Buffer.from(`Contents of ${fileName}`);
        const row = await uploadRealFile(conversationId, token, fileName, "text/plain", bytes);
        const versions = [
          { key: row.cleanKey, versionId: row.cleanVersionId },
          { key: row.quarantineKey, versionId: row.quarantineVersionId },
        ];
        for (const version of versions) {
          expect((await s3.headObject(version))?.versionId).toBe(version.versionId);
        }
        const sent = await request("POST", messagePath, {
          content: "", attachmentIds: [row.id], parentMessageId, alsoSendToConversation,
        }, token);
        expect(sent.status).toBe(200);
        expect(sent.body.attachments[0].id).toBe(row.id);
        return { id: row.id, messageId: sent.body.id as string, versions };
      }

      setAttachmentObjectStoreForTests(s3);
      try {
        const root = await attach("root.txt", author.token);
        const reply = await attach("reply.txt", author.token, root.messageId);
        const keep = await attach("other.txt", author.token);

        for (const broadcast of [false, true]) {
          const peer = await attach("review.txt", member.token, root.messageId, broadcast);
          const refused = await request("DELETE", `${messagePath}/${root.messageId}`, undefined, author.token);
          expect(refused.status).toBe(409);
          expect(refused.body.code).toBe("THREAD_HAS_OTHER_REPLIES");
          for (const file of [root, reply, peer]) {
            expect((await request("GET", `/attachments/${file.id}/download`, undefined, member.token)).status).toBe(200);
            for (const version of file.versions) expect((await s3.headObject(version))?.versionId).toBe(version.versionId);
          }
          expect((await request("DELETE", `${messagePath}/${peer.messageId}`, undefined, member.token)).status).toBe(200);
        }

        expect((await request("DELETE", `${messagePath}/${root.messageId}`, undefined, author.token)).status).toBe(200);
        for (const file of [root, reply]) {
          const download = await request("GET", `/attachments/${file.id}/download`, undefined, member.token);
          expect(download.status).toBe(409);
          await waitForStatus(file.id, "deleted");
          for (const version of file.versions) expect(await s3.headObject(version)).toBeNull();
        }
        const bindings = await db.select({ id: messageAttachments.attachmentId })
          .from(messageAttachments)
          .where(inArray(messageAttachments.attachmentId, [root.id, reply.id, keep.id]));
        expect(bindings).toEqual([{ id: keep.id }]);
        for (const version of keep.versions) {
          expect((await s3.headObject(version))?.versionId).toBe(version.versionId);
        }
      } finally {
        setAttachmentObjectStoreForTests(store);
        await cleanRemainingVersions(s3, [conversationId]);
      }
    },
    90_000,
  );

  storageTest(
    "forwarded attachments survive source deletion in versioned storage",
    async () => {
      const s3 = localStackStore();
      const author = await register("File author");
      const sender = await register("Forward sender");
      const recipient = await register("DM recipient");
      const { workspaceId } = await workspaceWithMembers(author, sender, recipient);
      const channel = await request("POST", "/conversations/channel", {
        workspaceId, name: "original-files", isPrivate: true, memberIds: [sender.user.id],
      }, author.token);
      expect(channel.status).toBe(200);
      const dm = await request("POST", "/conversations/dm", { workspaceId, otherUserId: recipient.user.id }, sender.token);
      expect(dm.status).toBe(200);
      const sourceId: string = channel.body.id;
      const destinationId: string = dm.body.id;
      createdConversationIds.push(sourceId, destinationId);

      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPoSF8FAAMUAZp/utD6AAAAAElFTkSuQmCC", "base64");
      const text = Buffer.from("Forward this exact version.\n");
      let newerVersion: { key: string; versionId: string } | undefined;
      setAttachmentObjectStoreForTests(s3);
      try {
        const photo = await uploadRealFile(sourceId, author.token, "photo.png", "application/octet-stream", png);
        const note = await uploadRealFile(sourceId, author.token, "note.txt", "text/plain", text);
        const originals = [note, photo]; // Bind in a different order than the uploads.
        const sent = await request("POST", `/messages/${sourceId}`, {
          content: "Source files", attachmentIds: originals.map(row => row.id),
        }, author.token);
        expect(sent.status).toBe(200);
        expect((await request("GET", `/attachments/${photo.id}/download`, undefined, recipient.token)).status).toBe(403);

        // The latest bytes at photo.cleanKey are now text. Only a pinned copy
        // can produce the original PNG; a copy of the latest version cannot.
        const newer = await s3.copyObject({ sourceKey: note.quarantineKey, sourceVersionId: note.quarantineVersionId,
          destinationKey: photo.cleanKey, mediaType: "application/octet-stream" });
        if (!newer.versionId) throw new Error("Expected a new version on the source key");
        newerVersion = { key: photo.cleanKey, versionId: newer.versionId };
        expect(newer.versionId).not.toBe(photo.cleanVersionId);

        // Old messages outlive quarantine's one-day bucket lifecycle.
        for (const original of originals) {
          await s3.deleteObject({ key: original.quarantineKey, versionId: original.quarantineVersionId });
        }
        const sourcePath = `/messages/${sourceId}/${sent.body.id}`;
        const command = { destinationConversationId: destinationId, comment: "For you", clientMessageId: crypto.randomUUID() };
        const forward = await request("POST", `${sourcePath}/forward`, command, sender.token);
        expect(forward.status).toBe(200);
        expect((await request("DELETE", sourcePath, undefined, author.token)).status).toBe(200);
        expect(forward.body).toMatchObject({
          senderId: sender.user.id, conversationId: destinationId,
          forwarded: { messageId: sent.body.id, conversationId: sourceId },
        });
        expect(forward.body.attachments).toHaveLength(2);
        const copies = await db.select({ row: attachments }).from(messageAttachments)
          .innerJoin(attachments, eq(attachments.id, messageAttachments.attachmentId))
          .where(eq(messageAttachments.messageId, forward.body.id)).orderBy(messageAttachments.position);
        expect(copies).toHaveLength(2);
        for (const [i, { row }] of copies.entries()) {
          const original = originals[i];
          expect(row).toMatchObject({
            conversationId: destinationId, uploaderId: sender.user.id, status: "attached",
            verifiedChecksumSha256: original.verifiedChecksumSha256,
          });
          expect(row.id).not.toBe(original.id);
          expect(row.cleanKey).not.toBe(original.cleanKey);
          expect(row.quarantineKey).not.toBe(original.quarantineKey);
          for (const [key, versionId] of [[row.cleanKey, row.cleanVersionId], [row.quarantineKey, row.quarantineVersionId]]) {
            if (!key || !versionId || versionId === "null") throw new Error("Missing destination object version");
            expect(await s3.headObject({ key, versionId })).toMatchObject({
              versionId, sizeBytes: original.verifiedSizeBytes,
              checksumSha256Base64: Buffer.from(original.verifiedChecksumSha256!, "hex").toString("base64"),
            });
          }
          expect(forward.body.attachments[i]).toMatchObject({
            id: row.id, contentPath: `/attachments/${row.id}/content`, fileName: original.fileName,
            mediaType: original.verifiedMediaType, sizeBytes: original.verifiedSizeBytes,
            width: original.width, height: original.height,
          });
        }
        expect(forward.body.attachments[1]).toMatchObject({ kind: "image", width: 1, height: 1 });
        for (const original of originals) {
          await waitForStatus(original.id, "deleted");
          expect(await s3.headObject({ key: original.cleanKey, versionId: original.cleanVersionId })).toBeNull();
          expect(await s3.headObject({ key: original.quarantineKey, versionId: original.quarantineVersionId })).toBeNull();
        }
        for (const [i, { row }] of copies.entries()) {
          const download = await request("GET", `/attachments/${row.id}/download`, undefined, recipient.token);
          expect(download.status).toBe(200);
          const response = await fetch(download.body.url);
          expect(response.status).toBe(200);
          expect(Buffer.from(await response.arrayBuffer())).toEqual([text, png][i]);
        }
        // Replaying the same command after source deletion must not read or stage again.
        const replay = await request("POST", `${sourcePath}/forward`, command, sender.token);
        expect(replay.status).toBe(200);
        expect(replay.body.id).toBe(forward.body.id);
        expect(replay.body.attachments).toEqual(forward.body.attachments);
        expect(await db.select({ id: attachments.id }).from(attachments)
          .where(eq(attachments.conversationId, destinationId))).toHaveLength(copies.length);
        expect((await request("DELETE", `/messages/${destinationId}/${forward.body.id}`, undefined, sender.token)).status).toBe(200);
        for (const { row } of copies) {
          await waitForStatus(row.id, "deleted");
          expect(await s3.headObject({ key: row.cleanKey!, versionId: row.cleanVersionId! })).toBeNull();
          expect(await s3.headObject({ key: row.quarantineKey, versionId: row.quarantineVersionId! })).toBeNull();
        }
        expect((await s3.headObject(newerVersion))?.versionId).toBe(newerVersion.versionId);
      } finally {
        setAttachmentObjectStoreForTests(store);
        if (newerVersion) await s3.deleteObject(newerVersion);
        await cleanRemainingVersions(s3, [sourceId, destinationId]);
      }
    },
    90_000,
  );

  storageTest(
    "forwarded attachments staged before a failed pinned read are removed by exact version",
    async () => {
      const s3 = localStackStore();
      const sender = await register("Rollback sender");
      const { conversationId } = await workspaceWithMembers(sender);
      const copies: ForwardAttachmentCopy[] = [];
      setAttachmentObjectStoreForTests(s3);
      try {
        const source = await uploadRealFile(conversationId, sender.token, "rollback.txt", "text/plain", Buffer.from("keep the source"));
        const missing = await uploadRealFile(conversationId, sender.token, "missing.txt", "text/plain", Buffer.from("missing pinned bytes"));
        const sent = await request("POST", `/messages/${conversationId}`, { content: "", attachmentIds: [source.id, missing.id] }, sender.token);
        expect(sent.status).toBe(200);
        await s3.deleteObject({ key: missing.cleanKey, versionId: missing.cleanVersionId });
        await expect(db.transaction(tx => stageForwardAttachments(tx, {
          sourceMessageId: sent.body.id, conversationId, senderId: sender.user.id,
        }, copies))).rejects.toThrow("Could not stage every attachment");
        expect(copies).toHaveLength(1);
        const [{ draft: copy }] = copies;
        const orphan = { key: copy.quarantineKey, versionId: copy.quarantineVersionId };
        expect((await s3.headObject(orphan))?.versionId).toBe(orphan.versionId);
        expect(await db.select({ id: attachments.id }).from(attachments).where(eq(attachments.id, copy.id))).toHaveLength(0);
        await cleanupForwardAttachmentCopies(copies);
        await waitForStatus(copy.id, "deleted");
        expect(await s3.headObject(orphan)).toBeNull();
        expect((await s3.headObject({ key: source.cleanKey, versionId: source.cleanVersionId }))?.versionId).toBe(source.cleanVersionId);
      } finally {
        setAttachmentObjectStoreForTests(store);
        for (const { draft } of copies) await s3.deleteObject({ key: draft.quarantineKey, versionId: draft.quarantineVersionId });
        await cleanRemainingVersions(s3, [conversationId]);
      }
    },
    90_000,
  );

  storageTest(
    "forwarded attachments promoted before a send rollback are deleted by exact version",
    async () => {
      const s3 = localStackStore();
      const sender = await register("Forward bind rollback");
      const { conversationId } = await workspaceWithMembers(sender);
      const copies: ForwardAttachmentCopy[] = [];
      setAttachmentObjectStoreForTests(s3);
      try {
        const source = await uploadRealFile(conversationId, sender.token, "survivor.txt", "text/plain", Buffer.from("keep the original"));
        const sent = await request("POST", `/messages/${conversationId}`, { content: "", attachmentIds: [source.id] }, sender.token);
        expect(sent.status).toBe(200);
        const senderId = sender.user.id, sourceMessageId: string = sent.body.id;
        await db.transaction(tx => stageForwardAttachments(tx, { sourceMessageId, conversationId, senderId }, copies));
        await waitForForwardAttachmentCopies(copies);
        const copy = await waitForStatus(copies[0].draft.id, "ready");
        const versions = [
          { key: copy.quarantineKey, versionId: copy.quarantineVersionId! },
          { key: copy.cleanKey!, versionId: copy.cleanVersionId! },
        ];
        for (const version of versions) expect((await s3.headObject(version))?.versionId).toBe(version.versionId);

        const messageId = crypto.randomUUID();
        await expect(db.transaction(async tx => {
          await tx.insert(messages).values({ id: messageId, conversationId, senderId, content: "" });
          const attachmentIds = await forwardAttachmentIdsForSend(tx, sourceMessageId, senderId, copies);
          await attachReadyAttachments(tx, { messageId, attachmentIds, conversationId, uploaderId: senderId });
          throw new Error("Abort after binding");
        })).rejects.toThrow("Abort after binding");
        await cleanupForwardAttachmentCopies(copies);
        await waitForStatus(copy.id, "deleted");
        expect(await db.select().from(messages).where(eq(messages.id, messageId))).toEqual([]);
        expect(await db.select().from(messageAttachments).where(eq(messageAttachments.attachmentId, copy.id))).toEqual([]);
        for (const version of versions) expect(await s3.headObject(version)).toBeNull();
        expect((await s3.headObject({ key: source.cleanKey, versionId: source.cleanVersionId }))?.versionId).toBe(source.cleanVersionId);
      } finally {
        setAttachmentObjectStoreForTests(store);
        await cleanRemainingVersions(s3, [conversationId]);
      }
    },
    90_000,
  );

  storageTest(
    "forwarded attachments rejected by the worker fail the whole send and can be retried",
    async () => {
      const s3 = localStackStore();
      const sender = await register("Forward validation failure");
      const { workspaceId, conversationId } = await workspaceWithMembers(sender);
      const destination = await request("POST", "/conversations/channel", {
        workspaceId, name: "validation-destination",
      }, sender.token);
      expect(destination.status).toBe(200);
      const destinationId: string = destination.body.id;
      createdConversationIds.push(destinationId);
      const name = `reject_${crypto.randomUUID().replaceAll("-", "")}.txt`;
      const fixture = sql.identifier(name);
      setAttachmentObjectStoreForTests(s3);
      try {
        const good = await uploadRealFile(conversationId, sender.token, "good.txt", "text/plain", Buffer.from("keep both files"));
        const bad = await uploadRealFile(conversationId, sender.token, name, "text/plain", Buffer.from("reject the staged draft"));
        const sent = await request("POST", `/messages/${conversationId}`, {
          content: "Forward both or neither", attachmentIds: [good.id, bad.id],
        }, sender.token);
        expect(sent.status).toBe(200);
        const path = `/messages/${conversationId}/${sent.body.id}/forward`;
        const command = { destinationConversationId: destinationId, clientMessageId: crypto.randomUUID() };

        // Fault only this file's staging INSERT, after the API read and PUT
        // the correct bytes. The real worker must catch the checksum mismatch.
        await db.execute(sql`create function ${fixture}() returns trigger language plpgsql as $$
          begin
            if new.file_name = TG_NAME then new.declared_checksum_sha256 := repeat('0',64); end if;
            return new;
          end; $$`);
        await db.execute(sql`create trigger ${fixture} before insert on attachments for each row
          when (new.status = 'processing') execute function ${fixture}()`);
        const rejected = await request("POST", path, command, sender.token);
        expect(rejected.status).toBe(409);
        expect(rejected.body.error).toContain("could not be validated");
        const drafts = await db.select().from(attachments).where(eq(attachments.conversationId, destinationId));
        expect(drafts).toHaveLength(2);
        expect(drafts.find(row => row.fileName === name)).toMatchObject({
          status: "rejected", failureReason: "stored_object_mismatch", cleanVersionId: null, quarantineVersionId: null,
        });
        const other = drafts.find(row => row.fileName === "good.txt")!;
        await waitForStatus(other.id, "deleted");
        expect(await db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, destinationId))).toEqual([]);
        expect(await db.select().from(messageAttachments).where(inArray(messageAttachments.attachmentId, drafts.map(d => d.id)))).toEqual([]);
        expect(await db.select({ id: eventOutbox.id }).from(eventOutbox).where(and(
          eq(eventOutbox.partitionKey, destinationId), eq(eventOutbox.eventType, "chat.message.sent"),
        ))).toEqual([]);
        // Retry the same command after repairing the cause, not a new message key.
        await db.execute(sql`drop trigger ${fixture} on attachments`);
        const retried = await request("POST", path, command, sender.token);
        expect(retried.status).toBe(200);
        expect(retried.body.attachments.map((file: { fileName: string }) => file.fileName)).toEqual(["good.txt", name]);
      } finally {
        setAttachmentObjectStoreForTests(store);
        await db.execute(sql`drop trigger if exists ${fixture} on attachments`);
        await db.execute(sql`drop function if exists ${fixture}()`);
        await cleanRemainingVersions(s3, [conversationId, destinationId]);
      }
    },
    90_000,
  );

  test("removal-first serialization rejects stale attachment reservations", async () => {
    const owner = await register("Attachment race owner");
    const member = await register("Attachment race member");
    const { workspaceId, conversationId } = await workspaceWithMembers(
      owner,
      member,
    );

    let releaseRemoval!: () => void;
    const removalGate = new Promise<void>((resolve) => {
      releaseRemoval = resolve;
    });
    let resolveRemovalLocked!: () => void;
    const removalLocked = new Promise<void>((resolve) => {
      resolveRemovalLocked = resolve;
    });
    const removing = removeMember(
      workspaceId,
      owner.user.id,
      member.user.id,
      {
        afterWorkspaceLocked: async () => {
          resolveRemovalLocked();
          await removalGate;
        },
      },
    );
    await removalLocked;

    let reservationAcquiredWorkspaceLock = false;
    const reservation = reserveAttachment(
      member.user.id,
      {
        conversationId,
        fileName: "stale.txt",
        mediaType: "text/plain",
        sizeBytes: 5,
        checksumSha256: crypto
          .createHash("sha256")
          .update("stale")
          .digest("hex"),
      },
      {
        store,
        afterWorkspaceLocked: async () => {
          reservationAcquiredWorkspaceLock = true;
        },
      },
    ).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );

    await Bun.sleep(100);
    expect(reservationAcquiredWorkspaceLock).toBe(false);
    releaseRemoval();
    await removing;

    const outcome = await reservation;
    expect(reservationAcquiredWorkspaceLock).toBe(true);
    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") {
      expect(outcome.error).toMatchObject({ status: 403 });
    }
    expect(
      await db
        .select({ id: attachments.id })
        .from(attachments)
        .where(eq(attachments.conversationId, conversationId)),
    ).toHaveLength(0);
  });

  test("deleting during validation cannot resurrect the attachment or leak its late clean version", async () => {
    const owner=await register('Validation deletion race');
    const {conversationId}=await workspaceWithMembers(owner);
    const bytes=new TextEncoder().encode('race fixture');
    const checksum=crypto.createHash('sha256').update(bytes).digest('hex');
    const reserved=await request('POST','/attachments',{conversationId,fileName:'race.txt',mediaType:'text/plain',sizeBytes:bytes.byteLength,checksumSha256:checksum},owner.token);
    const id=reserved.body.attachment.id;
    store.acceptLatestUpload(bytes);
    expect((await request('POST',`/attachments/${id}/complete`,{},owner.token)).status).toBe(200);
    let release!:()=>void,started!:()=>void;
    const copied=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>release=r);
    const copy=store.copyObject.bind(store);
    let cleanVersion:string|undefined;
    store.copyObject=async(input)=>{const result=await copy(input);cleanVersion=result.versionId;started();await gate;return result;};
    const validation=validateAndPromoteAttachment(id,{store,maxBytes:1024});
    try {
      await copied;
      expect((await request('DELETE',`/attachments/${id}`,undefined,owner.token)).status).toBe(200);
      await deleteAttachmentObjects(id,store);
      release();await validation;
      const [row]=await db.select().from(attachments).where(eq(attachments.id,id));
      expect(row.status).toBe('deleted');expect(row.cleanVersionId).toBeNull();
      expect(store.deleteCalls).toContainEqual({key:row.cleanKey!,versionId:cleanVersion});
      expect(await store.headObject({key:row.cleanKey!})).toBeNull();
    } finally {release();await validation;store.copyObject=copy;}
  });

  test("authorizes, validates, atomically binds, replays, and downloads without leaking storage coordinates", async () => {
    const owner = await register("Attachment owner");
    const member = await register("Attachment member");
    const stranger = await register("Attachment stranger");
    const { conversationId } = await workspaceWithMembers(owner, member);
    const bytes = new TextEncoder().encode("safe attachment contents");
    const checksum = crypto.createHash("sha256").update(bytes).digest("hex");

    const reserved = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "../safe\u202e report.txt",
        mediaType: "text/plain",
        sizeBytes: bytes.byteLength,
        checksumSha256: checksum,
      },
      owner.token,
    );
    expect(reserved.status).toBe(200);
    expect(JSON.stringify(reserved.body)).not.toContain("quarantine/");
    expect(JSON.stringify(reserved.body)).not.toContain("clean/");
    expect(reserved.body.attachment.fileName).toBe(".._safe report.txt");
    const attachmentId = reserved.body.attachment.id as string;
    store.acceptLatestUpload(bytes);

    const completed = await request(
      "POST",
      `/attachments/${attachmentId}/complete`,
      {},
      owner.token,
    );
    expect(completed.status).toBe(200);
    expect(completed.body.status).toBe("processing");

    const { result: replayedCompletion, spans: completionReplaySpans } =
      await captureSpans(() =>
        request(
          "POST",
          `/attachments/${attachmentId}/complete`,
          {},
          owner.token,
        ),
      );
    expect(
      completionReplaySpans.find((span) => span.name === "attachment.complete")
        ?.attributes["thechat.attachment.outcome"],
    ).toBe("already_processing");
    expect(replayedCompletion.status).toBe(200);
    expect(replayedCompletion.body.status).toBe("processing");
    const validationEvents = await db
      .select({ id: eventOutbox.id })
      .from(eventOutbox)
      .where(
        and(
          eq(eventOutbox.eventType, ATTACHMENT_VALIDATION_REQUESTED),
          eq(eventOutbox.aggregateId, attachmentId),
        ),
      );
    expect(validationEvents).toHaveLength(1);

    await validateAndPromoteAttachment(attachmentId, {
      store,
      maxBytes: 25 * 1024 * 1024,
    });
    const ready = await request(
      "GET",
      `/attachments/${attachmentId}`,
      undefined,
      owner.token,
    );
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe("ready");

    const clientMessageId = crypto.randomUUID();
    const sendPayload = {
      content: "",
      attachmentIds: [attachmentId],
      clientMessageId,
    };
    setRealtimeBusForTests({
      publish: async () => {
        throw new Error("realtime unavailable after commit");
      },
      subscribe: async () => async () => undefined,
    });
    const [sent, concurrentReplay] = await Promise.all([
      request("POST", `/messages/${conversationId}`, sendPayload, owner.token),
      request("POST", `/messages/${conversationId}`, sendPayload, owner.token),
    ]).finally(async () => {
      await setRealtimeBusForTests(new LocalRealtimeBus());
    });
    expect(sent.status).toBe(200);
    expect(concurrentReplay.status).toBe(200);
    expect(concurrentReplay.body.id).toBe(sent.body.id);
    expect(sent.body.content).toBe("");
    expect(sent.body.attachments).toEqual([
      expect.objectContaining({
        id: attachmentId,
        fileName: ".._safe report.txt",
        mediaType: "text/plain",
        sizeBytes: bytes.byteLength,
        kind: "file",
        contentPath: `/attachments/${attachmentId}/content`,
      }),
    ]);
    expect(JSON.stringify(sent.body)).not.toContain("quarantine/");
    expect(JSON.stringify(sent.body)).not.toContain("clean/");
    expect(JSON.stringify(sent.body)).not.toContain("X-Amz-");

    const { result: contentRedirect, spans: contentRedirectSpans } =
      await captureSpans(() =>
        request(
          "GET",
          `/attachments/${attachmentId}/content`,
          undefined,
          owner.token,
        ),
      );
    expect(contentRedirect.status).toBe(302);
    const serverSpan = contentRedirectSpans.find(
      (span) => span.name === "HTTP GET /attachments/:id/content",
    );
    expect(serverSpan?.attributes["http.response.status_code"]).toBe(302);

    const replay = await request(
      "POST",
      `/messages/${conversationId}`,
      { content: "", attachmentIds: [attachmentId], clientMessageId },
      owner.token,
    );
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(sent.body.id);

    const changedReplay = await request(
      "POST",
      `/messages/${conversationId}`,
      {
        content: "changed",
        attachmentIds: [attachmentId],
        clientMessageId,
      },
      owner.token,
    );
    expect(changedReplay.status).toBe(409);

    const reused = await request(
      "POST",
      `/messages/${conversationId}`,
      {
        content: "reuse",
        attachmentIds: [attachmentId],
        clientMessageId: crypto.randomUUID(),
      },
      owner.token,
    );
    expect(reused.status).toBe(409);

    const [messageCount] = await db
      .select({ count: messages.id })
      .from(messages)
      .where(eq(messages.id, sent.body.id));
    expect(messageCount?.count).toBe(sent.body.id);

    const history = await request(
      "GET",
      `/messages/${conversationId}`,
      undefined,
      member.token,
    );
    expect(history.status).toBe(200);
    expect(
      history.body.find((message: any) => message.id === sent.body.id)
        ?.attachments,
    ).toEqual(sent.body.attachments);

    const { result: memberDownload, spans: memberDownloadSpans } =
      await captureSpans(() =>
        request(
          "GET",
          `/attachments/${attachmentId}/download`,
          undefined,
          member.token,
        ),
      );
    expect(memberDownload.status).toBe(200);
    expect(memberDownload.body.url).toContain("https://download.invalid/");
    const downloadServer = exactlyOneSpan(
      memberDownloadSpans,
      "HTTP GET /attachments/:id/download",
    );
    const authorizeDownload = exactlyOneSpan(
      memberDownloadSpans,
      "attachment.download.authorize",
    );
    expect(downloadServer.attributes["http.response.status_code"]).toBe(200);
    expect(authorizeDownload.parentSpanContext?.spanId).toBe(
      downloadServer.spanContext().spanId,
    );
    expect(authorizeDownload.attributes["thechat.attachment.outcome"]).toBe(
      "authorized",
    );
    expect(JSON.stringify(authorizeDownload.attributes)).not.toMatch(
      /download\.invalid|presigned|url/i,
    );

    const { result: strangerDownload, spans: strangerDownloadSpans } =
      await captureSpans(() =>
        request(
          "GET",
          `/attachments/${attachmentId}/download`,
          undefined,
          stranger.token,
        ),
      );
    expect(strangerDownload.status).toBe(403);
    const deniedServer = exactlyOneSpan(
      strangerDownloadSpans,
      "HTTP GET /attachments/:id/download",
    );
    const deniedAuthorization = exactlyOneSpan(
      strangerDownloadSpans,
      "attachment.download.authorize",
    );
    expect(deniedServer.attributes["http.response.status_code"]).toBe(403);
    expect(deniedServer.status.code).toBe(SpanStatusCode.UNSET);
    expect(deniedAuthorization.attributes["thechat.attachment.outcome"]).toBe(
      "rejected",
    );
    expect(
      deniedAuthorization.attributes["thechat.attachment.failure_reason"],
    ).toBe("forbidden");
    expect(deniedAuthorization.status.code).toBe(SpanStatusCode.ERROR);
    expect(
      (
        await request(
          "DELETE",
          `/attachments/${attachmentId}`,
          undefined,
          owner.token,
        )
      ).status,
    ).toBe(409);
  });

  test("accepts arbitrary file types but keeps unpreviewed content opaque", async () => {
    const owner = await register("Arbitrary attachment owner");
    const { conversationId } = await workspaceWithMembers(owner);
    const cases = [
      {
        fileName: "keywords.csv",
        mediaType: "text/csv",
        bytes: new Uint8Array(Buffer.from('\uFEFF"#","keyword"\r\n"1","synthetic term"\r\n', "utf16le")),
      },
      {
        fileName: "message.eml",
        mediaType: "message/rfc822",
        bytes: new TextEncoder().encode("From: sender@example.test\r\n\r\nHello"),
      },
      {
        fileName: "notes.md",
        mediaType: "text/markdown",
        bytes: new TextEncoder().encode("# Notes"),
      },
      {
        fileName: "active.html",
        mediaType: "text/html",
        bytes: new TextEncoder().encode("<script>alert(1)</script>"),
      },
      {
        fileName: "archive.zip",
        mediaType: "application/zip",
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0]),
      },
      {
        fileName: "future.unknown",
        mediaType: "",
        bytes: new TextEncoder().encode("future format"),
      },
    ];
    const copyCallStart = store.copyCalls.length;
    const attachmentIds: string[] = [];

    for (const entry of cases) {
      const reserved = await request(
        "POST",
        "/attachments",
        {
          conversationId,
          fileName: entry.fileName,
          mediaType: entry.mediaType,
          sizeBytes: entry.bytes.byteLength,
          checksumSha256: crypto
            .createHash("sha256")
            .update(entry.bytes)
            .digest("hex"),
        },
        owner.token,
      );
      expect(reserved.status).toBe(200);
      const attachmentId = reserved.body.attachment.id as string;
      attachmentIds.push(attachmentId);
      store.acceptLatestUpload(entry.bytes);
      expect(
        (
          await request(
            "POST",
            `/attachments/${attachmentId}/complete`,
            {},
            owner.token,
          )
        ).status,
      ).toBe(200);
      await validateAndPromoteAttachment(attachmentId, {
        store,
        maxBytes: 25 * 1024 * 1024,
      });
      const ready = await request(
        "GET",
        `/attachments/${attachmentId}`,
        undefined,
        owner.token,
      );
      expect(ready.status).toBe(200);
      expect(ready.body).toMatchObject({
        fileName: entry.fileName,
        mediaType: entry.mediaType || "application/octet-stream",
        kind: "file",
        status: "ready",
      });
    }

    expect(store.copyCalls.slice(copyCallStart)).toHaveLength(cases.length);
    expect(
      store.copyCalls.slice(copyCallStart).map((call) => call.mediaType),
    ).toEqual(cases.map(() => "application/octet-stream"));

    const sent = await request(
      "POST",
      `/messages/${conversationId}`,
      {
        content: "",
        attachmentIds,
        clientMessageId: crypto.randomUUID(),
      },
      owner.token,
    );
    expect(sent.status).toBe(200);

    const listed = await request("GET", `/messages/${conversationId}`, undefined, owner.token);
    expect(listed.status).toBe(200);
    const storedMessage = listed.body.find((message: { id: string }) => message.id === sent.body.id);
    expect(storedMessage.attachments).toHaveLength(cases.length);
    expect(storedMessage.attachments.find((attachment: { fileName: string }) => attachment.fileName === "keywords.csv"))
      .toMatchObject({ mediaType: "text/csv", mimeType: "text/csv", kind: "file" });

    const downloadCallStart = store.downloadCalls.length;
    for (const attachmentId of attachmentIds) {
      const content = await request(
        "GET",
        `/attachments/${attachmentId}/content`,
        undefined,
        owner.token,
      );
      expect(content.status).toBe(302);
    }
    const downloads = store.downloadCalls.slice(downloadCallStart);
    expect(downloads).toHaveLength(cases.length);
    expect(downloads.map((call) => call.mediaType)).toEqual(
      cases.map(() => "application/octet-stream"),
    );
    expect(
      downloads.every((call) => call.contentDisposition.startsWith("attachment;")),
    ).toBe(true);
  });

  test("previews only a server-detected raster with verified dimensions", async () => {
    const owner = await register("Verified raster owner");
    const { conversationId } = await workspaceWithMembers(owner);
    const bytes = new Uint8Array(24);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, 32, false);
    view.setUint32(20, 16, false);
    const checksum = crypto.createHash("sha256").update(bytes).digest("hex");
    const copyCallStart = store.copyCalls.length;

    const reserved = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "verified.png",
        mediaType: "application/octet-stream",
        sizeBytes: bytes.byteLength,
        checksumSha256: checksum,
      },
      owner.token,
    );
    expect(reserved.status).toBe(200);
    expect(reserved.body.attachment.kind).toBe("file");
    const attachmentId = reserved.body.attachment.id as string;
    store.acceptLatestUpload(bytes);
    expect(
      (
        await request(
          "POST",
          `/attachments/${attachmentId}/complete`,
          {},
          owner.token,
        )
      ).status,
    ).toBe(200);
    await validateAndPromoteAttachment(attachmentId, {
      store,
      maxBytes: 25 * 1024 * 1024,
    });

    const ready = await request(
      "GET",
      `/attachments/${attachmentId}`,
      undefined,
      owner.token,
    );
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({
      mediaType: "image/png",
      kind: "image",
      width: 32,
      height: 16,
      status: "ready",
    });
    expect(store.copyCalls.slice(copyCallStart)).toEqual([
      expect.objectContaining({ mediaType: "image/png" }),
    ]);

    expect(
      (
        await request(
          "POST",
          `/messages/${conversationId}`,
          {
            content: "",
            attachmentIds: [attachmentId],
            clientMessageId: crypto.randomUUID(),
          },
          owner.token,
        )
      ).status,
    ).toBe(200);
    const downloadCallStart = store.downloadCalls.length;
    expect(
      (
        await request(
          "GET",
          `/attachments/${attachmentId}/content`,
          undefined,
          owner.token,
        )
      ).status,
    ).toBe(302);
    expect(store.downloadCalls.slice(downloadCallStart)).toEqual([
      expect.objectContaining({
        mediaType: "image/png",
        contentDisposition: expect.stringMatching(/^inline;/),
      }),
    ]);
  });

  test("parents attachment server and service spans to the remote desktop carrier", async () => {
    const owner = await register("Traced attachment owner");
    const { conversationId } = await workspaceWithMembers(owner);
    const bytes = new TextEncoder().encode("trace attachment");
    const remoteTraceparent =
      "00-11111111111111111111111111111111-2222222222222222-01";

    const { result, spans } = await captureSpans(() =>
      request(
        "POST",
        "/attachments",
        {
          conversationId,
          fileName: "traced.txt",
          mediaType: "text/plain",
          sizeBytes: bytes.byteLength,
          checksumSha256: crypto
            .createHash("sha256")
            .update(bytes)
            .digest("hex"),
        },
        owner.token,
        { traceparent: remoteTraceparent },
      ),
    );
    expect(result.status).toBe(200);
    const server = exactlyOneSpan(spans, "HTTP POST /attachments");
    const reserve = exactlyOneSpan(spans, "attachment.reserve");
    expect(server.kind).toBe(SpanKind.SERVER);
    expect(server.spanContext().traceId).toBe(
      "11111111111111111111111111111111",
    );
    expect(server.parentSpanContext?.spanId).toBe("2222222222222222");
    expect(server.attributes["http.response.status_code"]).toBe(200);
    expect(reserve.spanContext().traceId).toBe(server.spanContext().traceId);
    expect(reserve.parentSpanContext?.spanId).toBe(
      server.spanContext().spanId,
    );
    expect(reserve.attributes["thechat.attachment.outcome"]).toBe("reserved");
    expect(
      JSON.stringify(
        spans.map((span) => ({
          name: span.name,
          attributes: span.attributes,
          events: span.events,
          status: span.status,
        })),
      ),
    ).not.toMatch(
      /traced\.txt|checksum|authorization|presigned|upload\.invalid/i,
    );

    const unauthorized = await captureSpans(() =>
      request("POST", "/attachments", {}, undefined, {
        traceparent: remoteTraceparent,
      }),
    );
    expect(unauthorized.result.status).toBe(401);
    expect(
      exactlyOneSpan(unauthorized.spans, "HTTP POST /attachments").attributes[
        "http.response.status_code"
      ],
    ).toBe(401);

    const originalCreateUploadRequest = store.createUploadRequest.bind(store);
    store.createUploadRequest = async () => {
      throw new Error(
        "postgres://secret:password@db.invalid/thechat?token=never-export",
      );
    };
    try {
      const failed = await captureSpans(() =>
        request(
          "POST",
          "/attachments",
          {
            conversationId,
            fileName: "failed.txt",
            mediaType: "text/plain",
            sizeBytes: bytes.byteLength,
            checksumSha256: "a".repeat(64),
          },
          owner.token,
          { traceparent: remoteTraceparent },
        ),
      );
      expect(failed.result.status).toBe(500);
      expect(failed.result.body).toEqual({ error: "Internal server error" });
      const failedServer = exactlyOneSpan(
        failed.spans,
        "HTTP POST /attachments",
      );
      const failedReserve = exactlyOneSpan(
        failed.spans,
        "attachment.reserve",
      );
      expect(failedServer.attributes["http.response.status_code"]).toBe(500);
      expect(failedServer.status.code).toBe(SpanStatusCode.ERROR);
      expect(failedServer.events).toHaveLength(0);
      expect(failedReserve.status.code).toBe(SpanStatusCode.ERROR);
      expect(failedReserve.events).toHaveLength(1);
      expect(
        JSON.stringify(
          failed.spans.map((span) => ({
            name: span.name,
            attributes: span.attributes,
            events: span.events,
            status: span.status,
          })),
        ),
      ).not.toMatch(/secret|password|never-export/i);
    } finally {
      store.createUploadRequest = originalCreateUploadRequest;
    }
  });

  test("keeps attachment binding and outbox production under the remote message trace", async () => {
    const owner = await register("Traced message owner");
    const { conversationId } = await workspaceWithMembers(owner);
    const bytes = new TextEncoder().encode("message attachment");
    const checksum = crypto.createHash("sha256").update(bytes).digest("hex");
    const reserved = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "message-trace.txt",
        mediaType: "text/plain",
        sizeBytes: bytes.byteLength,
        checksumSha256: checksum,
      },
      owner.token,
    );
    expect(reserved.status).toBe(200);
    const attachmentId = reserved.body.attachment.id as string;
    store.acceptLatestUpload(bytes);
    expect(
      (
        await request(
          "POST",
          `/attachments/${attachmentId}/complete`,
          {},
          owner.token,
        )
      ).status,
    ).toBe(200);
    await validateAndPromoteAttachment(attachmentId, {
      store,
      maxBytes: 25 * 1024 * 1024,
    });

    const remoteTraceparent =
      "00-33333333333333333333333333333333-4444444444444444-01";
    const clientMessageId = crypto.randomUUID();
    const traced = await captureSpans(() =>
      request(
        "POST",
        `/messages/${conversationId}`,
        { content: "", attachmentIds: [attachmentId], clientMessageId },
        owner.token,
        { traceparent: remoteTraceparent },
      ),
    );
    expect(traced.result.status).toBe(200);
    const server = exactlyOneSpan(
      traced.spans,
      "HTTP POST /messages/:conversationId",
    );
    const send = exactlyOneSpan(traced.spans, "message.send");
    const bind = exactlyOneSpan(traced.spans, "attachment.bind");
    const produce = exactlyOneSpan(
      traced.spans,
      "domain_event.enqueue",
    );
    expect(server.kind).toBe(SpanKind.SERVER);
    expect(server.spanContext().traceId).toBe(
      "33333333333333333333333333333333",
    );
    expect(server.parentSpanContext?.spanId).toBe("4444444444444444");
    expect(server.attributes["http.response.status_code"]).toBe(200);
    expect(send.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
    expect(send.attributes["thechat.message.outcome"]).toBe("sent");
    expect(send.attributes["thechat.outbox.outcome"]).toBe("committed");
    expect(send.attributes["thechat.attachment.binding_outcome"]).toBe(
      "committed",
    );
    expect(bind.parentSpanContext?.spanId).toBe(send.spanContext().spanId);
    expect(bind.attributes["thechat.attachment.binding_outcome"]).toBe(
      "staged",
    );
    expect(produce.kind).toBe(SpanKind.PRODUCER);
    expect(produce.attributes["thechat.queue.outcome"]).toBe("staged");
    expect(produce.parentSpanContext?.spanId).toBe(send.spanContext().spanId);

    const conflict = await captureSpans(() =>
      request(
        "POST",
        `/messages/${conversationId}`,
        {
          content: "changed",
          attachmentIds: [attachmentId],
          clientMessageId,
        },
        owner.token,
        { traceparent: remoteTraceparent },
      ),
    );
    expect(conflict.result.status).toBe(409);
    const conflictServer = exactlyOneSpan(
      conflict.spans,
      "HTTP POST /messages/:conversationId",
    );
    const conflictSend = exactlyOneSpan(conflict.spans, "message.send");
    expect(conflictServer.attributes["http.response.status_code"]).toBe(409);
    expect(conflictServer.status.code).toBe(SpanStatusCode.UNSET);
    expect(conflictSend.attributes["thechat.message.outcome"]).toBe(
      "idempotency_conflict",
    );
    expect(conflictSend.status.code).toBe(SpanStatusCode.ERROR);
  });

  test("promotes active content as an opaque file without previewing it", async () => {
    const owner = await register("Opaque active attachment owner");
    const { conversationId } = await workspaceWithMembers(owner);
    const bytes = new TextEncoder().encode(
      "<!doctype html><script>alert('attachment')</script>",
    );
    const checksum = crypto.createHash("sha256").update(bytes).digest("hex");
    const copyCallStart = store.copyCalls.length;

    const reserved = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "active-content.html",
        mediaType: "text/html",
        sizeBytes: bytes.byteLength,
        checksumSha256: checksum,
      },
      owner.token,
    );
    expect(reserved.status).toBe(200);
    store.acceptLatestUpload(bytes);
    const attachmentId = reserved.body.attachment.id as string;

    const completed = await request(
      "POST",
      `/attachments/${attachmentId}/complete`,
      {},
      owner.token,
    );
    expect(completed.status).toBe(200);
    expect(completed.body.status).toBe("processing");

    await validateAndPromoteAttachment(attachmentId, {
      store,
      maxBytes: 25 * 1024 * 1024,
    });

    const ready = await request(
      "GET",
      `/attachments/${attachmentId}`,
      undefined,
      owner.token,
    );
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({
      status: "ready",
      kind: "file",
      mediaType: "text/html",
    });
    expect(store.copyCalls.slice(copyCallStart)).toEqual([
      expect.objectContaining({ mediaType: "application/octet-stream" }),
    ]);
    const [row] = await db
      .select({
        failureReason: attachments.failureReason,
        quarantineVersionId: attachments.quarantineVersionId,
        cleanVersionId: attachments.cleanVersionId,
        deletedAt: attachments.deletedAt,
      })
      .from(attachments)
      .where(eq(attachments.id, attachmentId))
      .limit(1);
    expect(row?.failureReason).toBeNull();
    expect(row?.quarantineVersionId).toBeTruthy();
    expect(row?.cleanVersionId).toBeTruthy();
    expect(row?.deletedAt).toBeNull();
  });

  test("bots get attachment access and shared limits by default, while owners can still disable access", async () => {
    const owner = await register("Bot attachment owner");
    const { workspaceId, conversationId } = await workspaceWithMembers(owner);
    const created = await request(
      "POST",
      "/bots/create",
      {
        name: "Hermes attachments by default",
        kind: "hermes",
        workspaceId,
      },
      owner.token,
    );
    expect(created.status).toBe(200);
    expect(created.body.attachmentAccess).toBe(true);
    createdUserIds.push(created.body.userId);
    const botToken = created.body.apiKey as string;
    const checksum = crypto.createHash("sha256").update("x").digest("hex");

    const aboveOldBotLimit = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "shared-limit.txt",
        mediaType: "text/plain",
        sizeBytes: 10 * 1024 * 1024 + 1,
        checksumSha256: checksum,
      },
      botToken,
    );
    expect(aboveOldBotLimit.status).toBe(200);

    const { result: aboveSharedLimit, spans: oversizedSpans } =
      await captureSpans(() =>
        request(
          "POST",
          "/attachments",
          {
            conversationId,
            fileName: "oversized.txt",
            mediaType: "text/plain",
            sizeBytes: 25 * 1024 * 1024 + 1,
            checksumSha256: checksum,
          },
          botToken,
        ),
      );
    expect(aboveSharedLimit.status).toBe(400);
    const oversizedServer = exactlyOneSpan(
      oversizedSpans,
      "HTTP POST /attachments",
    );
    const oversizedReservation = exactlyOneSpan(
      oversizedSpans,
      "attachment.reserve",
    );
    expect(oversizedServer.attributes["http.response.status_code"]).toBe(400);
    expect(oversizedServer.status.code).toBe(SpanStatusCode.UNSET);
    expect(oversizedReservation.attributes["thechat.attachment.outcome"]).toBe(
      "rejected",
    );
    expect(
      oversizedReservation.attributes["thechat.attachment.failure_reason"],
    ).toBe("invalid_request");
    expect(oversizedReservation.status.code).toBe(SpanStatusCode.ERROR);

    const botBytes = new TextEncoder().encode("x");
    const allowed = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "bot.txt",
        mediaType: "text/plain",
        sizeBytes: botBytes.byteLength,
        checksumSha256: checksum,
      },
      botToken,
    );
    expect(allowed.status).toBe(200);
    store.acceptLatestUpload(botBytes);
    const botAttachmentId = allowed.body.attachment.id as string;
    expect(
      (
        await request(
          "POST",
          `/attachments/${botAttachmentId}/complete`,
          undefined,
          botToken,
        )
      ).status,
    ).toBe(200);
    await validateAndPromoteAttachment(botAttachmentId, {
      store,
      maxBytes: 25 * 1024 * 1024,
    });

    const command = {
      conversationId,
      content: "",
      attachmentIds: [botAttachmentId],
      platformMessageId: "attachment-retry-1",
    };
    const firstMessage = await request(
      "POST",
      "/hermes-platform/messages",
      command,
      botToken,
    );
    expect(firstMessage.status).toBe(200);
    expect(firstMessage.body.duplicate).toBe(false);

    const retryMessage = await request(
      "POST",
      "/hermes-platform/messages",
      command,
      botToken,
    );
    expect(retryMessage.status).toBe(200);
    expect(retryMessage.body).toEqual({
      messageId: firstMessage.body.messageId,
      threadId: null,
      duplicate: true,
    });

    const conflictingReplay = await request(
      "POST",
      "/hermes-platform/messages",
      { ...command, content: "different command" },
      botToken,
    );
    expect(conflictingReplay.status).toBe(409);

    const storedMessages = await db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.clientMessageId, command.platformMessageId));
    expect(storedMessages).toHaveLength(1);

    expect(
      (
        await request(
          "PATCH",
          `/bots/${created.body.id}`,
          { attachmentAccess: false },
          owner.token,
        )
      ).status,
    ).toBe(200);
    const destination = await request("POST", "/conversations/channel", {
      workspaceId, name: "file-forwards",
    }, owner.token);
    expect(destination.status).toBe(200);
    createdConversationIds.push(destination.body.id);
    const beforeCopy = store.copyCalls.length;
    const refusedForward = await request("POST", `/messages/${conversationId}/${firstMessage.body.messageId}/forward`, {
      destinationConversationId: destination.body.id, clientMessageId: crypto.randomUUID(),
    }, botToken);
    expect(refusedForward.status).toBe(403);
    expect(store.copyCalls.length).toBe(beforeCopy);

    const botHistory = await request(
      "GET",
      `/messages/${conversationId}`,
      undefined,
      botToken,
    );
    expect(botHistory.status).toBe(200);
    expect(
      (botHistory.body as Array<{ attachments?: unknown[] }>).every(
        (message) => (message.attachments?.length ?? 0) === 0,
      ),
    ).toBe(true);
    expect(
      (
        await request(
          "GET",
          `/attachments/${allowed.body.attachment.id}`,
          undefined,
          botToken,
        )
      ).status,
    ).toBe(403);
  });

  test("maps concealed missing S3 objects to a completion conflict", async () => {
    const owner = await register(`Missing ${crypto.randomUUID()}`);
    const { conversationId } = await workspaceWithMembers(owner);
    const reserved = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "missing.txt",
        mediaType: "text/plain",
        sizeBytes: 1,
        checksumSha256: "0".repeat(64),
      },
      owner.token,
    );
    expect(reserved.status).toBe(200);

    store.headError = { $metadata: { httpStatusCode: 403 } };
    try {
      const { result: completed, spans: completionSpans } = await captureSpans(
        () =>
          request(
            "POST",
            `/attachments/${reserved.body.attachment.id}/complete`,
            undefined,
            owner.token,
          ),
      );
      expect(completed.status).toBe(409);
      expect(completed.body.error).toBe("Uploaded object was not found");
      const completionServer = exactlyOneSpan(
        completionSpans,
        "HTTP POST /attachments/:id/complete",
      );
      const completionOperation = exactlyOneSpan(
        completionSpans,
        "attachment.complete",
      );
      expect(completionServer.attributes["http.response.status_code"]).toBe(409);
      expect(completionServer.status.code).toBe(SpanStatusCode.UNSET);
      expect(completionOperation.attributes["thechat.attachment.outcome"]).toBe(
        "rejected",
      );
      expect(
        completionOperation.attributes["thechat.attachment.failure_reason"],
      ).toBe("lifecycle_conflict");
      expect(completionOperation.status.code).toBe(SpanStatusCode.ERROR);
    } finally {
      store.headError = null;
    }
  });

  test("deletes an unuploaded reservation without probing concealed S3 keys", async () => {
    const owner = await register(`Delete ${crypto.randomUUID()}`);
    const { conversationId } = await workspaceWithMembers(owner);
    const reserved = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "never-uploaded.txt",
        mediaType: "text/plain",
        sizeBytes: 1,
        checksumSha256: "0".repeat(64),
      },
      owner.token,
    );
    expect(reserved.status).toBe(200);

    const queued = await request(
      "DELETE",
      `/attachments/${reserved.body.attachment.id}`,
      undefined,
      owner.token,
    );
    expect(queued.status).toBe(200);

    const headCallsBefore = store.headCalls;
    const { spans: deletionSpans } = await captureSpans(() =>
      deleteAttachmentObjects(reserved.body.attachment.id, store),
    );
    const deletionSpan = exactlyOneSpan(
      deletionSpans,
      "attachment.delete_objects",
    );
    expect(deletionSpan.attributes["thechat.attachment.outcome"]).toBe(
      "deleted",
    );
    expect(deletionSpan.attributes["thechat.attachment.next_status"]).toBe(
      "deleted",
    );
    expect(deletionSpan.status.code).toBe(SpanStatusCode.UNSET);
    expect(store.headCalls).toBe(headCallsBefore);
    const [remaining] = await db
      .select({ status: attachments.status })
      .from(attachments)
      .where(eq(attachments.id, reserved.body.attachment.id))
      .limit(1);
    expect(remaining?.status).toBe("deleted");
  });

  test("keeps deletion nonterminal after a partial object-store failure and retries both exact versions", async () => {
    const owner = await register(`Partial delete ${crypto.randomUUID()}`);
    const { conversationId } = await workspaceWithMembers(owner);
    const bytes = new TextEncoder().encode("partial deletion fixture");
    const checksum = crypto.createHash("sha256").update(bytes).digest("hex");
    const reserved = await request(
      "POST",
      "/attachments",
      {
        conversationId,
        fileName: "partial-delete.txt",
        mediaType: "text/plain",
        sizeBytes: bytes.byteLength,
        checksumSha256: checksum,
      },
      owner.token,
    );
    expect(reserved.status).toBe(200);
    const attachmentId = reserved.body.attachment.id as string;
    store.acceptLatestUpload(bytes);
    expect(
      (
        await request(
          "POST",
          `/attachments/${attachmentId}/complete`,
          undefined,
          owner.token,
        )
      ).status,
    ).toBe(200);
    await validateAndPromoteAttachment(attachmentId, {
      store,
      maxBytes: 25 * 1024 * 1024,
    });

    const [coordinates] = await db
      .select({
        quarantineKey: attachments.quarantineKey,
        quarantineVersionId: attachments.quarantineVersionId,
        cleanKey: attachments.cleanKey,
        cleanVersionId: attachments.cleanVersionId,
      })
      .from(attachments)
      .where(eq(attachments.id, attachmentId))
      .limit(1);
    expect(coordinates?.quarantineVersionId).toBeTruthy();
    expect(coordinates?.cleanVersionId).toBeTruthy();
    expect(
      (
        await request(
          "DELETE",
          `/attachments/${attachmentId}`,
          undefined,
          owner.token,
        )
      ).status,
    ).toBe(200);

    store.deleteErrorKey = coordinates!.quarantineKey;
    await expect(deleteAttachmentObjects(attachmentId, store)).rejects.toThrow(
      "simulated attachment object delete failure",
    );
    const [partial] = await db
      .select({
        status: attachments.status,
        deletedAt: attachments.deletedAt,
        quarantineVersionId: attachments.quarantineVersionId,
        cleanVersionId: attachments.cleanVersionId,
      })
      .from(attachments)
      .where(eq(attachments.id, attachmentId))
      .limit(1);
    expect(partial).toMatchObject({
      status: "deleting",
      deletedAt: null,
      quarantineVersionId: coordinates!.quarantineVersionId,
      cleanVersionId: coordinates!.cleanVersionId,
    });
    expect(
      await store.headObject({
        key: coordinates!.cleanKey!,
        versionId: coordinates!.cleanVersionId!,
      }),
    ).toBeNull();
    expect(
      await store.headObject({
        key: coordinates!.quarantineKey,
        versionId: coordinates!.quarantineVersionId!,
      }),
    ).not.toBeNull();

    store.deleteErrorKey = null;
    await deleteAttachmentObjects(attachmentId, store);
    const [deleted] = await db
      .select({
        status: attachments.status,
        deletedAt: attachments.deletedAt,
        quarantineVersionId: attachments.quarantineVersionId,
        cleanVersionId: attachments.cleanVersionId,
      })
      .from(attachments)
      .where(eq(attachments.id, attachmentId))
      .limit(1);
    expect(deleted?.status).toBe("deleted");
    expect(deleted?.deletedAt).toBeInstanceOf(Date);
    expect(deleted?.quarantineVersionId).toBeNull();
    expect(deleted?.cleanVersionId).toBeNull();
    expect(
      await store.headObject({
        key: coordinates!.quarantineKey,
        versionId: coordinates!.quarantineVersionId!,
      }),
    ).toBeNull();
    expect(
      await store.headObject({
        key: coordinates!.cleanKey!,
        versionId: coordinates!.cleanVersionId!,
      }),
    ).toBeNull();
  });

  test("serializes concurrent draft quota reservations", async () => {
    const previousMaxPerMessage = process.env.ATTACHMENT_MAX_PER_MESSAGE;
    process.env.ATTACHMENT_MAX_PER_MESSAGE = "1";
    try {
      const owner = await register(`Quota ${crypto.randomUUID()}`);
      const { conversationId } = await workspaceWithMembers(owner);

      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          request(
            "POST",
            "/attachments",
            {
              conversationId,
              fileName: `draft-${index}.txt`,
              mediaType: "text/plain",
              sizeBytes: 1,
              checksumSha256: "0".repeat(64),
            },
            owner.token,
          ),
        ),
      );
      expect(results.filter((result) => result.status === 200)).toHaveLength(2);
      expect(results.filter((result) => result.status === 429)).toHaveLength(
        10,
      );

      const rows = await db
        .select({ id: attachments.id })
        .from(attachments)
        .where(eq(attachments.uploaderId, owner.user.id));
      expect(rows).toHaveLength(2);
    } finally {
      if (previousMaxPerMessage === undefined) {
        delete process.env.ATTACHMENT_MAX_PER_MESSAGE;
      } else {
        process.env.ATTACHMENT_MAX_PER_MESSAGE = previousMaxPerMessage;
      }
    }
  });
  test("serializes the per-user byte quota across conversations", async () => {
    const previous = {
      maxBytes: process.env.ATTACHMENT_MAX_BYTES,
      maxPerMessage: process.env.ATTACHMENT_MAX_PER_MESSAGE,
      draftQuotaBytes: process.env.ATTACHMENT_DRAFT_QUOTA_BYTES,
    };
    process.env.ATTACHMENT_MAX_BYTES = "10";
    process.env.ATTACHMENT_MAX_PER_MESSAGE = "10";
    process.env.ATTACHMENT_DRAFT_QUOTA_BYTES = "10";
    try {
      const owner = await register(`Global quota ${crypto.randomUUID()}`);
      const first = await workspaceWithMembers(owner);
      const second = await workspaceWithMembers(owner);
      const results = await Promise.all(
        [first.conversationId, second.conversationId].map(
          (conversationId, index) =>
            request(
              "POST",
              "/attachments",
              {
                conversationId,
                fileName: `global-draft-${index}.txt`,
                mediaType: "text/plain",
                sizeBytes: 6,
                checksumSha256: "1".repeat(64),
              },
              owner.token,
            ),
        ),
      );
      expect(results.map((result) => result.status).sort()).toEqual([200, 429]);

      const rows = await db
        .select({ id: attachments.id })
        .from(attachments)
        .where(eq(attachments.uploaderId, owner.user.id));
      expect(rows).toHaveLength(1);
    } finally {
      restoreEnv("ATTACHMENT_MAX_BYTES", previous.maxBytes);
      restoreEnv("ATTACHMENT_MAX_PER_MESSAGE", previous.maxPerMessage);
      restoreEnv("ATTACHMENT_DRAFT_QUOTA_BYTES", previous.draftQuotaBytes);
    }
  });
});

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function exactlyOneSpan(spans: ReadableSpan[], name: string) {
  const matches = spans.filter((span) => span.name === name);
  expect(matches, `expected exactly one ${name} span`).toHaveLength(1);
  return matches[0]!;
}

class AsyncLocalContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();

  active() {
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }

  with<T extends (...args: any[]) => any>(
    activeContext: Context,
    fn: T,
    thisArg?: ThisParameterType<T>,
    ...args: Parameters<T>
  ): ReturnType<T> {
    return this.storage.run(activeContext, () => fn.call(thisArg, ...args));
  }

  bind<T>(activeContext: Context, target: T): T {
    if (typeof target !== "function") return target;
    const manager = this;
    return function (this: unknown, ...args: unknown[]) {
      return manager.with(activeContext, target as (...values: unknown[]) => unknown, this, ...args);
    } as T;
  }

  enable() {
    return this;
  }

  disable() {
    this.storage.disable();
    return this;
  }
}

interface FakeStoredObject extends StoredObjectMetadata {
  bytes: Uint8Array;
}

class FakeObjectStore implements ObjectStore {
  headCalls = 0;
  headError: unknown = null;
  deleteErrorKey: string | null = null;
  readonly deleteCalls: Array<{ key: string; versionId?: string | null }> = [];
  readonly copyCalls: Array<{
    sourceKey: string;
    sourceVersionId: string;
    destinationKey: string;
    mediaType: string;
  }> = [];
  readonly downloadCalls: Array<{
    key: string;
    versionId: string;
    mediaType: string;
    contentDisposition: string;
    expiresInSeconds: number;
  }> = [];
  private readonly objects = new Map<string, FakeStoredObject>();
  private latestUpload: {
    key: string;
    mediaType: string;
    sizeBytes: number;
    checksumSha256Base64: string;
  } | null = null;
  private version = 0;

  async createUploadRequest(input: {
    key: string;
    mediaType: string;
    sizeBytes: number;
    checksumSha256Base64: string;
    expiresInSeconds: number;
  }): Promise<PresignedRequest> {
    this.latestUpload = input;
    return {
      method: "PUT",
      url: `https://upload.invalid/${encodeURIComponent(input.key)}`,
      headers: {
        "content-type": input.mediaType,
        "x-amz-checksum-sha256": input.checksumSha256Base64,
      },
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    };
  }

  acceptLatestUpload(bytes: Uint8Array) {
    if (!this.latestUpload) throw new Error("No upload reservation");
    if (bytes.byteLength !== this.latestUpload.sizeBytes) {
      throw new Error("Test upload size mismatch");
    }
    this.objects.set(this.latestUpload.key, {
      bytes,
      versionId: `quarantine-${++this.version}`,
      sizeBytes: bytes.byteLength,
      checksumSha256Base64: this.latestUpload.checksumSha256Base64,
      contentType: this.latestUpload.mediaType,
    });
  }

  async headObject(input: { key: string; versionId?: string }) {
    this.headCalls += 1;
    if (this.headError) throw this.headError;
    const object = this.objects.get(input.key) ?? null;
    if (input.versionId && object?.versionId !== input.versionId) return null;
    return object;
  }

  async getObject(input: { key: string; versionId: string; maxBytes: number }) {
    const object = await this.headObject(input);
    if (!object) throw new Error("Object not found");
    if (object.bytes.byteLength > input.maxBytes)
      throw new Error("Object too large");
    return object.bytes;
  }

  async copyObject(input: {
    sourceKey: string;
    sourceVersionId: string;
    destinationKey: string;
    mediaType: string;
  }) {
    this.copyCalls.push(input);
    const source = await this.headObject({
      key: input.sourceKey,
      versionId: input.sourceVersionId,
    });
    if (!source) throw new Error("Source not found");
    const versionId = `clean-${++this.version}`;
    this.objects.set(input.destinationKey, {
      ...source,
      versionId,
      contentType: input.mediaType,
    });
    return { versionId };
  }

  async deleteObject(input: { key: string; versionId?: string | null }) {
    this.deleteCalls.push(input);
    if (input.key === this.deleteErrorKey) {
      throw new Error("simulated attachment object delete failure");
    }
    const current = this.objects.get(input.key);
    if (!input.versionId || current?.versionId === input.versionId) {
      this.objects.delete(input.key);
    }
  }

  async createDownloadRequest(input: {
    key: string;
    versionId: string;
    mediaType: string;
    contentDisposition: string;
    expiresInSeconds: number;
  }): Promise<PresignedRequest> {
    this.downloadCalls.push(input);
    const object = await this.headObject({
      key: input.key,
      versionId: input.versionId,
    });
    if (!object) throw new Error("Clean object not found");
    return {
      method: "GET",
      url: `https://download.invalid/${encodeURIComponent(input.key)}?version=${encodeURIComponent(input.versionId)}`,
      headers: {},
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    };
  }
}

function createFakeObjectStore() {
  return new FakeObjectStore();
}
