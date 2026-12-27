import { isAbsolute, relative } from "node:path";
import { launch, MissingSession, terminate, type Agent, type Turn } from "./agent";

type Answer = { all: string; final: string; declined?: string };
type Capabilities = { loadSession?: boolean; sessionCapabilities?: { resume?: object } };
type Result = { protocolVersion?: number; agentCapabilities?: Capabilities; sessionId?: string; stopReason?: string };
type Rpc = {
  id?: number | string;
  method?: string;
  result?: Result;
  error?: { message: string; code: number; data?: { service?: string } };
  params?: {
    sessionId: string;
    update?: { sessionUpdate: string; content?: { type: string; text?: string }; _meta?: Record<string, unknown> | null };
    options?: { kind: string; optionId: string }[];
    toolCall?: { kind?: string; title?: string; locations?: { path: string }[] };
  };
};

class RpcError extends Error {
  constructor(readonly detail: NonNullable<Rpc["error"]>) { super(detail.message); }
}

// RPC ids, attached sessions and in-flight answers belong to one child process only.
class Connection {
  private process;
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: Result) => void; reject: (error: Error) => void }>();
  private attached = new Set<string>();
  private answers = new Map<string, Answer>();
  private ready: Promise<Capabilities>;
  dead = false;

  constructor(command: string, args: string[], private cwd: string) {
    this.process = launch(command, args, cwd);
    const { child, lines, stderr } = this.process;
    child.once("error", error => this.fail(error));
    child.once("close", code => this.fail(new Error(stderr() || `ACP agent exited (code ${code})`)));
    lines.on("line", line => {
      try { this.receive(JSON.parse(line)); }
      catch { this.close(new Error("Invalid ACP response")); }
    });
    this.ready = this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).then(result => {
      if (result.protocolVersion !== 1) throw new Error("This agent does not support ACP v1");
      return result.agentCapabilities ?? {};
    }).catch(error => { this.close(error); throw error; });
  }

  private fail(error: Error) {
    this.dead = true;
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  close(error = new Error("ACP agent stopped")) {
    if (!this.dead) terminate(this.process.child);
    this.fail(error);
  }

  private send(frame: object) {
    this.process.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  }

  private request(method: string, params: object) {
    return new Promise<Result>((resolve, reject) => {
      if (this.dead) return reject(new Error("ACP agent disconnected"));
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  private receive({ method, id, params, error, result }: Rpc) {
    if (!method && typeof id === "number") {
      const request = this.pending.get(id);
      this.pending.delete(id);
      if (error) request?.reject(new RpcError(error));
      else request?.resolve(result ?? {});
      return;
    }
    const answer = params && this.answers.get(params.sessionId);
    if (method === "session/request_permission") {
      const reject = params?.options?.find(o => o.kind === "reject_once")
        ?? params?.options?.find(o => o.kind === "reject_always");
      const outcome = reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
      this.send({ id, result: { outcome } });
      if (answer) {
        const tool = params?.toolCall;
        const path = tool?.locations?.[0]?.path;
        const label = path && isAbsolute(path) ? relative(this.cwd, path) : path || tool?.title;
        const action = tool?.kind || "use a tool";
        answer.declined = label ? `${action} \`${label.replace(/[\r\n`]/g, " ").slice(0, 100)}\`` : action;
      }
    } else if (method === "session/update" && answer) {
      const update = params?.update;
      // OpenCode forwards its sub-agents' output here too. Only the main agent answers.
      if (update?._meta?.["opencode/child-session"]) return;
      if (update?.sessionUpdate === "tool_call") answer.final = "";
      if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        answer.all += update.content.text ?? "";
        answer.final += update.content.text ?? "";
      }
    } else if (id !== undefined) {
      this.send({ id, error: { code: -32601, message: "Unsupported client method" } });
    }
  }

  async prompt({ prompt, sessionId, systemPrompt, signal }: Turn) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: string | undefined;
    const abort = () => {
      if (active) this.send({ method: "session/cancel", params: { sessionId: active } });
      // A broken agent must not wedge the thread forever.
      timer = setTimeout(() => this.close(new Error("ACP cancellation timed out")), 5000);
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const caps = await this.ready;
      signal.throwIfAborted();
      const options = { cwd: this.cwd, mcpServers: [] };
      if (!sessionId) {
        sessionId = (await this.request("session/new", options)).sessionId ?? null;
        if (!sessionId) throw new Error("ACP agent did not return a session id");
        prompt = `${systemPrompt}\n\n${prompt}`;
      } else if (!this.attached.has(sessionId)) {
        const method = caps.sessionCapabilities?.resume ? "session/resume" : caps.loadSession ? "session/load" : null;
        if (!method) throw new MissingSession();
        // session/load replays updates. Don't install the answer collector until it completes.
        try { await this.request(method, { ...options, sessionId }); }
        catch (e) {
          // OpenCode 1.19.6 reports a missing session as an internal session-service error.
          if (e instanceof RpcError && (e.detail.code === -32002 ||
            (e.detail.code === -32603 && e.detail.data?.service === "session" && e.message.includes("OpenCode service failure")) ||
            /session.*(?:not found|expired|does not exist)|(?:unknown|missing|no such) session/i.test(e.message))) {
            throw new MissingSession();
          }
          throw e;
        }
      }
      this.attached.add(sessionId);
      signal.throwIfAborted();
      active = sessionId;
      const answer: Answer = { all: "", final: "" };
      this.answers.set(sessionId, answer);
      const result = await this.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
      signal.throwIfAborted();
      const text = answer.final.trim() || answer.all.trim() || (answer.declined
        ? `I needed approval to ${answer.declined}, and approvals can't be given from chat yet. Allow it in the agent's own settings and ask again.`
        : `The agent finished without an answer (${result.stopReason ?? "unknown"}).`);
      return { sessionId, text };
    } finally {
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
      if (active) this.answers.delete(active);
    }
  }
}

export class Acp implements Agent {
  private connection?: Connection;
  constructor(private command: string, private args: string[]) {}
  async run(turn: Turn) {
    turn.signal.throwIfAborted();
    if (!this.connection || this.connection.dead) this.connection = new Connection(this.command, this.args, turn.cwd);
    return this.connection.prompt(turn);
  }
  close() { this.connection?.close(); }
}
