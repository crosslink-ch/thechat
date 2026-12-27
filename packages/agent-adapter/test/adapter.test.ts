import { expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { until } from "./helpers";
import { fake, message, bundle } from "./server";

test("CLI: help, required allowlist, fatal auth and retries never log token", async () => {
  const server = fake();
  expect(Bun.spawnSync(["node", bundle, "--help"]).stdout.toString()).toContain("opencode");
  const missing = server.start("");
  expect(await missing.child.exited).not.toBe(0);
  expect(missing.log()).toContain("THECHAT_ALLOWED_USERS");
  server.options.auth = "retry";
  const bad = server.start();
  await until(() => server.frames.length > 0);
  server.options.auth = "bad";
  expect(await bad.child.exited).not.toBe(0);
  expect(server.frames).toHaveLength(2);
  expect(bad.log()).toMatch(/authentication failed/i);
  expect(bad.log()).not.toContain("bot_not-for-display");
});

test("WS: only human DMs; reply under root; dedupe, retry and accept 409; private session state", async () => {
  const s = fake();
  s.history.push({ ...message("old", "no"), createdAt: new Date(Date.now() - 3000).toISOString() });
  s.options.statuses = [502, 409];
  const adapter = s.start();
  await adapter.ready();
  for (const item of ["Chat Bot", "claude", s.cwd, "alice@test.dev"]) expect(adapter.log()).toContain(item);
  s.fire({ ...message("bot1", "loop"), senderType: "bot" });
  s.fire(message("self", "loop", undefined, "bot"));
  s.fire(message("a", "hello"));
  s.fire(message("a", "hello"));
  await until(() => s.reactions.some(r => !r.active));
  expect(s.posts).toHaveLength(2);
  expect(s.posts[0]).toEqual(s.posts[1]);
  expect(s.posts[0]).toMatchObject({ parentMessageId: "a", path: "/messages/dm", content: "**Final** hello" });
  expect(s.posts[0].clientMessageId).toBeTruthy();
  expect(s.reactions).toEqual([true, false].map(active => ({ path: "/messages/dm/a/reactions", active, emoji: "👀" })));
  expect(s.frames).toContainEqual({ type: "typing", conversationId: "dm", parentMessageId: "a" });
  expect(s.calls()).toHaveLength(1);
  expect(s.calls()[0].leaked).toEqual([]);
  const dir = join(s.cwd, "thechat-agent");
  const file = join(dir, readdirSync(dir).find(f => f.endsWith(".json"))!);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).toContain(s.calls()[0].session_id);
  expect(readFileSync(file, "utf8")).not.toContain("bot_not-for-display");
});
test("channel: first mention in thread, context, follow-ups, other mentions, attachments and session recovery", async () => {
  const s = fake();
  await s.start("*").ready();
  const channel = (id: string, text: string, parent?: string) => message(id, text, parent, "alice", "group");
  const first = channel("root", "Earlier topic");
  s.history.push(first);
  s.fire(first);
  s.fire(channel("unrelated", "nothing", "root"));
  const ask = { ...channel("ask", "@Old question", "root"), contentFormat: "parts-v1",
    parts: [{ type: "reference", refType: "user", refId: "bot", label: "Old" }, { type: "text", text: " question" }],
    attachments: [{ fileName: "data.csv" }] };
  s.history.push(ask, { ...channel("future", "not yet", "root"), createdAt: new Date(Date.now() + 500).toISOString() });
  s.fire(ask);
  await until(() => s.posts.length);
  expect(s.posts[0].parentMessageId).toBe("root");
  expect(s.calls()[0].prompt).toMatch(/Alice: Earlier topic.*Alice: question.*data.csv.*cannot open/s);
  expect(s.calls()[0].prompt).not.toMatch(/@Old|not yet/);
  s.fire(channel("ignore", "@Other can you?", "root"));
  s.fire(channel("followup", "more", "root"));
  await until(() => s.posts.length === 2);
  expect(s.calls()[1]).toMatchObject({ prompt: "Alice: more", resume: true, session_id: s.calls()[0].session_id });
  s.fire(channel("new", "@Chat Bot hey"));
  await until(() => s.posts.length === 3);
  expect(s.calls()[2]).toMatchObject({ prompt: "Alice: hey", resume: false });
});

test("allowlist: fail closed, one refusal per thread, refresh unknown members, ID allowed", async () => {
  const s = fake();
  await s.start("alice@test.dev, bob@test.dev, charlie").ready();
  s.fire(message("a", "hello", undefined, "bob"));
  s.fire(message("b", "again", "a", "bob"));
  await until(() => s.posts.length);
  expect(s.posts[0].content).toContain("Sorry");
  s.members.push({ userId: "bob", user: { email: "Bob@test.dev", type: "human" } });
  s.options.memberError = true;
  s.fire(message("c", "@Chat Bot hey", undefined, "bob", "group"));
  await until(() => s.posts.some(p => p.parentMessageId === "c"));
  expect(s.posts).toHaveLength(2);
  expect(s.calls()).toHaveLength(0);
  s.options.memberError = false;
  s.fire(message("d", "now", undefined, "bob"));
  s.fire(message("e", "id", undefined, "charlie"));
  await until(() => s.posts.length === 4);
  expect(s.calls().map(c => c.prompt).sort()).toEqual(["id", "now"]);
});

test("busy threads batch, cap at four, /stop cancels only one, periodic typing, reaction failures harmless", async () => {
  const s = fake();
  await s.start().ready();
  s.options.reactionError = true;
  for (const id of ["a", "b", "c", "d", "e"]) s.fire(message(id, "slow"));
  await until(() => s.calls().length === 4);
  s.fire(message("b1", "one", "b"));
  s.fire(message("b2", "two", "b"));
  await Bun.sleep(200);
  expect(s.calls()).toHaveLength(4);
  s.fire(message("stop", "@Chat Bot /StOp", "a"));
  await until(() => s.posts.some(p => p.content === "Stopped."));
  await until(() => s.posts.length === 6, 8000);
  expect(s.posts.filter(p => p.parentMessageId === "a")).toHaveLength(1);
  expect(s.calls().filter(c => c.resume).map(c => c.prompt)).toEqual(["one\n\ntwo"]);
  expect(s.frames.filter(f => f.type === "typing" && f.parentMessageId === "b").length).toBeGreaterThanOrEqual(3);
});

test("Bun runtime: safe error reply, next turn succeeds, missing Claude session uses thread history", async () => {
  const s = fake();
  await s.start("*", ["claude"], "bun").ready();
  s.fire(message("bad", "fail"));
  await until(() => s.posts.length);
  expect(s.posts[0].content).toContain("Not signed in");
  expect(s.posts[0].content).not.toMatch(/never-repeat|main/);
  const m = message("good", "first");
  s.history.push(m);
  s.fire(m);
  await until(() => s.posts.length === 2);
  s.fire(message("again", "gone", "good"));
  await until(() => s.posts.length === 3);
  expect(s.calls().at(-1).resume).toBe(false);
  expect(s.calls().at(-1).prompt).toMatch(/Alice: first.*gone/s);
});

test("reconnect: discover new DM and channel replies under old roots, dedupe, respect 24 hour cutoff", async () => {
  const s = fake();
  const old = new Date(Date.now() - 2 * 86400000).toISOString();
  const known = message("known", "first");
  const adapter = s.start();
  await adapter.ready();
  s.fire(known);
  await until(() => s.posts.length === 1);
  s.disconnect();
  const root = { ...message("root", "old", undefined, "alice", "group"), createdAt: old, thread: { lastReplyAt: new Date().toISOString() } };
  s.history.push(known, root, { ...message("old", "stale"), createdAt: old }, message("reply", "@Chat Bot offline", "root", "alice", "group"),
    message("more", "next", "known"), message("new", "fresh"));
  await until(() => s.posts.length >= 4);
  expect(s.posts.map(p => p.parentMessageId).sort()).toEqual(["known", "known", "new", "root"]);
  expect(s.calls().find(c => c.prompt === "next").session_id).toBe(s.calls()[0].session_id);
});

test("restart drains pending messages and resends saved output with the same IDs without re-running", async () => {
  const s = fake();
  const first = s.start();
  await first.ready();
  s.options.statuses = [503];
  s.fire(message("a", "first"));
  s.fire(message("b", "slow"));
  await until(() => s.posts.length);
  await first.stop();
  await s.start().ready();
  await until(() => s.posts.length === 3);
  expect(s.posts[1]).toEqual(s.posts[0]);
  expect(s.calls().filter(c => c.prompt === "first")).toHaveLength(1);
  expect(s.posts[2].parentMessageId).toBe("b");
});
test("command forwarding: arbitrary ACP and OpenCode preset accept exact args after --", async () => {
  const s = fake();
  const adapter = s.start("*", ["acp", "--", "node", `${import.meta.dir}/acp.mjs`, "resume"]);
  await adapter.ready();
  s.fire(message("acp", "test"));
  await until(() => s.posts.length);
  expect(s.posts[0].content).toBe("final test");
  await adapter.stop();
  const executable = join(s.cwd, "opencode");
  await Bun.write(executable, `#!/usr/bin/env node
    if (JSON.stringify(process.argv.slice(2)) !== '["acp","--example","space here"]') process.exit(1);
    import(${JSON.stringify(`${import.meta.dir}/acp.mjs`)});
  `);
  const { chmodSync } = await import("node:fs");
  chmodSync(executable, 0o700);
  await s.start("*", ["opencode", "--", "--example", "space here"]).ready();
  s.fire(message("opencode", "hello"));
  await until(() => s.posts.length === 2);
  expect(s.posts[1].content).toBe("final hello");
});

test("catch-up finds a first mention under a root buried behind older inactive messages", async () => {
  const s = fake();
  const old = new Date(Date.now() - 3 * 86400000).toISOString();
  await s.start().ready();
  s.disconnect();
  const root = { ...message("root", "topic", undefined, "alice", "group"), createdAt: old, thread: { lastReplyAt: new Date().toISOString() } };
  s.history.push(root);
  for (let n = 0; n < 101; n++) s.history.push({ ...message(`inactive-${n}`, "old", undefined, "alice", "group"), createdAt: old });
  s.history.push(message("ask", "@Chat Bot new question", "root", "alice", "group"));
  await until(() => s.posts.length);
  expect(s.posts[0].content).toContain("new question");
  expect(s.posts[0].parentMessageId).toBe("root");
});
test("a 25s heartbeat pings the server and reconnects on a missing pong", async () => {
  const s = fake();
  // Speed up just the heartbeat in this child, without changing production timing.
  const preload = join(s.cwd, "timer.mjs");
  await Bun.write(preload, `const interval = setInterval;
    globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 25000 ? 150 : ms, ...args);`);
  await s.start("*", ["claude"], "node", ["--import", preload]).ready();
  await until(() => s.frames.filter(f => f.type === "ping").length >= 2);
  expect(s.frames.filter(f => f.type === "auth")).toHaveLength(1);
  s.options.pong = false;
  await until(() => s.frames.filter(f => f.type === "auth").length >= 2);
});
test("reconnection does not turn earlier channel context into a new request", async () => {
  const s = fake();
  const adapter = s.start();
  await adapter.ready();
  const root = message("root", "topic", undefined, "alice", "group");
  const before = message("before", "context only", "root", "alice", "group");
  const ask = message("ask", "@Chat Bot help", "root", "alice", "group");
  s.history.push(root, before, ask);
  for (const m of s.history) s.fire(m);
  await until(() => s.reactions.some(r => !r.active));
  s.disconnect();
  await until(() => (adapter.log().match(/Connected as/g) ?? []).length === 2);
  s.fire(message("next", "continue", "root", "alice", "group"));
  await until(() => s.calls().length >= 2);
  expect(s.calls()[0].prompt).toContain("Alice: context only");
  expect(s.calls()[1].prompt).toBe("Alice: continue");
  expect(s.calls()).toHaveLength(2);
});
