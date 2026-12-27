import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ChatMessage } from "@thechat/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedChatMessage } from "./SharedChatMessage";
import { showToast, Toaster } from "./Toast";

const message: ChatMessage = {
  id: "copy-message",
  conversationId: "channel-1",
  senderId: "sender-1",
  senderName: "Alice",
  senderType: "human",
  content: "  **Hello** 👋\n\n```ts\nconst answer = 42;\n```\n",
  createdAt: "2026-09-14T08:00:00.000Z",
  threadId: null,
};

// The toast store outlives a test: start each one without the last toast.
beforeEach(() => {
  showToast("");
  // Exercise the action-sheet fallback, not jsdom’s desktop pointer.
  vi.stubGlobal("matchMedia", undefined);
});

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);
afterEach(() => {
  vi.unstubAllGlobals();
  if (originalClipboard)
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

function setClipboard(value: { writeText: (text: string) => Promise<void> } | undefined) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value });
}

// Without a hover toolbar, messages expose their
// actions in the sheet behind the (visually hidden) Message actions button.
function openSheet() {
  fireEvent.click(screen.getByRole("button", { name: "Message actions" }));
  return screen.getByRole("dialog", { name: "Message actions" });
}

describe("Copy text from the message action sheet", () => {
  it.each([false, true])(
    "copies the message source, not the rendered text, without reaction permissions when merged=%s",
    async (merged) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      setClipboard({ writeText });
      render(
        <>
          <SharedChatMessage
            message={{ ...message, senderType: "bot" }}
            merged={merged}
          >
            <p>Rendered message without Markdown syntax</p>
          </SharedChatMessage>
          <Toaster />
        </>,
      );
      const sheet = openSheet();
      expect(
        within(sheet).queryByRole("button", { name: "Add reaction" }),
      ).not.toBeInTheDocument();
      fireEvent.click(within(sheet).getByRole("button", { name: "Copy text" }));
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledExactlyOnceWith(message.content),
      );
      // The sheet closes at once, so a toast confirms the copy.
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(await screen.findByText("Message copied")).toBeInTheDocument();
    },
  );

  it("does not offer to copy an attachment-only message", () => {
    render(
      <SharedChatMessage
        message={{ ...message, content: "" }}
        merged={false}
        onSetReaction={vi.fn()}
      >
        Attachment
      </SharedChatMessage>,
    );
    const sheet = openSheet();
    expect(
      within(sheet).queryByRole("button", { name: "Copy text" }),
    ).not.toBeInTheDocument();
    expect(
      within(sheet).getByRole("button", { name: "Add reaction" }),
    ).toBeInTheDocument();
  });

  it.each(["denied", "unavailable"])(
    "reports %s clipboard access under the message and allows retry",
    async (failure) => {
      const writeText = vi
        .fn()
        .mockRejectedValue(new Error("Permission denied"));
      setClipboard(failure === "denied" ? { writeText } : undefined);
      const onSetReaction = vi.fn();
      render(
        <>
          <SharedChatMessage
            message={message}
            merged={false}
            onSetReaction={onSetReaction}
          >
            Message
          </SharedChatMessage>
          <Toaster />
        </>,
      );
      fireEvent.click(within(openSheet()).getByRole("button", { name: "Copy text" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not copy message. Try again.",
      );
      expect(screen.queryByText("Message copied")).not.toBeInTheDocument();

      writeText.mockResolvedValue(undefined);
      setClipboard({ writeText });
      fireEvent.click(within(openSheet()).getByRole("button", { name: "Copy text" }));
      expect(await screen.findByText("Message copied")).toBeInTheDocument();
      expect(writeText).toHaveBeenLastCalledWith(message.content);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(onSetReaction).not.toHaveBeenCalled();
    },
  );
});
