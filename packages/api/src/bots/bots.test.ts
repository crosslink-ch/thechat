import { describe, test, expect, afterAll, beforeAll } from "bun:test";
import { Elysia } from "elysia";
import { defaultBotAppearance, projectPartsContent, type StoredChatPart } from "@thechat/shared";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { queueJobs as eventOutbox } from '../async/job-schema';
import {
  apikey,
  attachments,
  botInvocations,
  bots,
  conversationParticipants,
  conversations,

  messages,
  users,
  workspaces,
  workspaceMembers,
} from "../db/schema";
import {
  BOT_API_KEY_CONFIG_ID,
  BOT_API_KEY_PREFIX,
} from "../auth/better-auth";
import { authRoutes } from "../auth";
import { workspaceRoutes } from "../workspaces";
import { conversationRoutes } from "../conversations";
import { messageRoutes } from "../messages";
import { botRuntimeRoutes } from "../bot-runtime";
import { hermesPlatformRoutes } from "../hermes-platform";
import { botRoutes } from "./index";
import {
  __botRuntimeInternalsForTests,
  closeBotRuntimeForTests,
  startBotWorker,
} from "../services/bot-runtime";
import {
  createHermesBotInWorkspace,
  updateAuthenticatedBotWebhook,
} from "../services/bots";
import { updateMemberRole } from "../services/workspaces";
import {
  closeBotProgressStoreForTests,
  createLocalBotProgressStoreForTests,
  createRedisBotProgressStoreForTests,
  getBotProgressStore,
  setBotProgressStoreForTests,
} from "../services/bot-progress-store";
import type {
  BotProgressStore,
  ProgressEventInput,
} from "../services/bot-progress-store";
import {
  closeRealtimeBusForTests,
  RedisRealtimeBus,
  setRealtimeBusForTests,
  type RealtimeEvent,
} from "../realtime";
import { closeDomainEventRuntime, startDomainEventRuntime } from "../events/runtime";
import { createChatMessageSentV1 } from "../events/envelope";
import { enqueueDomainEvent } from "../events/outbox";
import { createChatMessageSentHandler } from '../events/message-handler';
import { setAttachmentObjectStoreForTests } from "../attachments/service";
import {
  ATTACHMENT_VALIDATION_REQUESTED,
  createAttachmentLifecycleEvent,
} from "../attachments/events";
import type { ObjectStore } from "../attachments/object-store";
import crypto from "crypto";

const app = new Elysia()
  .use(authRoutes)
  .use(workspaceRoutes)
  .use(conversationRoutes)
  .use(messageRoutes)
  .use(botRuntimeRoutes)
  .use(hermesPlatformRoutes)
  .use(botRoutes);

function uniqueEmail() {
  return `test-${crypto.randomUUID()}@test.com`;
}

const createdUserEmails: string[] = [];
const createdWorkspaceIds: string[] = [];
const createdBotUserIds: string[] = [];
const originalRedisKeyPrefix = process.env.REDIS_KEY_PREFIX;
const botsTestRedisKeyPrefix = `thechat-bots-test-${crypto.randomUUID()}`;

beforeAll(async () => {
  process.env.REDIS_KEY_PREFIX = botsTestRedisKeyPrefix;
  await setBotProgressStoreForTests(createLocalBotProgressStoreForTests());
  await startDomainEventRuntime();
});

afterAll(async () => {
  await closeDomainEventRuntime();
  await closeBotRuntimeForTests();
  await closeBotProgressStoreForTests();
  await closeRealtimeBusForTests();
  if (originalRedisKeyPrefix === undefined) {
    delete process.env.REDIS_KEY_PREFIX;
  } else {
    process.env.REDIS_KEY_PREFIX = originalRedisKeyPrefix;
  }
  if (createdWorkspaceIds.length > 0) {
    await db
      .delete(eventOutbox)
      .where(inArray(eventOutbox.tenantId, createdWorkspaceIds));
  }
  const createdHumanUsers =
    createdUserEmails.length > 0
      ? await db
          .select({ id: users.id })
          .from(users)
          .where(inArray(users.email, createdUserEmails))
      : [];
  const eventActorIds = [
    ...createdBotUserIds,
    ...createdHumanUsers.map((user) => user.id),
  ];
  if (eventActorIds.length > 0) {
    await db
      .delete(eventOutbox)
      .where(inArray(eventOutbox.actorId, eventActorIds));
  }
  // Clean up bots (cascade from user delete handles bot records)
  for (const id of createdBotUserIds) {
    await db.delete(users).where(eq(users.id, id));
  }
  for (const id of createdWorkspaceIds) {
    await db.delete(workspaces).where(eq(workspaces.id, id));
  }
  for (const email of createdUserEmails) {
    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (user) {
      await db.delete(users).where(eq(users.id, user.id));
    }
  }
});

async function req(
  method: string,
  path: string,
  body?: unknown,
  token?: string
) {
  const headers: Record<string, string> = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const response = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    })
  );

  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, body: json, headers: response.headers };
}

async function registerUser(name: string) {
  const email = uniqueEmail();
  createdUserEmails.push(email);

  const res = await req("POST", "/auth/register", {
    name,
    email,
    password: "password123",
  });

  return { token: res.body.accessToken as string, user: res.body.user };
}

async function createBot(
  ownerToken: string,
  name: string,
  webhookUrl?: string,
  extra?: Record<string, unknown>,
) {
  const res = await req(
    "POST",
    "/bots/create",
    { name, webhookUrl, ...extra },
    ownerToken
  );
  if (res.body.userId) {
    createdBotUserIds.push(res.body.userId);
  }
  return res;
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForResult<T>(
  getter: () => Promise<T | null | undefined>,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | null | undefined;
  while (Date.now() < deadline) {
    lastValue = await getter();
    if (lastValue) return lastValue;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(lastValue)}`);
}

async function invocationsForMessage(messageId: string) {
  return db
    .select({
      id: botInvocations.id,
      botId: botInvocations.botId,
      status: botInvocations.status,
      threadId: botInvocations.threadId,
      error: botInvocations.error,
      responseMessageId: botInvocations.responseMessageId,
      responseJson: botInvocations.responseJson,
    })
    .from(botInvocations)
    .where(eq(botInvocations.triggerMessageId, messageId))
    .orderBy(asc(botInvocations.createdAt));
}

async function markInvocationDispatchStale(invocationId: string) {
  const staleAt = new Date(Date.now() - 5 * 60 * 1000);
  await db
    .update(botInvocations)
    .set({ createdAt: staleAt, updatedAt: staleAt })
    .where(eq(botInvocations.id, invocationId));
}

async function botMessagesForConversation(conversationId: string, botUserId: string) {
  const rows = await db
    .select({
      id: messages.id,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.senderId, botUserId),
      ),
    )
    .orderBy(asc(messages.createdAt));
  return rows;
}

async function messageContentsForConversation(conversationId: string) {
  const rows = await db
    .select({ content: messages.content })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt));
  return rows.map((message) => message.content);
}

async function startBotWorkerForTest() {
  await startBotWorker({ concurrency: 1 });
}

function startWebhookServer(
  handler: (request: Request, body: string) => Response | Promise<Response> = () => new Response("ok"),
) {
  const requests: Array<{
    body: string;
    payload: any;
    headers: Record<string, string>;
  }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.text();
      requests.push({
        body,
        payload: JSON.parse(body),
        headers: Object.fromEntries(request.headers.entries()),
      });
      return handler(request, body);
    },
  });
  return {
    requests,
    url: `http://localhost:${server.port}/webhook`,
    stop: () => server.stop(),
  };
}

async function createWorkspaceWithGeneralChannel(token: string, name: string) {
  const wsRes = await req("POST", "/workspaces/create", { name }, token);
  expect(wsRes.status).toBe(200);
  createdWorkspaceIds.push(wsRes.body.id);

  const detailRes = await req("GET", `/workspaces/${wsRes.body.id}`, undefined, token);
  expect(detailRes.status).toBe(200);
  return {
    workspaceId: wsRes.body.id as string,
    channelId: detailRes.body.channels[0].id as string,
  };
}

async function addBotToWorkspace(botId: string, workspaceId: string, token: string) {
  const res = await req("POST", `/bots/${botId}/workspaces`, { workspaceId }, token);
  expect(res.status).toBe(200);
}

async function createHermesInteractionFixture(
  label: string,
  webhookUrl?: string,
  nonOwnerRequester = false,
) {
  const human = await registerUser(`${label}Owner`);
  const { workspaceId } = await createWorkspaceWithGeneralChannel(
    human.token,
    `${label} Workspace`,
  );
  const botRes = await createBot(human.token, `${label}Hermes`, undefined, {
    kind: "hermes",
    workspaceId,
  });
  expect(botRes.status).toBe(200);
  const dmRes = await req(
    "POST",
    "/conversations/dm",
    { workspaceId, otherUserId: botRes.body.userId },
    human.token,
  );
  expect(dmRes.status).toBe(200);
  const requester = nonOwnerRequester ? await registerUser(`${label}Requester`) : human;
  if (nonOwnerRequester) {
    await db.insert(workspaceMembers).values({ workspaceId, userId: requester.user.id, role: "member" });
    await db.insert(conversationParticipants).values({ conversationId: dmRes.body.id, userId: requester.user.id });
  }
  const sendRes = await req(
    "POST",
    `/messages/${dmRes.body.id}`,
    { content: `Run ${label}` },
    requester.token,
  );
  expect(sendRes.status).toBe(200);
  await waitForResult(async () => {
    const rows = await invocationsForMessage(sendRes.body.id);
    return rows.find((row) => row.status === "queued");
  }, `${label} queued Hermes invocation`);
  const claimRes = await req(
    "GET",
    "/hermes-platform/events?limit=1",
    undefined,
    botRes.body.apiKey,
  );
  expect(claimRes.status).toBe(200);
  expect(claimRes.body.events).toHaveLength(1);
  const invocationId = claimRes.body.events[0].invocationId as string;
  let webhookSecret = botRes.body.webhookSecret as string | undefined;
  if (webhookUrl) {
    const webhookRes = await req(
      "POST",
      "/bots/me/webhook",
      { url: webhookUrl },
      botRes.body.apiKey,
    );
    expect(webhookRes.status).toBe(200);
    webhookSecret = webhookRes.body.webhookSecret as string;
  }
  return {
    human,
    requester,
    workspaceId,
    botRes,
    conversationId: dmRes.body.id as string,
    triggerMessageId: sendRes.body.id as string,
    invocationId,
    webhookSecret,
  };
}

async function publishInteractionProgress(
  fixture: Awaited<ReturnType<typeof createHermesInteractionFixture>>,
  type: string,
  payload: Record<string, unknown>,
) {
  const progressRes = await req(
    "POST",
    `/hermes-platform/invocations/${fixture.invocationId}/progress`,
    { type, status: type.endsWith(".request") ? "waiting" : "completed", payload },
    fixture.botRes.body.apiKey,
  );
  expect(progressRes.status).toBe(200);
  return progressRes.body.event;
}

function interactionPath(invocationId: string, eventId: string) {
  return `/bot-runtime/invocations/${invocationId}/interactions/${eventId}`;
}

function vaultRequest(requester: string) {
  const key = crypto.generateKeyPairSync("rsa", { modulusLength: 3072 }).publicKey;
  return { version: 2, requestId: crypto.randomUUID(), sessionKey: "vault-session", profileId: "runtime-profile", backend: "bitwarden", requesterUserId: requester, nonce: crypto.randomBytes(32).toString("base64url"), expiresAt: Date.now() + 120_000, algorithm: "RSA-OAEP-3072-SHA256+A256GCM", publicKeySpkiB64: key.export({ format: "der", type: "spki" }).toString("base64") };
}

function secureRequest(requester: string, promptKind = "vault.code") {
  const { backend, ...base } = vaultRequest(requester);
  const fields = promptKind === "vault.save_login" ? ["identifier", "password"] : promptKind === "vault.code" ? ["code"] : promptKind === "skill.secret" ? ["value"] : ["password"];
  return { ...base, version: 3, promptKind, fields, target: promptKind === "onepassword.unlock" ? "1Password" : promptKind === "skill.secret" ? "TEST_SECRET" : "https://example.test" };
}

describe("Secure input v3", () => {
  test("rejects unsafe bodies, revoked access, expired and terminal invocations with no-store safe errors", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: false }));
    const fixture = await createHermesInteractionFixture("SecureFailures", webhook.url);
    const unrelated = await createHermesInteractionFixture("SecureUnrelated");
    try {
      const payload = secureRequest(fixture.human.user.id);
      const progressPath = `/hermes-platform/invocations/${fixture.invocationId}/progress`;
      expect((await req("POST", progressPath, { type: "secure.input.request", payload }, unrelated.botRes.body.apiKey)).status).toBe(403);
      for (const change of [{ password: "DO_NOT_REFLECT" }, { requesterUserId: "forged" }, { fields: ["password"] }, { expiresAt: Date.now() + 240000 }, { ownerUserId: fixture.human.user.id }]) {
        const result = await req("POST", progressPath, { type: "secure.input.request", payload: { ...payload, ...change } }, fixture.botRes.body.apiKey);
        expect([400, 403]).toContain(result.status);
        expect(JSON.stringify(result.body)).not.toContain("DO_NOT_REFLECT");
      }
      const event = await publishInteractionProgress(fixture, "secure.input.request", payload);
      const path = interactionPath(fixture.invocationId, event.id) + "/secure-input";
      for (const body of [{ version: 3, action: "cancel", password: "DO_NOT_REFLECT" }, { version: 2, action: "cancel" }, { version: 3, action: "submit", ciphertextB64: "DO_NOT_REFLECT" }, ["cancel"]]) {
        const result = await req("POST", path, body, fixture.human.token);
        expect(result.status).toBe(400);
        expect(result.headers.get("cache-control")).toBe("no-store");
        expect(JSON.stringify(result.body)).not.toContain("DO_NOT_REFLECT");
      }
      const unauthenticated = await req("POST", path, { version: 3, action: "cancel" });
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.headers.get("cache-control")).toBe("no-store");
      const malformed = await app.handle(new Request(`http://localhost${path}`, { method: "POST", headers: { authorization: `Bearer ${fixture.human.token}`, "content-type": "application/json" }, body: '{"DO_NOT_REFLECT"' }));
      expect(malformed.status).toBe(400);
      expect(malformed.headers.get("cache-control")).toBe("no-store");
      expect(await malformed.text()).not.toContain("DO_NOT_REFLECT");
      expect((await req("POST", path, { version: 3, action: "cancel" }, fixture.botRes.body.apiKey)).status).toBe(403);
      await db.delete(conversationParticipants).where(and(eq(conversationParticipants.conversationId, fixture.conversationId), eq(conversationParticipants.userId, fixture.human.user.id)));
      expect((await req("POST", path, { version: 3, action: "cancel" }, fixture.human.token)).status).toBe(403);
      await db.insert(conversationParticipants).values({ conversationId: fixture.conversationId, userId: fixture.human.user.id });
      await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, fixture.workspaceId), eq(workspaceMembers.userId, fixture.human.user.id)));
      expect((await req("POST", path, { version: 3, action: "cancel" }, fixture.human.token)).status).toBe(403);
      await db.insert(workspaceMembers).values({ workspaceId: fixture.workspaceId, userId: fixture.human.user.id, role: "owner" });
      await db.delete(conversationParticipants).where(and(eq(conversationParticipants.conversationId, fixture.conversationId), eq(conversationParticipants.userId, fixture.botRes.body.userId)));
      expect((await req("POST", path, { version: 3, action: "cancel" }, fixture.human.token)).status).toBe(403);
      await db.insert(conversationParticipants).values({ conversationId: fixture.conversationId, userId: fixture.botRes.body.userId });
      const events = await getBotProgressStore().listForConversation(fixture.conversationId);
      events.find(e => e.id === event.id)!.payload!.expiresAt = Date.now() - 1;
      expect((await req("POST", path, { version: 3, action: "cancel" }, fixture.human.token)).status).toBe(409);
      events.find(e => e.id === event.id)!.payload!.expiresAt = payload.expiresAt;
      await db.update(botInvocations).set({ status: "cancelled" }).where(eq(botInvocations.id, fixture.invocationId));
      expect((await req("POST", path, { version: 3, action: "cancel" }, fixture.human.token)).status).toBe(409);
      expect(webhook.requests).toHaveLength(0);
    } finally { webhook.stop(); }
  });
  test("retains immutable Redis requests across inactivity/overflow and privately fans out resolutions", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: false }));
    const fixture = await createHermesInteractionFixture("SecureRedis", webhook.url, true);
    let now = Date.now();
    const store = createRedisBotProgressStoreForTests({ redisUrl: process.env.REDIS_URL!, redisKeyPrefix: `secure-retry-${crypto.randomUUID()}`, maxEvents: 2, now: () => now });
    await setBotProgressStoreForTests(store);
    const redisKeyPrefix = `secure-privacy-${crypto.randomUUID()}`;
    await setRealtimeBusForTests(new RedisRealtimeBus({ redisKeyPrefix }));
    const bus = new RedisRealtimeBus({ redisKeyPrefix });
    const received: RealtimeEvent[] = [];
    const unsubscribe = await bus.subscribe(e => { received.push(e); });
    try {
      const payload = secureRequest(fixture.requester.user.id);
      const first = await publishInteractionProgress(fixture, "secure.input.request", payload);
      expect(await publishInteractionProgress(fixture, "secure.input.request", { ...payload })).toEqual(first);
      for (const change of [{ profileId: "changed" }, { target: "changed" }, { fields: ["password"], promptKind: "sudo.password" }, { nonce: crypto.randomBytes(32).toString("base64url") }, { expiresAt: payload.expiresAt - 1 }]) {
        const altered = await req("POST", `/hermes-platform/invocations/${fixture.invocationId}/progress`, { type: "secure.input.request", payload: { ...payload, ...change } }, fixture.botRes.body.apiKey);
        expect([403, 409]).toContain(altered.status);
      }
      for (let i = 0; i < 4; i++) await publishInteractionProgress(fixture, "tool.completed", { number: i });
      now += 31000;
      expect(await store.listForConversation(fixture.conversationId)).toContainEqual(first);
      const resolved = await publishInteractionProgress(fixture, "secure.input.resolved", { version: 3, requestId: payload.requestId, sessionKey: payload.sessionKey, outcome: "cancelled" });
      for (const event of [first, resolved]) {
        const delivered = await waitForResult(async () => received.find(e => e.type === "ws.event" && e.event.type === "bot_invocation_progress" && e.event.event.id === event.id), "private secure progress");
        expect(delivered.type === "ws.event" && delivered.targetUserIds).toEqual([fixture.requester.user.id]);
      }
      const retry = await publishInteractionProgress(fixture, "secure.input.request", payload);
      expect(retry).toEqual(first);
      const result = await req("POST", interactionPath(fixture.invocationId, first.id) + "/secure-input", { version: 3, action: "cancel" }, fixture.requester.token);
      expect([404, 409]).toContain(result.status);
      now = payload.expiresAt + 1;
      expect(await store.findRequest?.(fixture.invocationId, "secure.input.request", payload.requestId)).toEqual(first);
      const racingPayload = secureRequest(fixture.requester.user.id);
      const race = await Promise.all([racingPayload, { ...racingPayload, profileId: "other-profile" }].map(payload => req("POST", `/hermes-platform/invocations/${fixture.invocationId}/progress`, { type: "secure.input.request", payload }, fixture.botRes.body.apiKey)));
      expect(race.map(result => result.status).sort()).toEqual([200, 409]);
      expect(await store.findRequest?.(fixture.invocationId, "secure.input.request", racingPayload.requestId)).toEqual(race.find(result => result.status === 200)!.body.event);
      expect(webhook.requests).toHaveLength(0);
    } finally { unsubscribe(); await bus.close(); webhook.stop(); await store.clear({ invocationId: fixture.invocationId, conversationId: fixture.conversationId }); await setBotProgressStoreForTests(createLocalBotProgressStoreForTests()); }
  });
  test("signs only canonical context and never follows redirects or reflects upstream diagnostics", async () => {
    let mode = "ok";
    const webhook = startWebhookServer(() => mode === "ok" ? Response.json({ ok: true, duplicate: true, extra: "DO_NOT_REFLECT" }) : mode === "redirect" ? new Response(null, { status: 307, headers: { location: "http://127.0.0.1:1/no-secret" } }) : new Response("DO_NOT_REFLECT", { status: 500 }));
    const fixture = await createHermesInteractionFixture("SecureRelay", webhook.url);
    try {
      const event = await publishInteractionProgress(fixture, "secure.input.request", secureRequest(fixture.human.user.id));
      const path = interactionPath(fixture.invocationId, event.id) + "/secure-input";
      const result = await req("POST", path, { version: 3, action: "cancel" }, fixture.human.token);
      expect(result.body).toEqual({ ok: true, duplicate: true });
      const delivery = webhook.requests[0];
      expect(delivery.headers["x-webhook-signature"]).toBe(crypto.createHmac("sha256", fixture.webhookSecret!).update(`${delivery.headers["x-webhook-timestamp"]}.${delivery.body}`).digest("hex"));
      expect(delivery.headers["cache-control"]).toBe("no-store");
      for (const next of ["redirect", "error"]) {
        mode = next;
        const failed = await req("POST", path, { version: 3, action: "cancel" }, fixture.human.token);
        expect(failed.status).toBe(502);
        expect(failed.headers.get("cache-control")).toBe("no-store");
        expect(failed.body).toEqual({ error: "Could not deliver the secure input response" });
      }
    } finally { webhook.stop(); }
  });
  test("admits every kind for the owner, rechecks canonical ownership for host-level kinds only and advertises v3", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: false }));
    const fixture = await createHermesInteractionFixture("SecureOwner", webhook.url);
    const other = await registerUser("ReplacementOwner");
    try {
      const health = await req("GET", "/hermes-platform/health", undefined, fixture.botRes.body.apiKey);
      expect(health.body.capabilities).toEqual({ botRequests: 1, secureInput: 3 });
      for (const kind of ["onepassword.unlock", "vault.save_login", "sudo.password", "skill.secret", "vault.code"]) {
        const payload = secureRequest(fixture.human.user.id, kind);
        const event = await publishInteractionProgress(fixture, "secure.input.request", payload);
        const path = interactionPath(fixture.invocationId, event.id) + "/secure-input";
        const response = { version: 3, action: "submit", wrappedKeyB64: Buffer.alloc(384, 9).toString("base64"), ivB64: Buffer.alloc(12, 8).toString("base64"), ciphertextB64: Buffer.alloc(17, 7).toString("base64") };
        expect((await req("POST", path, response, fixture.human.token)).status).toBe(200);
        await db.update(bots).set({ ownerId: other.user.id }).where(eq(bots.id, fixture.botRes.body.id));
        const snapshot = await req("GET", `/bot-runtime/conversations/${fixture.conversationId}`, undefined, fixture.human.token);
        const ownerOnly = kind === "sudo.password" || kind === "skill.secret";
        expect(snapshot.body.events.some((e: any) => e.id === event.id)).toBe(!ownerOnly);
        if (ownerOnly) {
          expect((await req("POST", `/hermes-platform/invocations/${fixture.invocationId}/progress`, { type: "secure.input.request", payload: { ...payload, requestId: crypto.randomUUID() } }, fixture.botRes.body.apiKey)).status).toBe(403);
        }
        for (const body of [response, { version: 3, action: "cancel" }]) {
          const result = await req("POST", path, body, fixture.human.token);
          expect(result.status).toBe(ownerOnly ? 403 : 200);
          expect(result.headers.get("cache-control")).toBe("no-store");
        }
        await db.update(bots).set({ ownerId: fixture.human.user.id }).where(eq(bots.id, fixture.botRes.body.id));
        await publishInteractionProgress(fixture, "secure.input.resolved", { version: 3, requestId: payload.requestId, sessionKey: payload.sessionKey, outcome: "submitted" });
        expect((await req("POST", path, response, fixture.human.token)).status).toBe(409);
      }
    } finally { webhook.stop(); }
  });
  test("accepts a full lifetime stamped by a Hermes clock running ahead, on publish and on submit", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: false }));
    const fixture = await createHermesInteractionFixture("SecureSkew", webhook.url);
    try {
      // Hermes stamps expiresAt from its own clock; a host 5 s ahead must not lose the prompt.
      const ahead = { ...secureRequest(fixture.human.user.id, "vault.save_login"), expiresAt: Date.now() + 125_000 };
      const event = await publishInteractionProgress(fixture, "secure.input.request", ahead);
      const path = interactionPath(fixture.invocationId, event.id) + "/secure-input";
      const result = await req("POST", path, { version: 3, action: "cancel" }, fixture.human.token);
      expect(result.status).toBe(200);
      expect(webhook.requests).toHaveLength(1);
      const overlong = { ...secureRequest(fixture.human.user.id, "vault.save_login"), expiresAt: Date.now() + 240_000 };
      const rejected = await req("POST", `/hermes-platform/invocations/${fixture.invocationId}/progress`, { type: "secure.input.request", payload: overlong }, fixture.botRes.body.apiKey);
      expect(rejected.status).toBe(400);
    } finally { webhook.stop(); }
  });
  test("host-level kinds reject shared requesters, vault kinds admit them, and code relays privately without durable writes", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: false, diagnostic: "DO_NOT_REFLECT" }));
    const fixture = await createHermesInteractionFixture("SecureRequester", webhook.url, true);
    try {
      const progressPath = `/hermes-platform/invocations/${fixture.invocationId}/progress`;
      for (const kind of ["sudo.password", "skill.secret"]) {
        const denied = await req("POST", progressPath, { type: "secure.input.request", payload: secureRequest(fixture.requester.user.id, kind) }, fixture.botRes.body.apiKey);
        expect(denied.status).toBe(403);
      }
      // Anyone the agent admitted may use its password managers; bot ownership does not narrow that.
      for (const kind of ["onepassword.unlock", "vault.save_login"]) {
        const admitted = await req("POST", progressPath, { type: "secure.input.request", payload: secureRequest(fixture.requester.user.id, kind) }, fixture.botRes.body.apiKey);
        expect(admitted.status).toBe(200);
      }
      const payload = secureRequest(fixture.requester.user.id);
      const event = await publishInteractionProgress(fixture, "secure.input.request", payload);
      expect(event.label).toBe("Enter verification code");
      const path = interactionPath(fixture.invocationId, event.id) + "/secure-input";
      const response = { version: 3, action: "submit", wrappedKeyB64: Buffer.alloc(384, 9).toString("base64"), ivB64: Buffer.alloc(12, 8).toString("base64"), ciphertextB64: Buffer.alloc(17, 7).toString("base64") };
      const before = await db.query.botInvocations.findFirst({ where: eq(botInvocations.id, fixture.invocationId) });
      const denied = await req("POST", path, response, fixture.human.token);
      expect(denied.status).toBe(403);
      expect(denied.headers.get("cache-control")).toBe("no-store");
      const result = await req("POST", path, response, fixture.requester.token);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true, duplicate: false });
      expect(result.headers.get("cache-control")).toBe("no-store");
      const { publicKeySpkiB64, ...context } = payload;
      expect(webhook.requests[0].payload).toEqual({ type: "thechat.hermes_platform.secure_input", interaction: { id: event.id, requestType: "secure.input.request", invocationId: fixture.invocationId, conversationId: fixture.conversationId, threadId: null, actorUserId: fixture.requester.user.id, ...context, ...response } });
      expect(await db.query.botInvocations.findFirst({ where: eq(botInvocations.id, fixture.invocationId) })).toEqual(before);
      expect(JSON.stringify(await getBotProgressStore().listForConversation(fixture.conversationId))).not.toContain(response.ciphertextB64);
      const ownerSnapshot = await req("GET", `/bot-runtime/conversations/${fixture.conversationId}`, undefined, fixture.human.token);
      expect(ownerSnapshot.body.events).toEqual([]);
      const requesterSnapshot = await req("GET", `/bot-runtime/conversations/${fixture.conversationId}`, undefined, fixture.requester.token);
      expect(requesterSnapshot.body.events).toContainEqual(event);
    } finally { webhook.stop(); }
  });
});

describe("Native vault unlock", () => {
  test("preserves bot credential, original requester, event and current conversation admission gates", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: false }));
    const fixture = await createHermesInteractionFixture("VaultAdmission", webhook.url, true);
    const unrelated = await createHermesInteractionFixture("VaultUnrelated");
    try {
      const payload = vaultRequest(fixture.requester.user.id);
      const progressPath = `/hermes-platform/invocations/${fixture.invocationId}/progress`;
      expect((await req("POST", progressPath, { type: "vault.unlock.request", payload }, unrelated.botRes.body.apiKey)).status).toBe(403);
      expect((await req("POST", progressPath, { type: "vault.unlock.request", payload: { ...payload, requesterUserId: fixture.human.user.id } }, fixture.botRes.body.apiKey)).status).toBe(403);
      const event = await publishInteractionProgress(fixture, "vault.unlock.request", payload);
      const response = { version: 2, action: "cancel" };
      const path = interactionPath(fixture.invocationId, event.id) + "/vault-unlock";
      expect((await req("POST", path, { ...response, version: 1 }, fixture.requester.token)).status).toBe(400);
      expect((await req("POST", path, response, fixture.botRes.body.apiKey)).status).toBe(403);
      expect((await req("POST", interactionPath(fixture.invocationId, crypto.randomUUID()) + "/vault-unlock", response, fixture.requester.token)).status).toBe(404);
      const unauthorized = await req("POST", path, response);
      expect(unauthorized.status).toBe(401);
      expect(unauthorized.headers.get("cache-control")).toBe("no-store");
      // Bitwarden must not depend on stale/current bot owner metadata.
      await db.update(bots).set({ ownerId: unrelated.human.user.id }).where(eq(bots.id, fixture.botRes.body.id));
      expect((await req("POST", path, response, fixture.requester.token)).status).toBe(200);
      await db.delete(conversationParticipants).where(and(eq(conversationParticipants.conversationId, fixture.conversationId), eq(conversationParticipants.userId, fixture.requester.user.id)));
      expect((await req("POST", path, response, fixture.requester.token)).status).toBe(403);
      expect((await req("POST", progressPath, { type: "vault.unlock.request", payload: { ...payload, requestId: crypto.randomUUID() } }, fixture.botRes.body.apiKey)).status).toBe(403);
      await db.insert(conversationParticipants).values({ conversationId: fixture.conversationId, userId: fixture.requester.user.id });
      await db.delete(conversationParticipants).where(and(eq(conversationParticipants.conversationId, fixture.conversationId), eq(conversationParticipants.userId, fixture.botRes.body.userId)));
      expect((await req("POST", path, response, fixture.requester.token)).status).toBe(403);
      expect((await req("POST", progressPath, { type: "vault.unlock.request", payload }, fixture.botRes.body.apiKey)).status).toBe(403);
      expect(webhook.requests).toHaveLength(1);
    } finally { webhook.stop(); }
  });
  test("rejects a concurrent changed request without replacing the atomic first context", async () => {
    const fixture = await createHermesInteractionFixture("VaultConcurrentRetry", undefined, true);
    const store = createLocalBotProgressStoreForTests();
    let reads = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    await setBotProgressStoreForTests({
      append: input => store.append(input),
      touch: input => store.touch(input),
      clear: input => store.clear(input),
      findRequest: (...args) => store.findRequest!(...args),
      listForConversation: async (...args) => {
        const events = await store.listForConversation(...args);
        reads += 1;
        if (reads <= 2) { if (reads === 2) release(); await barrier; }
        return events;
      },
    });
    try {
      const payload = vaultRequest(fixture.requester.user.id);
      const results = await Promise.all([payload, { ...payload, profileId: "concurrent-change" }].map(p => req("POST", `/hermes-platform/invocations/${fixture.invocationId}/progress`, { type: "vault.unlock.request", payload: p }, fixture.botRes.body.apiKey)));
      expect(results.map(result => result.status).sort()).toEqual([200, 409]);
      const winner = results.find(result => result.status === 200)!;
      expect(await store.listForConversation(fixture.conversationId)).toEqual([winner.body.event]);
    } finally { release(); await setBotProgressStoreForTests(createLocalBotProgressStoreForTests()); }
  });
  test("keeps the first v2 context on exact Redis retries and rejects modified replays", async () => {
    const fixture = await createHermesInteractionFixture("VaultRedisRetry", undefined, true);
    await setBotProgressStoreForTests(createRedisBotProgressStoreForTests({ redisUrl: process.env.REDIS_URL!, redisKeyPrefix: `vault-retry-${crypto.randomUUID()}` }));
    try {
      const payload = vaultRequest(fixture.requester.user.id);
      const first = await publishInteractionProgress(fixture, "vault.unlock.request", payload);
      const retry = await publishInteractionProgress(fixture, "vault.unlock.request", { ...payload });
      expect(retry).toEqual(first);
      for (const change of [
        { profileId: "changed-profile" }, { sessionKey: "changed-session" },
        { nonce: crypto.randomBytes(32).toString("base64url") }, { expiresAt: payload.expiresAt - 1 },
        { publicKeySpkiB64: vaultRequest(fixture.requester.user.id).publicKeySpkiB64 },
      ]) {
        const result = await req("POST", `/hermes-platform/invocations/${fixture.invocationId}/progress`, { type: "vault.unlock.request", payload: { ...payload, ...change } }, fixture.botRes.body.apiKey);
        expect(result.status).toBe(409);
      }
      expect(await getBotProgressStore().listForConversation(fixture.conversationId)).toEqual([first]);
    } finally { await setBotProgressStoreForTests(createLocalBotProgressStoreForTests()); }
  });
  test("routes nonowner request and resolution only to requester via snapshots and websocket fanout", async () => {
    const fixture = await createHermesInteractionFixture("VaultRequesterPrivacy", undefined, true);
    const other = await registerUser("VaultPrivacyParticipant");
    await db.insert(workspaceMembers).values({ workspaceId: fixture.workspaceId, userId: other.user.id, role: "member" });
    await db.insert(conversationParticipants).values({ conversationId: fixture.conversationId, userId: other.user.id });
    const redisKeyPrefix = `vault-requester-privacy-${crypto.randomUUID()}`;
    const serviceBus = new RedisRealtimeBus({ redisKeyPrefix });
    const observerBus = new RedisRealtimeBus({ redisKeyPrefix });
    const received: RealtimeEvent[] = [];
    await setRealtimeBusForTests(serviceBus);
    const unsubscribe = await observerBus.subscribe(e => { received.push(e); });
    try {
      const payload = vaultRequest(fixture.requester.user.id);
      const event = await publishInteractionProgress(fixture, "vault.unlock.request", payload);
      const resolved = await publishInteractionProgress(fixture, "vault.unlock.resolved", {
        version: 2, requestId: payload.requestId, sessionKey: payload.sessionKey, outcome: "cancelled",
      });
      for (const expected of [event, resolved]) {
        const publication = await waitForResult(async () => received.find(e => e.type === "ws.event" && e.event.type === "bot_invocation_progress" && e.event.event.id === expected.id), "requester-private vault event");
        expect(publication.type === "ws.event" && publication.targetUserIds).toEqual([fixture.requester.user.id]);
      }
      for (const actor of [fixture.requester, fixture.human, other]) {
        const snapshot = await req("GET", `/bot-runtime/conversations/${fixture.conversationId}`, undefined, actor.token);
        expect(snapshot.status).toBe(200);
        for (const expected of [event, resolved]) {
          expect(snapshot.body.events.some((e: any) => e.id === expected.id)).toBe(actor === fixture.requester);
        }
      }
    } finally { await unsubscribe(); await observerBus.close(); await closeRealtimeBusForTests(); }
  });
  test("admits a nonowner human requester and signs only their canonical v2 relay", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: false }));
    const fixture = await createHermesInteractionFixture("VaultNonowner", webhook.url, true);
    try {
      expect(fixture.requester.user.id).not.toBe(fixture.human.user.id);
      const payload = vaultRequest(fixture.requester.user.id);
      const event = await publishInteractionProgress(fixture, "vault.unlock.request", payload);
      const path = interactionPath(fixture.invocationId, event.id) + "/vault-unlock";
      const response = { version: 2, action: "submit", wrappedKeyB64: Buffer.alloc(384, 9).toString("base64"), ivB64: Buffer.alloc(12, 8).toString("base64"), ciphertextB64: Buffer.alloc(17, 7).toString("base64") };
      expect((await req("POST", path, response, fixture.requester.token)).status).toBe(200);
      expect(webhook.requests).toHaveLength(1);
      const delivery = webhook.requests[0];
      expect(delivery.payload.interaction).toEqual({
        id: event.id, requestType: "vault.unlock.request", requestId: payload.requestId,
        invocationId: fixture.invocationId, conversationId: fixture.conversationId, threadId: null,
        sessionKey: payload.sessionKey, profileId: payload.profileId, backend: "bitwarden",
        requesterUserId: fixture.requester.user.id, nonce: payload.nonce, expiresAt: payload.expiresAt,
        algorithm: payload.algorithm, actorUserId: fixture.requester.user.id, ...response,
      });
      expect(delivery.headers["x-webhook-signature"]).toBe(crypto.createHmac("sha256", fixture.webhookSecret!).update(`${delivery.headers["x-webhook-timestamp"]}.${delivery.body}`).digest("hex"));
      for (const action of ["submit", "cancel"]) {
        expect((await req("POST", path, action === "submit" ? response : { version: 2, action }, fixture.human.token)).status).toBe(403);
      }
      expect(webhook.requests).toHaveLength(1);
    } finally { webhook.stop(); }
  });
  test("relays requester-only ciphertext with canonical signed context and no persistence", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: true, password: "DO_NOT_REFLECT" }));
    const fixture = await createHermesInteractionFixture("VaultOwner", webhook.url);
    try {
      const payload = vaultRequest(fixture.human.user.id);
      const event = await publishInteractionProgress(fixture, "vault.unlock.request", payload);
      const path = interactionPath(fixture.invocationId, event.id) + "/vault-unlock";
      const health = await req("GET", "/hermes-platform/health", undefined, fixture.botRes.body.apiKey);
      expect(health.body.ownerUserId).toBe(fixture.human.user.id);
      const before = await db.query.botInvocations.findFirst({where:eq(botInvocations.id,fixture.invocationId)});
      const response = { version:2, action:"submit", wrappedKeyB64:Buffer.alloc(384,9).toString("base64"), ivB64:Buffer.alloc(12,8).toString("base64"), ciphertextB64:Buffer.alloc(17,7).toString("base64") };
      const result = await req("POST", path, response, fixture.human.token);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ok:true,duplicate:true});
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(webhook.requests).toHaveLength(1);
      const delivery = webhook.requests[0];
      expect(delivery.payload).toEqual({type:"thechat.hermes_platform.vault_unlock",interaction:{ id:event.id,requestType:"vault.unlock.request",requestId:payload.requestId,invocationId:fixture.invocationId,conversationId:fixture.conversationId,threadId:null,sessionKey:payload.sessionKey,profileId:payload.profileId,backend:"bitwarden",requesterUserId:fixture.human.user.id,nonce:payload.nonce,expiresAt:payload.expiresAt,algorithm:payload.algorithm,actorUserId:fixture.human.user.id,...response}});
      expect(delivery.headers["x-webhook-signature"]).toBe(crypto.createHmac("sha256",fixture.webhookSecret!).update(`${delivery.headers["x-webhook-timestamp"]}.${delivery.body}`).digest("hex"));
      expect(await db.query.botInvocations.findFirst({where:eq(botInvocations.id,fixture.invocationId)})).toEqual(before);
      expect(JSON.stringify(await getBotProgressStore().listForConversation(fixture.conversationId))).not.toContain(response.ciphertextB64);
      expect((await req("POST",path,{version:2,action:"cancel"},fixture.botRes.body.apiKey)).status).toBe(403);
      const other = await registerUser("VaultOther");
      await db.insert(conversationParticipants).values({conversationId:fixture.conversationId,userId:other.user.id});
      expect((await req("POST",path,{version:2,action:"cancel"},other.token)).status).toBe(403);
      const ownerSnapshot = await req("GET",`/bot-runtime/conversations/${fixture.conversationId}`,undefined,fixture.human.token);
      const otherSnapshot = await req("GET",`/bot-runtime/conversations/${fixture.conversationId}`,undefined,other.token);
      expect(ownerSnapshot.body.events.some((e: any) => e.id === event.id)).toBe(true);
      expect(otherSnapshot.body.events.some((e: any) => e.id === event.id)).toBe(false);
      expect((await req("POST",path,{...response,ownerUserId:other.user.id},fixture.human.token)).status).toBe(400);
      expect((await req("POST",path,{version:2,action:"cancel"},fixture.human.token)).status).toBe(200);
      await publishInteractionProgress(fixture,"vault.unlock.resolved",{version:2,requestId:payload.requestId,sessionKey:payload.sessionKey,outcome:"cancelled"});
      expect((await req("POST",path,{version:2,action:"cancel"},fixture.human.token)).status).toBe(409);
    } finally { webhook.stop(); }
  });
  test("publishes vault progress only to the requester with shared-access disclosure and safe no-store failures", async () => {
    const fixture = await createHermesInteractionFixture("VaultPrivacy");
    const redisKeyPrefix = `vault-privacy-${crypto.randomUUID()}`;
    const serviceBus = new RedisRealtimeBus({redisKeyPrefix});
    const observerBus = new RedisRealtimeBus({redisKeyPrefix});
    const received: RealtimeEvent[] = [];
    await setRealtimeBusForTests(serviceBus);
    const unsubscribe = await observerBus.subscribe(e=>{received.push(e);});
    try {
      const payload = vaultRequest(fixture.human.user.id);
      const event = await publishInteractionProgress(fixture,"vault.unlock.request",payload);
      const published = await waitForResult(async ()=>received.find(e=>e.type === "ws.event" && e.event.type === "bot_invocation_progress" && e.event.event.id === event.id),"owner vault websocket event");
      expect(published.type === "ws.event" && published.targetUserIds).toEqual([fixture.human.user.id]);
      expect(event.label).toBe("Unlock Bitwarden");
      expect(event.preview).toBe("Unlocking gives all users of this agent/profile access to Bitwarden.");
      const path = interactionPath(fixture.invocationId,event.id)+"/vault-unlock";
      const bad = await req("POST",path,{version:2,action:"cancel",password:"DO_NOT_REFLECT"},fixture.human.token);
      expect(bad.status).toBe(400);
      expect(bad.headers.get("cache-control")).toBe("no-store");
      expect(JSON.stringify(bad.body)).not.toContain("DO_NOT_REFLECT");
      const malformed = await app.handle(new Request(`http://localhost${path}`,{method:"POST",headers:{authorization:`Bearer ${fixture.human.token}`,"content-type":"application/json"},body:'{"password":"DO_NOT_REFLECT"'}));
      expect(malformed.status).toBe(400);
      expect(malformed.headers.get("cache-control")).toBe("no-store");
      expect(await malformed.text()).not.toContain("DO_NOT_REFLECT");
    } finally { await unsubscribe();await observerBus.close();await closeRealtimeBusForTests(); }
  });
  test("accepts metadata expiry resolution after the inactive request leaves snapshots", async () => {
    const fixture = await createHermesInteractionFixture("VaultExpiry");
    let now = Date.now();
    await setBotProgressStoreForTests(createLocalBotProgressStoreForTests({now:()=>now}));
    const payload = vaultRequest(fixture.human.user.id);
    await publishInteractionProgress(fixture,"vault.unlock.request",payload);
    now = payload.expiresAt + 1;
    expect(await getBotProgressStore().listForConversation(fixture.conversationId)).toEqual([]);
    const changed = await req("POST",`/hermes-platform/invocations/${fixture.invocationId}/progress`,{type:"vault.unlock.request",payload:{...payload,profileId:"changed-profile"}},fixture.botRes.body.apiKey);
    expect(changed.status).toBe(409);
    const result = await req("POST",`/hermes-platform/invocations/${fixture.invocationId}/progress`,{type:"vault.unlock.resolved",payload:{version:2,requestId:payload.requestId,sessionKey:payload.sessionKey,outcome:"expired"}},fixture.botRes.body.apiKey);
    expect(result.status).toBe(200);
    expect(result.body.event.payload.outcome).toBe("expired");
    await setBotProgressStoreForTests(createLocalBotProgressStoreForTests());
  });
  test("accepts a full unlock lifetime stamped by a Hermes clock running ahead", async () => {
    const webhook = startWebhookServer(() => Response.json({ ok: true, duplicate: false }));
    const fixture = await createHermesInteractionFixture("VaultSkew", webhook.url);
    try {
      const ahead = { ...vaultRequest(fixture.human.user.id), expiresAt: Date.now() + 125_000 };
      const event = await publishInteractionProgress(fixture, "vault.unlock.request", ahead);
      const path = interactionPath(fixture.invocationId, event.id) + "/vault-unlock";
      expect((await req("POST", path, { version: 2, action: "cancel" }, fixture.human.token)).status).toBe(200);
      expect(webhook.requests).toHaveLength(1);
    } finally { webhook.stop(); }
  });
  test("rejects malformed and forged requester prompts, expired requests and terminal runs", async () => {
    const fixture = await createHermesInteractionFixture("VaultInvalid");
    const payload = vaultRequest(fixture.human.user.id);
    for (const bad of [{...payload,version:1},{...payload,password:"secret"},{...payload,ownerUserId:"other"},{...payload,requesterUserId:"other"},{...payload,publicKeySpkiB64:"AAAA"},{...payload,expiresAt:Date.now()+240000},{...payload,backend:"onepassword"}]) {
      const result = await req("POST",`/hermes-platform/invocations/${fixture.invocationId}/progress`,{type:"vault.unlock.request",payload:bad},fixture.botRes.body.apiKey);
      expect([400,403]).toContain(result.status);
      expect(JSON.stringify(result.body)).not.toContain("secret");
    }
    const event = await publishInteractionProgress(fixture,"vault.unlock.request",payload);
    const path = interactionPath(fixture.invocationId,event.id)+"/vault-unlock";
    const events = await getBotProgressStore().listForConversation(fixture.conversationId);
    events.find(e=>e.id===event.id)!.payload!.expiresAt = Date.now()-1;
    expect((await req("POST",path,{version:2,action:"cancel"},fixture.human.token)).status).toBe(409);
    events.find(e=>e.id===event.id)!.payload!.expiresAt = payload.expiresAt;
    await req("POST",`/hermes-platform/invocations/${fixture.invocationId}/completed`,{},fixture.botRes.body.apiKey);
    expect((await req("POST",path,{version:2,action:"cancel"},fixture.human.token)).status).toBe(409);
  });
});

describe("Bots: Create", () => {
  test("human creates bot, verify name + apiKey + webhookSecret returned", async () => {
    const human = await registerUser("BotOwner");

    const res = await createBot(human.token, "MyBot");

    expect(res.status).toBe(200);
    expect(res.body.name).toBe("MyBot");
    expect(res.body.apiKey).toBeDefined();
    expect(res.body.apiKey).toMatch(/^bot_[0-9a-f]{64}$/);
    expect(res.body.webhookSecret).toBeDefined();
    expect(res.body.webhookSecret).toStartWith("whsec_");
    expect(res.body.id).toBeDefined();
    expect(res.body.userId).toBeDefined();
    expect(res.body.attachmentAccess).toBe(true);

    const [storedKey] = await db
      .select({
        configId: apikey.configId,
        key: apikey.key,
        prefix: apikey.prefix,
        referenceId: apikey.referenceId,
      })
      .from(apikey)
      .where(eq(apikey.referenceId, res.body.userId));
    expect(storedKey).toMatchObject({
      configId: BOT_API_KEY_CONFIG_ID,
      prefix: BOT_API_KEY_PREFIX,
      referenceId: res.body.userId,
    });
    expect(storedKey.key).not.toBe(res.body.apiKey);
    expect(storedKey.key).not.toContain(res.body.apiKey);
  });

  test("only humans can create bots — bot tries to create bot → 403", async () => {
    const human = await registerUser("Human");

    const botRes = await createBot(human.token, "FirstBot");
    const botApiKey = botRes.body.apiKey;

    // Now use bot's API key to try creating another bot
    const res = await createBot(botApiKey, "SecondBot");

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Bots cannot create other bots");
  });

  test("rejects unauthenticated request", async () => {
    const res = await req("POST", "/bots/create", { name: "NoAuth" });
    expect(res.status).toBe(401);
  });

  test("Hermes creation in a workspace skips existing private channels", async () => {
    const owner = await registerUser("PrivateHermesOwner");
    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: `Private Hermes ${crypto.randomUUID()}` },
      owner.token,
    );
    expect(wsRes.status).toBe(200);
    createdWorkspaceIds.push(wsRes.body.id);
    const privateChannel = await req(
      "POST",
      "/conversations/channel",
      {
        workspaceId: wsRes.body.id,
        name: "Private Hermes Room",
        isPrivate: true,
        memberIds: [],
      },
      owner.token,
    );
    expect(privateChannel.status).toBe(200);

    const botRes = await createBot(
      owner.token,
      `PrivateHermes-${crypto.randomUUID()}`,
      undefined,
      { kind: "hermes", workspaceId: wsRes.body.id },
    );
    expect(botRes.status).toBe(200);

    const privateParticipation = await db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(
        and(
          eq(
            conversationParticipants.conversationId,
            privateChannel.body.id,
          ),
          eq(conversationParticipants.userId, botRes.body.userId),
        ),
      );
    expect(privateParticipation).toHaveLength(0);

    const [generalChannel] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.workspaceId, wsRes.body.id),
          eq(conversations.name, "general"),
        ),
      )
      .limit(1);
    const publicParticipation = await db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(
        and(
          eq(conversationParticipants.conversationId, generalChannel.id),
          eq(conversationParticipants.userId, botRes.body.userId),
        ),
      );
    expect(publicParticipation).toHaveLength(1);
  });

  test("Hermes creation leaves no orphan identity when workspace authorization changes", async () => {
    const workspaceOwner = await registerUser("AtomicWorkspaceOwner");
    const botOwner = await registerUser("AtomicBotOwner");
    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Atomic Hermes Workspace" },
      workspaceOwner.token,
    );
    expect(wsRes.status).toBe(200);
    createdWorkspaceIds.push(wsRes.body.id);
    await db.insert(workspaceMembers).values({
      workspaceId: wsRes.body.id,
      userId: botOwner.user.id,
      role: "admin",
    });

    let signalLocked!: () => void;
    let releaseDemotion!: () => void;
    const demotionLocked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const demotionReleased = new Promise<void>((resolve) => {
      releaseDemotion = resolve;
    });
    const demotion = updateMemberRole(
      wsRes.body.id,
      workspaceOwner.user.id,
      botOwner.user.id,
      "member",
      {
        afterWorkspaceLocked: async () => {
          signalLocked();
          await demotionReleased;
        },
      },
    );
    await demotionLocked;

    const botName = `AtomicHermes-${crypto.randomUUID()}`;
    const creation = createHermesBotInWorkspace(
      botName,
      null,
      botOwner.user.id,
      wsRes.body.id,
    );
    releaseDemotion();
    await demotion;
    await expect(creation).rejects.toMatchObject({ status: 403 });

    const ownedBots = await db
      .select({ id: bots.id })
      .from(bots)
      .where(eq(bots.ownerId, botOwner.user.id));
    expect(ownedBots).toEqual([]);
    const orphanUsers = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.name, botName));
    expect(orphanUsers).toEqual([]);
  });
});

describe("Bots: Authentication", () => {
  test("bot authenticates with apiKey as Bearer token", async () => {
    const human = await registerUser("AuthOwner");
    const botRes = await createBot(human.token, "AuthBot");

    // Use bot's API key to access an auth-required endpoint
    const meRes = await req("GET", "/auth/me", undefined, botRes.body.apiKey);

    expect(meRes.status).toBe(200);
    expect(meRes.body.user.id).toBe(botRes.body.userId);
    expect(meRes.body.user.name).toBe("AuthBot");
  });
});

describe("Bots: Workspace management", () => {
  test("add bot to workspace — bot appears in members + channel participants", async () => {
    const human = await registerUser("WSOwner");

    // Create workspace
    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Bot Workspace" },
      human.token
    );
    createdWorkspaceIds.push(wsRes.body.id);

    // Create bot
    const botRes = await createBot(human.token, "WSBot");

    // Add bot to workspace
    const addRes = await req(
      "POST",
      `/bots/${botRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      human.token
    );
    expect(addRes.status).toBe(200);
    expect(addRes.body.success).toBe(true);

    // Verify bot is in workspace members
    const detailRes = await req(
      "GET",
      `/workspaces/${wsRes.body.id}`,
      undefined,
      human.token
    );
    const botMember = detailRes.body.members.find(
      (m: any) => m.userId === botRes.body.userId
    );
    expect(botMember).toBeDefined();
  });

  test("non-member user cannot add bot to workspace → 403", async () => {
    const owner = await registerUser("WSOwnr");
    const stranger = await registerUser("Stranger");

    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Private WS" },
      owner.token
    );
    createdWorkspaceIds.push(wsRes.body.id);

    const botRes = await createBot(owner.token, "PrivBot");

    // Stranger tries to add bot
    const addRes = await req(
      "POST",
      `/bots/${botRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      stranger.token
    );
    expect(addRes.status).toBe(403);
  });

  test("workspace admin cannot connect a bot owned by another user", async () => {
    const botOwner = await registerUser("ExternalBotOwner");
    const workspaceOwner = await registerUser("ExternalWorkspaceOwner");
    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Owned Workspace" },
      workspaceOwner.token,
    );
    createdWorkspaceIds.push(wsRes.body.id);
    const botRes = await createBot(botOwner.token, "ExternalBot");

    const addRes = await req(
      "POST",
      `/bots/${botRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      workspaceOwner.token,
    );

    expect(addRes.status).toBe(403);
    expect(addRes.body.error).toContain("bot owner");
  });

  test("bot owner must be a workspace admin to connect the bot", async () => {
    const botOwner = await registerUser("MemberBotOwner");
    const workspaceOwner = await registerUser("AdminWorkspaceOwner");
    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Admin Only Workspace" },
      workspaceOwner.token,
    );
    createdWorkspaceIds.push(wsRes.body.id);
    await db.insert(workspaceMembers).values({
      workspaceId: wsRes.body.id,
      userId: botOwner.user.id,
      role: "member",
    });
    const botRes = await createBot(botOwner.token, "MemberOwnedBot");

    const addRes = await req(
      "POST",
      `/bots/${botRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      botOwner.token,
    );

    expect(addRes.status).toBe(403);
    expect(addRes.body.error).toContain("workspace admins");
  });

  test("remove bot from workspace — removed from members + channels", async () => {
    const human = await registerUser("RemOwner");

    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Remove Bot WS" },
      human.token
    );
    createdWorkspaceIds.push(wsRes.body.id);

    const botRes = await createBot(human.token, "RemBot");

    // Add bot
    await req(
      "POST",
      `/bots/${botRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      human.token
    );

    // Remove bot
    const removeRes = await req(
      "DELETE",
      `/bots/${botRes.body.id}/workspaces/${wsRes.body.id}`,
      undefined,
      human.token
    );
    expect(removeRes.status).toBe(200);

    // Verify bot is no longer in workspace members
    const detailRes = await req(
      "GET",
      `/workspaces/${wsRes.body.id}`,
      undefined,
      human.token
    );
    const botMember = detailRes.body.members.find(
      (m: any) => m.userId === botRes.body.userId
    );
    expect(botMember).toBeUndefined();
  });

  test("workspace admins can disconnect a bot owned by another user", async () => {
    const botOwner = await registerUser("DisconnectOwner");
    const otherAdmin = await registerUser("DisconnectAdmin");
    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Protected Bot Workspace" },
      botOwner.token,
    );
    createdWorkspaceIds.push(wsRes.body.id);
    await db.insert(workspaceMembers).values({
      workspaceId: wsRes.body.id,
      userId: otherAdmin.user.id,
      role: "admin",
    });
    const botRes = await createBot(botOwner.token, "ProtectedBot");
    await addBotToWorkspace(botRes.body.id, wsRes.body.id, botOwner.token);

    const removeRes = await req(
      "DELETE",
      `/bots/${botRes.body.id}/workspaces/${wsRes.body.id}`,
      undefined,
      otherAdmin.token,
    );

    expect(removeRes.status).toBe(200);
    const detailRes = await req(
      "GET",
      `/workspaces/${wsRes.body.id}`,
      undefined,
      botOwner.token,
    );
    expect(
      detailRes.body.members.some((member: any) => member.userId === botRes.body.userId),
    ).toBe(false);
  });

  test("removing a Hermes bot revokes queued channel work and cancels deletion blockers", async () => {
    const human = await registerUser("HermesRevocationOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Hermes Revocation WS",
    );
    const channelRes = await req(
      "POST",
      "/conversations/channel",
      { workspaceId, name: "revocation" },
      human.token,
    );
    expect(channelRes.status).toBe(200);
    const botRes = await createBot(human.token, "RevokedHermes", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);
    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    const sendRes = await req(
      "POST",
      `/messages/${channelRes.body.id}`,
      { content: "@RevokedHermes handle this queued task" },
      human.token,
    );
    expect(sendRes.status).toBe(200);
    const invocation = await waitForResult(async () => {
      const rows = await invocationsForMessage(sendRes.body.id);
      return rows.find((row) => row.botId === botRes.body.id);
    }, "queued invocation before bot removal");
    const delayedEvent = createChatMessageSentV1({
      messageId: sendRes.body.id,
      conversationId: channelRes.body.id,
      targetBotIds: [botRes.body.id],
      messageKind: "user",
      automationDepth: 0,
      senderId: human.user.id,
      senderType: "human",
      workspaceId,
    });
    await enqueueDomainEvent(db, delayedEvent, {
      partitionKey: channelRes.body.id,
      availableAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const removeRes = await req(
      "DELETE",
      `/bots/${botRes.body.id}/workspaces/${workspaceId}`,
      undefined,
      human.token,
    );
    expect(removeRes.status).toBe(200);

    const [cancelled] = await db
      .select({ status: botInvocations.status, error: botInvocations.error })
      .from(botInvocations)
      .where(eq(botInvocations.id, invocation.id))
      .limit(1);
    expect(cancelled).toEqual({
      status: "cancelled",
      error: "Bot removed from workspace",
    });
    const [revokedEvent] = await db
      .select({
        event: eventOutbox.event,
        state: eventOutbox.state,
        output: eventOutbox.output,
      })
      .from(eventOutbox)
      .where(eq(eventOutbox.id, delayedEvent.id))
      .limit(1);
    expect((revokedEvent.event as any).payload.targetBotIds).toEqual([]);
    expect(revokedEvent.state).toBe('cancelled');
    expect(revokedEvent.output).toEqual({reason:'Target bot removed from workspace'});

    const pollRes = await req(
      "GET",
      "/hermes-platform/events?limit=10",
      undefined,
      botRes.body.apiKey,
    );
    expect(pollRes.status).toBe(200);
    expect(pollRes.body.events).toEqual([]);

    const publishRes = await req(
      "POST",
      "/hermes-platform/messages",
      {
        invocationId: invocation.id,
        content: "This response must be revoked",
      },
      botRes.body.apiKey,
    );
    expect(publishRes.status).toBe(403);

    const directWriteRes = await req(
      "POST",
      `/messages/${channelRes.body.id}`,
      { content: "This direct channel write must be revoked" },
      botRes.body.apiKey,
    );
    expect(directWriteRes.status).toBe(403);

    const directMessageWriteRes = await req(
      "POST",
      `/messages/${dmRes.body.id}`,
      { content: "Workspace removal must revoke direct-message access too" },
      botRes.body.apiKey,
    );
    expect(directMessageWriteRes.status).toBe(403);

    const deleteRes = await req(
      "DELETE",
      `/conversations/channel/${channelRes.body.id}`,
      undefined,
      human.token,
    );
    expect(deleteRes.status).toBe(200);
  });

});

describe("Bots: Send messages", () => {
  test("bot sends message to a channel", async () => {
    const human = await registerUser("MsgOwner");

    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Msg Bot WS" },
      human.token
    );
    createdWorkspaceIds.push(wsRes.body.id);

    const botRes = await createBot(human.token, "MsgBot");

    // Add bot to workspace
    await req(
      "POST",
      `/bots/${botRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      human.token
    );

    // Get the general channel
    const detailRes = await req(
      "GET",
      `/workspaces/${wsRes.body.id}`,
      undefined,
      human.token
    );
    const channelId = detailRes.body.channels[0].id;

    // Bot sends a message
    const sendRes = await req(
      "POST",
      `/messages/${channelId}`,
      { content: "Hello from bot!" },
      botRes.body.apiKey
    );

    expect(sendRes.status).toBe(200);
    expect(sendRes.body.content).toBe("Hello from bot!");
    expect(sendRes.body.senderId).toBe(botRes.body.userId);
    expect(sendRes.body.senderName).toBe("MsgBot");
  });
});

describe("Bots: List", () => {
  test("lists only owned bots with workspace and credential status", async () => {
    const human = await registerUser("ListOwner");
    const firstBot = await createBot(human.token, "ListBot1");
    await createBot(human.token, "ListBot2");
    const otherOwner = await registerUser("OtherListOwner");
    await createBot(otherOwner.token, "NotOwnedBot");
    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Listed Bot Workspace" },
      human.token,
    );
    createdWorkspaceIds.push(wsRes.body.id);
    await addBotToWorkspace(firstBot.body.id, wsRes.body.id, human.token);

    const res = await req("GET", "/bots/list", undefined, human.token);

    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(2);
    const names = res.body.map((b: any) => b.name);
    expect(names).toContain("ListBot1");
    expect(names).toContain("ListBot2");
    expect(names).not.toContain("NotOwnedBot");
    expect(res.body.find((bot: any) => bot.id === firstBot.body.id)).toMatchObject({
      apiKeyEnabled: true,
      workspaces: [{ id: wsRes.body.id, name: "Listed Bot Workspace" }],
    });

    expect(
      (await req(
        "DELETE",
        `/bots/${firstBot.body.id}/api-key`,
        undefined,
        human.token,
      )).status,
    ).toBe(200);
    const afterRevoke = await req("GET", "/bots/list", undefined, human.token);
    expect(
      afterRevoke.body.find((bot: any) => bot.id === firstBot.body.id).apiKeyEnabled,
    ).toBe(false);
  });
});

describe("Bots: Regenerate key", () => {
  test("new key works, old key fails", async () => {
    const human = await registerUser("RegenOwner");

    const botRes = await createBot(human.token, "RegenBot");
    const oldKey = botRes.body.apiKey;
    const [beforeRotation] = await db
      .select({ id: apikey.id, key: apikey.key })
      .from(apikey)
      .where(eq(apikey.referenceId, botRes.body.userId));

    // Verify old key works
    const meRes1 = await req("GET", "/auth/me", undefined, oldKey);
    expect(meRes1.status).toBe(200);

    // Regenerate
    const regenRes = await req(
      "POST",
      `/bots/${botRes.body.id}/regenerate-key`,
      {},
      human.token
    );
    expect(regenRes.status).toBe(200);
    expect(regenRes.body.apiKey).toBeDefined();
    expect(regenRes.body.apiKey).not.toBe(oldKey);

    const newKey = regenRes.body.apiKey;
    expect(newKey).toMatch(/^bot_[0-9a-f]{64}$/);
    const storedAfterRotation = await db
      .select({ id: apikey.id, key: apikey.key })
      .from(apikey)
      .where(eq(apikey.referenceId, botRes.body.userId));
    expect(storedAfterRotation).toHaveLength(1);
    expect(storedAfterRotation[0].id).toBe(beforeRotation.id);
    expect(storedAfterRotation[0].key).not.toBe(beforeRotation.key);
    expect(storedAfterRotation[0].key).not.toBe(newKey);

    // New key works
    const meRes2 = await req("GET", "/auth/me", undefined, newKey);
    expect(meRes2.status).toBe(200);
    expect(meRes2.body.user.name).toBe("RegenBot");

    // Old key fails
    const meRes3 = await req("GET", "/auth/me", undefined, oldKey);
    expect(meRes3.status).toBe(401);
  });

  test("concurrent rotations expose at most one new usable credential", async () => {
    const human = await registerUser("ConcurrentRegenOwner");
    const botRes = await createBot(human.token, "ConcurrentRegenBot");

    const rotations = await Promise.all(
      Array.from({ length: 12 }, () =>
        req("POST", `/bots/${botRes.body.id}/regenerate-key`, {}, human.token),
      ),
    );
    const successful = rotations.filter((response) => response.status === 200);
    const conflicts = rotations.filter((response) => response.status === 409);

    expect(successful).toHaveLength(1);
    expect(conflicts).toHaveLength(rotations.length - 1);
    expect(
      (await req("GET", "/auth/me", undefined, successful[0].body.apiKey)).status,
    ).toBe(200);
  });

  test("first reissue creates a Better Auth key for a migrated bot", async () => {
    const human = await registerUser("MigratedReissueOwner");
    const [botUser] = await db
      .insert(users)
      .values({ name: "MigratedReissueBot", type: "bot" })
      .returning({ id: users.id });
    createdBotUserIds.push(botUser.id);
    const [bot] = await db
      .insert(bots)
      .values({
        userId: botUser.id,
        ownerId: human.user.id,
        webhookSecret: `whsec_${crypto.randomBytes(16).toString("hex")}`,
      })
      .returning({ id: bots.id });

    expect(
      await db
        .select({ id: apikey.id })
        .from(apikey)
        .where(eq(apikey.referenceId, botUser.id)),
    ).toHaveLength(0);

    const reissue = await req(
      "POST",
      `/bots/${bot.id}/regenerate-key`,
      {},
      human.token
    );
    expect(reissue.status).toBe(200);
    expect(reissue.body.apiKey).toMatch(/^bot_[0-9a-f]{64}$/);

    const me = await req("GET", "/auth/me", undefined, reissue.body.apiKey);
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(botUser.id);
    expect(
      await db
        .select({ id: apikey.id })
        .from(apikey)
        .where(eq(apikey.referenceId, botUser.id)),
    ).toHaveLength(1);
  });

  test("revocation disables the key without deleting the bot and reissue restores access", async () => {
    const human = await registerUser("RevokeOwner");
    const botRes = await createBot(human.token, "RevokedBot");
    const oldKey = botRes.body.apiKey;

    const revoke = await req(
      "DELETE",
      `/bots/${botRes.body.id}/api-key`,
      undefined,
      human.token
    );
    expect(revoke.status).toBe(200);
    expect(revoke.body.success).toBe(true);

    const [revokedRow] = await db
      .select({ enabled: apikey.enabled })
      .from(apikey)
      .where(eq(apikey.referenceId, botRes.body.userId));
    expect(revokedRow.enabled).toBe(false);
    expect((await req("GET", "/auth/me", undefined, oldKey)).status).toBe(401);

    const listed = await req("GET", "/bots/list", undefined, human.token);
    expect(listed.body.some((bot: any) => bot.id === botRes.body.id)).toBe(true);

    const reissue = await req(
      "POST",
      `/bots/${botRes.body.id}/regenerate-key`,
      {},
      human.token
    );
    expect(reissue.status).toBe(200);
    expect((await req("GET", "/auth/me", undefined, reissue.body.apiKey)).status).toBe(200);
    expect((await req("GET", "/auth/me", undefined, oldKey)).status).toBe(401);

    const [reissuedRow] = await db
      .select({ enabled: apikey.enabled })
      .from(apikey)
      .where(eq(apikey.referenceId, botRes.body.userId));
    expect(reissuedRow.enabled).toBe(true);
  });
});

describe("Bots: DM with bot", () => {
  test("create DM with bot, bot can read messages", async () => {
    const human = await registerUser("DMOwner");

    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "DM Bot WS" },
      human.token
    );
    createdWorkspaceIds.push(wsRes.body.id);

    const botRes = await createBot(human.token, "DMBot");

    // Add bot to workspace
    await req(
      "POST",
      `/bots/${botRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      human.token
    );

    // Create DM with bot
    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId: wsRes.body.id, otherUserId: botRes.body.userId },
      human.token
    );
    expect(dmRes.status).toBe(200);
    const dmId = dmRes.body.id;

    // Human sends message
    const sendRes = await req(
      "POST",
      `/messages/${dmId}`,
      { content: "Hey bot!" },
      human.token
    );
    expect(sendRes.status).toBe(200);

    // Bot reads messages
    const fetchRes = await req(
      "GET",
      `/messages/${dmId}`,
      undefined,
      botRes.body.apiKey
    );
    expect(fetchRes.status).toBe(200);
    expect(fetchRes.body.length).toBeGreaterThanOrEqual(1);
    expect(fetchRes.body[0].content).toBe("Hey bot!");
  });

  test("adding another bot does not attach it to an existing bot DM", async () => {
    const human = await registerUser("MultiBotDMOwner");

    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Multi Bot DM WS" },
      human.token
    );
    createdWorkspaceIds.push(wsRes.body.id);

    const firstBotRes = await createBot(human.token, "FirstDMBot");
    await req(
      "POST",
      `/bots/${firstBotRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      human.token
    );

    const firstDmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId: wsRes.body.id, otherUserId: firstBotRes.body.userId },
      human.token
    );
    expect(firstDmRes.status).toBe(200);

    const secondBotRes = await createBot(human.token, "SecondDMBot");
    await req(
      "POST",
      `/bots/${secondBotRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      human.token
    );

    const firstDmParticipants = await db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.conversationId, firstDmRes.body.id));
    expect(firstDmParticipants.map((p) => p.userId).sort()).toEqual(
      [human.user.id, firstBotRes.body.userId].sort()
    );

    const secondDmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId: wsRes.body.id, otherUserId: secondBotRes.body.userId },
      human.token
    );
    expect(secondDmRes.status).toBe(200);
    expect(secondDmRes.body.id).not.toBe(firstDmRes.body.id);
  });

  test("corrupted DMs with extra participants are not reused for a different bot", async () => {
    const human = await registerUser("CorruptDMOwner");

    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Corrupt Bot DM WS" },
      human.token
    );
    createdWorkspaceIds.push(wsRes.body.id);

    const firstBotRes = await createBot(human.token, "CorruptFirstBot");
    const secondBotRes = await createBot(human.token, "CorruptSecondBot");
    await req(
      "POST",
      `/bots/${firstBotRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      human.token
    );
    await req(
      "POST",
      `/bots/${secondBotRes.body.id}/workspaces`,
      { workspaceId: wsRes.body.id },
      human.token
    );

    const firstDmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId: wsRes.body.id, otherUserId: firstBotRes.body.userId },
      human.token
    );
    expect(firstDmRes.status).toBe(200);

    await db
      .insert(conversationParticipants)
      .values({
        conversationId: firstDmRes.body.id,
        userId: secondBotRes.body.userId,
        role: "member",
      })
      .onConflictDoNothing();

    const firstDmAgainRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId: wsRes.body.id, otherUserId: firstBotRes.body.userId },
      human.token
    );
    expect(firstDmAgainRes.status).toBe(200);
    expect(firstDmAgainRes.body.id).toBe(firstDmRes.body.id);

    const repairedFirstParticipants = await db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.conversationId, firstDmRes.body.id));
    expect(repairedFirstParticipants.map((p) => p.userId).sort()).toEqual(
      [human.user.id, firstBotRes.body.userId].sort()
    );

    const secondDmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId: wsRes.body.id, otherUserId: secondBotRes.body.userId },
      human.token
    );

    expect(secondDmRes.status).toBe(200);
    expect(secondDmRes.body.id).not.toBe(firstDmRes.body.id);

    const secondDmParticipants = await db
      .select({ userId: conversationParticipants.userId })
      .from(conversationParticipants)
      .where(eq(conversationParticipants.conversationId, secondDmRes.body.id));
    expect(secondDmParticipants.map((p) => p.userId).sort()).toEqual(
      [human.user.id, secondBotRes.body.userId].sort()
    );

  });

  test("Hermes DMs use the conversation as the shared platform chat", async () => {
    const human = await registerUser("HermesContinuityOwner");

    const wsRes = await req(
      "POST",
      "/workspaces/create",
      { name: "Hermes Continuity WS" },
      human.token
    );
    createdWorkspaceIds.push(wsRes.body.id);

    const botRes = await createBot(human.token, "HermesContinuity", undefined, {
      kind: "hermes",
      workspaceId: wsRes.body.id,
    });
    expect(botRes.status).toBe(200);
    expect(botRes.body.attachmentAccess).toBe(true);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId: wsRes.body.id, otherUserId: botRes.body.userId },
      human.token
    );
    expect(dmRes.status).toBe(200);
    const dmId = dmRes.body.id;

    const firstSend = await req(
      "POST",
      `/messages/${dmId}`,
      { content: "first message" },
      human.token
    );
    expect(firstSend.status).toBe(200);

    const secondSend = await req(
      "POST",
      `/messages/${dmId}`,
      { content: "second message" },
      human.token
    );
    expect(secondSend.status).toBe(200);

    const history = await req(
      "GET",
      `/messages/${dmId}`,
      undefined,
      human.token
    );
    expect(history.status).toBe(200);
    expect(history.body.map((m: any) => m.content)).toEqual([
      "first message",
      "second message",
    ]);

    const runtime = await req(
      "GET",
      `/bot-runtime/conversations/${dmId}`,
      undefined,
      human.token
    );
    expect(runtime.status).toBe(200);
    expect(runtime.body).not.toHaveProperty("sessions");
  });
});

describe("Bots: Get bot", () => {
  test("owner can get bot details", async () => {
    const human = await registerUser("GetOwner");

    const botRes = await createBot(human.token, "GetBot", "https://example.com/hook");

    const res = await req("GET", `/bots/${botRes.body.id}`, undefined, human.token);

    expect(res.status).toBe(200);
    expect(res.body.name).toBe("GetBot");
    expect(res.body.webhookUrl).toBe("https://example.com/hook");
    expect(res.body.webhookSecret).toBeDefined();
    expect(res.body.id).toBe(botRes.body.id);
  });

  test("non-owner cannot get bot details → 403", async () => {
    const owner = await registerUser("GetBotOwner");
    const stranger = await registerUser("GetStranger");

    const botRes = await createBot(owner.token, "SecretBot");

    const res = await req("GET", `/bots/${botRes.body.id}`, undefined, stranger.token);

    expect(res.status).toBe(403);
  });

  test("non-existent bot → 404", async () => {
    const human = await registerUser("Get404");

    const res = await req(
      "GET",
      "/bots/00000000-0000-0000-0000-000000000000",
      undefined,
      human.token
    );

    expect(res.status).toBe(404);
  });
});

describe("Bots: Update bot", () => {
  test("owner can update bot name", async () => {
    const human = await registerUser("UpdOwner");

    const botRes = await createBot(human.token, "OldName");

    const res = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { name: "NewName" },
      human.token
    );

    expect(res.status).toBe(200);
    expect(res.body.name).toBe("NewName");
  });

  test("renaming a workspace bot publishes member_updated after commit", async () => {
    const human = await registerUser("RealtimeRenameOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Realtime Rename Workspace",
    );
    const botRes = await createBot(human.token, "RealtimeOldName", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const redisKeyPrefix = `thechat-rename-test-${crypto.randomUUID()}`;
    const serviceBus = new RedisRealtimeBus({ redisKeyPrefix });
    const observerBus = new RedisRealtimeBus({ redisKeyPrefix });
    const realtimeEvents: RealtimeEvent[] = [];
    await setRealtimeBusForTests(serviceBus);
    const unsubscribe = await observerBus.subscribe((event) => {
      realtimeEvents.push(event);
    });

    try {
      const res = await req(
        "PATCH",
        `/bots/${botRes.body.id}`,
        { name: "RealtimeNewName" },
        human.token,
      );
      expect(res.status).toBe(200);

      const renameEvent = await waitForResult(async () => {
        return realtimeEvents.find(
          (event) =>
            event.type === "ws.event" &&
            event.targetUserIds.includes(human.user.id) &&
            event.event.type === "member_updated",
        );
      }, "bot member rename realtime event");
      expect(renameEvent).toEqual(
        expect.objectContaining({
          event: {
            type: "member_updated",
            workspaceId,
            userId: botRes.body.userId,
            name: "RealtimeNewName",
            botAvatar: botRes.body.avatar,
          },
        }),
      );
    } finally {
      await unsubscribe();
      await observerBus.close();
      await closeRealtimeBusForTests();
    }
  });

  test("Minimal avatar survives create, update, get, list and workspace serialization", async () => {
    const owner = await registerUser("MinimalAvatarOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(owner.token, "Minimal Avatar Workspace");
    const created = await createBot(owner.token, "Minimal Assistant", undefined, {
      kind: "hermes", workspaceId, avatarShape: "minimal", avatarColor: "#00b894",
    });
    expect(created.status).toBe(200);
    expect(created.body.avatar).toEqual({ shape: "minimal", color: "#00B894" });
    const [stored] = await db.select().from(bots).where(eq(bots.id, created.body.id));
    expect(stored.avatarShape).toBe("minimal");
    const detail = await req("GET", `/bots/${created.body.id}`, undefined, owner.token);
    expect(detail.body.avatar).toEqual(created.body.avatar);
    const list = await req("GET", "/bots/list", undefined, owner.token);
    expect(list.body.find((bot: { id: string }) => bot.id === created.body.id).avatar).toEqual(created.body.avatar);
    const workspace = await req("GET", `/workspaces/${workspaceId}`, undefined, owner.token);
    expect(workspace.body.members.find((member: { userId: string }) => member.userId === created.body.userId).bot.avatar).toEqual(created.body.avatar);
    const playful = await req("PATCH", `/bots/${created.body.id}`, { avatarShape: "ghost" }, owner.token);
    expect(playful.body.avatar.shape).toBe("ghost");
    const minimal = await req("PATCH", `/bots/${created.body.id}`, { avatarShape: "minimal" }, owner.token);
    expect(minimal.status).toBe(200);
    expect(minimal.body.avatar.shape).toBe("minimal");
    const reset = await req("PATCH", `/bots/${created.body.id}`, { avatarShape: null, avatarColor: null }, owner.token);
    expect(reset.body.avatar).toEqual(defaultBotAppearance(created.body.userId));
    expect(reset.body.avatar.shape).not.toBe("minimal");
  });

  test("a bot without avatar picks shows its stable default", async () => {
    const human = await registerUser("AvatarDefaultOwner");
    const botRes = await createBot(human.token, "DefaultLook");

    expect(botRes.status).toBe(200);
    expect(botRes.body.avatar).toEqual(defaultBotAppearance(botRes.body.userId));
  });

  test("create stores the avatar picked in the create dialog", async () => {
    const human = await registerUser("AvatarCreateOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Avatar Create Workspace",
    );
    const botRes = await createBot(human.token, "PickedLook", undefined, {
      kind: "hermes",
      workspaceId,
      avatarShape: "cat",
      avatarColor: "#6c5ce7",
    });

    expect(botRes.status).toBe(200);
    expect(botRes.body.avatar).toEqual({ shape: "cat", color: "#6C5CE7" });
    const detail = await req("GET", `/workspaces/${workspaceId}`, undefined, human.token);
    const member = detail.body.members.find(
      (candidate: { userId: string }) => candidate.userId === botRes.body.userId,
    );
    expect(member.bot.avatar).toEqual({ shape: "cat", color: "#6C5CE7" });
  });

  test("owner can change the avatar, and null returns it to the default", async () => {
    const human = await registerUser("AvatarUpdateOwner");
    const botRes = await createBot(human.token, "ChangingLook");

    const picked = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { avatarShape: "ghost", avatarColor: "#00B894" },
      human.token,
    );
    expect(picked.status).toBe(200);
    expect(picked.body.avatar).toEqual({ shape: "ghost", color: "#00B894" });

    const reset = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { avatarShape: null, avatarColor: null },
      human.token,
    );
    expect(reset.status).toBe(200);
    expect(reset.body.avatar).toEqual(defaultBotAppearance(botRes.body.userId));
  });

  test("rejects shapes and colours outside the avatar set", async () => {
    const human = await registerUser("AvatarRejectOwner");
    const botRes = await createBot(human.token, "StrictLook");

    const badShape = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { avatarShape: "dragon" },
      human.token,
    );
    expect(badShape.status).toBe(400);

    const badColor = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { avatarColor: "#123456" },
      human.token,
    );
    expect(badColor.status).toBe(400);
  });

  test("only the owner can change a bot's avatar", async () => {
    const owner = await registerUser("AvatarRealOwner");
    const other = await registerUser("AvatarNotOwner");
    const botRes = await createBot(owner.token, "GuardedLook");

    const res = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { avatarShape: "star" },
      other.token,
    );
    expect(res.status).toBe(403);
  });

  test("owner can update webhook URL", async () => {
    const human = await registerUser("UpdHookOwner");

    const botRes = await createBot(human.token, "HookBot");

    const res = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { webhookUrl: "https://new-hook.example.com/webhook" },
      human.token
    );

    expect(res.status).toBe(200);
    expect(res.body.webhookUrl).toBe("https://new-hook.example.com/webhook");
  });

  test("owner can clear webhook URL by passing null", async () => {
    const human = await registerUser("ClearHookOwner");

    const botRes = await createBot(human.token, "ClearBot", "https://example.com/hook");

    const res = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { webhookUrl: null },
      human.token
    );

    expect(res.status).toBe(200);
    expect(res.body.webhookUrl).toBeNull();
  });

  test("owner can update both name and webhookUrl", async () => {
    const human = await registerUser("UpdBothOwner");

    const botRes = await createBot(human.token, "BothBot");

    const res = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { name: "UpdatedBoth", webhookUrl: "https://both.example.com/hook" },
      human.token
    );

    expect(res.status).toBe(200);
    expect(res.body.name).toBe("UpdatedBoth");
    expect(res.body.webhookUrl).toBe("https://both.example.com/hook");
  });

  test("bot can register and clear its own webhook URL", async () => {
    const webhook = startWebhookServer();
    try {
      const human = await registerUser("BotWebhookRegistrationOwner");
      const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(
        human.token,
        "Bot Webhook Registration",
      );
      const botRes = await createBot(human.token, "RegisteringBot");
      expect(botRes.status).toBe(200);
      await addBotToWorkspace(botRes.body.id, workspaceId, human.token);

      const rotateSecretRes = await req(
        "POST",
        `/bots/${botRes.body.id}/regenerate-secret`,
        {},
        human.token,
      );
      expect(rotateSecretRes.status).toBe(200);
      expect(rotateSecretRes.body.webhookSecret).not.toBe(
        botRes.body.webhookSecret,
      );

      const humanRegisterRes = await req(
        "POST",
        "/bots/me/webhook",
        { url: webhook.url },
        human.token,
      );
      expect(humanRegisterRes.status).toBe(403);

      const registerRes = await req(
        "POST",
        "/bots/me/webhook",
        { url: webhook.url },
        botRes.body.apiKey,
      );
      expect(registerRes.status).toBe(200);
      expect(registerRes.body.webhookUrl).toBe(webhook.url);
      expect(registerRes.body.webhookSecret).toBe(
        rotateSecretRes.body.webhookSecret,
      );

      await startBotWorkerForTest();
      const sendRes = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "@RegisteringBot use your registered webhook" },
        human.token,
      );
      expect(sendRes.status).toBe(200);

      const delivery = await waitForResult(async () => {
        return webhook.requests.find((request) => request.payload.message?.id === sendRes.body.id);
      }, "registered bot webhook delivery");
      expect(delivery.payload.bot.id).toBe(botRes.body.id);

      const clearRes = await req("DELETE", "/bots/me/webhook", undefined, botRes.body.apiKey);
      expect(clearRes.status).toBe(200);
      expect(clearRes.body.webhookUrl).toBeNull();
      expect(clearRes.body).not.toHaveProperty("webhookSecret");

      const detailRes = await req("GET", `/bots/${botRes.body.id}`, undefined, human.token);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.webhookUrl).toBeNull();
    } finally {
      webhook.stop();
    }
  });

  test("bot can register, expose, and clear its slash commands", async () => {
    const human = await registerUser("BotCommandsOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Bot Commands Registration",
    );
    const botRes = await createBot(human.token, "CommandsBot", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const humanRegisterRes = await req(
      "POST",
      "/bots/me/commands",
      { commands: [{ command: "help", description: "Show help" }] },
      human.token,
    );
    expect(humanRegisterRes.status).toBe(403);

    const invalidRes = await req(
      "POST",
      "/bots/me/commands",
      { commands: [{ command: "Bad Name!", description: "nope" }] },
      botRes.body.apiKey,
    );
    expect(invalidRes.status).toBe(400);

    const registerRes = await req(
      "POST",
      "/bots/me/commands",
      {
        commands: [
          {
            command: "new",
            description: "Start a new session",
            argsHint: "[name]",
            category: "Session",
            aliases: ["reset"],
          },
          { command: "queue", description: "Queue a prompt", argsHint: "<prompt>" },
          // Duplicate of canonical name above — dropped by normalization.
          { command: "new", description: "Duplicate entry" },
          // Alias colliding with an existing name — alias dropped.
          { command: "status", description: "Show session info", aliases: ["queue"] },
        ],
      },
      botRes.body.apiKey,
    );
    expect(registerRes.status).toBe(200);
    expect(registerRes.body.commands).toEqual([
      {
        command: "new",
        description: "Start a new session",
        argsHint: "[name]",
        category: "Session",
        aliases: ["reset"],
      },
      { command: "queue", description: "Queue a prompt", argsHint: "<prompt>", category: null },
      { command: "status", description: "Show session info", argsHint: null, category: null },
    ]);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    const detailRes = await req(
      "GET",
      `/conversations/detail/${dmRes.body.id}`,
      undefined,
      human.token,
    );
    expect(detailRes.status).toBe(200);
    const botParticipant = detailRes.body.participants.find(
      (participant: any) => participant.bot?.id === botRes.body.id,
    );
    expect(botParticipant.bot.kind).toBe("hermes");
    expect(botParticipant.bot.commands.map((c: any) => c.command)).toEqual([
      "new",
      "queue",
      "status",
    ]);

    const clearRes = await req("DELETE", "/bots/me/commands", undefined, botRes.body.apiKey);
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.commands).toBeNull();

    const clearedDetailRes = await req(
      "GET",
      `/conversations/detail/${dmRes.body.id}`,
      undefined,
      human.token,
    );
    expect(clearedDetailRes.status).toBe(200);
    const clearedParticipant = clearedDetailRes.body.participants.find(
      (participant: any) => participant.bot?.id === botRes.body.id,
    );
    expect(clearedParticipant.bot.commands).toBeNull();
  });

  test("non-owner cannot update bot → 403", async () => {
    const owner = await registerUser("UpdBotOwner");
    const stranger = await registerUser("UpdStranger");

    const botRes = await createBot(owner.token, "NoUpdBot");

    const res = await req(
      "PATCH",
      `/bots/${botRes.body.id}`,
      { name: "Hacked" },
      stranger.token
    );

    expect(res.status).toBe(403);
  });
});

describe("Bots: Delete bot", () => {
  test("owner can delete bot — bot disappears from list + API key stops working", async () => {
    const human = await registerUser("DelOwner");

    const botRes = await createBot(human.token, "DelBot");
    const apiKey = botRes.body.apiKey;
    const botUserId = botRes.body.userId;

    // Verify bot works before deletion
    const meRes = await req("GET", "/auth/me", undefined, apiKey);
    expect(meRes.status).toBe(200);

    // Delete the bot
    const delRes = await req(
      "DELETE",
      `/bots/${botRes.body.id}`,
      undefined,
      human.token
    );
    expect(delRes.status).toBe(200);
    expect(delRes.body.success).toBe(true);

    expect(
      await db
        .select({ id: apikey.id })
        .from(apikey)
        .where(eq(apikey.referenceId, botUserId)),
    ).toHaveLength(0);

    // API key should no longer work
    const meRes2 = await req("GET", "/auth/me", undefined, apiKey);
    expect(meRes2.status).toBe(401);

    // Bot should not appear in list
    const listRes = await req("GET", "/bots/list", undefined, human.token);
    const ids = listRes.body.map((b: any) => b.id);
    expect(ids).not.toContain(botRes.body.id);

    await expect(
      updateAuthenticatedBotWebhook(
        botUserId,
        "https://deleted.example.com/webhook",
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Remove from cleanup list since we already deleted it
    const idx = createdBotUserIds.indexOf(botUserId);
    if (idx !== -1) createdBotUserIds.splice(idx, 1);
  });

  test("non-owner cannot delete bot → 403", async () => {
    const owner = await registerUser("DelBotOwner");
    const stranger = await registerUser("DelStranger");

    const botRes = await createBot(owner.token, "NoDelBot");

    const res = await req(
      "DELETE",
      `/bots/${botRes.body.id}`,
      undefined,
      stranger.token
    );

    expect(res.status).toBe(403);
  });
});

describe("Bots: mention routing", () => {
  test("only invokes the explicitly mentioned bot when multiple bots share a channel", async () => {
    const webhook = startWebhookServer();
    try {
      const human = await registerUser("MentionOwner");
      const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(
        human.token,
        "Mention Routing WS",
      );

      const alpha = await createBot(human.token, "Alpha.Bot", webhook.url);
      const beta = await createBot(human.token, "BetaBot", webhook.url);
      await addBotToWorkspace(alpha.body.id, workspaceId, human.token);
      await addBotToWorkspace(beta.body.id, workspaceId, human.token);

      await startBotWorkerForTest();
      const sendRes = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "Please handle this @Alpha.Bot" },
        human.token,
      );
      expect(sendRes.status).toBe(200);

      await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.length > 0 ? rows : null;
      }, "Alpha.Bot invocation");
      await waitForResult(
        async () => (webhook.requests.length > 0 ? webhook.requests : null),
        "Alpha.Bot webhook request",
      );
      await sleep(100);

      const invocations = await invocationsForMessage(sendRes.body.id);
      expect(invocations.map((row) => row.botId)).toEqual([alpha.body.id]);
      expect(webhook.requests.map((request) => request.payload.bot.name)).toEqual(["Alpha.Bot"]);
    } finally {
      webhook.stop();
    }
  });

  test("handles case, regex characters, boundaries, and duplicate mentions", async () => {
    const webhook = startWebhookServer();
    try {
      const human = await registerUser("MentionCaseOwner");
      const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(
        human.token,
        "Mention Case WS",
      );

      const regexBot = await createBot(human.token, "Regex.Bot", webhook.url);
      const caseBot = await createBot(human.token, "CaseBot", webhook.url);
      await addBotToWorkspace(regexBot.body.id, workspaceId, human.token);
      await addBotToWorkspace(caseBot.body.id, workspaceId, human.token);

      await startBotWorkerForTest();
      const regexSend = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "@regex.bot please handle the escaped-dot case" },
        human.token,
      );
      expect(regexSend.status).toBe(200);
      await waitForResult(async () => {
        const rows = await invocationsForMessage(regexSend.body.id);
        return rows.length > 0 ? rows : null;
      }, "case-insensitive regex bot invocation");
      expect((await invocationsForMessage(regexSend.body.id)).map((row) => row.botId)).toEqual([
        regexBot.body.id,
      ]);

      const boundarySend = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "This should not match @CaseBotany" },
        human.token,
      );
      expect(boundarySend.status).toBe(200);
      await sleep(150);
      expect(await invocationsForMessage(boundarySend.body.id)).toEqual([]);

      const duplicateSend = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "@casebot please respond once, even with @CaseBot twice" },
        human.token,
      );
      expect(duplicateSend.status).toBe(200);
      await waitForResult(async () => {
        const rows = await invocationsForMessage(duplicateSend.body.id);
        return rows.length > 0 ? rows : null;
      }, "deduplicated case bot invocation");
      expect((await invocationsForMessage(duplicateSend.body.id)).map((row) => row.botId)).toEqual([
        caseBot.body.id,
      ]);
      await waitForResult(
        async () => (webhook.requests.length >= 2 ? webhook.requests : null),
        "case and regex webhook requests",
      );
    } finally {
      webhook.stop();
    }
  });

  test("does not invoke bots without a mention or outside the conversation", async () => {
    const webhook = startWebhookServer();
    try {
      const human = await registerUser("MentionPermissionOwner");
      const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(
        human.token,
        "Mention Permission WS",
      );

      const participantBot = await createBot(human.token, "ParticipantBot", webhook.url);
      await createBot(human.token, "OutsideBot", webhook.url);
      await addBotToWorkspace(participantBot.body.id, workspaceId, human.token);

      const noMention = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "No bot should be invoked here" },
        human.token,
      );
      expect(noMention.status).toBe(200);

      const outsideMention = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "Even an explicit @OutsideBot mention should not cross participants" },
        human.token,
      );
      expect(outsideMention.status).toBe(200);

      await sleep(150);
      expect(await invocationsForMessage(noMention.body.id)).toEqual([]);
      expect(await invocationsForMessage(outsideMention.body.id)).toEqual([]);
      expect(webhook.requests).toEqual([]);
    } finally {
      webhook.stop();
    }
  });

  test("Hermes bot messages can mention another Hermes bot in a channel", async () => {
    const human = await registerUser("HermesBotHandoffOwner");
    const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Hermes Bot Handoff",
    );
    const firstBot = await createBot(human.token, "FirstHermesBot", undefined, {
      kind: "hermes",
      workspaceId,
    });
    const secondBot = await createBot(human.token, "SecondHermesBot", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(firstBot.status).toBe(200);
    expect(secondBot.status).toBe(200);

    const publishRes = await req(
      "POST",
      "/hermes-platform/messages",
      {
        conversationId: channelId,
        content: "@SecondHermesBot please take this from here",
        platformMessageId: "bot-handoff-1",
      },
      firstBot.body.apiKey,
    );
    expect(publishRes.status).toBe(200);

    const invocation = await waitForResult(async () => {
      const rows = await invocationsForMessage(publishRes.body.messageId);
      return rows.find((row) => row.botId === secondBot.body.id && row.status === "queued");
    }, "queued Hermes bot-to-bot invocation");
    const firstClaimRes = await req("GET", "/hermes-platform/events?limit=1", undefined, firstBot.body.apiKey);
    expect(firstClaimRes.status).toBe(200);
    expect(firstClaimRes.body.events).toEqual([]);

    const secondClaimRes = await req("GET", "/hermes-platform/events?limit=1", undefined, secondBot.body.apiKey);
    expect(secondClaimRes.status).toBe(200);
    expect(secondClaimRes.body.events).toHaveLength(1);
    expect(secondClaimRes.body.events[0]).toEqual(
      expect.objectContaining({
        chatId: channelId,
        chatType: "group",
        messageId: publishRes.body.messageId,
        sender: expect.objectContaining({ id: firstBot.body.userId }),
        bot: expect.objectContaining({ id: secondBot.body.id }),
      }),
    );
  });
});

describe("Bots: runtime state", () => {
  test("tracks queued, running, and completed state for webhook bots", async () => {
    let releaseWebhook = () => {};
    const heldResponse = new Promise<Response>((resolve) => {
      releaseWebhook = () => resolve(new Response("ok"));
    });
    const webhook = startWebhookServer(() => heldResponse);
    try {
      const human = await registerUser("RuntimeWebhookOwner");
      const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(
        human.token,
        "Runtime Webhook",
      );
      const botRes = await createBot(human.token, "RuntimeWebhook", webhook.url);
      await addBotToWorkspace(botRes.body.id, workspaceId, human.token);

      await startBotWorkerForTest();
      const sendRes = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "@RuntimeWebhook please complete" },
        human.token,
      );
      expect(sendRes.status).toBe(200);

      const runningInvocation = await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "running");
      }, "running webhook invocation");
      const runtimeRes = await req(
        "GET",
        `/bot-runtime/conversations/${channelId}`,
        undefined,
        human.token,
      );
      expect(runtimeRes.status).toBe(200);
      expect(runtimeRes.body.invocations).toContainEqual(
        expect.objectContaining({
          id: runningInvocation.id,
          botKind: "webhook",
          status: "running",
        }),
      );

      releaseWebhook();
      const invocation = await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "completed");
      }, "completed webhook invocation");

      expect(invocation.botId).toBe(botRes.body.id);
      expect(invocation.error).toBeNull();
      expect(webhook.requests).toHaveLength(1);
    } finally {
      releaseWebhook();
      webhook.stop();
    }
  });

  test("treats Hermes claim as delivery completion while progress remains transient", async () => {
    let progressNow = Date.now();
    await setBotProgressStoreForTests(
      createLocalBotProgressStoreForTests({
        activityTimeoutMs: 30_000,
        now: () => progressNow,
      }),
    );
    const human = await registerUser("RuntimeHermesOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes",
    );
    const botRes = await createBot(human.token, "RuntimeHermes", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    const redisKeyPrefix = `thechat-runtime-test-${crypto.randomUUID()}`;
    const serviceBus = new RedisRealtimeBus({ redisKeyPrefix });
    const observerBus = new RedisRealtimeBus({ redisKeyPrefix });
    const realtimeEvents: RealtimeEvent[] = [];
    await setRealtimeBusForTests(serviceBus);
    const unsubscribe = await observerBus.subscribe((event) => {
      realtimeEvents.push(event);
    });

    async function sendAndClaim(content: string) {
      const sendRes = await req("POST", `/messages/${dmRes.body.id}`, { content }, human.token);
      expect(sendRes.status).toBe(200);
      await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "queued");
      }, `queued Hermes invocation for ${content}`);

      const claimRes = await req("GET", "/hermes-platform/events?limit=1", undefined, botRes.body.apiKey);
      expect(claimRes.status).toBe(200);
      expect(claimRes.body.events).toHaveLength(1);
      expect(claimRes.body.events[0]).not.toHaveProperty("instructions");
      expect(claimRes.body.events[0]).not.toHaveProperty("quote");
      return {
        messageId: sendRes.body.id as string,
        invocationId: claimRes.body.events[0].invocationId as string,
      };
    }

    try {
      const completed = await sendAndClaim("Complete this Hermes invocation");
      const claimedRows = await invocationsForMessage(completed.messageId);
      expect(claimedRows).toContainEqual(
        expect.objectContaining({
          id: completed.invocationId,
          status: "claimed",
        }),
      );
      const claimedRuntimeRes = await req(
        "GET",
        `/bot-runtime/conversations/${dmRes.body.id}`,
        undefined,
        human.token,
      );
      expect(claimedRuntimeRes.status).toBe(200);
      expect(claimedRuntimeRes.body.invocations).not.toContainEqual(
        expect.objectContaining({ id: completed.invocationId }),
      );
      expect(claimedRuntimeRes.body.events).toEqual([]);

      const progressRes = await req(
        "POST",
        `/hermes-platform/invocations/${completed.invocationId}/progress`,
        {
          type: "tool.started",
          status: "running",
          toolCallId: "call-1",
          toolName: "shell",
          label: "Shell: pnpm test",
          payload: { args: { command: "pnpm test" } },
          occurredAt: new Date().toISOString(),
        },
        botRes.body.apiKey,
      );
      expect(progressRes.status).toBe(200);
      expect(progressRes.body.event.invocationId).toBe(completed.invocationId);
      expect(progressRes.body.event.toolCallId).toBe("call-1");

      const activeRuntimeRes = await req(
        "GET",
        `/bot-runtime/conversations/${dmRes.body.id}`,
        undefined,
        human.token,
      );
      expect(activeRuntimeRes.status).toBe(200);
      expect(activeRuntimeRes.body.invocations).toContainEqual(
        expect.objectContaining({
          id: completed.invocationId,
          status: "running",
        }),
      );
      expect(activeRuntimeRes.body.events).toContainEqual(
        expect.objectContaining({
          invocationId: completed.invocationId,
          type: "tool.started",
          toolName: "shell",
        }),
      );

      progressNow += 30_001;
      const abandonedRuntimeRes = await req(
        "GET",
        `/bot-runtime/conversations/${dmRes.body.id}`,
        undefined,
        human.token,
      );
      expect(abandonedRuntimeRes.status).toBe(200);
      expect(abandonedRuntimeRes.body.invocations).toEqual([]);
      expect(abandonedRuntimeRes.body.events).toEqual([]);

      const statusMessageRes = await req(
        "POST",
        "/hermes-platform/messages",
        {
          invocationId: completed.invocationId,
          content: "Still working...",
          complete: false,
        },
        botRes.body.apiKey,
      );
      expect(statusMessageRes.status).toBe(200);
      await waitForResult(async () => {
        const rows = await invocationsForMessage(completed.messageId);
        return rows.find(
          (row) =>
            row.id === completed.invocationId &&
            row.status === "claimed" &&
            row.responseMessageId === statusMessageRes.body.messageId,
        );
      }, "claimed Hermes delivery after a non-final bot message");

      const completeRes = await req(
        "POST",
        "/hermes-platform/messages",
        {
          invocationId: completed.invocationId,
          content: "Hermes completed response",
          complete: false,
        },
        botRes.body.apiKey,
      );
      expect(completeRes.status).toBe(200);
      const completionRes = await req(
        "POST",
        `/hermes-platform/invocations/${completed.invocationId}/completed`,
        { reason: "Hermes gateway completed" },
        botRes.body.apiKey,
      );
      expect(completionRes.status).toBe(200);

      const failed = await sendAndClaim("Fail this Hermes invocation");
      const failRes = await req(
        "POST",
        `/hermes-platform/invocations/${failed.invocationId}/failed`,
        { error: "synthetic failure" },
        botRes.body.apiKey,
      );
      expect(failRes.status).toBe(200);

      const cancelled = await sendAndClaim("Cancel this Hermes invocation");
      const cancelRes = await req(
        "POST",
        `/hermes-platform/invocations/${cancelled.invocationId}/cancelled`,
        { reason: "synthetic cancellation" },
        botRes.body.apiKey,
      );
      expect(cancelRes.status).toBe(200);

      await waitForResult(async () => {
        const rows = await invocationsForMessage(completed.messageId);
        return rows.find(
          (row) =>
            row.status === "claimed" &&
            row.responseMessageId &&
            (row.responseJson as Record<string, any> | null)?.completion?.type === "silent",
        );
      }, "claimed Hermes delivery with recorded execution completion");
      const lateProgressRes = await req(
        "POST",
        `/hermes-platform/invocations/${completed.invocationId}/progress`,
        { type: "tool.started", status: "running", toolCallId: "late-call" },
        botRes.body.apiKey,
      );
      expect(lateProgressRes.status).toBe(409);
      const lateCancelRes = await req(
        "POST",
        `/hermes-platform/invocations/${completed.invocationId}/cancelled`,
        { reason: "late cancellation" },
        botRes.body.apiKey,
      );
      expect(lateCancelRes.status).toBe(200);
      expect(lateCancelRes.body.duplicate).toBe(true);

      const completedRows = await invocationsForMessage(completed.messageId);
      expect(completedRows).toContainEqual(
        expect.objectContaining({
          id: completed.invocationId,
          responseMessageId: completeRes.body.messageId,
          error: null,
          responseJson: expect.objectContaining({
            output: "Hermes completed response",
            completion: expect.objectContaining({ type: "silent" }),
          }),
        }),
      );
      const botMessageContents = (
        await botMessagesForConversation(dmRes.body.id, botRes.body.userId)
      ).map((message) => message.content);
      expect(botMessageContents).toEqual(
        expect.arrayContaining(["Still working...", "Hermes completed response"]),
      );
      await getBotProgressStore().append({
        invocationId: completed.invocationId,
        botId: botRes.body.id,
        conversationId: dmRes.body.id,
        threadId: null,
        type: "tool.started",
        status: "running",
        label: "stale after terminal completion",
        preview: "stale after terminal completion",
        toolName: "shell",
        toolCallId: "stale-call",
        occurredAt: new Date(progressNow),
        payload: null,
      });
      const runtimeRes = await req(
        "GET",
        `/bot-runtime/conversations/${dmRes.body.id}`,
        undefined,
        human.token,
      );
      expect(runtimeRes.status).toBe(200);
      expect(runtimeRes.body.invocations).not.toContainEqual(
        expect.objectContaining({
          id: completed.invocationId,
        }),
      );
      expect(runtimeRes.body.events).toEqual([]);
      expect(runtimeRes.body).not.toHaveProperty("sessions");

      const followUpRes = await req(
        "POST",
        "/hermes-platform/messages",
        {
          invocationId: completed.invocationId,
          content: "Hermes follow-up after completion",
          platformMessageId: "follow-up-message",
        },
        botRes.body.apiKey,
      );
      expect(followUpRes.status).toBe(200);
      expect(followUpRes.body).toEqual(
        expect.objectContaining({
          messageId: expect.any(String),
          duplicate: false,
        }),
      );
      expect(followUpRes.body.messageId).not.toBe(completeRes.body.messageId);

      const proactiveRes = await req(
        "POST",
        "/hermes-platform/messages",
        {
          conversationId: dmRes.body.id,
          content: "Hermes proactive cron update",
          platformMessageId: "cron-message",
        },
        botRes.body.apiKey,
      );
      expect(proactiveRes.status).toBe(200);
      expect(proactiveRes.body).toEqual(
        expect.objectContaining({
          messageId: expect.any(String),
          duplicate: false,
        }),
      );
      expect(proactiveRes.body.messageId).not.toBe(followUpRes.body.messageId);
      const chatIdProactiveRes = await req(
        "POST",
        "/hermes-platform/messages",
        {
          chatId: dmRes.body.id,
          content: "Hermes proactive chatId update",
          platformMessageId: "cron-chat-message",
        },
        botRes.body.apiKey,
      );
      expect(chatIdProactiveRes.status).toBe(200);
      expect(chatIdProactiveRes.body).toEqual(
        expect.objectContaining({
          messageId: expect.any(String),
          duplicate: false,
        }),
      );
      expect(chatIdProactiveRes.body.messageId).not.toBe(proactiveRes.body.messageId);
      const botMessageContentsAfterProactive = (
        await botMessagesForConversation(dmRes.body.id, botRes.body.userId)
      ).map((message) => message.content);
      expect(botMessageContentsAfterProactive).toContain("Hermes proactive cron update");
      expect(botMessageContentsAfterProactive).toContain("Hermes proactive chatId update");

      await waitForResult(async () => {
        const rows = await invocationsForMessage(failed.messageId);
        return rows.find(
          (row) =>
            row.status === "claimed" &&
            row.error === "synthetic failure" &&
            (row.responseJson as Record<string, any> | null)?.completion?.type === "failed",
        );
      }, "claimed Hermes delivery with recorded execution failure");
      await waitForResult(async () => {
        const rows = await invocationsForMessage(cancelled.messageId);
        return rows.find(
          (row) =>
            row.status === "claimed" &&
            row.error === "synthetic cancellation" &&
            (row.responseJson as Record<string, any> | null)?.completion?.type === "cancelled",
        );
      }, "claimed Hermes delivery with recorded execution cancellation");

      const cancelledRuntimeUpdate = await waitForResult(() => {
        const event = realtimeEvents.find(
          (candidate) =>
            candidate.type === "ws.event" &&
            candidate.event.type === "bot_invocation_progress" &&
            candidate.event.invocationId === cancelled.invocationId &&
            candidate.event.event.type === "invocation.cancelled",
        );
        return Promise.resolve(event);
      }, "cancelled bot_invocation_progress realtime event");
      expect(cancelledRuntimeUpdate.type).toBe("ws.event");
      if (cancelledRuntimeUpdate.type !== "ws.event") {
        throw new Error("Expected realtime websocket event");
      }
      expect(cancelledRuntimeUpdate.targetUserIds).toContain(human.user.id);

      const progressRuntimeEvent = await waitForResult(() => {
        const event = realtimeEvents.find(
          (candidate) =>
            candidate.type === "ws.event" &&
            candidate.event.type === "bot_invocation_progress" &&
            candidate.event.invocationId === completed.invocationId &&
            candidate.event.event.toolName === "shell",
        );
        return Promise.resolve(event);
      }, "Hermes progress realtime event");
      expect(progressRuntimeEvent.type).toBe("ws.event");
      if (progressRuntimeEvent.type !== "ws.event") {
        throw new Error("Expected realtime websocket event");
      }
      expect(progressRuntimeEvent.targetUserIds).toContain(human.user.id);
      expect(progressRuntimeEvent.event.type).toBe("bot_invocation_progress");
      if (progressRuntimeEvent.event.type !== "bot_invocation_progress") {
        throw new Error("Expected progress event");
      }
      expect(progressRuntimeEvent.event.invocation?.status).toBe("running");
      expect(realtimeEvents).toContainEqual(
        expect.objectContaining({
          type: "ws.event",
          event: expect.objectContaining({
            type: "bot_invocation_updated",
            invocation: expect.objectContaining({
              id: completed.invocationId,
              status: "running",
            }),
          }),
        }),
      );
    } finally {
      await unsubscribe();
      await observerBus.close();
      await closeRealtimeBusForTests();
    }
  });

  test("does not resurrect progress that races with terminal completion", async () => {
    const human = await registerUser("RuntimeHermesProgressRaceOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Progress Race",
    );
    const botRes = await createBot(human.token, "RuntimeHermesProgressRace", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);
    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);
    const conversationId = dmRes.body.id as string;

    const delegate = createLocalBotProgressStoreForTests();
    let releaseAppend = () => {};
    let signalAppendStarted = () => {};
    const appendStarted = new Promise<void>((resolve) => {
      signalAppendStarted = resolve;
    });
    const appendReleased = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    let delayed = false;
    const delayedStore: BotProgressStore = {
      async append(input: ProgressEventInput) {
        const event = await delegate.append(input);
        if (!delayed && input.type === "tool.started") {
          delayed = true;
          signalAppendStarted();
          await appendReleased;
        }
        return event;
      },
      touch: (input) => delegate.touch(input),
      listForConversation: (id) => delegate.listForConversation(id),
      clear: (input) => delegate.clear(input),
      close: () => delegate.close?.() ?? Promise.resolve(),
    };
    await setBotProgressStoreForTests(delayedStore);

    const sendRes = await req(
      "POST",
      `/messages/${conversationId}`,
      { content: "Race progress against completion" },
      human.token,
    );
    if (sendRes.status !== 200) {
      throw new Error(`Race test message send failed for ${conversationId}: ${sendRes.status} ${JSON.stringify(sendRes.body)}`);
    }

    await waitForResult(async () => {
      const rows = await invocationsForMessage(sendRes.body.id);
      return rows.find((row) => row.status === "queued");
    }, "queued Hermes invocation for progress race");
    const eventsRes = await req(
      "GET",
      "/hermes-platform/events?limit=1",
      undefined,
      botRes.body.apiKey,
    );
    expect(eventsRes.status).toBe(200);
    const invocationId = eventsRes.body.events[0].invocationId as string;

    const progressPromise = req(
      "POST",
      `/hermes-platform/invocations/${invocationId}/progress`,
      {
        type: "tool.started",
        status: "running",
        toolCallId: "race-tool",
        toolName: "shell",
      },
      botRes.body.apiKey,
    );
    await appendStarted;
    const completeRes = await req(
      "POST",
      `/hermes-platform/invocations/${invocationId}/completed`,
      { reason: "race winner" },
      botRes.body.apiKey,
    );
    expect(completeRes.status).toBe(200);
    releaseAppend();

    const progressRes = await progressPromise;
    expect(progressRes.status).toBe(409);
    const runtimeRes = await req(
      "GET",
      `/bot-runtime/conversations/${conversationId}`,
      undefined,
      human.token,
    );
    expect(runtimeRes.status).toBe(200);
    expect(runtimeRes.body.invocations).toEqual([]);
    expect(runtimeRes.body.events).toEqual([]);
  });

  test("fails stale queued Hermes dispatches instead of leaving Activity active forever", async () => {
    const human = await registerUser("RuntimeHermesDispatchTimeoutOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Dispatch Timeout",
    );
    const botRes = await createBot(human.token, "RuntimeHermesDispatchTimeout", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    const sendRes = await req(
      "POST",
      `/messages/${dmRes.body.id}`,
      { content: "This should time out if Hermes never claims it" },
      human.token,
    );
    expect(sendRes.status).toBe(200);

    const queued = await waitForResult(async () => {
      const rows = await invocationsForMessage(sendRes.body.id);
      return rows.find((row) => row.status === "queued");
    }, "queued Hermes invocation for dispatch timeout");

    await markInvocationDispatchStale(queued.id);

    const runtimeRes = await req(
      "GET",
      `/bot-runtime/conversations/${dmRes.body.id}`,
      undefined,
      human.token,
    );
    expect(runtimeRes.status).toBe(200);
    expect(runtimeRes.body.invocations).not.toContainEqual(
      expect.objectContaining({ id: queued.id }),
    );

    const [failed] = await invocationsForMessage(sendRes.body.id);
    expect(failed).toEqual(
      expect.objectContaining({
        id: queued.id,
        status: "failed",
        error: expect.stringContaining("Hermes dispatch timed out"),
        responseMessageId: expect.any(String),
      }),
    );
    const botMessages = await botMessagesForConversation(dmRes.body.id, botRes.body.userId);
    expect(botMessages.map((message) => message.content)).toEqual(
      expect.arrayContaining([expect.stringContaining("Hermes dispatch timed out")]),
    );
  });

  test("polling does not claim stale queued Hermes dispatches", async () => {
    const human = await registerUser("RuntimeHermesStalePollingOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Stale Polling",
    );
    const botRes = await createBot(human.token, "RuntimeHermesStalePolling", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    const sendRes = await req(
      "POST",
      `/messages/${dmRes.body.id}`,
      { content: "Hermes should not claim this stale polling task" },
      human.token,
    );
    expect(sendRes.status).toBe(200);

    const queued = await waitForResult(async () => {
      const rows = await invocationsForMessage(sendRes.body.id);
      return rows.find((row) => row.status === "queued");
    }, "queued Hermes invocation for stale polling timeout");

    await markInvocationDispatchStale(queued.id);

    const claimRes = await req(
      "GET",
      "/hermes-platform/events?limit=1",
      undefined,
      botRes.body.apiKey,
    );
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.events).toEqual([]);

    const [failed] = await invocationsForMessage(sendRes.body.id);
    expect(failed).toEqual(
      expect.objectContaining({
        id: queued.id,
        status: "failed",
        error: expect.stringContaining("Hermes dispatch timed out"),
        responseMessageId: expect.any(String),
      }),
    );
    const botMessages = await botMessagesForConversation(dmRes.body.id, botRes.body.userId);
    expect(botMessages.map((message) => message.content)).toEqual(
      expect.arrayContaining([expect.stringContaining("Hermes dispatch timed out")]),
    );
  });

  test("does not fail a Hermes dispatch after Hermes claims it", async () => {
    const human = await registerUser("RuntimeHermesDispatchRaceOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Dispatch Race",
    );
    const botRes = await createBot(human.token, "RuntimeHermesDispatchRace", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    const sendRes = await req(
      "POST",
      `/messages/${dmRes.body.id}`,
      { content: "Hermes should claim this before the timeout failure wins" },
      human.token,
    );
    expect(sendRes.status).toBe(200);

    const queued = await waitForResult(async () => {
      const rows = await invocationsForMessage(sendRes.body.id);
      return rows.find((row) => row.status === "queued");
    }, "queued Hermes invocation for dispatch timeout race");

    const claimRes = await req(
      "GET",
      "/hermes-platform/events?limit=1",
      undefined,
      botRes.body.apiKey,
    );
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.events).toHaveLength(1);
    expect(claimRes.body.events[0].invocationId).toBe(queued.id);

    await markInvocationDispatchStale(queued.id);

    const failed = await __botRuntimeInternalsForTests.failQueuedHermesDispatch(
      queued.id,
      new Error("Hermes dispatch timed out after 2 minutes"),
    );
    expect(failed).toBe(false);

    const [running] = await invocationsForMessage(sendRes.body.id);
    expect(running).toEqual(
      expect.objectContaining({
        id: queued.id,
        status: "claimed",
        error: null,
        responseMessageId: null,
      }),
    );
    const botMessages = await botMessagesForConversation(dmRes.body.id, botRes.body.userId);
    expect(botMessages.map((message) => message.content)).not.toEqual(
      expect.arrayContaining([expect.stringContaining("Hermes dispatch timed out")]),
    );
  });

  test("keeps concurrent Hermes DM invocations visible in one shared chat", async () => {
    const human = await registerUser("RuntimeHermesContinuityOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Continuity",
    );
    const botRes = await createBot(human.token, "RuntimeHermesContinuity", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    async function sendAndClaim(content: string) {
      const sendRes = await req(
        "POST",
        `/messages/${dmRes.body.id}`,
        { content },
        human.token,
      );
      expect(sendRes.status).toBe(200);
      await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "queued");
      }, `queued Hermes invocation for ${content}`);

      const claimRes = await req("GET", "/hermes-platform/events?limit=1", undefined, botRes.body.apiKey);
      expect(claimRes.status).toBe(200);
      expect(claimRes.body.events).toHaveLength(1);
      return {
        messageId: sendRes.body.id as string,
        invocationId: claimRes.body.events[0].invocationId as string,
        event: claimRes.body.events[0],
      };
    }

    const first = await sendAndClaim("First prompt");
    const second = await sendAndClaim("Second prompt");
    expect(first.event.chatId).toBe(dmRes.body.id);
    expect(second.event.chatId).toBe(dmRes.body.id);

    const firstProgressRes = await req(
      "POST",
      `/hermes-platform/invocations/${first.invocationId}/progress`,
      {
        type: "tool.started",
        status: "running",
        toolCallId: "first-call",
        toolName: "shell",
        label: "First tool",
      },
      botRes.body.apiKey,
    );
    expect(firstProgressRes.status).toBe(200);
    const secondProgressRes = await req(
      "POST",
      `/hermes-platform/invocations/${second.invocationId}/progress`,
      {
        type: "tool.started",
        status: "running",
        toolCallId: "second-call",
        toolName: "shell",
        label: "Second tool",
      },
      botRes.body.apiKey,
    );
    expect(secondProgressRes.status).toBe(200);

    const activeRuntimeRes = await req(
      "GET",
      `/bot-runtime/conversations/${dmRes.body.id}`,
      undefined,
      human.token,
    );
    expect(activeRuntimeRes.status).toBe(200);
    expect(activeRuntimeRes.body.invocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: first.invocationId,
          status: "running",
        }),
        expect.objectContaining({
          id: second.invocationId,
          status: "running",
        }),
      ]),
    );
    expect(activeRuntimeRes.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          invocationId: first.invocationId,
          toolCallId: "first-call",
        }),
        expect.objectContaining({
          invocationId: second.invocationId,
          toolCallId: "second-call",
        }),
      ]),
    );

    const firstMessageRes = await req(
      "POST",
      "/hermes-platform/messages",
      {
        invocationId: first.invocationId,
        content: "First answer",
        complete: false,
      },
      botRes.body.apiKey,
    );
    expect(firstMessageRes.status).toBe(200);
    const firstCompleteRes = await req(
      "POST",
      `/hermes-platform/invocations/${first.invocationId}/completed`,
      { reason: "first run done" },
      botRes.body.apiKey,
    );
    expect(firstCompleteRes.status).toBe(200);

    const afterFirstRuntimeRes = await req(
      "GET",
      `/bot-runtime/conversations/${dmRes.body.id}`,
      undefined,
      human.token,
    );
    expect(afterFirstRuntimeRes.status).toBe(200);
    expect(afterFirstRuntimeRes.body.invocations).not.toContainEqual(
      expect.objectContaining({ id: first.invocationId }),
    );
    expect(afterFirstRuntimeRes.body.invocations).toContainEqual(
      expect.objectContaining({
        id: second.invocationId,
        status: "running",
      }),
    );
    expect(afterFirstRuntimeRes.body.events).toEqual([
      expect.objectContaining({
        invocationId: second.invocationId,
        toolCallId: "second-call",
      }),
    ]);

    expect(await messageContentsForConversation(dmRes.body.id)).toEqual([
      "First prompt",
      "Second prompt",
      "First answer",
    ]);

    const secondCancelRes = await req(
      "POST",
      `/hermes-platform/invocations/${second.invocationId}/cancelled`,
      { reason: "second run stopped" },
      botRes.body.apiKey,
    );
    expect(secondCancelRes.status).toBe(200);

    const afterCancelRuntimeRes = await req(
      "GET",
      `/bot-runtime/conversations/${dmRes.body.id}`,
      undefined,
      human.token,
    );
    expect(afterCancelRuntimeRes.status).toBe(200);
    expect(afterCancelRuntimeRes.body.invocations).not.toContainEqual(
      expect.objectContaining({ id: second.invocationId }),
    );
    expect(afterCancelRuntimeRes.body.events).toEqual([]);
  });

  test("routes Hermes DM task threads to separate Hermes thread ids", async () => {
    const human = await registerUser("RuntimeHermesTaskThreadOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Task Threads",
    );
    const botRes = await createBot(human.token, "RuntimeHermesTaskThreads", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    const firstThreadRes = await req(
      "POST",
      `/conversations/threads/${dmRes.body.id}`,
      { botId: botRes.body.id, title: "First task" },
      human.token,
    );
    const secondThreadRes = await req(
      "POST",
      `/conversations/threads/${dmRes.body.id}`,
      { botId: botRes.body.id, title: "Second task" },
      human.token,
    );
    expect(firstThreadRes.status).toBe(200);
    expect(secondThreadRes.status).toBe(200);
    const renamedSecondThreadRes = await req(
      "PATCH",
      `/conversations/threads/${dmRes.body.id}`,
      { threadId: secondThreadRes.body.id, title: "Renamed second task" },
      human.token,
    );
    expect(renamedSecondThreadRes.status).toBe(200);
    expect(renamedSecondThreadRes.body.title).toBe("Renamed second task");

    const firstThreadPageRes = await req(
      "GET",
      `/conversations/threads/${dmRes.body.id}?limit=1&botId=${botRes.body.id}`,
      undefined,
      human.token,
    );
    expect(firstThreadPageRes.status).toBe(200);
    expect(firstThreadPageRes.body.items).toHaveLength(1);
    expect(firstThreadPageRes.body.hasMore).toBe(true);
    expect(firstThreadPageRes.body.nextCursor).toEqual(expect.any(String));

    const secondThreadPageRes = await req(
      "GET",
      `/conversations/threads/${dmRes.body.id}?limit=1&cursor=${encodeURIComponent(
        firstThreadPageRes.body.nextCursor,
      )}`,
      undefined,
      human.token,
    );
    expect(secondThreadPageRes.status).toBe(200);
    expect(secondThreadPageRes.body.items).toHaveLength(1);
    expect(secondThreadPageRes.body.hasMore).toBe(false);
    expect(secondThreadPageRes.body.nextCursor).toBe(null);
    expect([
      ...firstThreadPageRes.body.items,
      ...secondThreadPageRes.body.items,
    ].map((thread: any) => thread.id).sort()).toEqual([
      firstThreadRes.body.id,
      secondThreadRes.body.id,
    ].sort());

    const botThreadPageRes = await req(
      "GET",
      `/conversations/threads/${dmRes.body.id}?limit=3`,
      undefined,
      botRes.body.apiKey,
    );
    expect(botThreadPageRes.status).toBe(200);
    expect(botThreadPageRes.body.items).toHaveLength(2);

    const invalidCursorRes = await req(
      "GET",
      `/conversations/threads/${dmRes.body.id}?cursor=not-a-cursor`,
      undefined,
      human.token,
    );
    expect(invalidCursorRes.status).toBe(400);

    const branchThreadRes = await req(
      "POST",
      `/conversations/threads/${dmRes.body.id}`,
      {
        botId: botRes.body.id,
        title: "Branch of first task",
        branchFromThreadId: firstThreadRes.body.id,
      },
      human.token,
    );
    expect(branchThreadRes.status).toBe(200);
    expect(branchThreadRes.body).toEqual(
      expect.objectContaining({
        branchPending: true,
        branchFromThreadId: firstThreadRes.body.id,
      }),
    );

    const redisKeyPrefix = `thechat-thread-typing-test-${crypto.randomUUID()}`;
    const serviceBus = new RedisRealtimeBus({ redisKeyPrefix });
    const observerBus = new RedisRealtimeBus({ redisKeyPrefix });
    const realtimeEvents: RealtimeEvent[] = [];
    await setRealtimeBusForTests(serviceBus);
    const unsubscribe = await observerBus.subscribe((event) => {
      realtimeEvents.push(event);
    });

    try {
    async function sendAndClaim(content: string, threadId: string) {
      const sendRes = await req(
        "POST",
        `/messages/${dmRes.body.id}`,
        { content, threadId },
        human.token,
      );
      expect(sendRes.status).toBe(200);
      expect(sendRes.body.threadId).toBe(threadId);
      const invocation = await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "queued");
      }, `queued threaded Hermes invocation for ${content}`);
      expect(invocation.threadId).toBe(threadId);

      const claimRes = await req("GET", "/hermes-platform/events?limit=1", undefined, botRes.body.apiKey);
      expect(claimRes.status).toBe(200);
      expect(claimRes.body.events).toHaveLength(1);
      expect(claimRes.body.events[0].threadId).toBe(threadId);
      expect(claimRes.body.events[0].chatId).toBe(dmRes.body.id);
      expect(claimRes.body.events[0]).not.toHaveProperty("continuity");
      if (threadId !== branchThreadRes.body.id) {
        expect(claimRes.body.events[0]).not.toHaveProperty("sessionIntent");
      }
      return {
        messageId: sendRes.body.id as string,
        invocationId: claimRes.body.events[0].invocationId as string,
        threadId,
        event: claimRes.body.events[0],
      };
    }

    const first = await sendAndClaim("First threaded prompt", firstThreadRes.body.id);
    const second = await sendAndClaim("Second threaded prompt", secondThreadRes.body.id);
    const branch = await sendAndClaim("Branched threaded prompt", branchThreadRes.body.id);
    expect(branch.event.sessionIntent).toEqual(
      expect.objectContaining({
        type: "branch",
        fromThreadId: firstThreadRes.body.id,
        title: "Branch of first task",
      }),
    );

    const typingRes = await req(
      "POST",
      "/hermes-platform/typing",
      {
        invocationId: first.invocationId,
        threadId: first.threadId,
      },
      botRes.body.apiKey,
    );
    expect(typingRes.status).toBe(200);
    const typingRuntimeEvent = await waitForResult(() => {
      const event = realtimeEvents.find(
        (candidate) =>
          candidate.type === "ws.event" &&
          candidate.event.type === "typing" &&
          candidate.event.threadId === first.threadId,
      );
      return Promise.resolve(event);
    }, "threaded Hermes typing realtime event");
    expect(typingRuntimeEvent.type).toBe("ws.event");
    if (typingRuntimeEvent.type !== "ws.event") {
      throw new Error("Expected realtime websocket event");
    }
    expect(typingRuntimeEvent.targetUserIds).toContain(human.user.id);

    const progressRes = await req(
      "POST",
      `/hermes-platform/invocations/${first.invocationId}/progress`,
      {
        type: "tool.started",
        status: "running",
        toolCallId: "first-thread-call",
        toolName: "shell",
      },
      botRes.body.apiKey,
    );
    expect(progressRes.status).toBe(200);
    expect(progressRes.body.event.threadId).toBe(first.threadId);

    const titleProgressRes = await req(
      "POST",
      `/hermes-platform/invocations/${first.invocationId}/progress`,
      {
        type: "session.title",
        payload: { title: "Investigate threaded checkout" },
      },
      botRes.body.apiKey,
    );
    expect(titleProgressRes.status).toBe(200);
    expect(titleProgressRes.body.event.type).toBe("session.title");
    expect(titleProgressRes.body.event.payload.title).toBe("Investigate threaded checkout");

    const titledThreadsRes = await req(
      "GET",
      `/conversations/threads/${dmRes.body.id}?limit=3`,
      undefined,
      human.token,
    );
    expect(titledThreadsRes.status).toBe(200);
    const titledFirstThread = titledThreadsRes.body.items.find(
      (thread: any) => thread.id === first.threadId,
    );
    expect(titledFirstThread).toEqual(
      expect.objectContaining({
        title: "Investigate threaded checkout",
        branchPending: false,
        branchFromThreadId: null,
      }),
    );

    const titleRuntimeEvent = await waitForResult(() => {
      const event = realtimeEvents.find(
        (candidate) =>
          candidate.type === "ws.event" &&
          candidate.event.type === "conversation_thread_updated" &&
          candidate.event.thread.id === first.threadId &&
          candidate.event.thread.title === "Investigate threaded checkout",
      );
      return Promise.resolve(event);
    }, "thread title realtime event");
    expect(titleRuntimeEvent.type).toBe("ws.event");
    if (titleRuntimeEvent.type !== "ws.event") {
      throw new Error("Expected realtime websocket event");
    }
    expect(titleRuntimeEvent.targetUserIds).toContain(human.user.id);

    const runtimeRes = await req(
      "GET",
      `/bot-runtime/conversations/${dmRes.body.id}`,
      undefined,
      human.token,
    );
    expect(runtimeRes.status).toBe(200);
    expect(runtimeRes.body.invocations).toContainEqual(
      expect.objectContaining({
        id: first.invocationId,
        threadId: first.threadId,
        status: "running",
      }),
    );
    expect(runtimeRes.body.invocations).not.toContainEqual(
      expect.objectContaining({ id: second.invocationId }),
    );
    expect(runtimeRes.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          invocationId: first.invocationId,
          threadId: first.threadId,
          toolCallId: "first-thread-call",
        }),
      ]),
    );

    const firstMessageRes = await req(
      "POST",
      "/hermes-platform/messages",
      {
        invocationId: first.invocationId,
        content: "First threaded answer",
      },
      botRes.body.apiKey,
    );
    expect(firstMessageRes.status).toBe(200);

    const firstThreadMessages = await req(
      "GET",
      `/messages/${dmRes.body.id}?threadId=${first.threadId}`,
      undefined,
      human.token,
    );
    expect(firstThreadMessages.status).toBe(200);
    expect(firstThreadMessages.body.map((message: any) => message.content)).toEqual([
      "First threaded prompt",
      "First threaded answer",
    ]);

    const firstCompleteRes = await req(
      "POST",
      `/hermes-platform/invocations/${first.invocationId}/completed`,
      { reason: "first threaded run done" },
      botRes.body.apiKey,
    );
    expect(firstCompleteRes.status).toBe(200);

    const lateTitleRes = await req(
      "POST",
      `/hermes-platform/invocations/${first.invocationId}/progress`,
      {
        type: "session.title",
        payload: { title: "Investigate threaded checkout complete" },
      },
      botRes.body.apiKey,
    );
    expect(lateTitleRes.status).toBe(200);
    expect(lateTitleRes.body).toEqual({ ok: true, event: null });

    const threadsAfterLateTitle = await req(
      "GET",
      `/conversations/threads/${dmRes.body.id}?limit=3`,
      undefined,
      human.token,
    );
    expect(threadsAfterLateTitle.status).toBe(200);
    expect(
      threadsAfterLateTitle.body.items.find((thread: any) => thread.id === first.threadId),
    ).toEqual(expect.objectContaining({ title: "Investigate threaded checkout complete" }));

    const runtimeAfterLateTitle = await req(
      "GET",
      `/bot-runtime/conversations/${dmRes.body.id}`,
      undefined,
      human.token,
    );
    expect(runtimeAfterLateTitle.status).toBe(200);
    expect(runtimeAfterLateTitle.body.invocations).not.toContainEqual(
      expect.objectContaining({ id: first.invocationId }),
    );
    expect(runtimeAfterLateTitle.body.events).not.toContainEqual(
      expect.objectContaining({ invocationId: first.invocationId }),
    );

    const asyncFollowUpRes = await req(
      "POST",
      "/hermes-platform/messages",
      {
        invocationId: first.invocationId,
        threadId: null,
        content: "Async watcher says the AWS SSO login is complete",
        platformMessageId: "threaded-async-follow-up",
      },
      botRes.body.apiKey,
    );
    expect(asyncFollowUpRes.status).toBe(200);
    expect(asyncFollowUpRes.body).toEqual(
      expect.objectContaining({
        threadId: first.threadId,
        duplicate: false,
      }),
    );

    const firstThreadMessagesAfterFollowUp = await req(
      "GET",
      `/messages/${dmRes.body.id}?threadId=${first.threadId}`,
      undefined,
      human.token,
    );
    expect(firstThreadMessagesAfterFollowUp.status).toBe(200);
    expect(firstThreadMessagesAfterFollowUp.body.map((message: any) => message.content)).toEqual([
      "First threaded prompt",
      "First threaded answer",
      "Async watcher says the AWS SSO login is complete",
    ]);

    const newerFirstThread = await sendAndClaim(
      "Newer prompt in the first thread",
      first.threadId,
    );
    expect(newerFirstThread.invocationId).not.toBe(first.invocationId);
    const staleTitleRetryRes = await req(
      "POST",
      `/hermes-platform/invocations/${first.invocationId}/progress`,
      {
        type: "session.title",
        payload: { title: "Obsolete title from the first invocation" },
      },
      botRes.body.apiKey,
    );
    expect(staleTitleRetryRes.status).toBe(200);
    expect(staleTitleRetryRes.body).toEqual({ ok: true, event: null });
    const threadsAfterStaleTitle = await req(
      "GET",
      `/conversations/threads/${dmRes.body.id}?limit=3`,
      undefined,
      human.token,
    );
    expect(
      threadsAfterStaleTitle.body.items.find((thread: any) => thread.id === first.threadId),
    ).toEqual(expect.objectContaining({ title: "Investigate threaded checkout complete" }));

    const secondThreadMessages = await req(
      "GET",
      `/messages/${dmRes.body.id}?threadId=${second.threadId}`,
      undefined,
      human.token,
    );
    expect(secondThreadMessages.status).toBe(200);
    expect(secondThreadMessages.body.map((message: any) => message.content)).toEqual([
      "Second threaded prompt",
    ]);

    const generalProactiveRes = await req(
      "POST",
      "/hermes-platform/messages",
      {
        conversationId: dmRes.body.id,
        content: "General proactive note",
      },
      botRes.body.apiKey,
    );
    expect(generalProactiveRes.status).toBe(200);
    expect(generalProactiveRes.body).toEqual(
      expect.objectContaining({
        messageId: expect.any(String),
        threadId: null,
        duplicate: false,
      }),
    );

    const generalMessages = await req(
      "GET",
      `/messages/${dmRes.body.id}?unthreaded=true`,
      undefined,
      human.token,
    );
    expect(generalMessages.status).toBe(200);
    expect(generalMessages.body.map((message: any) => message.content)).toEqual([
      "General proactive note",
    ]);
    } finally {
      await unsubscribe();
      await observerBus.close();
      await closeRealtimeBusForTests();
    }
  });

  test("Hermes platform supports regular bot webhook delivery while polling remains available", async () => {
    let receivedAuthorization = "";
    let receivedTimestamp = "";
    let receivedSignature = "";
    let receivedBody = "";
    const webhook = startWebhookServer((request, body) => {
      receivedAuthorization = request.headers.get("authorization") ?? "";
      receivedTimestamp = request.headers.get("x-webhook-timestamp") ?? "";
      receivedSignature = request.headers.get("x-webhook-signature") ?? "";
      receivedBody = body;
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json" },
      });
    });
    const human = await registerUser("RuntimeHermesWebhookOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Platform Webhook",
    );
    const botRes = await createBot(human.token, "RuntimeHermesWebhook", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const registerRes = await req(
      "POST",
      "/bots/me/webhook",
      { url: webhook.url },
      botRes.body.apiKey,
    );
    expect(registerRes.status).toBe(200);
    expect(registerRes.body.webhookUrl).toBe(webhook.url);
    expect(registerRes.body.webhookSecret).toStartWith("whsec_");

    const pollingRes = await req("GET", "/hermes-platform/events?limit=1", undefined, botRes.body.apiKey);
    expect(pollingRes.status).toBe(200);
    expect(pollingRes.body.events).toEqual([]);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    try {
      await startBotWorkerForTest();
      const sendRes = await req(
        "POST",
        `/messages/${dmRes.body.id}`,
        { content: "Handle this over the platform webhook" },
        human.token,
      );
      expect(sendRes.status).toBe(200);

      const delivery = await waitForResult(async () => {
        return webhook.requests.find((request) => request.payload.event?.messageId === sendRes.body.id);
      }, "Hermes platform webhook event");

      expect(receivedAuthorization).toBe("");
      expect(receivedTimestamp).toMatch(/^\d+$/);
      expect(receivedSignature).toBe(
        crypto
          .createHmac("sha256", registerRes.body.webhookSecret)
          .update(`${receivedTimestamp}.${receivedBody}`)
          .digest("hex"),
      );
      expect(delivery.payload.type).toBe("thechat.hermes_platform.event");
      expect(delivery.payload.event.text).toBe("Handle this over the platform webhook");
      expect(delivery.payload.event).not.toHaveProperty("quote");
      expect(delivery.payload.event).not.toHaveProperty("instructions");
      expect(delivery.payload.event.bot.id).toBe(botRes.body.id);
      const invocation = await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "claimed");
      }, "acknowledged Hermes webhook invocation");
      expect(invocation.status).toBe("claimed");
    } finally {
      webhook.stop();
    }
  });

  test("Hermes webhook retries reuse the exact persisted body after mutable state changes", async () => {
    await closeBotRuntimeForTests();
    const deliveryHeaders: Array<{ timestamp: string; signature: string }> = [];
    let botUserId = "";
    let conversationId = "";
    const webhook = startWebhookServer(async (request) => {
      deliveryHeaders.push({
        timestamp: request.headers.get("x-webhook-timestamp") ?? "",
        signature: request.headers.get("x-webhook-signature") ?? "",
      });
      if (deliveryHeaders.length === 1) {
        await db.update(users).set({ name: "Renamed after first attempt" }).where(eq(users.id, botUserId));
        await db
          .update(conversations)
          .set({ name: "Renamed conversation after first attempt" })
          .where(eq(conversations.id, conversationId));
        return new Response("retry", { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json" },
      });
    });
    const human = await registerUser("RuntimeHermesStableRetryOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Stable Retry",
    );
    const botRes = await createBot(human.token, "StableRetryHermes", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);
    botUserId = botRes.body.userId;

    const registerRes = await req(
      "POST",
      "/bots/me/webhook",
      { url: webhook.url },
      botRes.body.apiKey,
    );
    expect(registerRes.status).toBe(200);
    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);
    conversationId = dmRes.body.id;

    try {
      await startBotWorkerForTest();
      const sendRes = await req(
        "POST",
        `/messages/${conversationId}`,
        { content: "Retry this exact signed body" },
        human.token,
      );
      expect(sendRes.status).toBe(200);

      // The second attempt is a queue retry: pg-boss backs off 2-4 s (jittered
      // doubling of retryDelay 2 s) before the worker's next poll, so it can land
      // after waitForResult's 5 s default.
      await waitForResult(
        async () => (webhook.requests.length >= 2 ? webhook.requests[1] : null),
        "second Hermes webhook delivery attempt",
        15_000,
      );
      expect(webhook.requests[0].body).toBe(webhook.requests[1].body);
      expect(webhook.requests[0].payload.event.bot.name).toBe("StableRetryHermes");
      expect(webhook.requests[1].payload.event.bot.name).toBe("StableRetryHermes");
      for (const [index, headers] of deliveryHeaders.entries()) {
        expect(headers.signature).toBe(
          crypto
            .createHmac("sha256", registerRes.body.webhookSecret)
            .update(`${headers.timestamp}.${webhook.requests[index].body}`)
            .digest("hex"),
        );
      }
      const invocation = await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "claimed");
      }, "acknowledged Hermes webhook invocation");
      expect(invocation.status).toBe("claimed");
    } finally {
      webhook.stop();
      await closeBotRuntimeForTests();
    }
  });

  test("Hermes platform webhook delivery is performed by the bot worker", async () => {
    await closeBotRuntimeForTests();

    let acknowledge!: () => void;
    const acknowledgement = new Promise<void>((resolve) => { acknowledge = resolve; });
    const webhook = startWebhookServer(async () => {
      await acknowledgement;
      return new Response("ok");
    });
    const human = await registerUser("RuntimeHermesWorkerWebhookOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Worker Webhook",
    );
    const botRes = await createBot(human.token, "RuntimeHermesWorkerWebhook", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const registerRes = await req(
      "POST",
      "/bots/me/webhook",
      { url: webhook.url },
      botRes.body.apiKey,
    );
    expect(registerRes.status).toBe(200);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    try {
      const sendRes = await req(
        "POST",
        `/messages/${dmRes.body.id}`,
        { content: "Deliver this through the bot worker" },
        human.token,
      );
      expect(sendRes.status).toBe(200);

      await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "queued");
      }, "queued Hermes webhook invocation");
      await sleep(150);
      expect(webhook.requests).toHaveLength(0);

      await startBotWorkerForTest();
      const delivery = await waitForResult(async () => {
        return webhook.requests.find((request) => request.payload.event?.messageId === sendRes.body.id);
      }, "worker-delivered Hermes webhook event");

      expect(delivery.payload.type).toBe("thechat.hermes_platform.event");
      expect(delivery.payload.event.text).toBe("Deliver this through the bot worker");
      // Receipt precedes the HTTP acknowledgement and the worker's DB commit.
      // Gate the response to prove that ordering instead of racing a fast host.
      const [delivering] = await invocationsForMessage(sendRes.body.id);
      expect(delivering.status).toBe("running");
      acknowledge();
      const invocation = await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "claimed");
      }, "acknowledged Hermes webhook invocation");
      expect(invocation.status).toBe("claimed");
    } finally {
      acknowledge();
      webhook.stop();
      await closeBotRuntimeForTests();
    }
  });

  test("Hermes platform webhook delivery does not claim stale queued dispatches", async () => {
    await closeBotRuntimeForTests();

    const webhook = startWebhookServer();
    const human = await registerUser("RuntimeHermesWorkerWebhookTimeoutOwner");
    const { workspaceId } = await createWorkspaceWithGeneralChannel(
      human.token,
      "Runtime Hermes Worker Webhook Timeout",
    );
    const botRes = await createBot(human.token, "RuntimeHermesWorkerWebhookTimeout", undefined, {
      kind: "hermes",
      workspaceId,
    });
    expect(botRes.status).toBe(200);

    const registerRes = await req(
      "POST",
      "/bots/me/webhook",
      { url: webhook.url },
      botRes.body.apiKey,
    );
    expect(registerRes.status).toBe(200);

    const dmRes = await req(
      "POST",
      "/conversations/dm",
      { workspaceId, otherUserId: botRes.body.userId },
      human.token,
    );
    expect(dmRes.status).toBe(200);

    try {
      const sendRes = await req(
        "POST",
        `/messages/${dmRes.body.id}`,
        { content: "Do not deliver this stale webhook task" },
        human.token,
      );
      expect(sendRes.status).toBe(200);

      const queued = await waitForResult(async () => {
        const rows = await invocationsForMessage(sendRes.body.id);
        return rows.find((row) => row.status === "queued");
      }, "queued stale Hermes webhook invocation");
      await markInvocationDispatchStale(queued.id);

      await startBotWorkerForTest();
      const failed = await waitForResult(async () => {
        const [row] = await invocationsForMessage(sendRes.body.id);
        return row?.status === "failed" ? row : null;
      }, "stale Hermes webhook dispatch failure");

      expect(failed).toEqual(
        expect.objectContaining({
          id: queued.id,
          status: "failed",
          error: expect.stringContaining("Hermes dispatch timed out"),
          responseMessageId: expect.any(String),
        }),
      );
      expect(webhook.requests).toHaveLength(0);
    } finally {
      webhook.stop();
      await closeBotRuntimeForTests();
    }
  });
});

describe("Bots: @mention webhook", () => {
  test("webhook receives payload with valid signature when bot is @mentioned", async () => {
    const human = await registerUser("WebhookOwner");

    // Set up a mock webhook server
    let receivedPayload: any = null;
    let receivedHeaders: Record<string, string> = {};
    let receivedBody: string = "";
    let webhookSecret: string = "";
    const webhookPromise = new Promise<void>((resolve) => {
      const server = Bun.serve({
        port: 0, // random available port
        async fetch(request) {
          receivedBody = await request.text();
          receivedPayload = JSON.parse(receivedBody);
          receivedHeaders = {
            "x-webhook-timestamp":
              request.headers.get("x-webhook-timestamp") ?? "",
            "x-webhook-signature":
              request.headers.get("x-webhook-signature") ?? "",
          };
          resolve();
          // Schedule server stop for next tick
          setTimeout(() => server.stop(), 0);
          return new Response("ok");
        },
      });

      const webhookUrl = `http://localhost:${server.port}/webhook`;

      // Run the test flow
      (async () => {
        // Create workspace
        const wsRes = await req(
          "POST",
          "/workspaces/create",
          { name: "Webhook WS" },
          human.token
        );
        createdWorkspaceIds.push(wsRes.body.id);

        // Create bot with webhook URL
        const botRes = await createBot(
          human.token,
          "WebhookBot",
          webhookUrl
        );

        // Store the secret for verification
        webhookSecret = botRes.body.webhookSecret;

        // Add bot to workspace
        await req(
          "POST",
          `/bots/${botRes.body.id}/workspaces`,
          { workspaceId: wsRes.body.id },
          human.token
        );

        // Get the general channel
        const detailRes = await req(
          "GET",
          `/workspaces/${wsRes.body.id}`,
          undefined,
          human.token
        );
        const channelId = detailRes.body.channels[0].id;

        // Send a message mentioning the bot
        await startBotWorkerForTest();
        await req(
          "POST",
          `/messages/${channelId}`,
          { content: "Hey @WebhookBot what do you think?" },
          human.token
        );
      })();
    });

    // Wait for webhook to be called (timeout 5s)
    await Promise.race([
      webhookPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Webhook timeout")), 5000)
      ),
    ]);

    expect(receivedPayload).not.toBeNull();
    expect(receivedPayload.event).toBe("mention");
    expect(receivedPayload.message.content).toBe(
      "Hey @WebhookBot what do you think?"
    );
    expect(receivedPayload.message.quote).toBeNull();
    expect(receivedPayload.bot.name).toBe("WebhookBot");
    expect(receivedPayload.conversation).toBeDefined();
    expect(receivedPayload.workspace).toBeDefined();
    expect(receivedPayload.workspace.name).toBe("Webhook WS");

    // Verify signature headers are present
    expect(receivedHeaders["x-webhook-timestamp"]).toBeTruthy();
    expect(receivedHeaders["x-webhook-signature"]).toBeTruthy();

    // Verify the signature is correct
    const timestamp = receivedHeaders["x-webhook-timestamp"];
    const signedContent = `${timestamp}.${receivedBody}`;
    const expectedSignature = crypto
      .createHmac("sha256", webhookSecret)
      .update(signedContent)
      .digest("hex");
    expect(receivedHeaders["x-webhook-signature"]).toBe(expectedSignature);
  });
});

describe("Bots: quote delivery", () => {
  test("a webhook mention carries the whole quoted message separately from its content", async () => {
    const webhook = startWebhookServer();
    try {
      const human = await registerUser("QuoteWebhookOwner");
      const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(human.token, "Webhook quotes");
      const bot = await createBot(human.token, "QuoteWebhookBot", webhook.url);
      expect(bot.status).toBe(200);
      await addBotToWorkspace(bot.body.id, workspaceId, human.token);

      const text = "The review starts on Thursday.";
      const source = await req("POST", `/messages/${channelId}`, { content: text }, human.token);
      expect(source.status).toBe(200);
      const content = "@QuoteWebhookBot what should we prepare?";
      const reply = await req("POST", `/messages/${channelId}`, {
        content, quote: { messageId: source.body.id },
      }, human.token);
      expect(reply.status).toBe(200);
      await startBotWorkerForTest();
      const delivered = await waitForResult(async () =>
        webhook.requests.find(r => r.payload.message?.id === reply.body.id), "quoted webhook mention");
      expect(delivered.payload.message.content).toBe(content);
      expect(delivered.payload.message.quote).toEqual({
        text, messageId: source.body.id, senderId: human.user.id, senderName: human.user.name,
      });
    } finally {
      webhook.stop();
    }
  });

  test("Hermes polling attributes only a selection supported by the quoted message", async () => {
    const { human, botRes, conversationId } = await createHermesInteractionFixture("QuotePoll");
    const source = await req("POST", "/hermes-platform/messages", {
      conversationId, content: "The review starts **on** [Thursday](https://internal.invalid/secret).",
    }, botRes.body.apiKey);
    expect(source.status).toBe(200);
    const messageId = source.body.messageId;
    const prompt = "Can we reschedule?";
    for (const [text, attributed] of [["on Thursday", true], ["on Saturday", false], ["internal.invalid/secret", false]] as const) {
      const reply = await req("POST", `/messages/${conversationId}`, {
        content: prompt, quote: { messageId, text },
      }, human.token);
      expect(reply.status).toBe(200);
      await waitForResult(async () => (await invocationsForMessage(reply.body.id))[0], "queued quoted reply");
      const claim = await req("GET", "/hermes-platform/events?limit=1", undefined, botRes.body.apiKey);
      expect(claim.status).toBe(200);
      expect(claim.body.events).toHaveLength(1);
      const [event] = claim.body.events;
      expect(event.messageId).toBe(reply.body.id);
      expect(event.text).toBe(prompt);
      expect(event.quote).toEqual({
        text, messageId, senderId: attributed ? botRes.body.userId : null,
        senderName: attributed ? botRes.body.name : null,
      });
      const [row] = await db.select({ request: botInvocations.requestJson }).from(botInvocations)
        .where(eq(botInvocations.id, event.invocationId));
      expect(JSON.stringify(row.request)).not.toContain(text);
    }
  });

  test("a Hermes webhook retry drops a deleted quote without changing the rest of the signed event", async () => {
    let sourceDeleted!: () => void;
    const deletionGate = new Promise<void>(resolve => { sourceDeleted = resolve; });
    let attempts = 0;
    const webhook = startWebhookServer(async () => {
      if (++attempts <= 2) {
        if (attempts === 2) await deletionGate;
        return new Response("retry", { status: 503 });
      }
      return new Response("ok");
    });
    try {
      const { human, botRes, conversationId, webhookSecret } = await createHermesInteractionFixture("QuoteRetry", webhook.url);
      const text = "The old review date was Thursday.";
      const source = await req("POST", "/hermes-platform/messages", { conversationId, content: text }, botRes.body.apiKey);
      expect(source.status).toBe(200);
      const messageId = source.body.messageId;
      const reply = await req("POST", `/messages/${conversationId}`, {
        content: "What is the new date?", quote: { messageId },
      }, human.token);
      expect(reply.status).toBe(200);
      await startBotWorkerForTest();
      const first = await waitForResult(async () => webhook.requests[0], "first quoted Hermes delivery");
      expect(first.payload.event.messageId).toBe(reply.body.id);
      const { quote, ...baseEvent } = first.payload.event;
      expect(quote).toEqual({ text, messageId, senderId: botRes.body.userId, senderName: botRes.body.name });
      const unchanged = await waitForResult(async () => webhook.requests[1], "Hermes retry with live quote", 15_000);
      expect(unchanged.body).toBe(first.body);

      // The inspector includes requestJson, including the worker's durable retry body.
      const [row] = await db.select({ request: botInvocations.requestJson }).from(botInvocations)
        .where(eq(botInvocations.id, baseEvent.invocationId));
      expect(JSON.stringify(row.request)).not.toContain(text);
      const deletion = await req("DELETE", `/messages/${conversationId}/${messageId}`, undefined, botRes.body.apiKey);
      expect(deletion.status).toBe(200);
      sourceDeleted();
      const retry = await waitForResult(async () => webhook.requests[2], "Hermes retry after quote deletion", 15_000);
      expect(retry.payload).toEqual({ ...first.payload, event: baseEvent });
      for (const attempt of [first, unchanged, retry]) {
        const timestamp = attempt.headers["x-webhook-timestamp"];
        expect(attempt.headers["x-webhook-signature"]).toBe(
          crypto.createHmac("sha256", webhookSecret!).update(`${timestamp}.${attempt.body}`).digest("hex"),
        );
      }
    } finally {
      sourceDeleted();
      webhook.stop();
    }
  });
});

describe("Bots: forward delivery", () => {
  // The destination bots are not participants in the source channel. Only the
  // selected message is copied, not the private message that it quotes.
  async function privateSource(workspaceId: string, forwarderToken: string, text: string) {
    const author = await registerUser("ForwardAuthor");
    await db.insert(workspaceMembers).values({ workspaceId, userId: author.user.id, role: "member" });
    const channel = await req("POST", "/conversations/channel", {
      workspaceId, name: "private-source", isPrivate: true, memberIds: [author.user.id],
    }, forwarderToken);
    expect(channel.status).toBe(200);
    const path = `/messages/${channel.body.id}`;
    const privateText = `Not being forwarded: ${crypto.randomUUID()}`;
    const quoted = await req("POST", path, { content: privateText }, author.token);
    expect(quoted.status).toBe(200);
    const source = await req("POST", path, { content: text, quote: { messageId: quoted.body.id } }, author.token);
    expect(source.status).toBe(200);
    return { path: `${path}/${source.body.id}`, author, privateText };
  }

  async function forward(sourcePath: string, destinationConversationId: string, token: string, comment?: string) {
    const sent = await req("POST", `${sourcePath}/forward`, {
      destinationConversationId, comment, clientMessageId: crypto.randomUUID(),
    }, token);
    expect(sent.status).toBe(200);
    return sent.body.id as string;
  }

  test("ordinary webhook gets the destination comment and the saved text, not the source quote or its mention targets", async () => {
    await closeBotRuntimeForTests();
    const webhook = startWebhookServer();
    try {
      const human = await registerUser("ForwardWebhookOwner");
      const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(human.token, "Forward webhook");
      const bot = await createBot(human.token, "ForwardWebhook", webhook.url);
      const other = await createBot(human.token, "SourceOnlyBot", webhook.url);
      await addBotToWorkspace(bot.body.id, workspaceId, human.token);
      await addBotToWorkspace(other.body.id, workspaceId, human.token);
      const text = "Notes for @SourceOnlyBot:\n  keep the indentation.";
      const source = await privateSource(workspaceId, human.token, text);
      const comment = "@ForwardWebhook review this";
      const messageId = await forward(source.path, channelId, human.token, comment);
      const [job] = await db.select({ targetBotIds: sql<string[]>`${eventOutbox.event}->'payload'->'targetBotIds'` }).from(eventOutbox)
        .where(and(eq(eventOutbox.aggregateId, messageId), eq(eventOutbox.eventType, "chat.message.sent")));
      expect(job?.targetBotIds).toEqual([bot.body.id]);

      // A destination edit can replace the comment with parts-v1 before delivery.
      const parts = [{ type: "reference", refType: "user", refId: bot.body.userId }, { type: "text", text: " review this" }] as const;
      const edit = await req("PATCH", `/messages/${channelId}/${messageId}`, { contentFormat: "parts-v1", parts }, human.token);
      expect(edit.status).toBe(200);
      expect((await req("DELETE", source.path, undefined, source.author.token)).status).toBe(200);
      await startBotWorkerForTest();
      const delivery = await waitForResult(async () => webhook.requests.find(r => r.payload.message?.id === messageId), "ordinary forward");
      const block = `\n\nForwarded from ${source.author.user.name}:\n${text}`;
      expect(delivery.payload.message).toMatchObject({
        conversationId: channelId, senderId: human.user.id, content: comment + block, quote: null, contentFormat: "parts-v1",
      });
      const deliveredParts: StoredChatPart[] = delivery.payload.message.parts;
      expect(projectPartsContent(deliveredParts)).toBe(comment + block);
      expect(deliveredParts.filter(part => part.type === "reference")).toEqual([
        { ...parts[0], label: bot.body.name, targetType: "bot" },
      ]);
      expect(delivery.body).not.toContain(source.privateText);
    } finally { webhook.stop(); }
  });

  test("Hermes polling and webhook delivery preserve the forwarded text without stripping mentions inside it", async () => {
    const { workspaceId, conversationId, human, botRes } = await createHermesInteractionFixture("Forward");
    const text = `Pass this on to @${botRes.body.name}:\n  the original wording matters.`;
    const source = await privateSource(workspaceId, human.token, text);
    const block = `Forwarded from ${source.author.user.name}:\n${text}`;
    const polledId = await forward(source.path, conversationId, human.token);
    await waitForResult(async () => (await invocationsForMessage(polledId))[0], "queued commentless forward");
    const poll = await req("GET", "/hermes-platform/events?limit=1", undefined, botRes.body.apiKey);
    expect(poll.status).toBe(200);
    expect(poll.body.events).toHaveLength(1);
    expect(poll.body.events[0]).toMatchObject({ messageId: polledId, text: block, conversation: { id: conversationId } });
    expect(poll.body.events[0]).not.toHaveProperty("quote");
    expect(JSON.stringify(poll.body)).not.toContain(source.privateText);

    const webhook = startWebhookServer();
    try {
      expect((await req("POST", "/bots/me/webhook", { url: webhook.url }, botRes.body.apiKey)).status).toBe(200);
      await startBotWorkerForTest();
      const sentId = await forward(source.path, conversationId, human.token, `@${botRes.body.name} summarize this`);
      const delivery = await waitForResult(async () => webhook.requests.find(r => r.payload.event?.messageId === sentId), "Hermes forward");
      expect(delivery.payload.type).toBe("thechat.hermes_platform.event");
      expect(delivery.payload.event.text).toBe(`summarize this\n\n${block}`);
      expect(delivery.payload.event).not.toHaveProperty("quote");
      expect(delivery.body).not.toContain(source.privateText);
    } finally { webhook.stop(); }
  });
});

describe("Bots: background isolation", () => {
  test('invocation creation rolls back if durable dispatch enqueue fails, and redelivery deduplicates both',async()=>{
    await closeDomainEventRuntime();await closeBotRuntimeForTests();
    try {
      const human=await registerUser('Atomic dispatch owner');
      const {workspaceId,channelId}=await createWorkspaceWithGeneralChannel(human.token,'Atomic dispatch WS');
      const bot=await createBot(human.token,'AtomicBot','http://127.0.0.1:9/unused');
      await addBotToWorkspace(bot.body.id,workspaceId,human.token);
      const sent=await req('POST',`/messages/${channelId}`,{content:'@AtomicBot hello'},human.token);
      expect(sent.status).toBe(200);
      const event=createChatMessageSentV1({messageId:sent.body.id,conversationId:channelId,targetBotIds:[bot.body.id],messageKind:'user',automationDepth:0,senderId:human.user.id,senderType:'human',workspaceId});
      await db.execute(sql`create function public.test_reject_dispatch() returns trigger language plpgsql as $$ begin if new.name='bot.dispatch' then raise exception 'synthetic dispatch unavailable'; end if; return new; end $$`);
      await db.execute(sql`create trigger test_reject_dispatch before insert on pgboss.job for each row execute function public.test_reject_dispatch()`);
      try {
        await expect(createChatMessageSentHandler().handle(event)).rejects.toThrow();
        expect(await db.select().from(botInvocations).where(eq(botInvocations.triggerMessageId,sent.body.id))).toHaveLength(0);
      } finally {
        await db.execute(sql`drop trigger test_reject_dispatch on pgboss.job`);await db.execute(sql`drop function public.test_reject_dispatch()`);
      }
      await createChatMessageSentHandler().handle(event);await createChatMessageSentHandler().handle(event);
      const rows=await db.select().from(botInvocations).where(eq(botInvocations.triggerMessageId,sent.body.id));expect(rows).toHaveLength(1);
      expect((await db.execute(sql`select id from pgboss.job where name='bot.dispatch' and data->'message'->'payload'->>'invocationId'=${rows[0].id}`)).length).toBe(1);
    } finally {await startDomainEventRuntime();}
  });

  test("a bot mention is delivered while an attachment check is stuck on storage", async () => {
    // Production incident: one attachment validation waited 217 s on S3 and
    // every bot trigger queued behind it. The attachment lane must not delay
    // chat events, whatever happens to storage.
    const storage = createStuckStorage();
    setAttachmentObjectStoreForTests(storage.store);
    const webhook = startWebhookServer();
    try {
      const human = await registerUser("IsolationOwner");
      const { workspaceId, channelId } = await createWorkspaceWithGeneralChannel(
        human.token,
        "Isolation WS",
      );
      const bot = await createBot(human.token, "IsolationBot", webhook.url);
      await addBotToWorkspace(bot.body.id, workspaceId, human.token);
      await startBotWorkerForTest();

      const attachmentId = crypto.randomUUID();
      const now = new Date();
      await db.insert(attachments).values({
        id: attachmentId,
        conversationId: channelId,
        uploaderId: human.user.id,
        fileName: "deep-dive.docx",
        declaredMediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        declaredSizeBytes: 1_234,
        declaredChecksumSha256: "a".repeat(64),
        status: "processing",
        quarantineKey: `quarantine/${attachmentId}`,
        quarantineVersionId: "quarantine-v1",
        cleanKey: `clean/${attachmentId}`,
        uploadExpiresAt: new Date(now.getTime() + 300_000),
        expiresAt: new Date(now.getTime() + 86_400_000),
        processingAt: now,
      });
      await enqueueDomainEvent(
        db,
        createAttachmentLifecycleEvent(
          ATTACHMENT_VALIDATION_REQUESTED,
          attachmentId,
          human.user.id,
        ),
        { partitionKey: `attachment:${attachmentId}` },
      );
      await waitForResult(
        async () => (storage.stuckCalls() > 0 ? true : null),
        "attachment validation to reach storage",
      );

      const sentAt = Date.now();
      const sendRes = await req(
        "POST",
        `/messages/${channelId}`,
        { content: "@IsolationBot are you there?" },
        human.token,
      );
      expect(sendRes.status).toBe(200);
      const delivery = await waitForResult(
        async () =>
          webhook.requests.find(
            (request) => request.payload.message?.id === sendRes.body.id,
          ),
        "bot webhook delivery during a stuck attachment check",
      );
      expect(delivery.payload.bot.id).toBe(bot.body.id);
      expect(Date.now() - sentAt).toBeLessThan(5_000);
      expect(storage.released()).toBe(false);

      // Unstick storage; the attachment then finishes normally (rejected,
      // because the fake object does not match).
      storage.release();
      const [settled] = await waitForResult(async () => {
        const rows = await db
          .select({ status: attachments.status })
          .from(attachments)
          .where(eq(attachments.id, attachmentId));
        return rows[0]?.status === "rejected" ? rows : null;
      }, "attachment validation to finish after storage recovers");
      expect(settled?.status).toBe("rejected");
    } finally {
      storage.release();
      setAttachmentObjectStoreForTests(null);
      webhook.stop();
    }
  });
});

/**
 * Fake storage whose worker-side reads hang (until released or aborted).
 * API-side calls (no abort signal) are never made by this test.
 */
function createStuckStorage() {
  let releaseGate!: () => void;
  let isReleased = false;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let stuck = 0;
  const wait = (signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      stuck += 1;
      gate.then(resolve);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const unused = async (): Promise<never> => {
    throw new Error("not used by this test");
  };
  const store: ObjectStore = {
    createUploadRequest: unused,
    createDownloadRequest: unused,
    async headObject(input) {
      await wait(input.signal);
      return null;
    },
    async getObject(input) {
      await wait(input.signal);
      throw new Error("not used by this test");
    },
    copyObject: unused,
    async deleteObject() {},
  };
  return {
    store,
    stuckCalls: () => stuck,
    released: () => isReleased,
    release() {
      isReleased = true;
      releaseGate();
    },
  };
}
