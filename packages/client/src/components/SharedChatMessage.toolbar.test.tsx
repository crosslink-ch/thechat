import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  MAX_REACTION_EMOJIS_PER_MESSAGE,
  type ChatMessage,
  type MessageReactionSummary,
} from "@thechat/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RECENT_REACTIONS, useRecentReactionsStore } from "../stores/recent-reactions";
import { useMessageToolbarStore } from "../stores/message-toolbar";
import { MESSAGE_TOOLBAR_QUERY } from "./MessageActionsToolbar";
import { SharedChatMessage } from "./SharedChatMessage";

// A device with a mouse: the hover toolbar instead of buttons under messages.
beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === MESSAGE_TOOLBAR_QUERY,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  useRecentReactionsStore.setState({ recent: [...DEFAULT_RECENT_REACTIONS], skinTone: 0 });
  useMessageToolbarStore.setState({ activeId: null, lockedId: null });
});
afterEach(() => vi.unstubAllGlobals());

const message: ChatMessage = {
  id: "toolbar-message",
  conversationId: "channel-1",
  senderId: "sender-1",
  senderName: "Alice",
  senderType: "human",
  content: "Ship it?",
  createdAt: "2026-12-04T08:00:00.000Z",
  threadId: null,
};

const reaction = (emoji: string, reactedByMe = false): MessageReactionSummary => ({
  emoji,
  count: 1,
  reactedByMe,
  userNames: ["Bob"],
});

function hover(id: string) {
  const row = document.querySelector(`[data-message-id="${id}"]`)!;
  fireEvent.pointerMove(row);
  return row;
}

describe("message hover toolbar", () => {
  it("shows one toolbar, on the hovered message only", () => {
    render(
      <>
        <SharedChatMessage message={message} merged={false} onSetReaction={vi.fn()}>Ship it?</SharedChatMessage>
        <SharedChatMessage message={{ ...message, id: "other" }} merged={false} onSetReaction={vi.fn()}>Yes</SharedChatMessage>
      </>,
    );
    const shown = () => document.querySelectorAll('[data-message-toolbar][data-visible="true"]');
    expect(shown()).toHaveLength(0);
    // No buttons under the message at rest.
    expect(document.querySelector("[data-message-actions]")).toBeNull();

    hover("toolbar-message");
    expect(shown()).toHaveLength(1);
    expect(shown()[0]!.closest("[data-message-id]")).toHaveAttribute("data-message-id", "toolbar-message");

    hover("other");
    expect(shown()).toHaveLength(1);
    expect(shown()[0]!.closest("[data-message-id]")).toHaveAttribute("data-message-id", "other");
  });

  it("toggles a quick reaction and keeps the reaction limit of the picker", async () => {
    const onSetReaction = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <SharedChatMessage message={{ ...message, reactions: [reaction("👍", true)] }} merged={false} onSetReaction={onSetReaction}>
        Ship it?
      </SharedChatMessage>,
    );
    hover("toolbar-message");
    const thumbs = screen.getByRole("button", { name: "React with thumbs up sign" });
    expect(thumbs).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(thumbs);
    await waitFor(() => expect(onSetReaction).toHaveBeenCalledWith("toolbar-message", "👍", false));

    // With the maximum of different emojis, a new one is explained, not sent.
    const full = Array.from({ length: MAX_REACTION_EMOJIS_PER_MESSAGE }, (_, index) =>
      reaction(String.fromCodePoint(0x1f600 + index)),
    );
    onSetReaction.mockClear();
    rerender(
      <SharedChatMessage message={{ ...message, reactions: full }} merged={false} onSetReaction={onSetReaction}>
        Ship it?
      </SharedChatMessage>,
    );
    fireEvent.click(screen.getByRole("button", { name: "React with thumbs up sign" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      `at most ${MAX_REACTION_EMOJIS_PER_MESSAGE} different reactions`,
    );
    expect(onSetReaction).not.toHaveBeenCalled();
  });
});
