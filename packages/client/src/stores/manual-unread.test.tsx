import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivitySnapshot, UnreadAnchor } from "@thechat/shared";
import { useAuthStore } from "./auth";
import { useActivityStore } from "./activity";
import { markMessageUnread, useUnreadVisit } from "./manual-unread";

const { activityGet, readPost, unreadPost } = vi.hoisted(() => ({
  activityGet: vi.fn(),
  readPost: vi.fn(),
  unreadPost: vi.fn(),
}));

vi.mock("../lib/api", () => ({
  api: {
    activity: {
      get: activityGet,
      conversations: () => ({ read: { post: readPost }, unread: { post: unreadPost } }),
    },
  },
}));

const anchor = (messageId: string): UnreadAnchor =>
  ({ conversationId: "room", messageId, threadId: null, parentMessageId: null });
const snapshot = (anchors: UnreadAnchor[]): ActivitySnapshot =>
  ({ items: [], totalUnreadMessages: 0, unreadAnchors: anchors });
const message = (id: string) => ({ id, conversationId: "room", threadId: null, parentMessageId: null });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ token: "token-1", user: { id: "me", name: "Me", email: "me@example.invalid", type: "human" } as never, loading: false });
  useActivityStore.getState().reset();
  activityGet.mockResolvedValue({ data: snapshot([anchor("m1")]), error: null });
  readPost.mockResolvedValue({ data: snapshot([]), error: null });
});

describe("Mark unread in an open view", () => {
  it("lets a read under way land first, takes a failed mark back, and keeps an earlier confirmed one", async () => {
    const view = { conversationId: "room", threadId: null, rootMessageId: null };
    const { result } = renderHook(() => useUnreadVisit(view));
    // The view opens with the server's anchor as its New divider.
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.divider).toBe("m1");
    expect(result.current.holdsAll).toBe(false);

    // A read that started before the mark must reach the server before the mark.
    const read = deferred<{ data: ActivitySnapshot; error: null }>();
    readPost.mockReturnValueOnce(read.promise);
    const reading = useActivityStore.getState().markConversationRead("room", ["m0"]);
    const confirmed = deferred<{ data: UnreadAnchor; error: null }>();
    unreadPost.mockReturnValueOnce(confirmed.promise);
    let marking!: Promise<void>;
    act(() => { marking = markMessageUnread(message("m2")); });
    // The view stops reading at once and shows New at the message.
    expect(result.current.holdsAll).toBe(true);
    expect(result.current.divider).toBe("m2");
    await new Promise((done) => setTimeout(done, 20));
    expect(unreadPost).not.toHaveBeenCalled();
    read.resolve({ data: snapshot([]), error: null });
    await reading;
    await waitFor(() => expect(unreadPost).toHaveBeenCalledWith({ messageId: "m2" }, expect.anything()));
    confirmed.resolve({ data: anchor("m2"), error: null });
    await act(() => marking);
    expect(result.current.holdsAll).toBe(true);

    // A later mark the server refuses: the confirmed mark and its divider stay.
    unreadPost.mockResolvedValueOnce({ data: null, error: { status: 500, value: { error: "Nope" } } });
    await act(async () => {
      await expect(markMessageUnread(message("m3"))).rejects.toThrow("Nope");
    });
    expect(result.current.holdsAll).toBe(true);
    expect(result.current.divider).toBe("m2");
  });

  it("a failed first mark leaves the view reading normally", async () => {
    activityGet.mockResolvedValue({ data: snapshot([]), error: null });
    const { result } = renderHook(() => useUnreadVisit({ conversationId: "room", threadId: null, rootMessageId: null }));
    await waitFor(() => expect(result.current.ready).toBe(true));
    unreadPost.mockResolvedValueOnce({ data: null, error: { status: 403, value: { error: "A human conversation member is required" } } });
    await act(async () => {
      await expect(markMessageUnread(message("m2"))).rejects.toThrow("A human conversation member is required");
    });
    expect(result.current.holdsAll).toBe(false);
    expect(result.current.divider).toBeNull();
    expect(result.current.holds(message("m2"))).toBe(false);
  });
});
