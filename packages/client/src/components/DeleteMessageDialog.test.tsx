import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ChatMessage, MessageDeletion } from "@thechat/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wsEvents } from "../lib/ws-events";
import { useAuthStore } from "../stores/auth";
import { createQueryWrapper } from "../test-utils/query";
import { DeleteMessageDialogHost, OTHERS_REPLIED_TEXT, requestMessageDeletion } from "./DeleteMessageDialog";
import { showToast, Toaster } from "./Toast";

const { deleteMock } = vi.hoisted(() => ({ deleteMock: vi.fn() }));
vi.mock("../lib/api", () => ({ api: { messages: () => () => ({ delete: deleteMock }) } }));

const root: ChatMessage = {
  id: "root-1",
  conversationId: "channel-1",
  threadId: null,
  senderId: "alice",
  senderName: "Alice",
  senderType: "human",
  content: "Who takes the release notes?",
  createdAt: "2026-12-08T09:00:00.000Z",
};

const deleted: MessageDeletion = {
  conversationId: "channel-1",
  messageId: "root-1",
  deletedMessageIds: ["root-1", "reply-1", "reply-2"],
  threadId: null,
  parentMessageId: null,
  rootThread: null,
};

function open(message: ChatMessage) {
  render(
    <>
      <DeleteMessageDialogHost />
      <Toaster />
    </>,
    { wrapper: createQueryWrapper() },
  );
  act(() => requestMessageDeletion(message));
}

const events: MessageDeletion[] = [];
const record = (deletion: MessageDeletion) => events.push(deletion);

beforeEach(() => {
  deleteMock.mockReset();
  events.length = 0;
  wsEvents.on("ws:message_deleted", record);
  showToast("");
  useAuthStore.setState({ token: "token", user: { id: "alice", name: "Alice", email: "alice@example.invalid", avatar: null, type: "human" } });
});
afterEach(() => wsEvents.off("ws:message_deleted", record));

describe("delete message dialog", () => {
  it("explains instead of confirming when others are known to have replied", () => {
    open({
      ...root,
      thread: {
        replyCount: 2,
        lastReplyAt: "2026-12-08T09:05:00.000Z",
        participants: [{ id: "alice", name: "Alice", type: "human" }, { id: "bob", name: "Bob", type: "human" }],
      },
    });
    const dialog = screen.getByRole("dialog", { name: "This message can't be deleted" });
    expect(dialog).toHaveTextContent(OTHERS_REPLIED_TEXT);
    expect(dialog).toHaveTextContent("Who takes the release notes?");
    expect(screen.queryByRole("button", { name: "Delete for everyone" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("confirms the author's and bots' replies go too; the server's refusal then explains and keeps everything", async () => {
    deleteMock.mockResolvedValueOnce({
      data: null,
      error: { status: 409, value: { error: "Others have replied in this thread, so it cannot be deleted. You can edit it instead.", code: "THREAD_HAS_OTHER_REPLIES" } },
    });
    open({
      ...root,
      thread: {
        replyCount: 2,
        lastReplyAt: "2026-12-08T09:05:00.000Z",
        participants: [{ id: "koda", name: "Koda", type: "bot" }, { id: "alice", name: "Alice", type: "human" }],
      },
    });
    const dialog = screen.getByRole("dialog", { name: "Delete message?" });
    expect(dialog).toHaveTextContent("The 2 replies in its thread are deleted with it.");
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: "Delete for everyone" }));
    expect(await screen.findByRole("dialog", { name: "This message can't be deleted" })).toHaveTextContent(OTHERS_REPLIED_TEXT);
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it("keeps the message and says why when the server refuses for another reason", async () => {
    deleteMock.mockResolvedValueOnce({
      data: null,
      error: { status: 409, value: { error: "Wait for the bot to finish responding before deleting this message" } },
    });
    open(root);
    fireEvent.click(screen.getByRole("button", { name: "Delete for everyone" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.querySelector("[data-toast]")).toHaveTextContent("Wait for the bot to finish responding before deleting this message");
    expect(events).toEqual([]);
  });

  it("says so when the server cannot be reached", async () => {
    deleteMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    open(root);
    fireEvent.click(screen.getByRole("button", { name: "Delete for everyone" }));
    await waitFor(() => expect(document.querySelector("[data-toast]")).toHaveTextContent("Could not reach the server"));
    expect(events).toEqual([]);
  });

  it("applies the server's answer as a deletion once it succeeded", async () => {
    deleteMock.mockResolvedValueOnce({ data: { ok: true, ...deleted }, error: null });
    open(root);
    expect(screen.queryByText(/replies in its thread/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete for everyone" }));
    await waitFor(() => expect(events).toEqual([deleted]));
    expect(deleteMock).toHaveBeenCalledWith(undefined, expect.objectContaining({ headers: expect.any(Object) }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.querySelector("[data-toast]")).toHaveTextContent("Message deleted");
  });
});
