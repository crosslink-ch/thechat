import type { ChatMessage, DirectConversation, MessageThreadPage, Workspace, WorkspaceWithDetails, WsServerEvent } from "@thechat/shared";
import { setTimeout as sleep } from "node:timers/promises";
import { DAY, type Incoming, type Session } from "./state";
import { context, rootOf } from "./messages";

class HttpError extends Error {
  constructor(readonly status: number) { super(`TheChat returned HTTP ${status}`); }
}
export class Fatal extends Error {}

const backoff = (n: number) => sleep(Math.min(30000, 500 * 2 ** n) * (0.75 + Math.random() / 2));

export class Client {
  private socket?: WebSocket;
  constructor(readonly base: string, private token: string) {}

  async request<T>(path: string, body?: object, mode: "normal" | "post" | "eyes" = "normal"): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(this.base + path, {
          method: body ? "POST" : "GET", redirect: "error",
          headers: { authorization: `Bearer ${this.token}`, ...(body && { "content-type": "application/json" }) },
          body: body && JSON.stringify(body), signal: AbortSignal.timeout(mode === "eyes" ? 3000 : 15000),
        });
        if (!response.ok && !(mode === "post" && response.status === 409)) throw new HttpError(response.status);
        if (body) { await response.body?.cancel(); return undefined as T; }
        return await response.json() as T;
      } catch (error) {
        if (error instanceof HttpError && error.status < 500 && ![408, 429].includes(error.status)) throw error;
        if (mode === "eyes" || (mode === "normal" && attempt >= 2)) throw error;
        await backoff(attempt);
      }
    }
  }

  async workspaces() {
    const list = await this.request<Workspace[]>("/workspaces/list");
    return Promise.all(list.map(ws => this.request<WorkspaceWithDetails>(`/workspaces/${ws.id}`)));
  }

  eyes(conversation: string, id: string, active: boolean) {
    return this.request(`/messages/${conversation}/${id}/reactions`, { emoji: "👀", active }, "eyes").catch(() => {});
  }

  typing(conversationId: string, parentMessageId: string) {
    try { this.socket?.send(JSON.stringify({ type: "typing", conversationId, parentMessageId })); }
    catch { /* cosmetic */ }
  }

  async history(message: ChatMessage) {
    if (!message.parentMessageId) return "";
    const url = `/messages/${message.conversationId}/threads/${rootOf(message)}`;
    // Include the trigger's millisecond, then cut at its ID in server order.
    const before = new Date(Date.parse(message.createdAt) + 1).toISOString();
    const { root, replies } = await this.request<MessageThreadPage>(`${url}?limit=40&before=${encodeURIComponent(before)}`);
    const index = replies.findIndex(m => m.id === message.id);
    return context([root, ...(index < 0 ? replies : replies.slice(0, index))]);
  }

  async missed(lastSeen: number, sessions: Record<string, Session>) {
    const since = Math.max(lastSeen, Date.now() - DAY);
    const conversations = new Map<string, boolean>();
    const threads = new Map<string, { conversationId: string; direct: boolean }>(Object.entries(sessions));
    const found = new Map<string, Incoming>();
    for (const ws of await this.workspaces()) {
      for (const c of ws.channels) conversations.set(c.id, false);
      const dms = await this.request<DirectConversation[]>(`/conversations/${ws.id}/dms`);
      for (const c of dms) conversations.set(c.id, true);
    }
    const scan = async (id: string, direct: boolean, root?: string) => {
      const url = `/messages/${id}${root ? `/threads/${root}` : ""}?limit=100`
        + (root ? "" : `&activeSince=${encodeURIComponent(new Date(since).toISOString())}`);
      let before = "";
      try {
        while (true) {
          const path = url + (before ? `&before=${encodeURIComponent(before)}` : "");
          const page = root ? await this.request<MessageThreadPage>(path) : null;
          const rows = page ? page.replies : await this.request<ChatMessage[]>(path);
          for (const message of rows) {
            if (message.thread && Date.parse(message.thread.lastReplyAt) >= since) threads.set(message.id, { conversationId: id, direct });
            if (Date.parse(message.createdAt) >= since) found.set(message.id, { message, direct });
          }
          const oldest = rows[0]?.createdAt;
          // Timelines can contain older roots with recent activity. Replies are ordered by creation only.
          if (!oldest || oldest === before || (page ? !page.hasOlder || Date.parse(oldest) < since : rows.length < 100)) break;
          before = oldest;
        }
      } catch (e) {
        // Lost membership or deleted thread. Other errors must not advance the checkpoint.
        if (!(e instanceof HttpError && (e.status === 403 || e.status === 404))) throw e;
      }
    };
    for (const [id, dm] of conversations) await scan(id, dm);
    for (const [root, { conversationId, direct }] of threads) await scan(conversationId, direct, root);
    return [...found.values()].sort((a, b) => Date.parse(a.message.createdAt) - Date.parse(b.message.createdAt));
  }

  async listen(ready: (userId: string, at: number) => Promise<void>, receive: (item: Incoming) => void, checkpoint: (time: number) => void) {
    let attempts = 0;
    for (;;) {
      const ws = new WebSocket(this.base.replace(/^http/, "ws") + "/ws");
      const buffer: Incoming[] = [];
      let live = false, awaitingPong = false;
      let setup: Promise<void> | undefined;
      let failure: unknown;
      const closed = new Promise<void>(resolve => { ws.onclose = () => resolve(); });
      const heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN || awaitingPong || !setup) return ws.close();
        awaitingPong = true;
        ws.send(JSON.stringify({ type: "ping" }));
      }, 25000);
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: this.token }));
      ws.onerror = () => ws.close();
      ws.onmessage = ({ data }) => {
        let event: WsServerEvent;
        try { event = JSON.parse(String(data)); } catch { return; }
        if (event.type === "auth_error") {
          if (!event.retryable) failure = new Fatal("Authentication failed. Check THECHAT_BOT_TOKEN.");
          ws.close();
        } else if (event.type === "auth_ok" && !setup) {
          this.socket = ws;
          setup = ready(event.userId, Date.now()).then(() => {
            for (const item of buffer) receive(item);
            buffer.length = 0;
            live = true;
            attempts = 0;
          }).catch(e => { failure = e; ws.close(); });
        } else if (event.type === "pong") {
          awaitingPong = false;
          if (live) checkpoint(Date.now() - 5000);
        } else if (event.type === "new_message" && setup) {
          const item = { message: event.message, direct: event.conversationType === "direct" };
          if (live) receive(item); else buffer.push(item);
        }
      };
      await closed;
      clearInterval(heartbeat);
      this.socket = undefined;
      await setup;
      if (failure instanceof Fatal) throw failure;
      console.warn(failure ? "Couldn't sync with TheChat. Retrying…" : "Disconnected. Reconnecting…");
      await backoff(attempts++);
    }
  }
}
