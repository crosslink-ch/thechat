import { afterAll, expect, test } from "bun:test";
import { and, eq, inArray, or } from "drizzle-orm";
import { Elysia } from "elysia";
import { activityRoutes } from "../activity";
import { queueJobs } from "../async/job-schema";
import { authRoutes } from "../auth";
import { botRoutes } from "../bots";
import { conversationRoutes } from "../conversations";
import { db } from "../db";
import { attachments, botInvocations, conversationParticipants, messageUnreads, users, workspaceMembers, workspaces } from "../db/schema";
import { createChatMessageSentHandler } from "../events/message-handler";
import { inviteRoutes } from "../invites";
import { buildPushPayload, planMessageRecipients } from "../push/content";
import { searchRoutes } from "../search";
import { getMessageByIdForParticipant } from "../services/messages";
import { workspaceRoutes } from "../workspaces";
import { wsRoutes } from "../ws";
import { messageRoutes } from "./index";

const app = new Elysia().use(authRoutes).use(workspaceRoutes).use(inviteRoutes).use(conversationRoutes)
  .use(botRoutes).use(messageRoutes).use(searchRoutes).use(activityRoutes);
const userIds: string[] = [], workspaceIds: string[] = [];
afterAll(async () => {
  await db.delete(queueJobs).where(or(inArray(queueJobs.actorId, userIds), inArray(queueJobs.tenantId, workspaceIds)));
  await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
  await db.delete(users).where(inArray(users.id, userIds));
});

async function request(method: string, path: string, token?: string, body?: unknown, status = 200) {
  const response = await app.handle(new Request(`http://localhost${path}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: JSON.stringify(body),
  }));
  expect(response.status, `${method} ${path}`).toBe(status);
  return response.json();
}
async function register(name: string) {
  const email = `edit-${crypto.randomUUID()}@test.com`;
  const r = await request("POST", "/auth/register", undefined, { email, password: "password123", name });
  userIds.push(r.user.id);
  return { id: r.user.id as string, token: r.accessToken as string, email };
}
async function join(workspaceId: string, ownerToken: string, name: string) {
  const user = await register(name);
  const invite = await request("POST", "/invites/create", ownerToken, { workspaceId, email: user.email });
  await request("POST", "/invites/accept", user.token, { inviteId: invite.id });
  return user;
}
async function fixture() {
  const owner = await register("Workspace owner");
  const { id: workspaceId } = await request("POST", "/workspaces/create", owner.token, { name: "Message edit" });
  workspaceIds.push(workspaceId);
  const author = await join(workspaceId, owner.token, "Author");
  const { channels } = await request("GET", `/workspaces/${workspaceId}`, owner.token);
  const channelId: string = channels.find((c: { name: string }) => c.name === "general").id;
  return { author, owner, channelId, workspaceId };
}
async function createBot(workspaceId: string, ownerToken: string) {
  const bot = await request("POST", "/bots/create", ownerToken, { name: "Review bot", kind: "hermes", workspaceId });
  userIds.push(bot.userId);
  return bot;
}
const text = { content: "Revised" };
const reference = (refId: string) => ({ type: "reference", refType: "user", refId });
const parts = (...parts: object[]) => ({ contentFormat: "parts-v1", parts });

test("only the author, not peers, admins, the owner or outsiders, can edit a channel message", async () => {
  const { author, owner, workspaceId, channelId } = await fixture();
  const peer = await join(workspaceId, owner.token, "Peer");
  const outsider = await register("Outsider");
  const { id } = await request("POST", `/messages/${channelId}`, author.token, { content: "Original" });
  const path = `/messages/${channelId}/${id}`;
  await request("PATCH", path, undefined, text, 401);
  for (const token of [peer.token, owner.token, outsider.token]) await request("PATCH", path, token, text, 403);
  await request("POST", `/workspaces/${workspaceId}/members/${peer.id}/role`, owner.token, { role: "admin" });
  await request("PATCH", path, peer.token, text, 403);
  await request("PATCH", `/messages/${channelId}/${crypto.randomUUID()}`, outsider.token, text, 403);
  expect(await getMessageByIdForParticipant(id, owner.id)).toMatchObject({ content: "Original", editedAt: null });
  await request("PATCH", path, author.token, text);
  expect(await getMessageByIdForParticipant(id, peer.id)).toMatchObject(text);
});

test("an author needs current private-channel participation and workspace membership, and cannot edit in an archive", async () => {
  const { author, owner, workspaceId } = await fixture();
  const { id: room } = await request("POST", "/conversations/channel", owner.token, { workspaceId, name: "private", isPrivate: true, memberIds: [author.id] });
  const { id } = await request("POST", `/messages/${room}`, author.token, text);
  const path = `/messages/${room}/${id}`;
  await request("POST", `/conversations/channel/${room}/archive`, owner.token);
  await request("PATCH", path, author.token, text, 403);
  await request("POST", `/conversations/channel/${room}/unarchive`, owner.token);
  await request("PATCH", path, author.token, { content: "Unarchived" });
  const [participation] = await db.delete(conversationParticipants).where(and(eq(conversationParticipants.conversationId, room), eq(conversationParticipants.userId, author.id))).returning();
  await request("PATCH", path, author.token, text, 403);
  await db.insert(conversationParticipants).values(participation!);
  await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, author.id)));
  await request("PATCH", path, author.token, text, 403);
  expect(await getMessageByIdForParticipant(id, owner.id)).toMatchObject({ content: "Unarchived" });
});

test("DM edit is scoped by conversation, accepts text only and never recreates a deleted message", async () => {
  const { author, owner, workspaceId, channelId } = await fixture();
  const { id: dm } = await request("POST", "/conversations/dm", author.token, { workspaceId, otherUserId: owner.id });
  const { id } = await request("POST", `/messages/${dm}`, author.token, { content: "Direct" });
  const path = `/messages/${dm}/${id}`;
  await request("PATCH", path, owner.token, text, 403);
  await request("PATCH", `/messages/${channelId}/${id}`, author.token, text, 404);
  for (const invalid of [{ content: "" }, { content: " \n\t " }, parts({ type: "text", text: "   " }),
    { ...text, attachmentIds: [] }, parts(reference(crypto.randomUUID()))]) {
    await request("PATCH", path, author.token, invalid, 400);
  }
  await request("PATCH", `/messages/${dm}/bad-id`, author.token, text, 400);
  await request("PATCH", `/messages/bad-id/${id}`, author.token, text, 400);
  expect(await getMessageByIdForParticipant(id, owner.id)).toMatchObject({ content: "Direct", editedAt: null });
  const edit = await request("PATCH", path, author.token, text);
  expect(await request("GET", `/messages/${dm}`, owner.token)).toMatchObject([{ id, ...text, editedAt: edit.editedAt }]);
  await request("DELETE", path, author.token);
  await request("PATCH", path, author.token, text, 404);
  expect(await request("GET", `/messages/${dm}`, owner.token)).toEqual([]);
});

test("edited broadcast reply keeps its attachment and identity in search, context, timeline and thread", async () => {
  const { author, owner, channelId } = await fixture();
  const root = await request("POST", `/messages/${channelId}`, owner.token, { content: "Discussion" });
  const [file] = await db.insert(attachments).values({
    conversationId: channelId, uploaderId: author.id, fileName: "notes.txt", status: "ready",
    declaredMediaType: "text/plain", declaredSizeBytes: 10, declaredChecksumSha256: "1".repeat(64),
    quarantineKey: crypto.randomUUID(), uploadExpiresAt: new Date(), expiresAt: new Date(),
  }).returning({ id: attachments.id });
  const command = { content: "Earlydraft", clientMessageId: crypto.randomUUID(),
    parentMessageId: root.id, alsoSendToConversation: true, attachmentIds: [file!.id] };
  const reply = await request("POST", `/messages/${channelId}`, author.token, command);
  const path = `/messages/${channelId}/${reply.id}`;
  const search = (q: string) => request("GET", `/search/messages?q=${q}&conversationId=${channelId}`, owner.token);
  expect((await search("Earlydraft")).results).toHaveLength(1);
  await request("PATCH", path, owner.token, text, 403);
  const edit = await request("PATCH", path, author.token, { content: "Finaldraft" });
  expect(new Date(edit.editedAt).toISOString()).toBe(edit.editedAt);
  expect(reply.attachments).toMatchObject([{ id: file!.id }]);
  const expected = { id: reply.id, parentMessageId: root.id, createdAt: reply.createdAt, content: "Finaldraft", editedAt: edit.editedAt, attachments: reply.attachments };
  expect((await search("Earlydraft")).results).toEqual([]);
  expect((await search("Finaldraft")).results).toMatchObject([{ id: reply.id, snippet: "Finaldraft", editedAt: edit.editedAt }]);
  const thread = await request("GET", `/messages/${channelId}/threads/${root.id}`, owner.token);
  expect(thread.root).toMatchObject({ editedAt: null, thread: { replyCount: 1 } });
  expect(thread.replies).toMatchObject([expected]);
  for (const rows of [await request("GET", `/messages/${channelId}`, owner.token),
    (await request("GET", `/search/messages/${reply.id}/context`, owner.token)).messages]) {
    expect(rows.find((r: { id: string }) => r.id === reply.id)).toMatchObject(expected);
  }
  expect(await getMessageByIdForParticipant(reply.id, owner.id)).toMatchObject(expected);
  expect(await request("POST", `/messages/${channelId}`, author.token, command)).toMatchObject(expected);
  await request("POST", `/messages/${channelId}`, author.token, { ...command, content: "Finaldraft" }, 409);
});

test("adding mentions does not notify new people, create unread Activity or dispatch a bot", async () => {
  const { author, owner, workspaceId, channelId } = await fixture();
  const original = await join(workspaceId, owner.token, "Originally mentioned");
  const reader = await join(workspaceId, owner.token, "Already read");
  const bot = await createBot(workspaceId, owner.token);
  const command = { ...parts(reference(original.id)), clientMessageId: crypto.randomUUID() };
  const { id } = await request("POST", `/messages/${channelId}`, author.token, command);
  const source = { type: "message" as const, messageId: id };
  await request("POST", `/activity/conversations/${channelId}/read`, reader.token, { all: true });
  const activity = () => request("GET", "/activity", reader.token);
  const unread = () => db.select().from(messageUnreads).where(eq(messageUnreads.messageId, id)).orderBy(messageUnreads.userId);
  const jobs = () => db.select({ id: queueJobs.id, event: queueJobs.event }).from(queueJobs)
    .where(or(eq(queueJobs.aggregateId, id), eq(queueJobs.aggregateId, `message:${id}`))).orderBy(queueJobs.id);
  const before = await unread(), beforeJobs = await jobs(), beforeActivity = await activity();
  expect(beforeActivity.totalUnreadMessages).toBe(0);
  expect(beforeJobs).toMatchObject([{ event: { type: "chat.message.sent", payload: { targetBotIds: [] } } }]);
  expect(await planMessageRecipients(id)).toEqual([{ userId: original.id, kind: "mention" }]);
  const updated = await request("PATCH", `/messages/${channelId}/${id}`, author.token, parts(reference(owner.id), reference(reader.id), reference(bot.userId)));
  expect(updated.parts.map((p: { refId: string }) => p.refId)).toEqual([owner.id, reader.id, bot.userId]);
  expect(await planMessageRecipients(id)).toEqual([{ userId: original.id, kind: "mention" }]);
  expect(await buildPushPayload(source, original.id)).toMatchObject({ kind: "mention" });
  // Owner has not read it, so unread suppression cannot mask a spurious push.
  expect(await buildPushPayload(source, owner.id)).toBeNull();
  // A second edit has a newer clock but cannot turn the first edit's tags
  // into original mentions. Replaying a structured send still matches.
  const latest = await request("PATCH", `/messages/${channelId}/${id}`, author.token, { content: "@Workspace owner another correction" });
  expect(Date.parse(latest.editedAt)).toBeGreaterThan(Date.parse(updated.editedAt));
  expect(latest.parts).toBeNull();
  expect(await planMessageRecipients(id)).toEqual([{ userId: original.id, kind: "mention" }]);
  expect(await activity()).toEqual(beforeActivity);
  expect(await unread()).toEqual(before);
  expect(await jobs()).toEqual(beforeJobs);
  const handler = createChatMessageSentHandler();
  await handler.handle(handler.parse(beforeJobs[0]!.event));
  expect(await db.select({ id: botInvocations.id }).from(botInvocations).where(eq(botInvocations.triggerMessageId, id))).toEqual([]);
  expect(await request("POST", `/messages/${channelId}`, author.token, command)).toMatchObject({ id, content: latest.content, editedAt: latest.editedAt });
});

test("Hermes task messages: both authors can edit their own, and the original run is not repeated", async () => {
  const { author, owner, workspaceId } = await fixture();
  const bot = await createBot(workspaceId, owner.token);
  const { id: dm } = await request("POST", "/conversations/dm", author.token, { workspaceId, otherUserId: bot.userId });
  const { id: task } = await request("POST", `/conversations/threads/${dm}`, author.token, { title: "Review", botId: bot.id });
  const prompt = await request("POST", `/messages/${dm}`, author.token, { content: "Question", threadId: task });
  const sendJobs = () => db.select().from(queueJobs).where(eq(queueJobs.aggregateId, prompt.id));
  const handler = createChatMessageSentHandler();
  const jobs = await sendJobs();
  expect(jobs).toHaveLength(1);
  await handler.handle(handler.parse(jobs[0]!.event));
  const runs = () => db.select({ id: botInvocations.id }).from(botInvocations).where(eq(botInvocations.triggerMessageId, prompt.id));
  const originalRun = await runs();
  expect(originalRun).toHaveLength(1);
  const answer = await request("POST", `/messages/${dm}`, bot.apiKey, { content: "Answer", threadId: task });
  await request("PATCH", `/messages/${dm}/${prompt.id}`, bot.apiKey, text, 403);
  await request("PATCH", `/messages/${dm}/${answer.id}`, author.token, text, 403);
  const humanEdit = await request("PATCH", `/messages/${dm}/${prompt.id}`, author.token, text);
  const botEdit = await request("PATCH", `/messages/${dm}/${answer.id}`, bot.apiKey, { content: "Better answer" });
  expect(humanEdit.threadId).toBe(task);
  expect((await request("GET", `/messages/${dm}/task-page?threadId=${task}`, author.token)).messages).toMatchObject([
    { id: prompt.id, ...text, editedAt: humanEdit.editedAt }, { id: answer.id, content: "Better answer", editedAt: botEdit.editedAt },
  ]);
  expect(await sendJobs()).toEqual(jobs);
  expect(await runs()).toEqual(originalRun);
});

function nextFrame(socket: WebSocket, type: string) {
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Missing ${type}`)), 5000);
    function receive(event: MessageEvent) {
      const frame = JSON.parse(String(event.data));
      if (frame.type !== type) return;
      clearTimeout(timer);
      socket.removeEventListener("message", receive);
      resolve(frame);
    }
    socket.addEventListener("message", receive);
  });
}

test("two sessions receive the body's patch; a former workspace member does not", async () => {
  const { author, owner, workspaceId } = await fixture();
  const former = await join(workspaceId, owner.token, "Former member");
  const { id: room } = await request("POST", "/conversations/channel", owner.token, { workspaceId, name: "private-edits", isPrivate: true, memberIds: [author.id, former.id] });
  const root = await request("POST", `/messages/${room}`, owner.token, { content: "Thread" });
  const { id } = await request("POST", `/messages/${room}`, author.token, { content: "Original", parentMessageId: root.id });
  const server = new Elysia().use(wsRoutes).listen({ port: 0, hostname: "127.0.0.1" });
  const sockets: WebSocket[] = [];
  try {
    for (const user of [owner, author, former]) {
      const ws = new WebSocket(`ws://127.0.0.1:${server.server!.port}/ws`);
      sockets.push(ws);
      const auth = nextFrame(ws, "auth_ok");
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: user.token }));
      expect((await auth).userId).toBe(user.id);
    }
    // Leave the participation row deliberately: it alone must not receive private text.
    await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, former.id)));
    const received: string[] = [];
    sockets[2]!.onmessage = e => received.push(JSON.parse(String(e.data)).type);
    const frames = Promise.all(sockets.slice(0, 2).map(ws => nextFrame(ws, "message_edited")));
    // Uppercase IDs in the path: the answer and the event carry the stored
    // (lowercase) IDs that history gave the clients.
    const patch = await request("PATCH", `/messages/${room.toUpperCase()}/${id.toUpperCase()}`, author.token, text);
    expect(patch).toMatchObject({ messageId: id, conversationId: room, parentMessageId: root.id, threadId: null, contentFormat: "legacy-text", parts: null, ...text });
    for (const frame of await frames) expect(frame).toMatchObject({ type: "message_edited", ...patch });
    // A round trip behind the edit on the same connection, not a timed sleep.
    const pong = nextFrame(sockets[2]!, "pong");
    sockets[2]!.send(JSON.stringify({ type: "ping" }));
    await pong;
    expect(received).not.toContain("message_edited");
  } finally {
    for (const socket of sockets) socket.close();
    await server.stop(true);
  }
});
