import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const mode = process.argv[2];
const send = data => console.log(JSON.stringify({ jsonrpc: "2.0", ...data }));
const update = (sessionId, sessionUpdate, text) => send({ method: "session/update", params: {
  sessionId, update: { sessionUpdate, content: { type: "text", text } },
} });
const prompts = new Map();
const permissions = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const sessionId = params?.sessionId;
  appendFileSync("calls", JSON.stringify({ method, params, result, pid: process.pid }) + "\n");
  switch (method) {
    case "initialize":
      if (Object.keys(process.env).some(k => k.startsWith("THECHAT_"))) process.exit(2);
      send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: mode !== "none",
        sessionCapabilities: mode === "resume" ? { close: {}, fork: {}, list: {}, resume: {} } : {} } } });
      break;
    case "session/new":
      send({ id, result: { sessionId: `s${id}`, configOptions: [] } });
      break;
    case "session/load": case "session/resume":
      update(sessionId, "agent_message_chunk", "old");
      if (sessionId === "lost") send({ id, error: { code: -32002, message: "Gone" } });
      else if (sessionId === "oc-lost") send({ id, error: { code: -32603, message: "Internal error: OpenCode service failure", data: { service: "session" } } });
      else if (sessionId === "locked") send({ id, error: { code: -32000, message: "Authentication required" } });
      else send({ id, result: {} });
      break;
    case "session/prompt": {
      const task = params.prompt[0].text.split("\n").at(-1);
      prompts.set(sessionId, id);
      if (task === "crash") { console.error("agent died"); process.exit(3); }
      if (task === "wait") break;
      update(sessionId, "available_commands_update");
      update(sessionId, "agent_thought_chunk", "secret thought");
      if (task.startsWith("permission")) {
        permissions.set(id, { sessionId, task });
        send({ id, method: "session/request_permission", params: { sessionId, toolCall: {
          kind: "edit", title: "Edit file", locations: [{ path: process.cwd() + "/hello.txt" }] },
          options: [{ kind: "allow_once", optionId: "yes" }, ...(task === "permission cancel" ? [] :
            [{ kind: "reject_once", optionId: "no" }])] } });
        break;
      }
      if (task !== "empty") {
        update(sessionId, "agent_message_chunk", "before");
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "sub-agent text" }, _meta: { "opencode/child-session": { id: "child" } } } } });
        update(sessionId, "tool_call");
        update(sessionId, "tool_call_update");
        if (task !== "fallback") {
          update(sessionId, "agent_message_chunk", "final ");
          update(sessionId, "agent_message_chunk", task);
        }
      }
      update(sessionId, "usage_update");
      send({ id, result: { stopReason: task === "empty" ? "max_tokens" : "end_turn" } });
      break;
    }
    case "session/cancel": send({ id: prompts.get(sessionId), result: { stopReason: "cancelled" } }); break;
    case undefined: {
      const request = permissions.get(id);
      if (request.task === "permission text") update(request.sessionId, "agent_message_chunk", "Not allowed.");
      send({ id, result: { stopReason: "end_turn" } });
    }
  }
}
