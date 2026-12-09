import { afterAll, expect, test } from "bun:test";
import type { WsServerEvent } from "@thechat/shared";
import { eq, inArray, or } from "drizzle-orm";
import { Elysia } from "elysia";
import { queueJobs } from "../async/job-schema";
import { activityRoutes } from "../activity";
import { authRoutes } from "../auth";
import { botRoutes } from "../bots";
import { conversationRoutes } from "../conversations";
import { db } from "../db";
import { messageQuotes, users, workspaces } from "../db/schema";
import { inviteRoutes } from "../invites";
import { searchRoutes } from "../search";
import { workspaceRoutes } from "../workspaces";
import { wsRoutes } from "../ws";
import { messageRoutes } from "./index";

const app = new Elysia().use(authRoutes).use(workspaceRoutes).use(inviteRoutes)
  .use(conversationRoutes).use(botRoutes).use(messageRoutes).use(searchRoutes).use(activityRoutes);
const userIds: string[] = [], workspaceIds: string[] = [];
afterAll(async () => {
  await db.delete(queueJobs).where(or(inArray(queueJobs.actorId, userIds), inArray(queueJobs.tenantId, workspaceIds)));
  await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
  await db.delete(users).where(inArray(users.id, userIds));
});

async function request(method: string, path: string, token?: string, body?: unknown, status = 200) {
  const response = await app.handle(new Request(`http://localhost${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: JSON.stringify(body),
  }));
  expect(response.status, `${method} ${path}`).toBe(status);
  return response.json();
}

async function register(name: string) {
  const email = `quotes-${crypto.randomUUID()}@test.com`;
  const result = await request("POST", "/auth/register", undefined, { name, email, password: "password123" });
  userIds.push(result.user.id);
  return { id: result.user.id as string, token: result.accessToken as string, email };
}

async function fixture() {
  const alice = { ...await register("Alice"), name: "Alice" }, bob = { ...await register("Bob"), name: "Bob" };
  const { id: workspaceId } = await request("POST", "/workspaces/create", alice.token, { name: "Quotes" });
  workspaceIds.push(workspaceId);
  const invite = await request("POST", "/invites/create", alice.token, { workspaceId, email: bob.email });
  await request("POST", "/invites/accept", bob.token, { inviteId: invite.id });
  const { channels } = await request("GET", `/workspaces/${workspaceId}`, alice.token);
  const channelId: string = channels.find((c: { name: string }) => c.name === "general").id;
  return { alice, bob, workspaceId, channelId };
}

type Author = { id: string; name: string };
function available(messageId: string, kind: "selection" | "whole", text: string, author: Author) {
  return { messageId, kind, text, status: "available", sourceEditedAt: null, senderId: author.id, senderName: author.name };
}
const deletedSource = { status: "deleted", text: null, sourceEditedAt: null, senderId: null, senderName: null };

test("whole quotes follow source edits; selections are withheld; deleting the source keeps neither text", async () => {
  const { alice, bob, channelId } = await fixture();
  const path = `/messages/${channelId}`;
  const source = await request("POST", path, alice.token, { content: "The meeting starts at noon." });
  expect(source.quote).toBeNull();
  const wholeSend = { content: "Thanks", clientMessageId: crypto.randomUUID(), quote: { messageId: source.id } };
  const selectionSend = { content: "I'll be there", clientMessageId: crypto.randomUUID(),
    quote: { messageId: source.id, text: "at noon" } };
  const whole = await request("POST", path, bob.token, wholeSend);
  const selection = await request("POST", path, bob.token, selectionSend);

  // Compare independent history/context reads and replays to the same wire contract,
  // not to one another: two readers could otherwise agree on the same stale text.
  async function checkQuotes(expectedWhole: object, expectedSelection: object) {
    const expected = [{ id: whole.id, quote: expectedWhole }, { id: selection.id, quote: expectedSelection }];
    const history = await request("GET", path, alice.token);
    const context = await request("GET", `/search/messages/${selection.id}/context`, alice.token);
    const hits = await request("GET", `/search/messages?q=there&conversationId=${channelId}`, alice.token);
    expect(hits.results).toMatchObject([expected[1]]);
    const activity = await request("GET", "/activity", alice.token);
    expect(activity.items.find((item: { conversationId: string }) => item.conversationId === channelId)
      ?.latestMessage).toMatchObject(expected[1]);
    for (const rows of [history, context.messages]) {
      for (const item of expected) {
        expect(rows.find((row: { id: string }) => row.id === item.id)?.quote).toEqual(item.quote);
      }
    }
    expect(await request("POST", path, bob.token, wholeSend)).toMatchObject(expected[0]);
    expect(await request("POST", path, bob.token, selectionSend)).toMatchObject(expected[1]);
  }
  const initialWhole = available(source.id, "whole", source.content, alice);
  const initialSelection = available(source.id, "selection", "at noon", alice);
  expect(whole.quote).toEqual(initialWhole);
  expect(selection.quote).toEqual(initialSelection);
  await checkQuotes(initialWhole, initialSelection);

  const edit = await request("PATCH", `${path}/${source.id}`, alice.token, { content: "Moved to Friday." });
  expect(new Date(edit.editedAt).toISOString()).toBe(edit.editedAt);
  await checkQuotes(
    { ...initialWhole, status: "edited", sourceEditedAt: edit.editedAt, text: "Moved to Friday." },
    { ...initialSelection, status: "edited", sourceEditedAt: edit.editedAt, text: null },
  );
  await request("DELETE", `${path}/${source.id}`, alice.token);
  await checkQuotes(
    { ...initialWhole, ...deletedSource },
    { ...initialSelection, ...deletedSource },
  );
  // A replay succeeds, but a new quote cannot refer to the now-missing source.
  await request("POST", path, bob.token, { ...wholeSend, clientMessageId: crypto.randomUUID() }, 400);
  expect((await request("GET", path, bob.token)).map((row: { id: string }) => row.id)).toEqual([whole.id, selection.id]);
});

test("deleting a root clears a selection from its cascaded reply without deleting the independent quote", async () => {
  const { alice, bob, channelId } = await fixture();
  const path = `/messages/${channelId}`;
  const root = await request("POST", path, alice.token, { content: "Old schedule" });
  const source = await request("POST", path, alice.token, { parentMessageId: root.id, content: "Meet on Tuesday" });
  const sent = await request("POST", path, bob.token, {
    content: "Is that confirmed?", quote: { messageId: source.id, text: "Tuesday" },
  });
  const deletion = await request("DELETE", `${path}/${root.id}`, alice.token);
  expect(deletion.deletedMessageIds.sort()).toEqual([root.id, source.id].sort());
  expect(await request("GET", path, bob.token)).toMatchObject([{ id: sent.id, content: "Is that confirmed?",
    quote: { messageId: source.id, status: "deleted", text: null } }]);
  // The text is gone, not merely filtered from the API response.
  expect(await db.select().from(messageQuotes).where(eq(messageQuotes.messageId, sent.id))).toEqual([]);
});

test("a retry key binds the source, selection and quote kind even when the visible text is identical", async () => {
  const { alice, bob, channelId } = await fixture();
  const path = `/messages/${channelId}`;
  const source = await request("POST", path, alice.token, { content: "Same words" });
  const twin = await request("POST", path, alice.token, { content: "Same words" });
  const body = { content: "Noted", clientMessageId: crypto.randomUUID() };
  const quote = { messageId: source.id, text: "Same words" };
  const first = await request("POST", path, bob.token, { ...body, quote });
  for (const changed of [{ ...quote, text: "words" }, { ...quote, messageId: twin.id }, { messageId: source.id }, undefined]) {
    await request("POST", path, bob.token, { ...body, quote: changed }, 409);
  }
  await request("DELETE", `${path}/${source.id}`, alice.token);
  await request("POST", path, bob.token, { ...body, quote: { ...quote, messageId: twin.id } }, 409);
  const replay = await request("POST", path, bob.token, { ...body, quote });
  expect(replay).toMatchObject({ id: first.id, quote: { messageId: source.id, status: "deleted", text: null } });
  expect((await request("GET", path, bob.token)).map((row: { id: string }) => row.id)).toEqual([twin.id, first.id]);
});

test("thread pages and reply search context carry quotes on both the root and a reply to a sibling", async () => {
  const { alice, bob, channelId } = await fixture();
  const path = `/messages/${channelId}`;
  const topic = await request("POST", path, alice.token, { content: "Review the schedule" });
  const root = await request("POST", path, bob.token, { content: "Which day?", quote: { messageId: topic.id } });
  const suggestion = await request("POST", path, alice.token, { content: "Thursday or Friday", parentMessageId: root.id });
  const reply = await request("POST", path, bob.token, { content: "Works for me", parentMessageId: root.id,
    quote: { messageId: suggestion.id, text: "Thursday" } });
  const expectedRoot = { id: root.id, quote: available(topic.id, "whole", topic.content, alice) };
  const expectedReply = { id: reply.id, parentMessageId: root.id, quote: available(suggestion.id, "selection", "Thursday", alice) };
  const thread = await request("GET", `${path}/threads/${root.id}`, alice.token);
  expect(thread.root).toMatchObject(expectedRoot);
  expect(thread.replies).toMatchObject([{ id: suggestion.id, quote: null }, expectedReply]);
  const context = await request("GET", `/search/messages/${reply.id}/context`, alice.token);
  expect(context).toMatchObject({ replyRootId: root.id, messages: [expectedRoot, { id: suggestion.id }, expectedReply] });
  expect((await request("GET", path, alice.token)).map((row: { id: string }) => row.id)).toEqual([topic.id, root.id]);
});

test("a whole quote in a Hermes task uses the readable body of a structured message", async () => {
  const { alice, workspaceId } = await fixture();
  const bot = await request("POST", "/bots/create", alice.token, { name: "Task bot", kind: "hermes", workspaceId });
  userIds.push(bot.userId);
  const dm = await request("POST", "/conversations/dm", alice.token, { workspaceId, otherUserId: bot.userId });
  const task = await request("POST", `/conversations/threads/${dm.id}`, alice.token, { title: "Schedule", botId: bot.id });
  const path = `/messages/${dm.id}`;
  const source = await request("POST", path, bot.apiKey, {
    threadId: task.id, contentFormat: "parts-v1", parts: [
      { type: "reference", refType: "user", refId: alice.id }, { type: "text", text: ", please review." },
    ],
  });
  const reply = await request("POST", path, alice.token, { threadId: task.id, content: "Reviewed", quote: { messageId: source.id } });
  const expected = available(source.id, "whole", "@Alice, please review.", { id: bot.userId, name: "Task bot" });
  expect(reply.quote).toEqual(expected);
  const page = await request("GET", `${path}/task-page?threadId=${task.id}`, alice.token);
  expect(page.messages).toMatchObject([{ id: source.id }, { id: reply.id, threadId: task.id, quote: expected }]);
});

test("quoting requires authentication and destination access; foreign and missing sources give the same refusal", async () => {
  const { alice, bob, workspaceId, channelId } = await fixture();
  const path = `/messages/${channelId}`;
  const dm = await request("POST", "/conversations/dm", alice.token, { workspaceId, otherUserId: bob.id });
  const room = await request("POST", "/conversations/channel", alice.token, { workspaceId, name: "planning", isPrivate: true });
  const privatePath = `/messages/${room.id}`;
  const readable = await request("POST", `/messages/${dm.id}`, bob.token, { content: "DM notes" });
  const hidden = await request("POST", privatePath, alice.token, { content: "Private notes" });
  const body = (messageId: string) => ({ content: "Comment", quote: { messageId } });
  await request("POST", privatePath, undefined, body(hidden.id), 401);
  await request("POST", privatePath, bob.token, body(hidden.id), 403);
  const missing = await request("POST", path, bob.token, body(crypto.randomUUID()), 400);
  expect(missing).toMatchObject({ error: expect.any(String) });
  for (const id of [readable.id, hidden.id]) {
    expect(await request("POST", path, bob.token, body(id), 400)).toEqual(missing);
  }
  expect(await request("GET", path, bob.token)).toEqual([]);
  expect(await request("GET", privatePath, alice.token)).toMatchObject([{ id: hidden.id }]);
});

test("copied selections are normalized; empty, malformed and oversized quotes do not create messages", async () => {
  const { alice, channelId } = await fixture();
  const path = `/messages/${channelId}`;
  const limit = "x".repeat(4_000);
  const source = await request("POST", path, alice.token, { content: `Read this:\nFirst line\n\nSecond line\n${limit}x` });
  const select = (text: string) => ({ content: "Comment", quote: { messageId: source.id, text } });
  const normalized = await request("POST", path, alice.token, select(" First line \r\n\r\n\r\nSecond\u0007 line\t\r\n"));
  expect(normalized.quote).toEqual(available(source.id, "selection", "First line\n\nSecond line", alice));
  const maximum = await request("POST", path, alice.token, select(limit));
  expect(maximum.quote).toEqual(available(source.id, "selection", limit, alice));
  // Words the source does not show are kept as typed but name nobody.
  const unattributed = await request("POST", path, alice.token, select("I never wrote this"));
  expect(unattributed.quote).toEqual({ ...available(source.id, "selection", "I never wrote this", alice),
    senderId: null, senderName: null });
  for (const invalid of [select(""), select(" \u0000\r\n "), select(`${limit}x`),
    { ...select("First"), content: " \t " }, { content: "Comment", quote: { messageId: "not-a-uuid" } }]) {
    await request("POST", path, alice.token, invalid, 400);
  }
  expect((await request("GET", path, alice.token)).map((row: { id: string }) => row.id))
    .toEqual([source.id, normalized.id, maximum.id, unattributed.id]);
});

function nextFrame<T extends WsServerEvent["type"]>(socket: WebSocket, type: T, clientMessageId?: string) {
  return new Promise<Extract<WsServerEvent, { type: T }>>((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.removeEventListener("message", receive);
      reject(new Error(`Did not receive ${type}`));
    }, 5000);
    function receive(event: MessageEvent) {
      const frame = JSON.parse(String(event.data));
      if (frame.type !== type || (clientMessageId && frame.clientMessageId !== clientMessageId)) return;
      clearTimeout(timeout);
      socket.removeEventListener("message", receive);
      resolve(frame);
    }
    socket.addEventListener("message", receive);
  });
}

test("a WebSocket send delivers the DM quote to the other participant as a new_message", async () => {
  const { alice, bob, workspaceId } = await fixture();
  const dm = await request("POST", "/conversations/dm", alice.token, { workspaceId, otherUserId: bob.id });
  const path = `/messages/${dm.id}`;
  const source = await request("POST", path, alice.token, { content: "Monday is a holiday." });
  const server = new Elysia().use(wsRoutes).listen({ hostname: "127.0.0.1", port: 0 });
  const sockets: WebSocket[] = [];
  async function connect(person: typeof alice) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.server!.port}/ws`);
    sockets.push(socket);
    const auth = nextFrame(socket, "auth_ok");
    socket.onopen = () => socket.send(JSON.stringify({ type: "auth", token: person.token }));
    expect((await auth).userId).toBe(person.id);
    return socket;
  }
  try {
    const reader = await connect(alice), sender = await connect(bob);
    const clientMessageId = crypto.randomUUID();
    const delivered = nextFrame(reader, "new_message", clientMessageId);
    sender.send(JSON.stringify({ type: "send_message", conversationId: dm.id, clientMessageId,
      content: "Tuesday then?", quote: { messageId: source.id, text: "a holiday" } }));
    const { message } = await delivered;
    const expected = { senderId: bob.id, conversationId: dm.id, content: "Tuesday then?",
      quote: available(source.id, "selection", "a holiday", alice) };
    expect(message).toMatchObject(expected);
    const dms = await request("GET", `/conversations/${workspaceId}/dms`, alice.token);
    expect(dms.find((item: { id: string }) => item.id === dm.id)?.lastMessage)
      .toMatchObject({ id: message.id, quote: expected.quote });
    expect(await request("GET", path, alice.token)).toMatchObject([{ id: source.id }, { id: message.id, ...expected }]);
  } finally {
    for (const socket of sockets) socket.close();
    await server.stop(true);
  }
});
