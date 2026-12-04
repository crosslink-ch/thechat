import { useState } from "react";
import { SmilePlus } from "lucide-react";
import type { MessageReactionsController } from "../hooks/useMessageReactions";
import { EmojiImage } from "./EmojiImage";
import { EmojiPickerPopover } from "./EmojiPicker";

interface MessageReactionsProps {
  controller: MessageReactionsController;
  /**
   * Hover devices: the add button next to the chips opens the picker in a
   * popover, and shows only while the message is active.
   */
  toolbar?: boolean;
  /** The message's hover toolbar is shown. */
  active?: boolean;
  /**
   * Touch devices: the add button next to the chips opens the picker in the
   * message's action sheet.
   */
  onAddReaction?: () => void;
  /** A failed message action (copying), shown under the message. */
  actionError?: string | null;
  onPickerOpenChange?: (open: boolean) => void;
}

const chipAddClass =
  "inline-flex cursor-pointer items-center justify-center border border-border text-text-dimmed transition-[color,background-color,border-color,opacity] duration-150 hover:border-border-strong hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent data-[state=open]:border-border-strong data-[state=open]:bg-hover data-[state=open]:text-text";

export function MessageReactions({
  controller,
  toolbar = false,
  active = false,
  onAddReaction,
  actionError = null,
  onPickerOpenChange,
}: MessageReactionsProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const { reactions, mine, canReact, pending, error } = controller;
  const hasReactions = reactions.length > 0;
  const reservesSpace = hasReactions || error !== null || actionError !== null;
  // The actions live in the toolbar or the action sheet: a message without
  // reactions shows nothing here.
  if (!reservesSpace) return null;

  const openPicker = (open: boolean) => {
    setPickerOpen(open);
    onPickerOpenChange?.(open);
  };

  return (
    <div
      data-message-reactions
      className="mt-1 flex min-h-7 flex-wrap items-center gap-1"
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

      {canReact && hasReactions && (toolbar ? (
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
      ) : (
        onAddReaction && (
          <button
            type="button"
            data-reaction-add
            className={`${chipAddClass} h-7 rounded-full bg-raised px-2`}
            aria-label="Add reaction"
            onClick={onAddReaction}
          >
            <SmilePlus size={15} aria-hidden="true" />
          </button>
        )
      ))}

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
