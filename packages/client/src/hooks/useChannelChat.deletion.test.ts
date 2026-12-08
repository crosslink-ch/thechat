import { act, renderHook, waitFor } from "@testing-library/react";
import type { ChatMessage } from "@thechat/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { registerGlobalWsHandlers } from "../lib/ws-global-handlers";
import { wsEvents } from "../lib/ws-events";
import { useActivityStore } from "../stores/activity";
import { useNotificationsStore } from "../stores/notifications";
import { createQueryWrapper, createTestQueryClient } from "../test-utils/query";
import { messagesQueryKey, useChannelChat } from "./useChannelChat";

vi.mock("../lib/api", () => ({ api: { messages: vi.fn() } }));

const self = { id: "alice", name: "Alice", email: "alice@example.invalid", avatar: null, type: "human" as const };

let cleanup = () => {};
beforeEach(() => {
  useActivityStore.setState({ fetchActivity: vi.fn().mockResolvedValue(undefined) });
  useNotificationsStore.setState({ fetchNotifications: vi.fn().mockResolvedValue(undefined) });
});
afterEach(() => cleanup());

it("a message deleted while its send is still being answered does not come back", async () => {
  let answer!: (value: { data: ChatMessage }) => void;
  const post = vi.fn(() => new Promise<{ data: ChatMessage }>((resolve) => { answer = resolve; }));
  vi.mocked(api.messages).mockReturnValue({ get: vi.fn().mockResolvedValue({ data: [] }), post } as never);
  const client = createTestQueryClient();
  cleanup = registerGlobalWsHandlers(vi.fn(), () => "/channel/channel-1", client);
  const { result } = renderHook(
    () => useChannelChat({ conversationId: "channel-1", token: "token", selfUser: self, wsSendMessage: vi.fn() }),
    { wrapper: createQueryWrapper(client) },
  );
  await waitFor(() => expect(result.current.loading).toBe(false));

  let sent!: Promise<unknown>;
  act(() => { sent = Promise.resolve(result.current.sendMessage("Wrong window")); });
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  const clientMessageId = (post.mock.calls[0] as unknown as [{ clientMessageId: string }])[0].clientMessageId;
  const saved: ChatMessage = {
    id: "saved-1", conversationId: "channel-1", threadId: null, senderId: "alice", senderName: "Alice",
    senderType: "human", content: "Wrong window", createdAt: new Date().toISOString(),
  };
  // The live echo arrives first, then the author deletes the message.
  act(() => {
    wsEvents.emit("ws:new_message", { message: saved, conversationType: "group", clientMessageId });
    result.current.addMessage(saved, clientMessageId);
  });
  await waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(["saved-1"]));
  act(() => {
    wsEvents.emit("ws:message_deleted", {
      conversationId: "channel-1", messageId: "saved-1", deletedMessageIds: ["saved-1"],
      threadId: null, parentMessageId: null, rootThread: null,
    });
  });
  await waitFor(() => expect(result.current.messages).toEqual([]));

  // The send's answer, a repeated echo and a history page that left the
  // server before the deletion all arrive late.
  await act(async () => {
    answer({ data: saved });
    await sent;
  });
  act(() => {
    wsEvents.emit("ws:new_message", { message: { ...saved }, conversationType: "group", clientMessageId });
    result.current.addMessage({ ...saved }, clientMessageId);
  });
  expect(result.current.messages).toEqual([]);
  expect(client.getQueryData(messagesQueryKey("channel-1"))).toMatchObject({ pages: [{ messages: [] }] });
  vi.mocked(api.messages).mockReturnValue({ get: vi.fn().mockResolvedValue({ data: [saved] }), post } as never);
  await act(async () => {
    await client.refetchQueries({ queryKey: messagesQueryKey("channel-1") });
  });
  expect(result.current.messages).toEqual([]);
  expect(result.current.sendError).toBeNull();
});
