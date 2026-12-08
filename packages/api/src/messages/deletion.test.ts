import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ChatMessage } from "@thechat/shared";
import { and, eq, inArray } from "drizzle-orm";
import { Elysia } from "elysia";
import { activityRoutes } from "../activity";
import { queueJobs } from "../async/job-schema";
import { authRoutes } from "../auth";
import { botRoutes } from "../bots";
import { hermesPlatformRoutes } from "../hermes-platform";
import { wsRoutes } from "../ws";
import { conversationRoutes } from "../conversations";
import { db } from "../db";
import {
  botInvocations,
  conversationParticipants,
  messageReactions,
  messages,
  messageUnreads,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema";
import { inviteRoutes } from "../invites";
import { getRealtimeBus, type RealtimeEvent } from "../realtime";
import { searchRoutes } from "../search";
import { workspaceRoutes } from "../workspaces";
import { messageRoutes } from "./index";

const app = new Elysia()
  .use(authRoutes)
  .use(workspaceRoutes)
  .use(inviteRoutes)
  .use(conversationRoutes)
  .use(botRoutes)
  .use(hermesPlatformRoutes)
  .use(messageRoutes)
  .use(searchRoutes)
  .use(activityRoutes);

const userIds: string[] = [];
const workspaceIds: string[] = [];

afterAll(async () => {
  // No worker consumes this suite's events. Don't leave them for later suites.
  if (userIds.length) await db.delete(queueJobs).where(inArray(queueJobs.actorId, userIds));
  if (workspaceIds.length) {
    await db.delete(queueJobs).where(inArray(queueJobs.tenantId, workspaceIds));
    await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
  }
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
});

async function req(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await app.handle(new Request(`http://localhost${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await response.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Keep non-JSON error responses.
  }
  return { status: response.status, body: parsed };
}

async function ok(method: string, path: string, body?: unknown, token?: string) {
  const response = await req(method, path, body, token);
  expect(response.status, `${method} ${path}`).toBe(200);
  return response.body;
}

async function register(name: string) {
  const email = `deletion-${randomUUID()}@test.com`;
  const result = await ok("POST", "/auth/register", { name, email, password: "password123" });
  userIds.push(result.user.id);
  return { id: result.user.id as string, token: result.accessToken as string, email };
}

async function inviteMember(workspaceId: string, ownerToken: string, name: string) {
  const member = await register(name);
  const invite = await ok("POST", "/invites/create", { workspaceId, email: member.email }, ownerToken);
  await ok("POST", "/invites/accept", { inviteId: invite.id }, member.token);
  return member;
}

async function fixture() {
  const owner = await register("Workspace owner");
  const workspace = await ok("POST", "/workspaces/create", { name: "Message deletion" }, owner.token);
  const workspaceId = workspace.id as string;
  workspaceIds.push(workspaceId);
  const author = await inviteMember(workspaceId, owner.token, "Message author");
  const detail = await ok("GET", `/workspaces/${workspaceId}`, undefined, owner.token);
  const channelId = detail.channels.find((c: { name: string }) => c.name === "general").id as string;
  return { owner, author, workspaceId, channelId };
}

async function send(conversationId: string, token: string, content: string, extra: {
  parentMessageId?: string; alsoSendToConversation?: boolean; threadId?: string;
} = {}): Promise<ChatMessage> {
  return ok("POST", `/messages/${conversationId}`, { content, ...extra }, token);
}

function remove(conversationId: string, messageId: string, token?: string) {
  return req("DELETE", `/messages/${conversationId}/${messageId}`, undefined, token);
}

async function expectDeleted(conversationId: string, messageId: string, token: string, ids = [messageId]) {
  const result = await remove(conversationId, messageId, token);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ ok: true, conversationId, messageId });
  // Exact membership (including multiplicity), but no promised cascade order.
  expect([...result.body.deletedMessageIds].sort()).toEqual([...ids].sort());
}

const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id);

async function storedIds(conversationId: string) {
  return idsOf(await db.select({ id: messages.id }).from(messages)
    .where(eq(messages.conversationId, conversationId)).orderBy(messages.id));
}

describe("DELETE /messages/:conversationId/:messageId", () => {
  test("neither channel participation nor a workspace role grants deletion of another author's message", async () => {
    const { owner, author, workspaceId, channelId } = await fixture();
    const peer = await inviteMember(workspaceId, owner.token, "Peer");
    const outsider = await register("Outsider");
    const { id } = await send(channelId, author.token, "Posted by a regular member");
    expect((await remove(channelId, id)).status).toBe(401);
    expect((await remove(channelId, id, outsider.token)).status).toBe(403);
    expect((await remove(channelId, randomUUID(), outsider.token)).status).toBe(403);
    expect((await remove(channelId, id, peer.token)).status).toBe(403);
    await ok("POST", `/workspaces/${workspaceId}/members/${peer.id}/role`, { role: "admin" }, owner.token);
    expect((await remove(channelId, id, peer.token)).status).toBe(403);
    expect((await remove(channelId, id, owner.token)).status).toBe(403);
    expect(await storedIds(channelId)).toEqual([id]);

    await expectDeleted(channelId, id, author.token);
    expect(await ok("GET", `/messages/${channelId}`, undefined, peer.token)).toEqual([]);
    expect((await remove(channelId, id, author.token)).status).toBe(404);
  });

  for (const revoked of ["workspace membership", "conversation participation"] as const) {
    test(`authorship does not bypass lost ${revoked}`, async () => {
      const { author, owner, workspaceId } = await fixture();
      const channel = await ok("POST", "/conversations/channel", {
        workspaceId, name: "private-room", isPrivate: true, memberIds: [author.id],
      }, owner.token);
      const { id } = await send(channel.id, author.token, "Private history");
      // Remove just one grant: testing both at once would miss a missing check.
      if (revoked === "workspace membership") {
        await db.delete(workspaceMembers).where(and(
          eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, author.id),
        ));
      } else {
        await db.delete(conversationParticipants).where(and(
          eq(conversationParticipants.conversationId, channel.id), eq(conversationParticipants.userId, author.id),
        ));
      }
      expect((await remove(channel.id, id, author.token)).status).toBe(403);
      expect(idsOf(await ok("GET", `/messages/${channel.id}`, undefined, owner.token))).toEqual([id]);
    });
  }

  test("even the author cannot delete in an archived private channel until it is reopened", async () => {
    const { author, owner, workspaceId } = await fixture();
    const channel = await ok("POST", "/conversations/channel", {
      workspaceId, name: "archive-me", isPrivate: true, memberIds: [author.id],
    }, owner.token);
    const { id } = await send(channel.id, author.token, "Keep while archived");
    const path = `/conversations/channel/${channel.id}`;
    await ok("POST", `${path}/archive`, undefined, owner.token);
    expect((await remove(channel.id, id, author.token)).status).toBe(403);
    expect(await storedIds(channel.id)).toEqual([id]);
    await ok("POST", `${path}/unarchive`, undefined, owner.token);
    await expectDeleted(channel.id, id, author.token);
  });

  test("a DM message requires the right author and conversation", async () => {
    const { author, owner, workspaceId, channelId } = await fixture();
    const dm = await ok("POST", "/conversations/dm", { workspaceId, otherUserId: owner.id }, author.token);
    const { id } = await send(dm.id, author.token, "Sent privately");
    const kept = await send(dm.id, owner.token, "My own message");
    expect((await remove(dm.id, id, owner.token)).status).toBe(403);
    // The author participates in both conversations, so access alone is insufficient.
    expect((await remove(channelId, id, author.token)).status).toBe(404);
    expect((await remove(dm.id, randomUUID(), author.token)).status).toBe(404);
    expect((await remove(dm.id, "bad-id", author.token)).status).toBe(400);
    expect((await remove("bad-id", id, author.token)).status).toBe(400);
    await expectDeleted(dm.id, id, author.token);
    expect(idsOf(await ok("GET", `/messages/${dm.id}`, undefined, owner.token))).toEqual([kept.id]);
  });

  test("hard delete removes only the target from search, Activity, unread markers and reactions", async () => {
    const { author, owner, channelId } = await fixture();
    const kept = await send(channelId, author.token, "Release checklist");
    const target = await send(channelId, author.token, "Release draft");
    for (const { id } of [kept, target]) {
      await ok("POST", `/messages/${channelId}/${id}/reactions`, { emoji: "👍", active: true }, owner.token);
    }
    const search = async () => {
      const page = await ok("GET", `/search/messages?q=Release&conversationId=${channelId}`, undefined, owner.token);
      return idsOf(page.results).sort();
    };
    const activity = () => ok("GET", "/activity", undefined, owner.token);
    const unreadIds = async () => idsOf(await db.select({ id: messageUnreads.messageId }).from(messageUnreads)
      .where(and(eq(messageUnreads.conversationId, channelId), eq(messageUnreads.userId, owner.id)))).sort();
    const reactionIds = async () => idsOf(await db.select({ id: messageReactions.messageId }).from(messageReactions)
      .where(inArray(messageReactions.messageId, [kept.id, target.id]))).sort();
    const both = [kept.id, target.id].sort();
    expect(await search()).toEqual(both);
    expect(await unreadIds()).toEqual(both);
    expect(await reactionIds()).toEqual(both);
    expect(await activity()).toMatchObject({
      totalUnreadMessages: 2,
      items: [{ conversationId: channelId, unreadCount: 2, latestMessage: { id: target.id } }],
    });

    await expectDeleted(channelId, target.id, author.token);
    expect(await storedIds(channelId)).toEqual([kept.id]);
    expect(await search()).toEqual([kept.id]);
    expect((await req("GET", `/search/messages/${target.id}/context`, undefined, owner.token)).status).toBe(404);
    expect(await unreadIds()).toEqual([kept.id]);
    expect(await reactionIds()).toEqual([kept.id]);
    expect(await activity()).toMatchObject({
      totalUnreadMessages: 1,
      items: [{ conversationId: channelId, unreadCount: 1, latestMessage: { id: kept.id } }],
    });
  });

  test("deleting a reply keeps its root, surviving replies and their summary", async () => {
    const { owner, author, channelId } = await fixture();
    const root = await send(channelId, owner.token, "Review this");
    const first = await send(channelId, owner.token, "Earlier reply", { parentMessageId: root.id });
    const last = await send(channelId, author.token, "Broadcast reply", {
      parentMessageId: root.id, alsoSendToConversation: true,
    });
    const page = () => ok("GET", `/messages/${channelId}/threads/${root.id}`, undefined, owner.token);
    expect((await page()).root.thread.replyCount).toBe(2);
    expect((await remove(channelId, last.id, owner.token)).status).toBe(403);
    await expectDeleted(channelId, last.id, author.token);
    const remaining = await page();
    expect(idsOf(remaining.replies)).toEqual([first.id]);
    expect(remaining.root).toMatchObject({
      id: root.id,
      thread: { replyCount: 1, lastReplyAt: first.createdAt, participants: [{ id: owner.id }] },
    });
    expect(idsOf(await ok("GET", `/messages/${channelId}`, undefined, owner.token))).toEqual([root.id]);
    await expectDeleted(channelId, first.id, owner.token);
    expect(await storedIds(channelId)).toEqual([root.id]);
    expect((await page()).root.thread).toBeUndefined();
  });

  test("a concurrent reply is either kept or refused, never acknowledged and lost", async () => {
    const { owner, author, channelId } = await fixture();
    const root = await send(channelId, author.token, "Review this");
    const [reply, deletion] = await Promise.all([
      req("POST", `/messages/${channelId}`, { parentMessageId: root.id, content: "My review" }, owner.token),
      remove(channelId, root.id, author.token),
    ]);
    if (reply.status === 200) {
      expect(deletion.status).toBe(409);
      expect(deletion.body.code).toBe("THREAD_HAS_OTHER_REPLIES");
      expect(await storedIds(channelId)).toEqual([root.id, reply.body.id].sort());
    } else {
      expect(deletion.status).toBe(200);
      expect(deletion.body.deletedMessageIds).toEqual([root.id]);
      expect(reply.status).toBe(400);
      expect(await storedIds(channelId)).toEqual([]);
    }
  });

  for (const broadcast of [false, true]) {
    test(`a ${broadcast ? "broadcast" : "thread-only"} reply from another person protects the whole thread`, async () => {
      const { owner, author, channelId } = await fixture();
      const root = await send(channelId, author.token, "Review this");
      const mine = await send(channelId, author.token, "My note", { parentMessageId: root.id });
      const peer = await send(channelId, owner.token, "My review", {
        parentMessageId: mine.id, alsoSendToConversation: broadcast,
      });
      await ok("POST", `/messages/${channelId}/${peer.id}/reactions`, { emoji: "👍", active: true }, author.token);
      const snapshot = async () => ({
        thread: await ok("GET", `/messages/${channelId}/threads/${root.id}`, undefined, author.token),
        timeline: idsOf(await ok("GET", `/messages/${channelId}`, undefined, author.token)),
        activity: await ok("GET", "/activity", undefined, author.token),
        unreads: await db.select().from(messageUnreads).where(eq(messageUnreads.conversationId, channelId))
          .orderBy(messageUnreads.userId, messageUnreads.messageId),
      });
      const before = await snapshot();
      expect(before.thread.root.thread.replyCount).toBe(2);
      expect(idsOf(before.thread.replies)).toEqual([mine.id, peer.id]);
      expect(before.thread.replies[1].reactions).toMatchObject([{ emoji: "👍", count: 1 }]);
      expect(before.timeline).toEqual(broadcast ? [root.id, peer.id] : [root.id]);
      expect(before.activity.totalUnreadMessages).toBe(1);
      expect(before.unreads).toContainEqual(expect.objectContaining({ userId: author.id, messageId: peer.id }));
      expect(await remove(channelId, root.id, author.token)).toEqual({
        status: 409,
        body: { code: "THREAD_HAS_OTHER_REPLIES", error: "Others have replied in this thread, so it cannot be deleted. You can edit it instead." },
      });
      expect(await snapshot()).toEqual(before);

      await expectDeleted(channelId, peer.id, owner.token);
      await expectDeleted(channelId, root.id, author.token, [root.id, mine.id]);
      expect(await storedIds(channelId)).toEqual([]);
    });
  }
});

test("both private-channel sessions receive the removal and the new summary", async () => {
  const { owner, author, workspaceId } = await fixture();
  const channel = await ok("POST", "/conversations/channel", {
    workspaceId, name: "review", isPrivate: true, memberIds: [author.id],
  }, owner.token);
  const root = await send(channel.id, owner.token, "Plans");
  const keep = await send(channel.id, owner.token, "Keep me", { parentMessageId: root.id });
  const target = await send(channel.id, author.token, "Remove me", { parentMessageId: root.id });
  const server = new Elysia().use(wsRoutes).listen({ port: 0, hostname: "127.0.0.1" });
  const sockets: WebSocket[] = [];
  const next = (ws: WebSocket, type: string) => new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Missing ${type}`)), 5_000);
    function receive(event: MessageEvent) {
      const frame = JSON.parse(String(event.data));
      if (frame.type !== type) return;
      clearTimeout(timer);
      ws.removeEventListener("message", receive);
      resolve(frame);
    }
    ws.addEventListener("message", receive);
  });
  try {
    for (const user of [owner, author]) {
      const ws = new WebSocket(`ws://127.0.0.1:${server.server!.port}/ws`);
      sockets.push(ws);
      const authenticated = next(ws, "auth_ok");
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: user.token }));
      expect((await authenticated).userId).toBe(user.id);
    }
    const frames = Promise.all(sockets.map(socket => next(socket, "message_deleted")));
    // The refused root deletion must not be the next event on either socket.
    expect((await remove(channel.id, root.id, owner.token)).body.code).toBe("THREAD_HAS_OTHER_REPLIES");
    await expectDeleted(channel.id, target.id, author.token);
    for (const frame of await frames) {
      expect(frame).toMatchObject({
        conversationId: channel.id, messageId: target.id, deletedMessageIds: [target.id],
        threadId: null, parentMessageId: root.id,
        rootThread: { replyCount: 1, lastReplyAt: keep.createdAt, participants: [{ id: owner.id }] },
      });
      expect(JSON.stringify(frame)).not.toContain(target.content);
    }
  } finally {
    for (const socket of sockets) socket.close();
    await server.stop(true);
  }
});

async function hermesTask(title = "Review") {
  const { owner, author, workspaceId } = await fixture();
  const bot = await ok("POST", "/bots/create", { name: "Task bot", kind: "hermes", workspaceId }, owner.token);
  userIds.push(bot.userId);
  const dm = await ok("POST", "/conversations/dm", { workspaceId, otherUserId: bot.userId }, author.token);
  const task = await ok("POST", `/conversations/threads/${dm.id}`, { title, botId: bot.id }, author.token);
  return {
    author,
    botToken: bot.apiKey as string,
    botUserId: bot.userId as string,
    botId: bot.id as string,
    dmId: dm.id as string,
    taskId: task.id as string,
  };
}

// Model completed dispatch of one real message event, without running a bot or
// draining unrelated work from the same conversation.
async function finishDispatch(messageId: string) {
  const jobs = await db.update(queueJobs).set({ state: "completed", completedOn: new Date() })
    .where(and(eq(queueJobs.name, "chat.message.sent"), eq(queueJobs.aggregateId, messageId)))
    .returning({ id: queueJobs.id });
  expect(jobs).toHaveLength(1);
}

describe("deletion in Hermes tasks", () => {
  test("deleting the naming prompt removes its title from the task list, search and realtime", async () => {
    const title = "Umbrella forecast";
    const { author, botToken, botUserId, dmId, taskId } = await hermesTask(title);
    const prompt = await send(dmId, author.token, "Umbrella\n  forecast", { threadId: taskId });
    const kept = await send(dmId, botToken, "Weather report", { threadId: taskId });
    const list = async () => (await ok("GET", `/conversations/threads/${dmId}`, undefined, botToken)).items;
    const search = async () => (await ok("GET", "/search/destinations?q=Umbrella&kinds=task", undefined, author.token)).destinations;
    expect(await list()).toMatchObject([{ id: taskId, title }]);
    expect(await search()).toMatchObject([{ threadId: taskId, title }]);
    expect((await remove(dmId, prompt.id, author.token)).status).toBe(409);
    expect(await list()).toMatchObject([{ id: taskId, title }]);
    await finishDispatch(prompt.id);

    const received = Promise.withResolvers<RealtimeEvent>();
    const unsubscribe = await getRealtimeBus().subscribe((envelope) => {
      if (envelope.event.type === "conversation_thread_updated" && envelope.event.thread.id === taskId) {
        received.resolve(envelope);
      }
    });
    try {
      await expectDeleted(dmId, prompt.id, author.token);
      const tasks = await list();
      expect(tasks).toMatchObject([{ id: taskId, title: "New task" }]);
      expect(await search()).toEqual([]);
      expect(await storedIds(dmId)).toEqual([kept.id]);
      const update = await received.promise;
      expect(update.targetUserIds.sort()).toEqual([author.id, botUserId].sort());
      expect(update.event).toEqual({ type: "conversation_thread_updated", conversationId: dmId, thread: tasks[0] });
    } finally {
      await unsubscribe();
    }
  });

  test("only the first human prompt can clear its truncated title", async () => {
    const prefix = "0123456789".repeat(4) + "abcde";
    const title = `${prefix}...`;
    const { author, botToken, dmId, taskId } = await hermesTask(title);
    const task = () => ok("GET", `/conversations/threads/${dmId}/${taskId}`, undefined, author.token);
    const intro = await send(dmId, botToken, title, { threadId: taskId });
    const first = await send(dmId, author.token, `${prefix} first prompt`, { threadId: taskId });
    const later = await send(dmId, author.token, `${prefix} later prompt`, { threadId: taskId });
    await finishDispatch(first.id);
    await finishDispatch(later.id);
    await expectDeleted(dmId, later.id, author.token);
    expect((await task()).title).toBe(title);
    await expectDeleted(dmId, intro.id, botToken);
    expect((await task()).title).toBe(title);
    await expectDeleted(dmId, first.id, author.token);
    expect((await task()).title).toBe("New task");
  });

  test("deleting the first prompt preserves a chosen task title", async () => {
    const { author, dmId, taskId } = await hermesTask("Review");
    const first = await send(dmId, author.token, "Review", { threadId: taskId });
    await finishDispatch(first.id);
    await ok("PATCH", `/conversations/threads/${dmId}`, { threadId: taskId, title: "Keep this name" }, author.token);
    await expectDeleted(dmId, first.id, author.token);
    const task = await ok("GET", `/conversations/threads/${dmId}/${taskId}`, undefined, author.token);
    expect(task.title).toBe("Keep this name");
  });

  test("a bot's hard-deleted final answer leaves no output in the run and cannot be replayed", async () => {
    const { author, botToken, botId, dmId, taskId } = await hermesTask();
    const prompt = await send(dmId, author.token, "Send your answer", { threadId: taskId });
    await finishDispatch(prompt.id);
    const [run] = await db.insert(botInvocations).values({
      botId, conversationId: dmId, threadId: taskId, triggerMessageId: prompt.id,
      adapterKind: "hermes", status: "running", startedAt: new Date(),
    }).returning({ id: botInvocations.id });
    const draft = await ok("POST", "/hermes-platform/messages", {
      invocationId: run.id, content: "Partial answer", platformMessageId: randomUUID(),
    }, botToken);
    expect((await remove(dmId, draft.messageId, botToken)).status).toBe(409);
    const body = { invocationId: run.id, content: "Discard this answer", platformMessageId: randomUUID(), complete: true };
    const answer = await ok("POST", "/hermes-platform/messages", body, botToken);
    await expectDeleted(dmId, draft.messageId, botToken);
    const readRun = async () => (await db.select().from(botInvocations).where(eq(botInvocations.id, run.id)))[0];
    expect((await readRun()).responseJson?.output).toBe(body.content);
    await expectDeleted(dmId, answer.messageId, botToken);
    const after = await readRun();
    expect(after.responseMessageId).toBeNull();
    expect(after.responseJson).toMatchObject({ completion: { type: "message" } });
    expect(after.responseJson).not.toHaveProperty("output");
    expect((await req("POST", "/hermes-platform/messages", body, botToken)).status).toBe(409);
    expect(await storedIds(dmId)).toEqual([prompt.id]);
  });

  test("pending dispatch protects only its target, not every message in the task", async () => {
    const { author, botToken, dmId, taskId } = await hermesTask();
    const history = await send(dmId, author.token, "Previous question", { threadId: taskId });
    await finishDispatch(history.id);
    const answer = await send(dmId, botToken, "Previous answer", { threadId: taskId });
    const target = await send(dmId, author.token, "New question", { threadId: taskId });
    expect((await remove(dmId, answer.id, author.token)).status).toBe(403);
    expect((await remove(dmId, target.id, botToken)).status).toBe(403);
    expect((await remove(dmId, target.id, author.token)).status).toBe(409);
    await expectDeleted(dmId, history.id, author.token);
    expect(await storedIds(dmId)).toEqual([answer.id, target.id].sort());

    await finishDispatch(target.id);
    await expectDeleted(dmId, target.id, author.token);
    // A Hermes task is not a reply thread: its own row and the bot's answer remain.
    const page = await ok("GET", `/messages/${dmId}/task-page?threadId=${taskId}`, undefined, author.token);
    expect(idsOf(page.messages)).toEqual([answer.id]);
  });

  test("a busy reply blocks the whole root cascade but not deletion elsewhere in the same task", async () => {
    const { author, botId, botToken, dmId, taskId } = await hermesTask();
    const root = await send(dmId, author.token, "Question", { threadId: taskId });
    await finishDispatch(root.id);
    const sibling = await send(dmId, botToken, "First reply", { parentMessageId: root.id });
    const trigger = await send(dmId, author.token, "Follow-up question", { parentMessageId: root.id });
    const thread = () => ok("GET", `/messages/${dmId}/threads/${root.id}`, undefined, author.token);
    expect(await remove(dmId, root.id, author.token)).toEqual({
      status: 409, body: { error: "Wait for the bot to finish responding before deleting this message" },
    });
    expect(idsOf((await thread()).replies)).toEqual([sibling.id, trigger.id]);

    await finishDispatch(trigger.id);
    const [run] = await db.insert(botInvocations).values({
      botId, conversationId: dmId, threadId: taskId, triggerMessageId: trigger.id,
      adapterKind: "hermes", status: "running", startedAt: new Date(),
    }).returning({ id: botInvocations.id });
    expect((await remove(dmId, trigger.id, author.token)).status).toBe(409);
    expect((await remove(dmId, root.id, author.token)).status).toBe(409);
    expect(idsOf((await thread()).replies)).toEqual([sibling.id, trigger.id]);
    await db.update(botInvocations).set({ status: "completed", completedAt: new Date() })
      .where(eq(botInvocations.id, run.id));
    // Once idle, the author's own reply and the bot's reply can go with the root.
    await expectDeleted(dmId, root.id, author.token, [root.id, sibling.id, trigger.id]);
    expect(await storedIds(dmId)).toEqual([]);
  });
});
