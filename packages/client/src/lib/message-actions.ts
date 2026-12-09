import { Copy, Forward, Link, Mail, MessageSquareText, Pencil, TextCursorInput, TextQuote, Trash2, type LucideIcon } from "lucide-react";
import { isWeb } from "../platform/environment";

/** What the message actions need to know about one message. */
export interface MessageActionTarget {
  messageId: string;
  /** Stored on the server: not an optimistic send or an interim bot update. */
  saved: boolean;
  /** The message source; empty for attachment-only messages. */
  text: string;
  /** Opens the message's reply thread. Absent where that makes no sense (inside a thread). */
  openThread?: () => void;
  /**
   * Opens the message in the inline editor. Present only on the signed-in
   * user's own saved messages, where the conversation still takes changes.
   */
  requestEdit?: () => void;
  /**
   * Puts the whole message as a quote into the composer of the view it is
   * shown in (the thread panel's for a message in the panel). Absent where
   * nothing can be sent.
   */
  requestQuote?: () => void;
  /**
   * Touch only: lets the message's text be selected (holding a message opens
   * its actions instead), so a part of it can be quoted or copied.
   */
  requestSelectText?: () => void;
  /** Opens the Forward dialog (a copy of the message into another channel or DM). */
  requestForward?: () => void;
  /**
   * Marks this message and everything after it (in its conversation, task or
   * reply thread) unread for the signed-in user only. Any saved message.
   */
  requestMarkUnread?: () => Promise<void>;
  /**
   * Asks to delete the message for everyone (the confirmation). Present only
   * on the signed-in user's own saved messages, where the conversation still
   * takes changes.
   */
  requestDelete?: () => void;
}

export interface MessageAction {
  id: string;
  label: string;
  icon: LucideIcon;
  /** On the desktop toolbar: a button of its own, or an item in the More menu. */
  toolbar: "bar" | "more";
  available: (target: MessageActionTarget) => boolean;
  run: (target: MessageActionTarget) => void | Promise<void>;
  /** Announced after the action succeeded. */
  done?: string;
  /** Shown under the message when the action failed. */
  failed?: string;
  /** Destroys something: drawn in the danger colour, after the other actions. */
  destructive?: boolean;
}

/**
 * Every action a message offers besides reacting, in display order. The
 * desktop hover toolbar and the phone action sheet both render this list, so
 * a new action (Quote, Delete) is added here once.
 */
export const MESSAGE_ACTIONS: readonly MessageAction[] = [
  {
    id: "reply-in-thread",
    label: "Reply in thread",
    icon: MessageSquareText,
    toolbar: "bar",
    available: (target) => Boolean(target.openThread),
    run: (target) => target.openThread?.(),
  },
  {
    id: "copy-text",
    label: "Copy text",
    icon: Copy,
    toolbar: "bar",
    available: (target) => target.text.length > 0,
    run: (target) => navigator.clipboard.writeText(target.text),
    done: "Message copied",
    failed: "Could not copy message. Try again.",
  },
  {
    id: "copy-link",
    label: "Copy link to message",
    icon: Link,
    toolbar: "more",
    available: (target) => target.saved && messageLink(target.messageId) !== null,
    run: (target) => navigator.clipboard.writeText(messageLink(target.messageId)!),
    done: "Link copied",
    failed: "Could not copy link. Try again.",
  },
  {
    id: "edit",
    label: "Edit message",
    icon: Pencil,
    toolbar: "more",
    available: (target) => target.saved && Boolean(target.requestEdit),
    run: (target) => target.requestEdit?.(),
  },
  {
    id: "quote",
    label: "Quote message",
    icon: TextQuote,
    toolbar: "more",
    available: (target) => target.saved && Boolean(target.requestQuote),
    run: (target) => target.requestQuote?.(),
  },
  {
    id: "select-text",
    label: "Select text",
    icon: TextCursorInput,
    toolbar: "more",
    available: (target) => target.saved && target.text.length > 0 && Boolean(target.requestSelectText),
    run: (target) => target.requestSelectText?.(),
  },
  {
    id: "forward",
    label: "Forward message",
    icon: Forward,
    toolbar: "more",
    available: (target) => target.saved && Boolean(target.requestForward),
    run: (target) => target.requestForward?.(),
  },
  {
    id: "mark-unread",
    label: "Mark unread",
    icon: Mail,
    toolbar: "more",
    available: (target) => target.saved && Boolean(target.requestMarkUnread),
    run: (target) => target.requestMarkUnread?.(),
    done: "Marked unread",
    failed: "Could not mark as unread. Try again.",
  },
  // Destructive, so it stays the last entry.
  {
    id: "delete",
    label: "Delete message",
    icon: Trash2,
    toolbar: "more",
    destructive: true,
    available: (target) => target.saved && Boolean(target.requestDelete),
    run: (target) => target.requestDelete?.(),
  },
];

export function availableMessageActions(target: MessageActionTarget) {
  return MESSAGE_ACTIONS.filter((action) => action.available(target));
}

/**
 * The address that opens a message (the /message route), or null in the
 * desktop app, whose own address works only inside it.
 */
export function messageLink(messageId: string): string | null {
  if (!isWeb) return null;
  return `${window.location.origin}${window.location.pathname}#/message/${encodeURIComponent(messageId)}`;
}
