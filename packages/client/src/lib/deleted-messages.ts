import type { MessageDeletion } from "@thechat/shared";
import { onSessionReset } from "./session-boundary";

/**
 * Messages deleted for everyone while this session runs. A send response, a
 * late realtime echo or an older history or search response can arrive after
 * the deletion; nothing with one of these IDs may enter a cache again. Only
 * IDs are kept, never content.
 */
const deletedMessageIds = new Set<string>();
onSessionReset(() => deletedMessageIds.clear());

/** Every message one deletion removed: the message and, for a thread's first message, its replies. */
export function deletionMessageIds(deletion: Pick<MessageDeletion, "messageId" | "deletedMessageIds">) {
  return new Set([deletion.messageId, ...(deletion.deletedMessageIds ?? [])]);
}

export function rememberDeletedMessages(ids: Iterable<string>) {
  for (const id of ids) deletedMessageIds.add(id);
}

export function isDeletedMessage(id: string) {
  return deletedMessageIds.has(id);
}

/** The list without deleted messages (the same array when nothing was removed). */
export function withoutDeletedMessages<T extends { id: string }>(messages: T[]): T[] {
  if (deletedMessageIds.size === 0 || !messages.some((message) => deletedMessageIds.has(message.id))) {
    return messages;
  }
  return messages.filter((message) => !deletedMessageIds.has(message.id));
}
