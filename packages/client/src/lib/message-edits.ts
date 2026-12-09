import type { ChatMessage, MessageEdit } from "@thechat/shared";
import { isDeletedMessage } from "./deleted-messages";
import { onSessionReset } from "./session-boundary";

/**
 * The newest edit this session has seen per message: from the server's
 * message_edited event or this client's own PATCH answer. A history page, a
 * send answer or a live echo that left the server before the edit can arrive
 * after it; they are shown with the newer text. Deleted messages are never
 * kept here (deletion wins).
 */
const latestEdits = new Map<string, MessageEdit>();
onSessionReset(() => latestEdits.clear());

function editTime(value: string | null | undefined) {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/** The edit is newer than what the message shows; a never-edited message is older than any edit. */
export function isNewerEdit(message: { editedAt?: string | null }, edit: { editedAt: string }) {
  return editTime(edit.editedAt) > editTime(message.editedAt);
}

/**
 * Remember an edit. False when it changes nothing: the message was deleted
 * (it must not come back) or a newer edit of it is already known.
 */
export function rememberMessageEdit(edit: MessageEdit) {
  if (isDeletedMessage(edit.messageId)) {
    latestEdits.delete(edit.messageId);
    return false;
  }
  const known = latestEdits.get(edit.messageId);
  if (known && !isNewerEdit(known, edit)) return false;
  latestEdits.set(edit.messageId, edit);
  return true;
}

/** The newest edit of a message this session has seen, if any. */
export function latestMessageEdit(messageId: string): MessageEdit | undefined {
  return latestEdits.get(messageId);
}

/** Forget edits of deleted messages: only their IDs are kept, never their text. */
export function forgetMessageEdits(ids: Iterable<string>) {
  for (const id of ids) latestEdits.delete(id);
}

/** The message with the edit's body, if the edit is about it and newer. Everything else stays. */
export function withMessageEdit<T extends ChatMessage>(message: T, edit: MessageEdit): T {
  if (message.id !== edit.messageId || !isNewerEdit(message, edit)) return message;
  return {
    ...message,
    content: edit.content,
    contentFormat: edit.contentFormat,
    parts: edit.parts,
    editedAt: edit.editedAt,
  };
}

/** The list with the edit applied (the same array when it is not about any of them). */
export function withEditInList<T extends ChatMessage>(messages: T[], edit: MessageEdit): T[] {
  const index = messages.findIndex((message) => message.id === edit.messageId);
  if (index < 0) return messages;
  const edited = withMessageEdit(messages[index]!, edit);
  if (edited === messages[index]) return messages;
  const next = [...messages];
  next[index] = edited;
  return next;
}

/** The message with the newest edit this session has seen (the same object when none applies). */
export function withLatestEdit<T extends ChatMessage>(message: T): T {
  const edit = latestEdits.get(message.id);
  return edit ? withMessageEdit(message, edit) : message;
}

/** The list with the newest known edits (the same array when nothing changed). */
export function withLatestEdits<T extends ChatMessage>(messages: T[]): T[] {
  if (latestEdits.size === 0) return messages;
  let changed = false;
  const next = messages.map((message) => {
    const edited = withLatestEdit(message);
    if (edited !== message) changed = true;
    return edited;
  });
  return changed ? next : messages;
}
