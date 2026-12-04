import {
  MAX_REACTION_EMOJIS_PER_MESSAGE,
  type MessageReactionSummary,
} from "@thechat/shared";
import { useState } from "react";
import { MessageSquareText, SmilePlus } from "lucide-react";
import { EmojiImage } from "./EmojiImage";
import { EmojiPickerPopover } from "./EmojiPicker";
import { CopyMessageButton } from "./CopyMessageButton";

interface MessageReactionsProps {
  copyText?: string;
  reactions: MessageReactionSummary[];
  onSetReaction?: (emoji: string, active: boolean) => void | Promise<void>;
  /** Shows a "Reply in thread" action. */
  onReplyInThread?: () => void;
}

export function MessageReactions({
  copyText,
  reactions,
  onSetReaction,
  onReplyInThread,
}: MessageReactionsProps) {
  const [pendingEmoji, setPendingEmoji] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const hasReactions = reactions.length > 0;
  const myReactions = reactions
    .filter((reaction) => reaction.reactedByMe)
    .map((reaction) => reaction.emoji);
  const reservesSpace = hasReactions || error !== null || copyError !== null;

  const updateReaction = async (emoji: string, active: boolean) => {
    if (pendingEmoji || !onSetReaction) return;
    setPendingEmoji(emoji);
    setError(null);
    try {
      await onSetReaction(emoji, active);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Could not update reaction",
      );
    } finally {
      setPendingEmoji(null);
    }
  };

  // Picking an emoji you already reacted with removes it, as its chip does.
  const pickReaction = (emoji: string) => {
    const active = !myReactions.includes(emoji);
    if (
      active &&
      reactions.length >= MAX_REACTION_EMOJIS_PER_MESSAGE &&
      !reactions.some((reaction) => reaction.emoji === emoji)
    ) {
      setError(
        `A message can have at most ${MAX_REACTION_EMOJIS_PER_MESSAGE} different reactions. Add one of these instead.`,
      );
      return;
    }
    void updateReaction(emoji, active);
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
          className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border px-2 text-[0.857rem] font-medium tabular-nums transition-colors duration-150 disabled:cursor-wait disabled:opacity-60 ${
            reaction.reactedByMe
              ? "border-accent bg-accent/15 text-text hover:bg-accent/25"
              : "border-border bg-raised text-text-muted hover:border-border-strong hover:bg-hover hover:text-text"
          }`}
          aria-label={`${reaction.emoji} ${reaction.count} ${reaction.count === 1 ? "reaction" : "reactions"}`}
          aria-pressed={reaction.reactedByMe}
          title={`${formatNames(reaction.userNames)} reacted with ${reaction.emoji}`}
          disabled={pendingEmoji !== null || !onSetReaction}
          onClick={() => {
            void updateReaction(reaction.emoji, !reaction.reactedByMe);
          }}
        >
          <EmojiImage emoji={reaction.emoji} size={16} />
          <span>{reaction.count}</span>
        </button>
      ))}

      <div
        data-message-actions
        className={`inline-flex items-center gap-1 ${hasReactions ? "" : "absolute right-3 top-2 opacity-0 group-hover/message:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100"}`}
      >
        {onSetReaction && (
          <EmojiPickerPopover
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            align={hasReactions ? "start" : "end"}
            selected={myReactions}
            onPick={pickReaction}
          >
            <button
              type="button"
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-full border border-border bg-transparent text-text-dimmed transition-colors duration-150 hover:border-border-strong hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent data-[state=open]:border-border-strong data-[state=open]:bg-hover data-[state=open]:text-text"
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
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-full border border-border bg-transparent text-text-dimmed transition-colors duration-150 hover:border-border-strong hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            aria-label="Reply in thread"
            title="Reply in thread"
            onClick={onReplyInThread}
          >
            <MessageSquareText size={15} aria-hidden="true" />
          </button>
        )}
        {copyText && <CopyMessageButton text={copyText} onError={setCopyError} />}
      </div>

      {copyError && (
        <span role="alert" className="basis-full text-[0.786rem] text-error-bright">
          {copyError}
        </span>
      )}
      {error && (
        <span
          role="alert"
          className="basis-full text-[0.786rem] text-error-bright"
        >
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
