import {
  MAX_REACTION_EMOJIS_PER_MESSAGE,
  type MessageReactionSummary,
} from "@thechat/shared";
import { useState } from "react";

export interface MessageReactionsController {
  reactions: MessageReactionSummary[];
  /** Emojis the signed-in user reacted with. */
  mine: string[];
  canReact: boolean;
  /** The emoji whose change is being saved; other changes wait for it. */
  pending: string | null;
  error: string | null;
  /** Sets one reaction on or off, as a reaction chip does. */
  set: (emoji: string, active: boolean) => void;
  /**
   * Reacts with an emoji from the picker or the quick reactions: removes it
   * when already given, and explains the per-message limit instead of sending.
   */
  pick: (emoji: string) => void;
}

/**
 * Reaction state of one message, shared by its chips, the emoji picker and the
 * toolbar's quick reactions so they all follow the same rules and show one
 * error under the message. Recent reactions are recorded by the chat hooks
 * after the server confirms, not here.
 */
export function useMessageReactions(
  reactions: MessageReactionSummary[],
  onSetReaction?: (emoji: string, active: boolean) => void | Promise<void>,
): MessageReactionsController {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mine = reactions
    .filter((reaction) => reaction.reactedByMe)
    .map((reaction) => reaction.emoji);

  const set = async (emoji: string, active: boolean) => {
    if (pending || !onSetReaction) return;
    setPending(emoji);
    setError(null);
    try {
      await onSetReaction(emoji, active);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not update reaction");
    } finally {
      setPending(null);
    }
  };

  const pick = (emoji: string) => {
    const active = !mine.includes(emoji);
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
    void set(emoji, active);
  };

  return {
    reactions,
    mine,
    canReact: Boolean(onSetReaction),
    pending,
    error,
    set: (emoji, active) => void set(emoji, active),
    pick,
  };
}
