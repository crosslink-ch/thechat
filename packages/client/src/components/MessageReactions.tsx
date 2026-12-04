import { useState } from "react";
import { MessageSquareText, SmilePlus } from "lucide-react";
import type { MessageReactionsController } from "../hooks/useMessageReactions";
import { EmojiImage } from "./EmojiImage";
import { EmojiPickerPopover } from "./EmojiPicker";
import { CopyMessageButton } from "./CopyMessageButton";

interface MessageReactionsProps {
  controller: MessageReactionsController;
  /**
   * Hover devices: the message actions live in the hover toolbar, so only a
   * small add button joins the chips, and only while the message is active.
   */
  toolbar?: boolean;
  /** The message's hover toolbar is shown. */
  active?: boolean;
  copyText?: string;
  /** Shows a "Reply in thread" action (touch devices). */
  onReplyInThread?: () => void;
  /** A failed message action (copying), shown under the message. */
  actionError?: string | null;
  onActionError?: (error: string | null) => void;
  onPickerOpenChange?: (open: boolean) => void;
}

const chipAddClass =
  "inline-flex cursor-pointer items-center justify-center border border-border text-text-dimmed transition-[color,background-color,border-color,opacity] duration-150 hover:border-border-strong hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent data-[state=open]:border-border-strong data-[state=open]:bg-hover data-[state=open]:text-text";

export function MessageReactions({
  controller,
  toolbar = false,
  active = false,
  copyText,
  onReplyInThread,
  actionError = null,
  onActionError,
  onPickerOpenChange,
}: MessageReactionsProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const { reactions, mine, canReact, pending, error } = controller;
  const hasReactions = reactions.length > 0;
  const reservesSpace = hasReactions || error !== null || actionError !== null;
  // With the hover toolbar a message without reactions shows nothing here.
  if (toolbar && !reservesSpace) return null;

  const openPicker = (open: boolean) => {
    setPickerOpen(open);
    onPickerOpenChange?.(open);
  };

  return (
    <div
      data-message-reactions
      className={
        reservesSpace ? "mt-1 flex min-h-7 flex-wrap items-center gap-1" : "h-0"
      }
    >
      {reactions.map((reaction) => (
        <button
          key={reaction.emoji}
          type="button"
          className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border px-2 text-[0.857rem] font-medium tabular-nums transition-colors duration-150 disabled:cursor-wait disabled:opacity-60 aria-disabled:cursor-wait aria-disabled:opacity-60 ${
            reaction.reactedByMe
              ? "border-accent bg-accent/15 text-text hover:bg-accent/25"
              : "border-border bg-raised text-text-muted hover:border-border-strong hover:bg-hover hover:text-text"
          }`}
          aria-label={`${reaction.emoji} ${reaction.count} ${reaction.count === 1 ? "reaction" : "reactions"}`}
          aria-pressed={reaction.reactedByMe}
          title={`${formatNames(reaction.userNames)} reacted with ${reaction.emoji}`}
          // While a change is saved the chip stays focusable: disabling it
          // would drop the keyboard focus. The controller ignores the click.
          disabled={!canReact}
          aria-disabled={pending !== null || undefined}
          onClick={() => controller.set(reaction.emoji, !reaction.reactedByMe)}
        >
          <EmojiImage emoji={reaction.emoji} size={16} />
          <span>{reaction.count}</span>
        </button>
      ))}

      {toolbar ? (
        canReact && hasReactions && (
          <EmojiPickerPopover
            modal
            open={pickerOpen}
            onOpenChange={openPicker}
            align="start"
            selected={mine}
            onPick={controller.pick}
          >
            <button
              type="button"
              data-reaction-add
              className={`${chipAddClass} h-7 rounded-full bg-raised px-2 ${
                active || pickerOpen ? "opacity-100" : "opacity-0 focus-visible:opacity-100"
              }`}
              aria-label="Add reaction"
              title="Add reaction"
            >
              <SmilePlus size={15} aria-hidden="true" />
            </button>
          </EmojiPickerPopover>
        )
      ) : (
        <div
          data-message-actions
          className={`inline-flex items-center gap-1 ${hasReactions ? "" : "absolute right-3 top-2 opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100"}`}
        >
          {canReact && (
            <EmojiPickerPopover
              open={pickerOpen}
              onOpenChange={openPicker}
              align={hasReactions ? "start" : "end"}
              selected={mine}
              onPick={controller.pick}
            >
              <button
                type="button"
                className={`${chipAddClass} size-7 rounded-full bg-transparent`}
                aria-label="Add reaction"
                title="Add reaction"
              >
                <SmilePlus size={16} aria-hidden="true" />
              </button>
            </EmojiPickerPopover>
          )}
          {onReplyInThread && (
            <button
              type="button"
              data-reply-in-thread
              className={`${chipAddClass} size-7 rounded-full bg-transparent`}
              aria-label="Reply in thread"
              title="Reply in thread"
              onClick={onReplyInThread}
            >
              <MessageSquareText size={15} aria-hidden="true" />
            </button>
          )}
          {copyText && <CopyMessageButton text={copyText} onError={(e) => onActionError?.(e)} />}
        </div>
      )}

      {actionError && (
        <span role="alert" className="basis-full text-[0.786rem] text-error-bright">
          {actionError}
        </span>
      )}
      {error && (
        <span role="alert" className="basis-full text-[0.786rem] text-error-bright">
          {error}
        </span>
      )}
    </div>
  );
}

function formatNames(names: string[]) {
  if (names.length === 0) return "Someone";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}
