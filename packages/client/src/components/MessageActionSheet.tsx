import * as Dialog from "@radix-ui/react-dialog";
import { SmilePlus } from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type RefObject,
} from "react";
import type { MessageReactionsController } from "../hooks/useMessageReactions";
import { describeEmoji } from "../lib/emoji-search";
import type { MessageAction, MessageActionTarget } from "../lib/message-actions";
import { useRecentReactionsStore } from "../stores/recent-reactions";
import { EmojiImage } from "./EmojiImage";
import { EMOJI_PICKER_NO_HOVER_QUERY, EmojiPicker } from "./EmojiPicker";
import { useMediaQuery } from "./ResponsiveShell";
import { showToast } from "./Toast";

/** Recent reactions in the sheet's first row, before the button for every emoji. */
const QUICK_REACTIONS = 5;
/**
 * Fill the row while a device has fewer recent reactions than that (a new
 * one starts with three).
 */
const QUICK_FALLBACK: readonly string[] = ["👍", "❤️", "😂", "🎉", "🙏"];
/** Dragging the handle this far down closes the sheet. */
const DRAG_CLOSE = 64;

export type MessageSheetView = "actions" | "picker";

interface MessageActionSheetProps {
  open: boolean;
  view: MessageSheetView;
  /**
   * Opened from a button (Message actions, Add reaction): the focus starts on
   * the first item and returns to that button. A hold or right-click starts
   * on the sheet itself and leaves the focus alone afterwards.
   */
  fromButton: boolean;
  onOpenChange: (open: boolean) => void;
  onShowPicker: () => void;
  /** Touch devices: a visually hidden Message actions button opens the sheet. */
  trigger: boolean;
  senderName: string;
  preview: string;
  reactions: MessageReactionsController;
  target: MessageActionTarget;
  actions: readonly MessageAction[];
  onActionResult: (error: string | null) => void;
}

/**
 * A message's reactions and actions in a bottom sheet: on touch devices after
 * holding the message, anywhere after a right-click. It lists the same
 * actions as the desktop toolbar (lib/message-actions.ts), and its smiley
 * shows the full emoji picker in the same sheet.
 */
export function MessageActionSheet({
  open,
  view,
  fromButton,
  onOpenChange,
  onShowPicker,
  trigger,
  senderName,
  preview,
  reactions,
  target,
  actions,
  onActionResult,
}: MessageActionSheetProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const previewId = useId();
  const [drag, setDrag] = useState(0);
  const dragStart = useRef<{ pointerId: number; y: number } | null>(null);

  useEffect(() => {
    if (!open) setDrag(0);
  }, [open]);

  const runAction = (action: MessageAction) => {
    onActionResult(null);
    const failed = action.failed ?? `Could not ${action.label.toLowerCase()}. Try again.`;
    let result: void | Promise<void>;
    onOpenChange(false);
    try {
      // In the click itself: copying needs the user's gesture.
      result = action.run(target);
    } catch {
      onActionResult(failed);
      return;
    }
    // The sheet is gone when the action finishes, so confirm in a toast.
    void Promise.resolve(result).then(
      () => {
        if (action.done) showToast(action.done);
      },
      () => onActionResult(failed),
    );
  };

  const react = (emoji: string) => {
    onOpenChange(false);
    reactions.pick(emoji);
  };

  const dragHandlers = {
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      dragStart.current = { pointerId: event.pointerId, y: event.clientY };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
      const start = dragStart.current;
      if (start?.pointerId === event.pointerId) setDrag(Math.max(0, event.clientY - start.y));
    },
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
      if (dragStart.current?.pointerId !== event.pointerId) return;
      dragStart.current = null;
      if (drag >= DRAG_CLOSE) onOpenChange(false);
      else setDrag(0);
    },
    onPointerCancel: () => {
      dragStart.current = null;
      setDrag(0);
    },
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      {trigger && (
        <Dialog.Trigger asChild>
          <button type="button" data-message-actions-button className="sr-only">
            Message actions
          </button>
        </Dialog.Trigger>
      )}
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-overlay animate-overlay-in data-[state=closed]:animate-overlay-out motion-reduce:animate-none" />
        <Dialog.Content
          ref={contentRef}
          data-message-sheet={view}
          aria-describedby={view === "actions" ? previewId : undefined}
          onOpenAutoFocus={(event) => {
            // The picker places the focus itself.
            if (view === "picker") return event.preventDefault();
            if (fromButton) return;
            // After a hold the finger is on the message: start on the sheet,
            // not on a button.
            event.preventDefault();
            contentRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            const active = document.activeElement;
            // Keep the focus an action moved elsewhere (the thread's composer).
            const movedOn = active && active !== document.body && !contentRef.current?.contains(active);
            if (!fromButton || movedOn) event.preventDefault();
          }}
          style={drag ? ({ "--sheet-drag": `${drag}px` } as CSSProperties) : undefined}
          className={`message-sheet fixed inset-x-0 z-50 mx-auto flex w-full max-w-[30rem] flex-col rounded-t-2xl border-t border-border-strong bg-surface text-text shadow-card outline-none animate-sheet-in data-[state=closed]:animate-sheet-out motion-reduce:animate-none ${
            drag ? "" : "transition-[translate] duration-200"
          }`}
        >
          <div
            {...dragHandlers}
            data-sheet-handle
            aria-hidden="true"
            className="flex h-[26px] shrink-0 cursor-grab touch-none items-start justify-center pt-2"
          >
            <span className="h-1 w-9 rounded-full bg-border-strong" />
          </div>
          {view === "actions" ? (
            <ActionsView
              previewId={previewId}
              senderName={senderName}
              preview={preview}
              reactions={reactions}
              actions={actions}
              onReact={react}
              onShowPicker={onShowPicker}
              onAction={runAction}
            />
          ) : (
            <PickerView contentRef={contentRef} reactions={reactions} onPick={react} />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ActionsView({
  previewId,
  senderName,
  preview,
  reactions,
  actions,
  onReact,
  onShowPicker,
  onAction,
}: {
  previewId: string;
  senderName: string;
  preview: string;
  reactions: MessageReactionsController;
  actions: readonly MessageAction[];
  onReact: (emoji: string) => void;
  onShowPicker: () => void;
  onAction: (action: MessageAction) => void;
}) {
  // The order of the recents changes after every reaction; the sheet keeps
  // the order it opened with.
  const [recent] = useState(() =>
    [...new Set([...useRecentReactionsStore.getState().recent, ...QUICK_FALLBACK])].slice(0, QUICK_REACTIONS),
  );
  return (
    <div className="flex min-h-0 flex-col overflow-y-auto pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <Dialog.Title className="sr-only">Message actions</Dialog.Title>
      <p
        id={previewId}
        className="mx-4 mb-3 mt-0 truncate rounded-[10px] border border-border bg-raised px-3 py-2 text-[0.929rem] text-text-muted"
      >
        <span className="sr-only">Message from </span>
        <b className="mr-1.5 font-semibold text-text">{senderName}</b>
        <span className="sr-only">: </span>
        {preview}
      </p>
      {reactions.canReact && (
        <div
          role="group"
          aria-label="Reactions"
          className="grid shrink-0 grid-cols-6 justify-items-center border-b border-border px-3 pb-3"
        >
          {recent.map((emoji) => {
            const mine = reactions.mine.includes(emoji);
            return (
              <button
                key={emoji}
                type="button"
                aria-label={`React with ${describeEmoji(emoji)}`}
                aria-pressed={mine}
                aria-disabled={reactions.pending !== null || undefined}
                onClick={() => onReact(emoji)}
                // One background per state: two background utilities in one
                // class list do not override each other by their order.
                className={`inline-flex size-[44px] cursor-pointer items-center justify-center rounded-full border p-0 transition-transform duration-100 active:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  mine ? "border-accent bg-accent/15" : "border-border bg-raised"
                }`}
              >
                <EmojiImage emoji={emoji} size={24} />
              </button>
            );
          })}
          <button
            type="button"
            aria-label="Add reaction"
            onClick={onShowPicker}
            className="inline-flex size-[44px] cursor-pointer items-center justify-center rounded-full border border-border bg-raised p-0 text-text-muted transition-transform duration-100 active:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <SmilePlus size={20} aria-hidden="true" />
          </button>
        </div>
      )}
      {actions.length > 0 && (
        <ul className="m-0 list-none p-0 pt-1.5">
          {actions.map((action) => (
            <li key={action.id}>
              <button
                type="button"
                data-action={action.id}
                onClick={() => onAction(action)}
                className={`flex min-h-[50px] w-full cursor-pointer items-center gap-3.5 border-none bg-transparent px-5 text-left font-[inherit] text-[1.071rem] transition-colors duration-100 focus-visible:outline-none ${
                  action.destructive
                    ? "text-error-bright hover:bg-error/10 active:bg-error/10 focus-visible:bg-error/10"
                    : "text-text hover:bg-hover active:bg-hover focus-visible:bg-hover"
                }`}
              >
                <action.icon
                  size={20}
                  aria-hidden="true"
                  className={`shrink-0 ${action.destructive ? "text-error-bright" : "text-text-muted"}`}
                />
                {action.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PickerView({
  contentRef,
  reactions,
  onPick,
}: {
  contentRef: RefObject<HTMLDivElement | null>;
  reactions: MessageReactionsController;
  onPick: (emoji: string) => void;
}) {
  const noHover = useMediaQuery(EMOJI_PICKER_NO_HOVER_QUERY);
  // When the picker appears: with a mouse the search field takes the focus,
  // as in the popover; without one it waits for a tap, so the on-screen
  // keyboard does not cover the emojis.
  useEffect(() => {
    const content = contentRef.current;
    const search = content?.querySelector<HTMLInputElement>('input[aria-label="Search emoji"]');
    if (!noHover && search) search.focus({ preventScroll: true });
    else content?.focus({ preventScroll: true });
  }, [contentRef, noHover]);
  return (
    <div className="message-sheet-picker flex min-h-0 flex-col">
      <Dialog.Title className="sr-only">Choose a reaction</Dialog.Title>
      <EmojiPicker selected={reactions.mine} onPick={onPick} />
    </div>
  );
}
