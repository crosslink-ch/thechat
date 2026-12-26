import type { ChatMessage } from "@thechat/shared";
import { type Agent, errorReply, MissingSession } from "./agent";
import { Client } from "./client";
import { address, type Bot, promptFor, rootOf, splitMarkdown } from "./messages";
import { type Incoming, State } from "./state";

const systemPrompt = "You are answering in a TheChat thread. Markdown is rendered. Be concise. Only your final message is shown. Approval prompts cannot be answered in chat; say what you weren't allowed to do.";
const refusal = "Sorry, I'm not set up to take requests from you.";
type Batch = { items: Incoming[]; reactions: Promise<unknown>[] };
type Running = Batch & { controller: AbortController };

export class Adapter {
  private queue = new Map<string, Batch>();
  private running = new Map<string, Running>();
  private emails = new Map<string, string>();
  private ingress = Promise.resolve();
  private data;

  constructor(private client: Client, private state: State, private bot: Bot, private allowed: string[],
              private agent: Agent, private name: string, private cwd: string) {
    this.data = state.data;
  }

  async restore() {
    await Promise.all(Object.keys(this.data.outbox).map(id => this.deliver(id)));
    // Re-check the current allowlist, even for messages accepted before a restart.
    for (const item of Object.values(this.data.pending)) await this.accept(item, true);
  }

  async catchUp(at: number) {
    this.emails.clear();
    const missed = await this.client.missed(this.data.lastSeen, this.data.sessions);
    for (const item of missed) this.receive(item);
    this.checkpoint(at);
    await this.ingress;
  }

  // Preserve arrival order across asynchronous membership lookups, not across agent runs.
  receive(item: Incoming) { this.ingress = this.ingress.then(() => this.accept(item)); }
  checkpoint(at: number) { this.ingress = this.ingress.then(() => this.state.checkpoint(at)); }

  private async permits(id: string) {
    if (this.allowed.includes("*") || this.allowed.includes(id)) return true;
    if (!this.allowed.some(entry => entry.includes("@"))) return false;
    if (!this.emails.has(id)) {
      this.emails.clear();
      try {
        for (const ws of await this.client.workspaces()) {
          for (const m of ws.members) if (m.user.email) this.emails.set(m.userId, m.user.email.toLowerCase());
        }
      } catch {
        this.emails.clear();
        console.warn("Couldn't verify workspace membership. Request declined.");
        return false;
      }
    }
    return this.allowed.some(entry => entry.includes("@") && entry.toLowerCase() === this.emails.get(id));
  }

  private async accept(item: Incoming, restored = false) {
    const { message: m, direct } = item;
    const { pending, handled, sessions, refused } = this.data;
    if (m.senderType !== "human" || m.senderId === this.bot.id || handled[m.id] || (!restored && pending[m.id])) return;
    const root = rootOf(m);
    const { mine, other, text } = address(m, this.bot);
    const active = this.running.get(root);
    if (!restored && !direct && !mine) {
      if (!m.parentMessageId || other) return;
      if (!sessions[root] && !active && !this.queue.has(root)) {
        // A later mention can start a session. Its earlier context must not turn
        // into fresh prompts if the timeline overlaps on reconnect.
        handled[m.id] = Date.now();
        return;
      }
    }

    if (!await this.permits(m.senderId)) {
      const decline = (direct || mine) && !refused[root];
      if (decline) refused[root] = true;
      void this.finish([item], decline ? refusal : "", restored ? [m.id] : []);
      return;
    }
    if (/^\/?stop$/i.test(text)) {
      active?.controller.abort();
      const cancelled = active?.items.filter(i => pending[i.message.id]) ?? [];
      void this.finish([item, ...cancelled], "Stopped.", cancelled.map(i => i.message.id), active?.reactions);
      return;
    }
    pending[m.id] = item;
    this.state.save();
    const batch = this.queue.get(root) ?? { items: [], reactions: [] };
    batch.items.push(item);
    batch.reactions.push(this.client.eyes(m.conversationId, m.id, true));
    this.queue.set(root, batch);
    this.pump();
  }

  private pump() {
    for (const [root, batch] of this.queue) {
      if (this.running.size >= 4) return;
      if (this.running.has(root)) continue;
      this.queue.delete(root);
      const run = { ...batch, controller: new AbortController() };
      this.running.set(root, run);
      void this.turn(root, run).finally(() => {
        this.running.delete(root);
        this.pump();
      });
    }
  }

  private async answer(first: ChatMessage, prompt: string, signal: AbortSignal) {
    const saved = this.data.sessions[rootOf(first)];
    const turn = { signal, cwd: this.cwd, systemPrompt, prompt };
    if (saved?.agent === this.name) {
      try { return await this.agent.run({ ...turn, sessionId: saved.sessionId }); }
      catch (error) { if (!(error instanceof MissingSession)) throw error; }
    }
    const history = await this.client.history(first);
    return this.agent.run({ ...turn, prompt: history + prompt, sessionId: null });
  }

  private async turn(root: string, { items, controller, reactions }: Running) {
    const { message, direct } = items[0]!;
    const { conversationId } = message;
    const typing = () => this.client.typing(conversationId, root);
    typing();
    const timer = setInterval(typing, 2000);
    let answer: string;
    try {
      const prompt = items.map(i => promptFor(i.message, this.bot, i.direct)).join("\n\n");
      const { sessionId, text } = await this.answer(message, prompt, controller.signal);
      controller.signal.throwIfAborted();
      this.data.sessions[root] = { agent: this.name, sessionId, conversationId, direct };
      answer = text;
    } catch (error) {
      if (controller.signal.aborted) return;
      answer = errorReply(error);
    } finally {
      clearInterval(timer);
    }
    await this.finish(items, answer, items.map(i => i.message.id), reactions);
  }

  private async finish(items: Incoming[], text: string, eyes: string[], reactions: Promise<unknown>[] = []) {
    const first = items[0]!.message;
    for (const { message } of items) {
      delete this.data.pending[message.id];
      this.data.handled[message.id] = Date.now();
    }
    // Save the exact answer before the first POST, including all deterministic chunk boundaries.
    this.data.outbox[first.id] = { conversationId: first.conversationId, root: rootOf(first), chunks: text ? splitMarkdown(text) : [], eyes };
    this.state.save();
    await Promise.all(reactions);
    await this.deliver(first.id);
  }

  private async deliver(id: string) {
    const { conversationId, root, chunks, eyes } = this.data.outbox[id]!;
    try {
      for (const [index, content] of chunks.entries()) {
        await this.client.request(`/messages/${conversationId}`, {
          content, parentMessageId: root, clientMessageId: `thechat-agent:${id}:${index}`,
        }, "post");
      }
    } catch (error) {
      console.warn(`Couldn't post a reply: ${(error as Error).message}`);
    } finally {
      await Promise.all(eyes.map(messageId => this.client.eyes(conversationId, messageId, false)));
      delete this.data.outbox[id];
      this.state.save();
    }
  }
}
