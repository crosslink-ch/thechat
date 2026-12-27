import { expect, test } from "bun:test";
import { cleanup, fixture, until } from "./helpers";
import { Claude, MissingSession, errorReply } from "../src/agent";

function turn(cwd: string, prompt: string, sessionId: string | null = null, signal = new AbortController().signal) {
  return { cwd, prompt, sessionId, systemPrompt: "Chat note", signal };
}

test("Claude: send stdin, append note, use final result, resume, preserve flags and strip TheChat environment", async () => {
  const { cwd, calls } = fixture();
  process.env.THECHAT_TEST_SECRET = "secret";
  cleanup(() => { delete process.env.THECHAT_TEST_SECRET; });
  const agent = new Claude(["--model", "exact flag"], `${cwd}/claude`);
  const { sessionId, text } = await agent.run(turn(cwd, "hello"));
  expect(text).toBe("**Final** hello");
  expect(sessionId).toMatch(/^[a-f0-9-]{36}$/);
  await agent.run(turn(cwd, "again", sessionId));
  const common = ["-p", "--output-format", "stream-json", "--verbose"];
  const tail = ["--append-system-prompt", "Chat note", "--model", "exact flag"];
  expect(calls()[0]).toMatchObject({ leaked: [], args: [...common, "--session-id", sessionId, ...tail] });
  expect(calls()[1].args).toEqual([...common, "--resume", sessionId, ...tail]);
});

test("Claude: successful subtype with is_error, nonzero exit, expired session and missing binary", async () => {
  const { cwd } = fixture();
  const agent = new Claude([], `${cwd}/claude`);
  await expect(agent.run(turn(cwd, "limit"))).rejects.toThrow("Usage limit reached");
  const error = await agent.run(turn(cwd, "fail")).catch(e => errorReply(e));
  expect(error).toContain("Not signed in");
  expect(error).not.toContain("never-repeat");
  expect(error).not.toContain("at main");
  await expect(agent.run(turn(cwd, "gone", "old"))).rejects.toBeInstanceOf(MissingSession);
  await expect(new Claude([], `${cwd}/missing`).run(turn(cwd, "hi"))).rejects.toThrow(/ENOENT|not found/);
});

test("Claude: abort also kills the tool subprocess", async () => {
  const { cwd, calls } = fixture();
  const cancel = new AbortController();
  const running = new Claude([], `${cwd}/claude`).run(turn(cwd, "block", null, cancel.signal));
  const pid = await until(() => calls()[0]?.child);
  cancel.abort();
  await expect(running).rejects.toThrow();
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
});
import { Acp } from "../src/acp";
function acp(mode = "resume") {
  const agent = new Acp("node", [`${import.meta.dir}/acp.mjs`, mode]);
  cleanup(() => agent.close());
  return agent;
}

test("ACP: multiplex, ignore thought and replay, keep text after last tool, note only on new session", async () => {
  const { cwd, calls } = fixture();
  const agent = acp();
  const [a, b] = await Promise.all([agent.run(turn(cwd, "one")), agent.run(turn(cwd, "two", "saved"))]);
  expect(a.text).toBe("final one");
  expect(b).toEqual({ sessionId: "saved", text: "final two" });
  expect((await agent.run(turn(cwd, "fallback", a.sessionId))).text).toBe("before");
  expect(calls()[0].params).toEqual({ protocolVersion: 1, clientCapabilities: {} });
  expect(calls().filter(c => c.method === "session/resume").map(c => c.params)).toEqual([{ cwd, sessionId: "saved", mcpServers: [] }]);
  expect(new Set(calls().map(c => c.pid)).size).toBe(1);
  expect(calls().filter(c => c.method === "session/prompt").map(c => c.params.prompt[0].text).sort()).toEqual(["Chat note\n\none", "fallback", "two"]);
});

test("ACP: reject or cancel permissions, explain silent rejection or empty answer, prefer actual text", async () => {
  const { cwd, calls } = fixture();
  const agent = acp();
  const answer = async (prompt: string) => (await agent.run(turn(cwd, prompt))).text;
  expect(await answer("permission")).toContain("approval to edit `hello.txt`");
  expect(await answer("permission cancel")).toContain("approvals can't be given from chat");
  expect(await answer("permission text")).toBe("Not allowed.");
  expect(await answer("empty")).toContain("finished without an answer (max_tokens)");
  expect(calls().filter(c => c.result).map(c => c.result.outcome)).toEqual([
    { outcome: "selected", optionId: "no" }, { outcome: "cancelled" }, { outcome: "selected", optionId: "no" },
  ]);
});

test("ACP: load, lost/unsupported sessions, dead child restart, cancel", async () => {
  const { cwd, calls } = fixture();
  const agent = acp("load");
  expect((await agent.run(turn(cwd, "fallback", "saved"))).text).toBe("before");
  expect(calls()[1].method).toBe("session/load");
  await expect(agent.run(turn(cwd, "one", "locked"))).rejects.toThrow("Authentication required");
  await expect(acp().run(turn(cwd, "one", "oc-lost"))).rejects.toBeInstanceOf(MissingSession);
  await expect(agent.run(turn(cwd, "one", "lost"))).rejects.toBeInstanceOf(MissingSession);
  await expect(acp("none").run(turn(cwd, "one", "saved"))).rejects.toBeInstanceOf(MissingSession);
  await expect(agent.run(turn(cwd, "crash"))).rejects.toThrow("agent died");
  expect((await agent.run(turn(cwd, "one", "saved"))).text).toBe("final one");
  expect(calls().filter(c => c.method === "session/load")).toHaveLength(4);
  const controller = new AbortController();
  const task = agent.run(turn(cwd, "wait", "saved", controller.signal));
  await until(() => calls().at(-1)?.params?.prompt?.[0].text === "wait");
  controller.abort();
  await expect(task).rejects.toThrow();
  expect(calls().at(-1).method).toBe("session/cancel");
});
