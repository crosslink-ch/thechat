import { expect } from "bun:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { cleanup, fixture, until } from "./helpers";

export const bundle = join(import.meta.dir, "../dist/thechat-agent.mjs");
export const message = (id: string, content: string, parentMessageId?: string, senderId = "alice", conversationId = "dm") => ({
  id, content, parentMessageId, senderId, senderName: "Alice", senderType: "human", conversationId,
  createdAt: new Date().toISOString(), threadId: null,
});
export type Message = ReturnType<typeof message> & { thread?: { lastReplyAt: string } };

export function fake() {
  const { cwd, calls } = fixture();
  const token = "bot_not-for-display";
  const posts: any[] = [], reactions: any[] = [], frames: any[] = [], paths: string[] = [];
  const members = [{ userId: "alice", user: { email: "ALICE@test.dev", type: "human" } }];
  const history: Message[] = [];
  const options = { auth: "ok", pong: true, memberError: false, reactionError: false, statuses: [] as number[] };
  let socket: Bun.ServerWebSocket<undefined>;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === "/ws" && server.upgrade(req)) return;
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
      paths.push(path);
      if (path === "/auth/me") return Response.json({ user: { id: "bot", name: "Chat Bot", type: "bot" } });
      if (path === "/workspaces/list") return Response.json([{ id: "ws" }]);
      if (path === "/workspaces/ws") return Response.json({ id: "ws", members, channels: [{ id: "group" }] }, { status: options.memberError ? 403 : 200 });
      if (path === "/conversations/ws/dms") return Response.json([{ id: "dm" }]);
      if (req.method === "POST") {
        const body = await req.json() as object;
        if (path.endsWith("/reactions")) {
          reactions.push({ path, ...body });
          return Response.json({}, { status: options.reactionError ? 500 : 200 });
        }
        posts.push({ path, ...body });
        return Response.json({}, { status: options.statuses.shift() ?? 200 });
      }
      const [, , conversationId, , root] = path.split("/");
      const before = url.searchParams.get("before") ?? "z";
      const rows = history.filter(m => m.conversationId === conversationId && m.createdAt < before);
      if (root) return Response.json({ root: history.find(m => m.id === root), replies: rows.filter(m => m.parentMessageId === root), hasOlder: false });
      const active = url.searchParams.get("activeSince") ?? "";
      // Like the real server, a root always carries the time of its latest reply.
      const summarized = rows.map(m => {
        const lastReplyAt = history.filter(r => r.parentMessageId === m.id).map(r => r.createdAt).sort().at(-1);
        return lastReplyAt ? { ...m, thread: { lastReplyAt } } : m;
      });
      return Response.json(summarized.filter(m => !m.parentMessageId &&
        (m.createdAt >= active || (m.thread && m.thread.lastReplyAt >= active))).slice(-100));
    },
    websocket: {
      message(ws, data) {
        socket = ws;
        const frame = JSON.parse(String(data));
        frames.push(frame);
        if (frame.type === "auth") {
          if (options.auth === "ok" && frame.token === token) ws.send(JSON.stringify({ type: "auth_ok", userId: "bot" }));
          else ws.send(JSON.stringify({ type: "auth_error", message: "invalid " + token, retryable: options.auth === "retry" }));
        }
        if (options.pong && frame.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
      },
    },
  });
  cleanup(() => server.stop(true));
  const fire = (m: Message) => socket.send(JSON.stringify({ type: "new_message", message: m,
    conversationType: m.conversationId === "dm" ? "direct" : "group" }));
  const start = (allowed = "alice@test.dev", args: string[] = ["claude"], runtime = "node", preload: string[] = []) => {
    const path = join(cwd, "adapter.env");
    writeFileSync(path, `THECHAT_BASE_URL=${server.url}\nTHECHAT_BOT_TOKEN=${token}\nTHECHAT_ALLOWED_USERS=${allowed}\n`);
    const command = args.slice();
    command.splice(1, 0, "--env-file", path, "--cwd", cwd);
    const child = Bun.spawn([runtime, ...preload, bundle, ...command], {
      env: { PATH: `${cwd}:${process.env.PATH}`, XDG_STATE_HOME: cwd, HOME: cwd }, stdout: "pipe", stderr: "pipe",
    });
    cleanup(() => { child.kill(); });
    let log = "";
    for (const stream of [child.stdout, child.stderr]) void (async () => {
      for await (const data of stream) log += new TextDecoder().decode(data);
    })();
    const ready = async () => {
      await until(() => { if (child.exitCode != null) throw new Error(log); return /connected as/i.test(log); });
      expect(log).not.toContain(token);
    };
    return { child, ready, log: () => log, stop: async () => { child.kill(); await child.exited; } };
  };
  return { cwd, calls, posts, reactions, frames, options, start, fire, paths, members, history, disconnect: () => socket.close() };
}
