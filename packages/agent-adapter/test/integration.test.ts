import { expect, test } from "bun:test";
import { SQL } from "bun";
import { join } from "node:path";
import type { ChatMessage, MessageThreadPage } from "@thechat/shared";
import { fixture, until } from "./helpers";
import { bundle } from "./server";

// A real worker consumes queued jobs. Never start it against a developer's normal database.
const database = URL.parse(process.env.DATABASE_URL || "");
const redis = URL.parse(process.env.REDIS_URL || "redis://localhost:16380");
const local = (url: URL | null) => url && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
async function available() {
  if (!database || !redis || !local(database) || !local(redis) || !/_(test|e2e)$/.test(database.pathname)) return false;
  const db = new SQL(database.href, { connectionTimeout: 2 });
  try {
    await db`select 1`;
    const socket = await Bun.connect({ hostname: redis.hostname, port: Number(redis.port) || 6379, socket: { data() {} } });
    socket.end();
    return true;
  } catch { return false; }
  finally { await db.close(); }
}

test.skipIf(!await available())("real API + worker: download, DMs, sessions, reactions, channel, refusal and offline replay", async () => {
  const { cwd, calls } = fixture();
  const port = process.env.THECHAT_BACKEND_PORT || "13411";
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env, NODE_ENV: "test", THECHAT_BACKEND_HOST: "127.0.0.1", THECHAT_BACKEND_PORT: port,
    THECHAT_BACKEND_URL: base, BETTER_AUTH_URL: base, THECHAT_OTEL_ENABLED: "false", REQUIRE_EMAIL_VERIFICATION: "false",
    BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(), REDIS_URL: redis!.href,
    REDIS_KEY_PREFIX: process.env.REDIS_KEY_PREFIX ?? "thechat-adapter", THECHAT_LOG_LEVEL: "info",
  };
  const children: Bun.Subprocess[] = [];
  const users: string[] = [];
  const start = (cmd: string[], dir: string, environment: NodeJS.ProcessEnv) => {
    const proc = Bun.spawn(cmd, { env: environment, cwd: dir, stdout: "pipe", stderr: "pipe" });
    children.push(proc);
    let log = "";
    for (const stream of [proc.stdout, proc.stderr]) void (async () => {
      for await (const data of stream) log = (log + new TextDecoder().decode(data)).slice(-8192);
    })();
    return { proc, ready: async (pattern: RegExp) => until(() => {
      if (proc.exitCode !== null) throw new Error(`${cmd.at(-1)} exited with ${proc.exitCode}`);
      return pattern.test(log);
    }, 12000) };
  };
  async function stop(proc: Bun.Subprocess) {
    if (proc.exitCode == null && !proc.signalCode) proc.kill();
    const kill = setTimeout(() => proc.kill("SIGKILL"), 5000);
    await proc.exited;
    clearTimeout(kill);
  }
  async function api(path: string, token?: string, body?: object) {
    const response = await fetch(base + path, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { ...(body && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }) },
    });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json() as Promise<any>;
  }
  async function register(name: string) {
    const email = `adapter-${crypto.randomUUID()}@example.com`;
    const { user, accessToken } = await api("/auth/register", undefined, { name, email, password: crypto.randomUUID() });
    users.push(user.id);
    return { email, token: accessToken };
  }
  try {
    const apiDir = join(import.meta.dir, "../../api");
    const worker = start([process.execPath, "run", "--env-file", "../../.env", "src/scripts/worker.ts"], apiDir, env);
    const server = start([process.execPath, "run", "--env-file", "../../.env", "src/index.ts"], apiDir, env);
    await worker.ready(/durable queues are running/);
    await until(async () => {
      if (server.proc.exitCode !== null) throw new Error("API exited before readiness");
      return (await api("/health").catch(() => null))?.db === "connected";
    }, 12000);
    const response = await fetch(base + "/agent/thechat-agent.mjs");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    const script = await response.text();
    expect(script.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(script === await Bun.file(bundle).text()).toBe(true);
    await Bun.write(join(cwd, "thechat-agent.mjs"), script);
    const alice = await register("Alice");
    const bob = await register("Bob");
    const { id: workspaceId } = await api("/workspaces/create", alice.token, { name: "Adapter integration" });
    const bot = await api("/bots/create", alice.token, { name: "Chat Bot", kind: "webhook" });
    users.push(bot.userId);
    await api(`/bots/${bot.id}/workspaces`, alice.token, { workspaceId });
    const invite = await api("/invites/create", alice.token, { workspaceId, email: bob.email });
    await api("/invites/accept", bob.token, { inviteId: invite.id });
    const channel = (await api(`/workspaces/${workspaceId}`, alice.token)).channels[0].id;
    const { id: dm } = await api("/conversations/dm", alice.token, { workspaceId, otherUserId: bot.userId });
    const launch = async () => {
      const adapter = start(["node", "thechat-agent.mjs", "claude"], cwd, {
        PATH: `${cwd}:${process.env.PATH}`, HOME: cwd, XDG_STATE_HOME: cwd, THECHAT_BASE_URL: base,
        THECHAT_BOT_TOKEN: bot.apiKey, THECHAT_ALLOWED_USERS: alice.email.toUpperCase(),
      });
      await adapter.ready(/Connected as Chat Bot/);
      return adapter.proc;
    };
    const send = (conversation: string, content: string, parentMessageId?: string, token = alice.token) =>
      api(`/messages/${conversation}`, token, { content, parentMessageId, clientMessageId: crypto.randomUUID() });
    const thread = (m: ChatMessage): Promise<MessageThreadPage> => api(`/messages/${m.conversationId}/threads/${m.id}`, alice.token);
    const replies = async (m: ChatMessage) => (await thread(m)).replies.filter(r => r.senderId === bot.userId);
    const answer = (m: ChatMessage, index = 0) => until(async () => (await replies(m))[index], 8000);
    const adapter = await launch();
    const first = await send(dm, "observe");
    const eyes = async () => (await thread(first)).root.reactions?.some(r => r.emoji === "👀");
    await until(eyes);
    expect(await answer(first)).toMatchObject({ content: "**Final** observe", parentMessageId: first.id });
    await until(async () => !await eyes());
    await send(dm, "next", first.id);
    expect((await answer(first, 1)).content).toBe("**Final** next");
    expect(calls()[1]).toMatchObject({ resume: true, session_id: calls()[0].session_id });
    const second = await send(dm, "second");
    expect((await answer(second)).parentMessageId).toBe(second.id);
    expect(calls()[2].session_id).not.toBe(calls()[0].session_id);
    const ignored = await send(channel, "plain text");
    const mention = await api(`/messages/${channel}`, alice.token, { contentFormat: "parts-v1", parts: [
      { type: "reference", refType: "user", refId: bot.userId }, { type: "text", text: " hello" },
    ] });
    expect(await answer(mention)).toMatchObject({ parentMessageId: mention.id, content: "**Final** Alice: hello" });
    const denied = await send(channel, "@Chat Bot hey", undefined, bob.token);
    expect((await answer(denied)).content).toContain("Sorry");
    expect(await replies(ignored)).toHaveLength(0);
    expect(calls()).toHaveLength(4);
    await stop(adapter);
    await send(dm, "offline", first.id);
    const newDm = await send(dm, "while away");
    await send(channel, "@Chat Bot now", ignored.id);
    await launch();
    expect((await answer(first, 2)).content).toBe("**Final** offline");
    expect(calls().find(call => call.prompt === "offline")).toMatchObject({ resume: true, session_id: calls()[0].session_id });
    expect((await answer(newDm)).content).toBe("**Final** while away");
    expect((await answer(ignored)).content).toMatch(/Alice: plain text.*Alice: now/s);
    await Bun.sleep(300);
    expect(await replies(first)).toHaveLength(3);
    expect(await replies(newDm)).toHaveLength(1);
    expect(await replies(ignored)).toHaveLength(1);
    expect(calls()).toHaveLength(7);
    expect(worker.proc.exitCode).toBeNull();
  } finally {
    await Promise.all(children.map(stop));
    const db = new SQL(database!.href);
    try { for (const id of users.reverse()) await db`delete from users where id = ${id}`; }
    finally { await db.close(); }
  }
}, 60000);
