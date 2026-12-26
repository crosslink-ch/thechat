import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@thechat/shared";

vi.mock("../hooks/useMessageThread", () => ({
  useMessageThread: () => ({
    root: message("root-1", "user-1", null),
    replies: [],
    following: true,
    loading: false,
    error: null,
    hasOlder: false,
    loadingOlder: false,
    loadOlder: vi.fn(),
    sendReply: vi.fn(),
    sendError: null,
    setFollowing: vi.fn(),
    followPending: false,
    setReaction: vi.fn(),
  }),
}));
vi.mock("./InputBar", () => ({ InputBar: () => null }));
vi.mock("./SharedChatMessage", () => ({
  SharedChatMessage: ({ message }: { message: ChatMessage }) => <div>{message.content}</div>,
  shouldMergeChatMessage: () => false,
}));

import { wsEvents, type WsEvents } from "../lib/ws-events";
import { ThreadPanel } from "./ThreadPanel";

function message(id: string, senderId: string, parentMessageId: string | null): ChatMessage {
  return {
    id,
    conversationId: "dm-1",
    threadId: null,
    parentMessageId,
    senderId,
    senderName: "Claude",
    senderType: "bot",
    content: id,
    attachments: [],
    createdAt: "2026-12-26T10:00:00.000Z",
  };
}

function typing(overrides: Partial<WsEvents["ws:typing"]> = {}) {
  act(() =>
    wsEvents.emit("ws:typing", {
      conversationId: "dm-1",
      threadId: null,
      parentMessageId: "root-1",
      userId: "bot-user-1",
      userName: "Claude",
      ...overrides,
    }),
  );
}

describe("ThreadPanel typing indicator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    render(
      <ThreadPanel
        conversationId="dm-1"
        conversationType="direct"
        conversationName="Claude"
        rootMessageId="root-1"
      />,
    );
  });
  afterEach(() => vi.useRealTimers());

  it("shows who is typing in this thread until 3 s after the last event", () => {
    typing();
    expect(screen.getByText("Claude is typing...")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2000));
    typing();
    act(() => vi.advanceTimersByTime(2999));
    expect(screen.getByText("Claude is typing...")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText(/typing/)).not.toBeInTheDocument();
  });

  it("ignores typing in the conversation, another thread or another conversation", () => {
    typing({ parentMessageId: null });
    typing({ parentMessageId: "root-2" });
    typing({ conversationId: "dm-2" });
    expect(screen.queryByText(/typing/)).not.toBeInTheDocument();
  });

  it("clears the name when that person's reply arrives", () => {
    typing();
    typing({ userId: "user-2", userName: "Bob" });
    expect(screen.getByText("Claude, Bob are typing...")).toBeInTheDocument();
    act(() =>
      wsEvents.emit("ws:new_message", {
        message: message("reply-1", "bot-user-1", "root-1"),
        conversationType: "direct",
      }),
    );
    expect(screen.getByText("Bob is typing...")).toBeInTheDocument();
  });
});
