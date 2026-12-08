import { create } from "zustand";
import { onSessionReset } from "../lib/session-boundary";

/** Where a message row is shown: a thread's first message is in both at once. */
export type MessageSurface = "timeline" | "thread";

interface MessageEditStore {
  /** The row whose message is open in the inline editor; one at a time. */
  editingRow: string | null;
  /**
   * Up arrow in an empty composer: edit this message in this surface. The
   * row that shows it takes the request and opens its editor.
   */
  request: { messageId: string; surface: MessageSurface; nonce: number } | null;
}

export const useMessageEditStore = create<MessageEditStore>()(() => ({ editingRow: null, request: null }));
onSessionReset(() => useMessageEditStore.setState({ editingRow: null, request: null }));

let nonce = 0;

/** Open the inline editor on the message's row in `surface` (Up arrow in an empty composer). */
export function requestMessageEdit(messageId: string, surface: MessageSurface) {
  nonce += 1;
  useMessageEditStore.setState({ request: { messageId, surface, nonce } });
}

export function startEditingRow(row: string) {
  useMessageEditStore.setState({ editingRow: row, request: null });
}

export function stopEditingRow(row: string) {
  if (useMessageEditStore.getState().editingRow === row) useMessageEditStore.setState({ editingRow: null });
}

/**
 * The message Up arrow edits: the signed-in user's newest saved message in
 * the list (not a pending send or a bot's progress update).
 */
export function lastOwnMessageId(
  messages: readonly { id: string; senderId: string; interim?: true }[],
  userId: string | undefined,
) {
  if (!userId) return null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.senderId !== userId || message.interim || message.id.startsWith("optimistic:")) continue;
    return message.id;
  }
  return null;
}
