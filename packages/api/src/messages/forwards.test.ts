import { afterAll, expect, test } from "bun:test";
import type { ChatMessage, MessageForward } from "@thechat/shared";
import { eq, inArray, or } from "drizzle-orm";
import { Elysia } from "elysia";
import { activityRoutes } from "../activity";
import { queueJobs } from "../async/job-schema";
import { authRoutes } from "../auth";
import { botRoutes } from "../bots";
import { conversationRoutes } from "../conversations";
import { db } from "../db";
import { messageUnreads, users, workspaces } from "../db/schema";
import { inviteRoutes } from "../invites";
import { getRealtimeBus, type RealtimeEvent } from "../realtime";
import { searchRoutes } from "../search";
import { buildPushPayload } from "../push/content";
import { workspaceRoutes } from "../workspaces";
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
  const email = `forward-${crypto.randomUUID()}@test.com`;
  const result = await request("POST", "/auth/register", undefined, { email, password: "password123", name });
  userIds.push(result.user.id);
  return { id: result.user.id as string, token: result.accessToken as string, email };
}
async function workspace(token: string) {
  const { id } = await request("POST", "/workspaces/create", token, { name: "Message forwards" });
  workspaceIds.push(id);
  const { channels } = await request("GET", `/workspaces/${id}`, token);
  return { workspaceId: id as string, general: channels.find((c: { name: string }) => c.name === "general").id as string };
}
async function join(workspaceId: string, ownerToken: string, name: string) {
  const user = await register(name);
  const invite = await request("POST", "/invites/create", ownerToken, { workspaceId, email: user.email });
  await request("POST", "/invites/accept", user.token, { inviteId: invite.id });
  return user;
}
async function fixture() {
  const author = await register("Author");
  const room = await workspace(author.token);
  const sender = await join(room.workspaceId, author.token, "Forwarder");
  return { ...room, author, sender };
}
async function channel(workspaceId: string, token: string, name: string, privateMembers?: string[]): Promise<string> {
  const row = await request("POST", "/conversations/channel", token, {
    workspaceId, name, ...(privateMembers ? { isPrivate: true, memberIds: privateMembers } : {}),
  });
  return row.id;
}
async function dm(workspaceId: string, token: string, otherUserId: string): Promise<string> {
  return (await request("POST", "/conversations/dm", token, { workspaceId, otherUserId })).id;
}
function send(room: string, token: string, content: string, extra?: object): Promise<ChatMessage> {
  return request("POST", `/messages/${room}`, token, { content, ...extra });
}
function history(room: string, token: string): Promise<ChatMessage[]> {
  return request("GET", `/messages/${room}`, token);
}
type Source = Pick<ChatMessage, "conversationId" | "id">;
function path(source: Source) { return `/messages/${source.conversationId}/${source.id}`; }
function command(destinationConversationId: string, comment?: string) {
  return { destinationConversationId, comment, clientMessageId: crypto.randomUUID() };
}
function forward(source: Source, token: string | undefined, body: object, status = 200) {
  return request("POST", `${path(source)}/forward`, token, body, status);
}
function jobs(room: string) {
  return db.select({ id: queueJobs.id, event: queueJobs.event }).from(queueJobs)
    .where(eq(queueJobs.partitionKey, room)).orderBy(queueJobs.id);
}

test("requires source read and destination post access independently, including on an archived destination", async () => {
  const { workspaceId, general, author, sender } = await fixture();
  const privateRoom = await channel(workspaceId, author.token, "Private board", []);
  const destination = await channel(workspaceId, author.token, "Announcements");
  const hidden = await send(privateRoom, author.token, "Board minutes");
  const readable = await send(general, author.token, "Public minutes");
  const body = command(destination);

  await forward(readable, undefined, body, 401);
  const missing = await forward({ ...readable, id: crypto.randomUUID() }, sender.token, body, 404);
  expect(await forward(hidden, sender.token, body, 404)).toEqual(missing);
  expect(await forward({ conversationId: general, id: hidden.id }, sender.token, body, 404)).toEqual(missing);
  await forward(readable, sender.token, command(privateRoom), 403);
  expect(await history(destination, author.token)).toEqual([]);
  expect(await jobs(destination)).toEqual([]);
  expect((await history(privateRoom, author.token)).map(m => m.id)).toEqual([hidden.id]);

  const accepted = await forward(readable, sender.token, body);
  const queued = await jobs(destination);
  await request("POST", `/conversations/channel/${destination}/archive`, author.token);
  await forward(readable, sender.token, command(destination), 403);
  await forward(readable, sender.token, body, 403);
  expect((await history(destination, sender.token)).map(m => m.id)).toEqual([accepted.id]);
  expect(await jobs(destination)).toEqual(queued);
});

test("cannot forward across workspaces even when the caller can send in both", async () => {
  const user = await register("Member of both");
  const first = await workspace(user.token), second = await workspace(user.token);
  const source = await send(first.general, user.token, "First workspace");
  const control = await send(second.general, user.token, "Second workspace");
  const queued = await jobs(second.general);
  await forward(source, user.token, command(second.general), 404);
  expect((await history(second.general, user.token)).map(m => m.id)).toEqual([control.id]);
  expect(await jobs(second.general)).toEqual(queued);
});

test("a Hermes DM is a destination, but a task in it is not", async () => {
  const { workspaceId, general, author, sender } = await fixture();
  const bot = await request("POST", "/bots/create", author.token, { workspaceId, name: "Task bot", kind: "hermes" });
  userIds.push(bot.userId);
  const room = await dm(workspaceId, sender.token, bot.userId);
  const task = await request("POST", `/conversations/threads/${room}`, sender.token, { title: "Review", botId: bot.id });
  const source = await send(general, author.token, "For review");
  const body = command(room);
  await forward(source, sender.token, { ...body, threadId: task.id }, 400);
  await forward(source, sender.token, command(task.id), 403);
  expect(await history(room, sender.token)).toEqual([]); // not silently redirected to General
  expect(await jobs(room)).toEqual([]);
  const sent = await forward(source, sender.token, body);
  expect(sent).toMatchObject({ conversationId: room, threadId: null, senderId: sender.id });
  expect((await request("GET", `/messages/${room}/task-page?threadId=${task.id}`, sender.token)).messages).toEqual([]);
});

test("the recipient sees a public title but no private channel or DM label; the original keeps its own access check", async () => {
  const { workspaceId, author, sender } = await fixture();
  const reader = await join(workspaceId, author.token, "Recipient");
  const destination = await dm(workspaceId, sender.token, reader.id);
  const sources: [string, MessageForward["sourceKind"], string | null][] = [
    [await channel(workspaceId, author.token, "Release Notes"), "public_channel", "Release Notes"],
    [await channel(workspaceId, author.token, "Private Board", [sender.id]), "private_channel", null],
    [await dm(workspaceId, author.token, sender.id), "dm", null],
  ];
  for (const [conversationId, sourceKind, conversationName] of sources) {
    const source = await send(conversationId, author.token, `Notes from the ${sourceKind}`);
    if (sourceKind === "public_channel") {
      // Reading the source is enough, even when it is no longer writable.
      await request("POST", `/conversations/channel/${conversationId}/archive`, author.token);
    }
    const card = { messageId: source.id, conversationId, sourceKind, conversationName,
      text: source.content, createdAt: source.createdAt, senderId: author.id, senderName: "Author" };
    const sent = await forward(source, sender.token, command(destination));
    expect(await buildPushPayload({ type: "message", messageId: sent.id }, reader.id)).toMatchObject({
      kind: "direct_message", title: "Forwarder", body: "Forwarded a message",
    });
    expect(sent.id).not.toBe(source.id);
    expect(sent).toMatchObject({ conversationId: destination, senderId: sender.id, content: "" });
    expect(sent.forwarded).toEqual(card);
    const delivered = (await history(destination, reader.token)).find(m => m.id === sent.id);
    expect(delivered?.forwarded).toEqual(card);
    await request("GET", `/search/messages/${source.id}/context`, reader.token, undefined, sourceKind === "public_channel" ? 200 : 404);
    if (sourceKind !== "public_channel") await forward(source, reader.token, command(destination), 404);
  }
});

test("a forward keeps only the selected message's text through quote deletion, source edit, deletion and retry", async () => {
  const { workspaceId, author, sender } = await fixture();
  const reader = await join(workspaceId, author.token, "Recipient");
  const origin = await dm(workspaceId, author.token, sender.id);
  const destination = await dm(workspaceId, sender.token, reader.id);
  const excluded = await send(origin, author.token, "Confidential appendix: violetorchid");
  const source = await send(origin, author.token, "Use the teal schedule", { quote: { messageId: excluded.id, text: "violetorchid" } });
  expect(source.quote).toMatchObject({ text: "violetorchid", status: "available" });
  const body = command(destination, "For Monday");
  const sent = await forward(source, sender.token, body);
  const card: MessageForward = { messageId: source.id, conversationId: origin, sourceKind: "dm", conversationName: null,
    text: "Use the teal schedule", createdAt: source.createdAt, senderId: author.id, senderName: "Author" };
  const expected = { id: sent.id, senderId: sender.id, content: "For Monday", quote: null, forwarded: card };
  const search = (q: string) => request("GET", `/search/messages?conversationId=${destination}&q=${q}`, reader.token);
  async function checkCopy() {
    const rows = await history(destination, reader.token);
    expect(rows).toMatchObject([expected]);
    expect(rows[0]?.forwarded).toEqual(card);
    expect(JSON.stringify(rows)).not.toContain(excluded.id);
    expect(JSON.stringify(rows)).not.toContain("violetorchid");
    expect((await search("violetorchid")).results).toEqual([]);
    expect((await search("teal")).results).toMatchObject([{ id: sent.id, forwarded: card, snippet: expect.stringContaining("teal schedule") }]);
  }
  await checkCopy();
  await request("DELETE", path(excluded), author.token);
  expect((await history(origin, sender.token))[0]?.quote).toMatchObject({ text: null, status: "deleted" });
  await checkCopy();
  const edit = await request("PATCH", path(source), author.token, { content: "Use the amber schedule" });
  expect(edit.content).toBe("Use the amber schedule");
  await checkCopy();
  expect((await search("amber")).results).toEqual([]);
  await request("DELETE", path(source), author.token);
  expect(await history(origin, author.token)).toEqual([]);
  expect(await forward(source, sender.token, body)).toMatchObject(expected);
  await forward(source, sender.token, command(destination, body.comment), 404);
  await checkCopy();
  expect((await search("Monday")).results).toMatchObject([{ id: sent.id, forwarded: card }]);
  // A forward is itself a readable message. Re-forward it after the first
  // source is gone without expanding the third-party quote or losing the card.
  const again = await forward(sent, reader.token, command(destination));
  expect(again.forwarded).toMatchObject({ messageId: sent.id, senderId: sender.id,
    text: "For Monday\n\nForwarded from Author:\nUse the teal schedule" });
  const context = await request("GET", `/search/messages/${sent.id}/context?before=0&after=0`, reader.token);
  expect(context.messages).toMatchObject([expected]);
});

test("duplicate forwards produce one delivery, one send job and one recipient unread; a retry after reading stays read", async () => {
  const { workspaceId, author, sender } = await fixture();
  const reader = await join(workspaceId, author.token, "Recipient");
  const origin = await dm(workspaceId, author.token, sender.id);
  const destination = await dm(workspaceId, sender.token, reader.id);
  const source = await send(origin, author.token, "Schedule for Tuesday");
  const body = command(destination, "Please review");
  const events: RealtimeEvent[] = [];
  const markerKey = crypto.randomUUID();
  const caughtUp = Promise.withResolvers<void>();
  const unsubscribe = await getRealtimeBus().subscribe(envelope => {
    if (envelope.event.type !== "new_message" || envelope.event.message.conversationId !== destination) return;
    if (envelope.event.clientMessageId === markerKey) caughtUp.resolve();
    else events.push(envelope);
  });
  try {
    const [first, retry] = await Promise.all([forward(source, sender.token, body), forward(source, sender.token, body)]);
    const expected = { id: first.id, senderId: sender.id, content: body.comment, forwarded: { messageId: source.id, text: source.content } };
    expect(retry).toMatchObject(expected);
    const queued = await jobs(destination);
    expect(queued).toHaveLength(1);
    expect(queued).toMatchObject([{ event: { type: "chat.message.sent", actor: { id: sender.id },
      payload: { messageId: first.id, conversationId: destination, targetBotIds: [] } } }]);
    const unread = () => db.select({ messageId: messageUnreads.messageId, userId: messageUnreads.userId })
      .from(messageUnreads).where(eq(messageUnreads.conversationId, destination));
    expect(await unread()).toEqual([{ messageId: first.id, userId: reader.id }]);
    expect(await request("GET", "/activity", reader.token)).toMatchObject({ totalUnreadMessages: 1,
      items: [{ conversationId: destination, unreadCount: 1, latestMessage: expected }] });
    await request("POST", `/activity/conversations/${destination}/read`, reader.token, { messageIds: [first.id] });
    expect(await forward(source, sender.token, body)).toMatchObject(expected);
    expect(await unread()).toEqual([]);
    expect((await request("GET", "/activity", reader.token)).totalUnreadMessages).toBe(0);
    expect(await history(destination, reader.token)).toMatchObject([expected]);
    expect(await jobs(destination)).toEqual(queued);
    // Redis publish can finish before the subscriber has handled the frame.
    // Receive a subsequent ordinary send before counting the forward frames.
    await send(destination, reader.token, "Received", { clientMessageId: markerKey });
    const timer = setTimeout(() => caughtUp.reject(new Error("Missing realtime marker")), 2000);
    try { await caughtUp.promise; } finally { clearTimeout(timer); }
    expect(events).toHaveLength(1);
    expect(events[0]!.targetUserIds.toSorted()).toEqual([sender.id, reader.id].sort());
    expect(events[0]!.event).toMatchObject({ type: "new_message", clientMessageId: body.clientMessageId,
      message: { ...expected, conversationId: destination } });
  } finally {
    await unsubscribe();
  }
});

test("a retry key binds the source, destination and comment, and cannot recreate a deleted forward", async () => {
  const { workspaceId, general, author, sender } = await fixture();
  const source = await send(general, author.token, "Same text");
  const twin = await send(general, author.token, source.content);
  const destination = await dm(workspaceId, sender.token, author.id);
  const body = command(destination, "Look here");
  const sent = await forward(source, sender.token, body);
  const queued = await jobs(destination);
  await forward(twin, sender.token, body, 409);
  await forward({ ...source, conversationId: destination }, sender.token, body, 409);
  await forward(source, sender.token, { ...body, comment: "New comment" }, 409);
  await forward(source, sender.token, { ...body, destinationConversationId: general }, 409);
  await request("POST", `/messages/${destination}`, sender.token, { content: body.comment, clientMessageId: body.clientMessageId }, 409);
  expect((await history(destination, author.token)).map(m => m.id)).toEqual([sent.id]);
  await request("DELETE", `/messages/${destination}/${sent.id}`, sender.token);
  await forward(source, sender.token, body, 409); // source is still available
  expect(await history(destination, author.token)).toEqual([]);
  expect(await jobs(destination)).toEqual(queued);
});
