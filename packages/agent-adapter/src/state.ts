import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "@thechat/shared";

export const DAY = 86_400_000;
export type Incoming = { message: ChatMessage; direct: boolean };
export type Session = { agent: string; sessionId: string; conversationId: string; direct: boolean };
export type Reply = { conversationId: string; root: string; chunks: string[]; eyes: string[] };
type Data = {
  lastSeen: number;
  sessions: Record<string, Session>;
  pending: Record<string, Incoming>;
  handled: Record<string, number>;
  refused: Record<string, true>;
  outbox: Record<string, Reply>;
};

// One atomic checkpoint for the input queue, session change and unsent replies.
export class State {
  readonly data: Data;
  readonly fresh: boolean;
  private path: string;

  constructor(base: string, userId: string, now: number) {
    const dir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "thechat-agent");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = createHash("sha256").update(`${base}\n${userId}`).digest("hex");
    this.path = join(dir, `${key}.json`);
    this.fresh = !existsSync(this.path);
    this.data = this.fresh ? { lastSeen: now, sessions: {}, pending: {}, handled: {}, refused: {}, outbox: {} }
      : JSON.parse(readFileSync(this.path, "utf8"));
    if (this.fresh) this.save();
  }

  checkpoint(time: number) {
    this.data.lastSeen = Math.max(time, this.data.lastSeen);
    for (const [id, at] of Object.entries(this.data.handled)) {
      if (at < time - DAY) delete this.data.handled[id];
    }
    this.save();
  }

  save() {
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600, flag: "wx" });
    renameSync(tmp, this.path);
  }
}
