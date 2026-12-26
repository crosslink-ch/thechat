import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";

export type Turn = {
  prompt: string;
  systemPrompt: string;
  sessionId: string | null;
  cwd: string;
  signal: AbortSignal;
};

export interface Agent {
  run(turn: Turn): Promise<{ sessionId: string; text: string }>;
  close(): void;
}

// Only recover a lost session. Retrying an arbitrary agent error could repeat tool calls.
export class MissingSession extends Error {}

export function errorReply(error: unknown) {
  let line = stripVTControlCharacters(error instanceof Error ? error.message : String(error))
    .trim().split(/[\r\n]/)[0]!.trim();
  // Don't forward credentials, JSON error dumps or stack frames to a shared thread.
  for (const [key, value] of Object.entries(process.env)) {
    if (value && /token|pass(word)?|secret|key|credential/i.test(key)) line = line.replaceAll(value, "[redacted]");
  }
  line = line.replace(/(?:\b(?:bearer|basic|authorization|cookie)\b|[\w-]*(?:token|secret|password|key)\s*[:=]|\b(?:bot_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)|\bhttps?:\/\/\S+@|[\w-]{32,}).*/i, "[redacted]");
  if (!line || /^(?:at |[\[{]|Traceback)/i.test(line)) line = "no answer was returned";
  return `The agent couldn't finish: ${line.slice(0, 180).replace(/[.]+$/, "")}.`;
}

export function launch(command: string, args: string[], cwd: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^THECHAT_/i.test(key)));
  const child = spawn(command, args, { cwd, env, detached: process.platform !== "win32" });
  // A process may exit before reading the prompt. Its exit/error is handled by the caller.
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", data => { stderr = (stderr + data).slice(-4096); });
  return { child, stderr: () => stderr.trim(), lines: createInterface({ input: child.stdout }) };
}

export function terminate(child: ChildProcess) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch { /* already exited */ }
}

export class Claude implements Agent {
  private children = new Set<ChildProcess>();
  constructor(private extra: string[], private command = "claude") {}

  close() { this.children.forEach(terminate); }

  async run({ prompt, sessionId, systemPrompt, cwd, signal }: Turn) {
    signal.throwIfAborted();
    const id = sessionId ?? randomUUID();
    const { child, lines, stderr } = launch(this.command, [
      "-p", "--output-format", "stream-json", "--verbose", sessionId ? "--resume" : "--session-id", id,
      "--append-system-prompt", systemPrompt, ...this.extra,
    ], cwd);
    this.children.add(child);
    const abort = () => terminate(child);
    signal.addEventListener("abort", abort, { once: true });
    let result: { subtype: string; is_error: boolean; result?: string; session_id?: string; errors?: string[] } | undefined;
    lines.on("line", line => {
      try {
        const event = JSON.parse(line);
        if (event.type === "result") result = event;
      } catch { /* ignore non-protocol output */ }
    });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject).once("close", resolve);
        child.stdin.end(prompt);
      });
      signal.throwIfAborted();
      if (code !== 0 || result?.is_error || result?.subtype !== "success" || !result.result?.trim()) {
        const reason = result?.result || result?.errors?.[0] || stderr() || `Claude exited without an answer (code ${code})`;
        if (sessionId && /no conversation found|(?:session|conversation).*?(?:not found|does not exist|expired)|unknown session/i.test(reason)) {
          throw new MissingSession(reason);
        }
        throw new Error(reason);
      }
      return { sessionId: result.session_id || id, text: result.result };
    } finally {
      signal.removeEventListener("abort", abort);
      this.children.delete(child);
    }
  }
}
