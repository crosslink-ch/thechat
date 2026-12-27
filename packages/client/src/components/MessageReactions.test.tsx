import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { MessageReactionSummary } from "@thechat/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RECENT_REACTIONS,
  recordRecentReaction,
  useRecentReactionsStore,
} from "../stores/recent-reactions";
import { SharedChatMessage } from "./SharedChatMessage";

// A message without a hover toolbar, with the reaction state
// the chat hooks give it. The picker opens from the message's action sheet.
function MessageReactions({
  reactions,
  onSetReaction,
}: {
  reactions: MessageReactionSummary[];
  onSetReaction: (emoji: string, active: boolean) => Promise<void>;
}) {
  return (
    <SharedChatMessage
      message={{
        id: "reacted-message",
        conversationId: "channel-1",
        senderId: "sender-1",
        senderName: "Alice",
        senderType: "human",
        content: "Ship it?",
        createdAt: "2026-12-04T08:00:00.000Z",
        threadId: null,
        reactions,
      }}
      merged={false}
      onSetReaction={(_messageId, emoji, active) => onSetReaction(emoji, active)}
    >
      Ship it?
    </SharedChatMessage>
  );
}

beforeAll(() => {
  // Exercise the action-sheet fallback, not jsdom’s desktop pointer.
  vi.stubGlobal("matchMedia", undefined);
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  localStorage.clear();
  useRecentReactionsStore.setState({ recent: [...DEFAULT_RECENT_REACTIONS], skinTone: 0 });
});

// Label queries: role queries over the picker's few hundred buttons are slow in jsdom.
function openPicker() {
  fireEvent.click(screen.getByRole("button", { name: "Message actions" }));
  const sheet = screen.getByRole("dialog", { name: "Message actions" });
  fireEvent.click(within(sheet).getByRole("button", { name: "Add reaction" }));
  return screen.getByRole("dialog", { name: "Choose a reaction" });
}

function search(picker: HTMLElement, query: string) {
  fireEvent.change(within(picker).getByLabelText("Search emoji"), {
    target: { value: query },
  });
  return within(picker).getByLabelText("Search results");
}

describe("MessageReactions", () => {
  it("finds any emoji by name in the picker and reacts with it", async () => {
    const onSetReaction = vi.fn().mockResolvedValue(undefined);
    render(<MessageReactions reactions={[]} onSetReaction={onSetReaction} />);

    const picker = openPicker();
    expect(within(picker).getByLabelText("Search emoji")).toHaveFocus();
    // "party" matches 🎉 by its Unicode name, "party popper".
    const results = search(picker, "party");
    expect(within(results).getByRole("button", { name: "party popper" })).toBeInTheDocument();

    fireEvent.click(within(search(picker, "rocket")).getByRole("button", { name: "rocket" }));

    await waitFor(() => {
      expect(onSetReaction).toHaveBeenCalledWith("🚀", true);
    });
    expect(screen.queryByRole("dialog", { name: "Choose a reaction" })).not.toBeInTheDocument();
  });

  it("applies and remembers the chosen skin tone", async () => {
    const onSetReaction = vi.fn().mockResolvedValue(undefined);
    const view = render(<MessageReactions reactions={[]} onSetReaction={onSetReaction} />);

    let picker = openPicker();
    fireEvent.click(within(picker).getByLabelText("Skin tone: default"));
    fireEvent.click(within(picker).getByLabelText("Medium skin tone"));
    const results = search(picker, "thumbsup");
    fireEvent.click(
      within(results).getByRole("button", { name: "thumbs up sign, medium skin tone" }),
    );
    await waitFor(() => {
      expect(onSetReaction).toHaveBeenCalledWith("👍🏽", true);
    });

    // Another message, or a reload, opens in the same tone.
    view.unmount();
    render(<MessageReactions reactions={[]} onSetReaction={onSetReaction} />);
    picker = openPicker();
    expect(within(picker).getByLabelText("Skin tone: medium")).toBeInTheDocument();
    expect(localStorage.getItem("thechat:emoji-skin-tone")).toBe("3");
  });

  it("lists recently used reactions first and removes one you already gave", async () => {
    recordRecentReaction("🦄");
    const onSetReaction = vi.fn().mockResolvedValue(undefined);
    render(
      <MessageReactions
        reactions={[{ emoji: "🦄", count: 1, reactedByMe: true, userNames: ["Alice"] }]}
        onSetReaction={onSetReaction}
      />,
    );

    const recent = within(openPicker()).getByRole("region", { name: "Recently used" });
    const cells = within(recent).getAllByRole("button");
    expect(cells.map((cell) => cell.dataset.emoji)).toEqual(["🦄", "👍", "❤️", "😂"]);
    expect(cells[0]).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(cells[0]!);
    await waitFor(() => {
      expect(onSetReaction).toHaveBeenCalledWith("🦄", false);
    });
  });

  it("explains the 20 different reactions limit instead of sending a 21st", async () => {
    const onSetReaction = vi.fn().mockResolvedValue(undefined);
    const full: MessageReactionSummary[] = [..."😀😃😄😁😆😅🤣😂🙂🙃😉😊😇🥰😍🤩😘😗😚😙"].map(
      (emoji) => ({ emoji, count: 1, reactedByMe: false, userNames: ["Bob"] }),
    );
    expect(full).toHaveLength(20);
    render(<MessageReactions reactions={full} onSetReaction={onSetReaction} />);

    fireEvent.click(within(search(openPicker(), "rocket")).getByRole("button", { name: "rocket" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A message can have at most 20 different reactions",
    );
    expect(onSetReaction).not.toHaveBeenCalled();

    // Joining a reaction that is already there still works.
    fireEvent.click(
      within(search(openPicker(), "grinning")).getByRole("button", { name: "grinning face" }),
    );
    await waitFor(() => {
      expect(onSetReaction).toHaveBeenCalledWith("😀", true);
    });
  });

  it("shows grouped reactions and toggles the current user's reaction off", async () => {
    const onSetReaction = vi.fn().mockResolvedValue(undefined);
    render(
      <MessageReactions
        reactions={[
          {
            emoji: "👍",
            count: 2,
            reactedByMe: true,
            userNames: ["Alice", "Bob"],
          },
        ]}
        onSetReaction={onSetReaction}
      />,
    );

    const reaction = screen.getByRole("button", { name: "👍 2 reactions" });
    expect(reaction).toHaveAttribute("aria-pressed", "true");
    expect(reaction).toHaveAttribute("title", "Alice and Bob reacted with 👍");

    fireEvent.click(reaction);

    await waitFor(() => {
      expect(onSetReaction).toHaveBeenCalledWith("👍", false);
    });
  });

  it("uses image-backed emoji in reaction chips and picker choices", async () => {
    const onSetReaction = vi.fn().mockResolvedValue(undefined);
    render(
      <MessageReactions
        reactions={[
          {
            emoji: "👍",
            count: 1,
            reactedByMe: false,
            userNames: ["Alice"],
          },
        ]}
        onSetReaction={onSetReaction}
      />,
    );

    const reaction = screen.getByRole("button", { name: "👍 1 reaction" });
    const loader = reaction.querySelector<HTMLImageElement>(
      "img[data-emoji-sprite-loader]",
    );
    if (loader) fireEvent.load(loader);
    await waitFor(() => {
      expect(reaction.querySelector("[data-emoji-image]")).not.toBeNull();
    });
    expect(reaction).not.toHaveTextContent("👍");

    const pickerChoice = within(openPicker()).getAllByLabelText("thumbs up sign")[0]!;
    expect(pickerChoice.querySelector("[data-emoji-image]")).not.toBeNull();
    expect(pickerChoice).not.toHaveTextContent("👍");
  });

  it("shows mutation failures without collapsing the error message", async () => {
    const onSetReaction = vi.fn().mockRejectedValue(new Error("Network unavailable"));
    render(<MessageReactions reactions={[]} onSetReaction={onSetReaction} />);

    fireEvent.click(within(openPicker()).getAllByLabelText("thumbs up sign")[0]!);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Network unavailable");
    expect(alert.parentElement).toHaveClass("min-h-7");
  });
});
