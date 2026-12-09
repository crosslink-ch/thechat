import type { ChatMessage } from "@thechat/shared";
import { MessageSquareText } from "lucide-react";
import { useEffect, useId, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { useMessageGestures } from "../hooks/useMessageGestures";
import { useMessageReactions } from "../hooks/useMessageReactions";
import { useProfilePicture } from "../hooks/useProfilePicture";
import { useBotAppearance } from "../lib/bot-appearance";
import { availableMessageActions } from "../lib/message-actions";
import { QUOTE_SOURCE_ATTRIBUTE, quoteWholeMessage } from "../lib/message-quote";
import { useAuthStore } from "../stores/auth";
import { markMessageUnread } from "../stores/manual-unread";
import {
  startEditingRow,
  stopEditingRow,
  useMessageEditStore,
  type MessageSurface,
} from "../stores/message-edit";
import { useMessageToolbarStore, usingKeyboard } from "../stores/message-toolbar";
import { Avatar } from "./Avatar";
import { requestMessageDeletion } from "./DeleteMessageDialog";
import { ForwardedMessageCard } from "./ForwardedMessageCard";
import { requestMessageForward } from "./ForwardMessageDialog";
import type { MentionUser } from "./MentionList";
import { MessageEditor } from "./MessageEditor";
import { MessageQuoteCard, useQuoteComposer } from "./MessageQuote";
import { MessageActionSheet, type MessageSheetView } from "./MessageActionSheet";
import { MessageActionsToolbar, MESSAGE_TOOLBAR_QUERY } from "./MessageActionsToolbar";
import { dismissMessageGestureHint } from "./MessageGestureHint";
import { MessageReactions } from "./MessageReactions";
import { useMediaQuery } from "./ResponsiveShell";
import { ThreadReplySummary } from "./ThreadReplySummary";
import { SharedMessageAttachments } from "./SharedMessageAttachments";
import {
  formatFullMessageTimestamp,
  formatMessageTimestamp,
  getValidMessageDateTime,
} from "../lib/message-timestamp";

export const MESSAGE_MERGE_WINDOW_MS = 5 * 60 * 1000;

export function shouldMergeChatMessage(
  previous: ChatMessage | undefined,
  current: ChatMessage,
) {
  if (
    !previous ||
    previous.senderId !== current.senderId ||
    previous.conversationId !== current.conversationId ||
    previous.threadId !== current.threadId ||
    // A root with replies, or a reply also sent here, keeps its own header.
    previous.thread ||
    current.alsoSentToConversation
  ) {
    return false;
  }

  const previousDate = new Date(previous.createdAt);
  const currentDate = new Date(current.createdAt);
  const elapsed = currentDate.getTime() - previousDate.getTime();
  // Optimistic messages use the client's clock while persisted messages use
  // the server's. Preserve their logical append order when those clocks make
  // a newly sent follow-up appear a little earlier than its predecessor.
  const optimisticClockSkew =
    current.id.startsWith("optimistic:") && elapsed < 0;
  const mergeElapsed = optimisticClockSkew ? 0 : elapsed;
  const mergeCurrentDate = optimisticClockSkew ? previousDate : currentDate;

  return (
    Number.isFinite(mergeElapsed) &&
    mergeElapsed >= 0 &&
    mergeElapsed <= MESSAGE_MERGE_WINDOW_MS &&
    previousDate.getFullYear() === mergeCurrentDate.getFullYear() &&
    previousDate.getMonth() === mergeCurrentDate.getMonth() &&
    previousDate.getDate() === mergeCurrentDate.getDate()
  );
}

interface SharedChatMessageProps {
  message: ChatMessage;
  merged: boolean;
  children: ReactNode;
  /** The message @mentions the signed-in user. */
  mentionsYou?: boolean;
  /** The message a search result jumped to: briefly marked. */
  highlighted?: boolean;
  onSetReaction?: (
    messageId: string,
    emoji: string,
    active: boolean,
  ) => void | Promise<void>;
  /**
   * Open this message's reply thread (Slack-style). Shows "Reply in thread"
   * and, when it has replies, the reply summary under the message.
   */
  onOpenThread?: (rootMessageId: string, options?: { focus?: boolean }) => void;
  /** This message's thread is open in the side panel. */
  threadOpen?: boolean;
  /** The thread has replies the signed-in user has not read. */
  threadUnread?: boolean;
  /** Hide reply affordances (e.g. the root inside its own thread panel). */
  hideThreadActions?: boolean;
  /**
   * The conversation takes changes here (not an archived channel, not a
   * read-only view): the signed-in user may edit and delete their own message.
   */
  writable?: boolean;
  /** Where this row is: Up arrow in that surface's composer edits in that surface. */
  surface?: MessageSurface;
  /** People the inline editor's @ menu offers. */
  mentions?: MentionUser[];
}

export function SharedChatMessage({
  message,
  merged,
  children,
  mentionsYou = false,
  highlighted = false,
  onSetReaction,
  onOpenThread,
  threadOpen = false,
  threadUnread = false,
  hideThreadActions = false,
  writable = false,
  surface = "timeline",
  mentions,
}: SharedChatMessageProps) {
  // Replies attach to the root, so a reply shown in the timeline (also sent
  // to the conversation) opens its root's thread.
  const threadRootId = message.parentMessageId ?? message.id;
  const canOpenThread =
    Boolean(onOpenThread) &&
    !hideThreadActions &&
    !message.id.startsWith("optimistic:") &&
    !message.interim;
  const botAvatar = useBotAppearance(
    message.senderType === "bot" ? message.senderId : null,
  );
  const picture = useProfilePicture(
    message.senderType === "bot" ? null : message.senderId,
  );
  // Grouped rows only have the avatar-width gutter for their hover time.
  // Their full date remains available through the tooltip and accessible label.
  const displayTime = merged
    ? formatTime(message.createdAt)
    : formatMessageTimestamp(message.createdAt);
  const fullTime = formatFullMessageTimestamp(message.createdAt);
  const dateTime = getValidMessageDateTime(message.createdAt);

  const reactions = useMessageReactions(
    message.reactions ?? [],
    onSetReaction
      ? (emoji, active) => onSetReaction(message.id, emoji, active)
      : undefined,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const openThread = canOpenThread
    ? () => onOpenThread!(threadRootId, { focus: true })
    : undefined;
  const saved = !message.id.startsWith("optimistic:") && !message.interim;
  const ownMessage = useAuthStore((state) => Boolean(state.user) && state.user!.id === message.senderId);
  const changeable = writable && saved && ownMessage;
  // Keyed by row, not message: a thread's root shows in the conversation and
  // in the thread panel at the same time.
  const rowKey = useId();
  // The inline editor: one row at a time, opened from the actions or by Up
  // arrow in this surface's empty composer.
  const editing = useMessageEditStore((state) => changeable && state.editingRow === rowKey);
  const editRequested = useMessageEditStore(
    (state) => changeable && state.request?.messageId === message.id && state.request.surface === surface,
  );
  useEffect(() => {
    if (editRequested) startEditingRow(rowKey);
  }, [editRequested, rowKey]);
  useEffect(() => () => stopEditingRow(rowKey), [rowKey]);
  // The composer of the view this row is in (the thread panel's for a row
  // in the panel); none where nothing can be sent.
  const quoteInto = useQuoteComposer();
  // Touch: holding a message opens its actions, so its text is selectable
  // only after "Select text" (to quote or copy a part of it).
  const [selectingText, setSelectingText] = useState(false);
  // Mouse and trackpad: one floating toolbar on the hovered or keyboard
  // focused message. Touch: no buttons; holding the message opens its
  // actions in a sheet, and swiping it to the right opens its thread.
  // While the message is edited, it has no toolbar and no gestures.
  const hoverDevice = useMediaQuery(MESSAGE_TOOLBAR_QUERY);
  const actionTarget = {
    messageId: message.id,
    saved,
    text: message.content ?? "",
    openThread,
    requestEdit: changeable
      ? () => {
          useMessageToolbarStore.getState().setLocked(rowKey, false);
          startEditingRow(rowKey);
        }
      : undefined,
    requestDelete: changeable ? () => requestMessageDeletion(message) : undefined,
    requestQuote: quoteInto && saved ? () => quoteInto(quoteWholeMessage(message)) : undefined,
    requestForward: saved ? () => requestMessageForward(message) : undefined,
    requestMarkUnread: saved ? () => markMessageUnread(message) : undefined,
    requestSelectText: !hoverDevice && quoteInto && saved && !editing ? () => setSelectingText(true) : undefined,
  };
  const actions = availableMessageActions(actionTarget);
  const hasActions = reactions.canReact || actions.length > 0;
  const hoverToolbar = hoverDevice && hasActions && !editing;
  const touchActions = !hoverDevice && hasActions;

  const toolbarActive = useMessageToolbarStore(
    (state) => hoverToolbar && state.activeId === rowKey,
  );
  const rowRef = useRef<HTMLDivElement>(null);
  const { activate, deactivate, setLocked } = useMessageToolbarStore.getState();
  const toolbarHandlers = hoverToolbar
    ? {
        // Move, not enter: React misses the enter when a panel opens under a
        // resting pointer. Activating an active row is a no-op.
        onPointerMove: (event: { pointerType: string }) => {
          if (event.pointerType !== "touch") activate(rowKey);
        },
        onPointerLeave: () => deactivate(rowKey),
        onFocus: () => {
          if (usingKeyboard()) activate(rowKey);
        },
        onBlur: (event: FocusEvent<HTMLDivElement>) => {
          const row = event.currentTarget;
          if (!row.contains(event.relatedTarget) && !row.matches(":hover")) {
            deactivate(rowKey);
          }
        },
      }
    : {};
  // The toolbar stays while its picker or menu is open; afterwards it stays
  // only if the pointer or the keyboard focus is still on the message.
  const onMenuOpenChange = (open: boolean) => {
    setLocked(rowKey, open);
    if (open) return;
    requestAnimationFrame(() => {
      const row = rowRef.current;
      if (!row || row.matches(":hover")) return;
      if (usingKeyboard() && row.contains(document.activeElement)) return;
      deactivate(rowKey);
    });
  };

  // The action sheet: after a hold or a right-click, from the hidden Message
  // actions button, or (in the picker) from the add button next to reactions.
  // Closing keeps the view and its origin, for the closing animation and
  // for where the focus goes afterwards.
  const [sheet, setSheet] = useState<{ open: boolean; view: MessageSheetView; fromButton: boolean }>({
    open: false,
    view: "actions",
    fromButton: false,
  });
  const openSheet = (view: MessageSheetView, fromButton: boolean) => {
    setSheet({ open: true, view, fromButton });
    if (hoverToolbar) onMenuOpenChange(true);
  };
  const closeSheet = () => {
    setSheet((current) => ({ ...current, open: false }));
    if (hoverToolbar) onMenuOpenChange(false);
  };
  // Select text: the whole text starts selected, with the platform's handles
  // to change it; the mode ends when the selection leaves this message.
  useEffect(() => {
    if (!selectingText) return;
    const source = rowRef.current?.querySelector(`[${QUOTE_SOURCE_ATTRIBUTE}]`);
    const selection = window.getSelection();
    if (!source || !selection) {
      setSelectingText(false);
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(source);
    selection.removeAllRanges();
    selection.addRange(range);
    const onSelectionChange = () => {
      const current = window.getSelection();
      if (!current || current.isCollapsed || !source.contains(current.anchorNode)) setSelectingText(false);
    };
    // After this selection's own change event.
    const frame = requestAnimationFrame(() => document.addEventListener("selectionchange", onSelectionChange));
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [selectingText]);
  const gestures = useMessageGestures({
    rowRef,
    touch: touchActions && !editing && !selectingText,
    onHold: hasActions && !editing && !selectingText
      ? () => {
          dismissMessageGestureHint();
          openSheet("actions", false);
        }
      : undefined,
    onSwipe:
      touchActions && openThread && !editing
        ? () => {
            dismissMessageGestureHint();
            openThread();
          }
        : undefined,
  });

  return (
    <div
      {...toolbarHandlers}
      onPointerDown={gestures.onPointerDown}
      onContextMenu={gestures.onContextMenu}
      ref={rowRef}
      data-message-id={message.id}
      data-message-grouped={merged ? "true" : "false"}
      data-mentions-you={mentionsYou ? "true" : undefined}
      data-message-interim={message.interim ? "true" : undefined}
      data-message-highlighted={highlighted ? "true" : undefined}
      data-thread-open={threadOpen ? "true" : undefined}
      data-actions-active={toolbarActive ? "true" : undefined}
      data-message-touch={touchActions ? "true" : undefined}
      data-sheet-open={sheet.open ? "true" : undefined}
      data-message-editing={editing ? "true" : undefined}
      data-text-select={selectingText ? "true" : undefined}
      className={`group/message group relative flex gap-2.5 px-5 transition-colors duration-100 ${
        highlighted || sheet.open
          ? "bg-accent/[0.12] shadow-[inset_3px_0_0_var(--color-accent)]"
          : toolbarActive
            ? "bg-white/[0.035]"
            : threadOpen
              ? "bg-accent/[0.06] hover:bg-white/[0.025]"
              : "hover:bg-white/[0.025]"
      } ${merged ? "py-0.5" : "pb-0.5 pt-2.5"} ${
        message.interim ? "text-text-muted opacity-75" : ""
      }`}
    >
      {touchActions && openThread && (
        <span data-swipe-indicator aria-hidden="true">
          <MessageSquareText size={17} />
        </span>
      )}
      {merged ? (
        <time
          dateTime={dateTime}
          aria-label={`Sent ${fullTime}`}
          title={fullTime}
          tabIndex={0}
          className="mt-0.5 flex h-8 w-8 shrink-0 cursor-default items-center justify-center whitespace-nowrap text-[0.625rem] text-text-dimmed opacity-0 outline-none transition-opacity group-hover:opacity-100 focus:opacity-100 active:opacity-100 focus-visible:ring-1 focus-visible:ring-border-focus"
        >
          {displayTime}
        </time>
      ) : (
        <Avatar
          aria-hidden="true"
          name={message.senderName}
          colorKey={message.senderId}
          picture={picture}
          bot={message.senderType === "bot"}
          botAvatar={botAvatar}
          size={32}
          className="mt-0.5 size-8 text-[0.857rem]"
        />
      )}
      <div className="min-w-0 flex-1">
        {merged ? (
          <span className="sr-only">{message.senderName}, continued: </span>
        ) : (
          <div
            data-message-header="true"
            className="mb-0.5 flex items-baseline gap-2"
          >
            <span className="text-[0.929rem] font-semibold text-text">
              {message.senderName}
            </span>
            <time
              dateTime={dateTime}
              title={fullTime}
              className="text-[0.714rem] text-text-dimmed"
            >
              {displayTime}
            </time>
            <EditedLabel editedAt={message.editedAt} />
          </div>
        )}
        {message.alsoSentToConversation && message.parentMessageId && !hideThreadActions && (
          <div className="mb-0.5 text-[0.786rem] text-text-dimmed">
            replied to a thread
            {canOpenThread && (
              <>
                {": "}
                <button
                  type="button"
                  className="cursor-pointer border-none bg-transparent p-0 font-[inherit] text-accent hover:underline"
                  onClick={() => onOpenThread!(threadRootId)}
                >
                  View thread
                </button>
              </>
            )}
          </div>
        )}
        {message.quote && <MessageQuoteCard quote={message.quote} />}
        {editing ? (
          <MessageEditor message={message} mentions={mentions} onClose={() => stopEditingRow(rowKey)} />
        ) : (
          <>
            {/* Words selected here can be quoted (not in a pending send). */}
            <div {...(saved && quoteInto ? { [QUOTE_SOURCE_ATTRIBUTE]: message.id } : {})}>{children}</div>
            {/* A grouped row has no header: the label follows the text. */}
            {merged && message.editedAt && (
              <div className="-mt-0.5 leading-4">
                <EditedLabel editedAt={message.editedAt} />
              </div>
            )}
          </>
        )}
        {/* A forward's files are the copies in its card. */}
        {message.forwarded ? (
          <ForwardedMessageCard forwarded={message.forwarded} attachments={message.attachments ?? []} />
        ) : (
          <SharedMessageAttachments attachments={message.attachments ?? []} />
        )}
        {message.thread && !message.parentMessageId && onOpenThread && !hideThreadActions && (
          <ThreadReplySummary
            summary={message.thread}
            active={threadOpen}
            unread={threadUnread}
            onOpen={() => onOpenThread(message.id)}
          />
        )}
        {(onSetReaction || message.content || canOpenThread) && (
          <MessageReactions
            controller={reactions}
            toolbar={hoverToolbar}
            active={toolbarActive}
            onAddReaction={touchActions ? () => openSheet("picker", true) : undefined}
            actionError={actionError}
            onPickerOpenChange={onMenuOpenChange}
          />
        )}
        {hasActions && (
          <MessageActionSheet
            open={sheet.open}
            view={sheet.view}
            fromButton={sheet.fromButton}
            onOpenChange={(open) => (open ? openSheet("actions", true) : closeSheet())}
            onShowPicker={() => setSheet((current) => ({ ...current, view: "picker" }))}
            trigger={touchActions && !editing}
            senderName={message.senderName}
            preview={messagePreview(message)}
            reactions={reactions}
            target={actionTarget}
            actions={actions}
            onActionResult={setActionError}
          />
        )}
        {/* Positioned against the row; last in the body for keyboard order. */}
        {hoverToolbar && (
          <MessageActionsToolbar
            // The action sheet (right-click) has the same actions.
            visible={toolbarActive && !sheet.open}
            reactions={reactions}
            target={actionTarget}
            actions={actions}
            onMenuOpenChange={onMenuOpenChange}
            onActionResult={setActionError}
          />
        )}
      </div>
    </div>
  );
}

/** "(edited)" next to the time, with the edit time on hover. */
function EditedLabel({ editedAt }: { editedAt?: string | null }) {
  if (!editedAt) return null;
  const when = formatFullMessageTimestamp(editedAt);
  return (
    <span
      data-message-edited={editedAt}
      title={`Edited ${when}`}
      className="cursor-default text-[0.714rem] text-text-dimmed"
    >
      (edited)
      <span className="sr-only">, {when}</span>
    </span>
  );
}

/** One line for the action sheet: the text, else what is attached. */
function messagePreview(message: ChatMessage) {
  const text = (message.content || message.forwarded?.text || "").replace(/\s+/g, " ").trim();
  if (text) return text;
  const files = message.attachments ?? [];
  if (files.length === 1) return files[0]!.fileName;
  return files.length > 1 ? `${files.length} attachments` : "";
}

function formatTime(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "Unknown time";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}
