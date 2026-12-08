import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type {
  ChatMessage,
  MessageEdit,
  BotInvocationProgressEventPublic,
  BotInvocationPublic,
  BotRequestPublic,
  WorkspaceChannel,
  WorkspaceWithDetails,
} from "@thechat/shared";
import { registerGlobalWsHandlers } from "./ws-global-handlers";
import { cacheIncomingThreadReply, messageThreadQueryKey } from "../hooks/useMessageThread";
import { useThreadPanelStore } from "../stores/thread-panel";
import { wsEvents } from "./ws-events";
import { fireNotification } from "./notifications";
import { useAuthStore } from "../stores/auth";
import { useWorkspacesStore } from "../stores/workspaces";
import { useNotificationsStore } from "../stores/notifications";
import { useActivityStore } from "../stores/activity";
import { useConversationsStore } from "../stores/conversations";
import { usePresenceStore } from "../stores/presence";
import { useBotRequestsStore } from "../stores/bot-requests";
import { useNotificationPreferencesStore } from "../stores/notification-preferences";
import {
  hermesScopeKey,
  useHermesIndicatorsStore,
} from "../stores/hermes-indicators";

const { workspacesGetMock, workspacesRouteMock } = vi.hoisted(() => {
  const getMock = vi.fn();
  return {
    workspacesGetMock: getMock,
    workspacesRouteMock: vi.fn(() => ({ get: getMock })),
  };
});

vi.mock("./api", () => ({
  api: {
    workspaces: workspacesRouteMock,
  },
}));

vi.mock("./notifications", () => ({
  fireNotification: vi.fn(),
}));

const baseWorkspace: WorkspaceWithDetails = {
  id: "ws-1",
  name: "Workspace",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  channels: [],
  members: [
    {
      userId: "u-owner",
      role: "owner",
      joinedAt: "2026-01-01T00:00:00.000Z",
      user: {
        id: "u-owner",
        name: "Owner",
        email: "owner@example.com",
        avatar: null,
        type: "human",
      },
    },
  ],
};

describe("registerGlobalWsHandlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = "";
    useAuthStore.setState({ token: "token-1", user: null, loading: false });
    useHermesIndicatorsStore.getState().resetForTests();
    usePresenceStore.getState().clear();
    useNotificationsStore.setState({
      notifications: [],
      loading: false,
      fetchNotifications: vi.fn().mockResolvedValue(undefined),
    });
    useActivityStore.getState().reset();
    useActivityStore.setState({
      fetchActivity: vi.fn().mockResolvedValue(undefined),
      handleIncomingMessage: vi.fn().mockResolvedValue(undefined),
    });
    useConversationsStore.setState({
      unreadChannels: new Set(),
      directConversationIdsByUserId: {},
      unreadDirectConversations: {},
      activeDirectConversationId: null,
    });
    useWorkspacesStore.setState({
      workspaces: [],
      activeWorkspace: structuredClone(baseWorkspace),
      loading: false,
    });
  });

  it("a deletion leaves every cache it is in, closes its open thread and cannot come back late", () => {
    const client = new QueryClient();
    const at = "2026-12-08T09:00:00.000Z";
    const msg = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
      id, conversationId: "conv-1", threadId: null, senderId: "u-bob", senderName: "Bob",
      senderType: "human", content: id, createdAt: at, ...extra,
    });
    const summary = (replyCount: number) => ({ replyCount, lastReplyAt: at, participants: [] });
    const timeline = () => [
      msg("kept-root", { thread: summary(2) }),
      msg("gone-root", { thread: summary(1) }),
      msg("gone-reply-in-timeline", { parentMessageId: "gone-root", alsoSentToConversation: true }),
      msg("kept"),
    ];
    for (const scope of ["all", "general", "task-1"]) {
      client.setQueryData(["messages", "conv-1", scope], { pageParams: [null], pages: [{ messages: timeline(), hasOlder: false }] });
    }
    const threadPage = (rootId: string, replies: ChatMessage[], replyCount: number) => ({
      pageParams: [null],
      pages: [{ root: msg(rootId, { thread: summary(replyCount) }), replies, hasOlder: false, following: true, unreadMessageIds: [] }],
    });
    client.setQueryData(messageThreadQueryKey("conv-1", "gone-root"), threadPage("gone-root", [msg("gone-reply-in-timeline", { parentMessageId: "gone-root" })], 1));
    client.setQueryData(
      messageThreadQueryKey("conv-1", "kept-root"),
      threadPage("kept-root", [msg("reply-a", { parentMessageId: "kept-root" }), msg("reply-b", { parentMessageId: "kept-root" })], 2),
    );
    client.setQueryData(["message-context", "kept"], { targetMessageId: "kept", messages: [msg("gone-root"), msg("kept")] });
    useThreadPanelStore.getState().openThread("conv-1", "gone-root");
    const cleanup = registerGlobalWsHandlers(vi.fn(), () => "/channel/conv-1", client);
    const ids = (scope: string) =>
      (client.getQueryData(["messages", "conv-1", scope]) as { pages: { messages: ChatMessage[] }[] }).pages[0]!.messages;
    try {
      // A thread's first message with its reply (also shown in the timeline).
      wsEvents.emit("ws:message_deleted", {
        conversationId: "conv-1", messageId: "gone-root", deletedMessageIds: ["gone-root", "gone-reply-in-timeline"],
        threadId: null, parentMessageId: null, rootThread: null,
      });
      for (const scope of ["all", "general", "task-1"]) expect(ids(scope).map((m) => m.id)).toEqual(["kept-root", "kept"]);
      expect(useThreadPanelStore.getState().openRootMessageId).toBeNull();
      expect(client.getQueryData(messageThreadQueryKey("conv-1", "gone-root"))).toBeUndefined();
      expect((client.getQueryData(["message-context", "kept"]) as { messages: ChatMessage[] }).messages.map((m) => m.id)).toEqual(["kept"]);
      expect(useActivityStore.getState().fetchActivity).toHaveBeenCalled();
      expect(useNotificationsStore.getState().fetchNotifications).toHaveBeenCalled();

      // One reply: it leaves its thread and the root shows the new summary.
      wsEvents.emit("ws:message_deleted", {
        conversationId: "conv-1", messageId: "reply-b", deletedMessageIds: ["reply-b"],
        threadId: null, parentMessageId: "kept-root", rootThread: summary(1),
      });
      expect(ids("all")[0]!.thread?.replyCount).toBe(1);
      const thread = client.getQueryData(messageThreadQueryKey("conv-1", "kept-root")) as ReturnType<typeof threadPage>;
      expect(thread.pages[0]!.replies.map((m) => m.id)).toEqual(["reply-a"]);
      expect(thread.pages[0]!.root.thread?.replyCount).toBe(1);

      // Late deliveries of deleted messages change nothing and notify nobody.
      vi.mocked(useActivityStore.getState().handleIncomingMessage).mockClear();
      wsEvents.emit("ws:new_message", { message: msg("gone-root"), conversationType: "group" });
      wsEvents.emit("ws:new_message", {
        message: msg("reply-b", { parentMessageId: "kept-root" }), conversationType: "group", rootThread: summary(2),
      });
      cacheIncomingThreadReply(client, msg("reply-b", { parentMessageId: "kept-root" }), summary(2));
      expect(ids("all").map((m) => m.id)).toEqual(["kept-root", "kept"]);
      expect(ids("all")[0]!.thread?.replyCount).toBe(1);
      expect((client.getQueryData(messageThreadQueryKey("conv-1", "kept-root")) as ReturnType<typeof threadPage>).pages[0]!.replies.map((m) => m.id)).toEqual(["reply-a"]);
      expect(useActivityStore.getState().handleIncomingMessage).not.toHaveBeenCalled();
      expect(fireNotification).not.toHaveBeenCalled();
    } finally {
      cleanup();
      client.clear();
    }
  });

  it("an edit patches only messages a cache holds, keeps the newest text, and loses to a deletion", () => {
    const client = new QueryClient();
    const at = "2026-12-08T09:00:00.000Z";
    const msg = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
      id, conversationId: "conv-1", threadId: null, senderId: "u-alice", senderName: "Alice",
      senderType: "human", content: `${id} original`, createdAt: at, editedAt: null, ...extra,
    });
    const edit = (messageId: string, content: string, editedAt: string, extra: Partial<MessageEdit> = {}): MessageEdit => ({
      conversationId: "conv-1", messageId, threadId: null, parentMessageId: null,
      content, contentFormat: "legacy-text", parts: null, editedAt, ...extra,
    });
    const reactions = [{ emoji: "👍", count: 1, reactedByMe: false, userNames: ["Bob"] }];
    const summary = { replyCount: 1, lastReplyAt: at, participants: [] };
    for (const scope of ["all", "general"]) {
      client.setQueryData(["messages", "conv-1", scope], {
        pageParams: [null],
        pages: [{ messages: [msg("root", { thread: summary, reactions }), msg("other")], hasOlder: false }],
      });
    }
    client.setQueryData(messageThreadQueryKey("conv-1", "root"), {
      pageParams: [null],
      pages: [{ root: msg("root", { thread: summary }), replies: [msg("reply", { parentMessageId: "root" })], hasOlder: false, following: true, unreadMessageIds: [] }],
    });
    client.setQueryData(["message-context", "other"], { targetMessageId: "other", messages: [msg("root"), msg("other")] });
    const preview = (id: string) => ({
      id, threadId: null, threadTitle: null, senderId: "u-alice", senderName: "Alice", senderType: "human" as const, content: `${id} original`, createdAt: at,
    });
    const place = { conversationId: "conv-1", conversationType: "group" as const, conversationName: "general", workspaceId: "ws-1", workspaceName: "Workspace" };
    useActivityStore.setState({
      items: [{ ...place, unreadCount: 1, latestMessage: preview("other") }],
      threads: [{
        ...place, rootMessageId: "root", unreadCount: 1, latestMessage: preview("reply"),
        root: { senderId: "u-alice", senderName: "Alice", content: "root original", createdAt: at },
      }],
      totalUnreadMessages: 2,
    });
    const cleanup = registerGlobalWsHandlers(vi.fn(), () => "/channel/conv-1", client);
    const timeline = (scope: string) =>
      (client.getQueryData(["messages", "conv-1", scope]) as { pages: { messages: ChatMessage[] }[] }).pages[0]!.messages;
    const thread = () =>
      (client.getQueryData(messageThreadQueryKey("conv-1", "root")) as { pages: { root: ChatMessage; replies: ChatMessage[] }[] }).pages[0]!;
    try {
      // The root's text changes everywhere it is cached; its reactions,
      // thread summary, author and time stay, and no unread count moves.
      wsEvents.emit("ws:message_edited", edit("root", "root edited", "2026-12-08T09:05:00.000Z"));
      for (const scope of ["all", "general"]) {
        expect(timeline(scope)[0]).toMatchObject({ content: "root edited", editedAt: "2026-12-08T09:05:00.000Z", reactions, thread: summary, createdAt: at, senderId: "u-alice" });
        expect(timeline(scope)[1]!.content).toBe("other original");
      }
      expect(thread().root).toMatchObject({ content: "root edited", thread: summary });
      expect((client.getQueryData(["message-context", "other"]) as { messages: ChatMessage[] }).messages[0]!.content).toBe("root edited");
      expect(useActivityStore.getState().threads[0]).toMatchObject({ unreadCount: 1, root: { content: "root edited" } });
      expect(useActivityStore.getState().totalUnreadMessages).toBe(2);

      // A reply in the open thread panel.
      wsEvents.emit("ws:message_edited", edit("reply", "reply edited", "2026-12-08T09:06:00.000Z", { parentMessageId: "root" }));
      expect(thread().replies.map((m) => m.content)).toEqual(["reply edited"]);
      expect(useActivityStore.getState().threads[0]!.latestMessage.content).toBe("reply edited");

      // An older edit arriving late changes nothing.
      wsEvents.emit("ws:message_edited", edit("root", "root stale", "2026-12-08T09:04:00.000Z"));
      expect(timeline("all")[0]!.content).toBe("root edited");

      // An edit of a message this client does not hold inserts nothing.
      wsEvents.emit("ws:message_edited", edit("unknown", "never shown", "2026-12-08T09:07:00.000Z"));
      expect(timeline("all").map((m) => m.id)).toEqual(["root", "other"]);
      expect(thread().replies.map((m) => m.id)).toEqual(["reply"]);

      // Deletion wins: the server can publish an edit after the deletion of
      // the same message (edited in one session, deleted in another).
      wsEvents.emit("ws:message_deleted", {
        conversationId: "conv-1", messageId: "other", deletedMessageIds: ["other"],
        threadId: null, parentMessageId: null, rootThread: null,
      });
      wsEvents.emit("ws:message_edited", edit("other", "other resurrected", "2026-12-08T09:08:00.000Z"));
      for (const scope of ["all", "general"]) expect(timeline(scope).map((m) => m.id)).toEqual(["root"]);
      expect((client.getQueryData(["message-context", "other"]) as { messages: ChatMessage[] }).messages.map((m) => m.id)).toEqual(["root"]);
      // The Activity preview, until it is fetched again, never shows the
      // deleted message's later text.
      expect(useActivityStore.getState().fetchActivity).toHaveBeenCalled();
      expect(useActivityStore.getState().items[0]!.latestMessage.content).toBe("other original");
      // Nor does a late echo or history page bring it back with the edited text.
      wsEvents.emit("ws:new_message", { message: msg("other", { content: "other resurrected" }), conversationType: "group" });
      expect(timeline("all").map((m) => m.id)).toEqual(["root"]);
      expect(useActivityStore.getState().handleIncomingMessage).not.toHaveBeenCalled();
      expect(fireNotification).not.toHaveBeenCalled();
    } finally {
      cleanup();
      client.clear();
    }
  });

  it("applies presence snapshots and incremental changes", () => {
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:presence_snapshot", { userIds: ["u-1", "u-2"] });
    wsEvents.emit("ws:presence_changed", { userId: "u-2", online: false });
    wsEvents.emit("ws:presence_changed", { userId: "u-3", online: true });

    expect([...usePresenceStore.getState().onlineUserIds].sort()).toEqual([
      "u-1",
      "u-3",
    ]);

    wsEvents.emit("ws:presence_snapshot", { userIds: [] });
    expect([...usePresenceStore.getState().onlineUserIds]).toEqual([]);
    cleanup();
  });

  it("refreshes cached messages when a reaction changes", () => {
    const messageQueryClient = new QueryClient();
    const invalidateQueries = vi
      .spyOn(messageQueryClient, "invalidateQueries")
      .mockResolvedValue(undefined);
    const cleanup = registerGlobalWsHandlers(
      () => {},
      () => "/channel/conv-1",
      messageQueryClient,
    );

    wsEvents.emit("ws:message_reactions_updated", {
      conversationId: "conv-1",
      messageId: "msg-1",
    });

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages", "conv-1"],
    });
    cleanup();
  });

  it("reconciles message caches after websocket authentication", () => {
    const messageQueryClient = new QueryClient();
    const invalidateQueries = vi
      .spyOn(messageQueryClient, "invalidateQueries")
      .mockResolvedValue(undefined);
    const cleanup = registerGlobalWsHandlers(
      () => {},
      () => "/channel/conv-1",
      messageQueryClient,
    );

    wsEvents.emit("ws:authenticated", {});

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["messages"],
    });
    expect(useActivityStore.getState().fetchActivity).toHaveBeenCalled();
    cleanup();
  });

  it("reconciles background messages into the server-backed activity inbox", () => {
    useAuthStore.setState({
      token: "token-1",
      loading: false,
      user: {
        id: "u-me",
        name: "Me",
        email: "me@example.com",
        avatar: null,
        type: "human",
      },
    });
    const cleanup = registerGlobalWsHandlers(
      () => {},
      () => "/channel/another-conversation",
    );
    const message = {
      id: "message-background-activity",
      conversationId: "conversation-1",
      threadId: null,
      senderId: "u-other",
      senderName: "Other",
      senderType: "human" as const,
      content: "Background activity",
      createdAt: "2026-09-01T10:00:00.000Z",
    };

    wsEvents.emit("ws:new_message", {
      conversationType: "group",
      message,
    });

    expect(
      useActivityStore.getState().handleIncomingMessage,
    ).toHaveBeenCalledWith(message, false);
    cleanup();
  });

  it("defers a visible live message to the rendered route cursor", () => {
    useAuthStore.setState({
      token: "token-1",
      loading: false,
      user: {
        id: "u-me",
        name: "Me",
        email: "me@example.com",
        avatar: null,
        type: "human",
      },
    });
    const cleanup = registerGlobalWsHandlers(
      () => {},
      () => "/dm/conversation-1",
    );
    const message = {
      id: "message-visible-activity",
      conversationId: "conversation-1",
      threadId: null,
      senderId: "u-other",
      senderName: "Other",
      senderType: "human" as const,
      content: "Visible activity",
      createdAt: "2026-09-01T10:01:00.000Z",
    };

    wsEvents.emit("ws:new_message", {
      conversationType: "direct",
      message,
    });

    expect(
      useActivityStore.getState().handleIncomingMessage,
    ).toHaveBeenCalledWith(message, true);
    cleanup();
  });

  it("does not fire a desktop notification for a background Hermes task in the visible DM", () => {
    useAuthStore.setState({
      token: "token-1",
      loading: false,
      user: {
        id: "u-me",
        name: "Me",
        email: "me@example.com",
        avatar: null,
        type: "human",
      },
    });
    useHermesIndicatorsStore
      .getState()
      .setVisibleScope(hermesScopeKey("conv-1", "active-thread"));

    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:new_message", {
      conversationType: "direct",
      message: {
        id: "msg-1",
        conversationId: "conv-1",
        threadId: "background-thread",
        senderId: "u-bot",
        senderName: "Koda",
        senderType: "bot",
        content: "Background task finished.",
        parts: null,
        createdAt: "2026-06-11T10:00:00.000Z",
      },
    });

    expect(fireNotification).not.toHaveBeenCalled();
    // Message dots belong to the durable Activity snapshot, not completion state.
    expect(useActivityStore.getState().handleIncomingMessage).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv-1", threadId: "background-thread" }),
      expect.any(Boolean),
    );
    expect(useHermesIndicatorsStore.getState().unreadScopes).toEqual({});

    cleanup();
  });

  it("reconciles General through Activity without creating sticky completion attention", () => {
    useAuthStore.setState({
      token: "token-1",
      loading: false,
      user: {
        id: "u-me",
        name: "Me",
        email: "me@example.com",
        avatar: null,
        type: "human",
      },
    });
    useHermesIndicatorsStore
      .getState()
      .setVisibleScope(hermesScopeKey("conv-1", "active-thread"));

    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:new_message", {
      conversationType: "direct",
      message: {
        id: "msg-general",
        conversationId: "conv-1",
        threadId: null,
        senderId: "u-bot",
        senderName: "Koda",
        senderType: "bot",
        content: "Ok it's good now",
        parts: null,
        createdAt: "2026-06-11T10:05:00.000Z",
      },
    });

    expect(useActivityStore.getState().handleIncomingMessage).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv-1", threadId: null }),
      expect.any(Boolean),
    );
    expect(useHermesIndicatorsStore.getState().unreadScopes).toEqual({});
    expect(fireNotification).not.toHaveBeenCalled();

    useHermesIndicatorsStore
      .getState()
      .setVisibleScope(hermesScopeKey("conv-1", null));
    expect(useHermesIndicatorsStore.getState().unreadScopes).toEqual({});

    cleanup();
  });

  it("keeps an agent's progress update quiet unless the person opted into every update", () => {
    useAuthStore.setState({
      token: "token-1",
      loading: false,
      user: {
        id: "u-me",
        name: "Me",
        email: "me@example.com",
        avatar: null,
        type: "human",
      },
    });
    useConversationsStore.setState({
      directConversationIdsByUserId: { "u-bot": "conv-progress" },
    });
    const cleanup = registerGlobalWsHandlers(() => {}, () => "/channel/elsewhere");
    const progress = (id: string) => ({
      conversationType: "direct" as const,
      message: {
        id,
        conversationId: "conv-progress",
        threadId: "task-thread",
        senderId: "u-bot",
        senderName: "Koda",
        senderType: "bot" as const,
        content: "⏳ Working — 3 min",
        parts: null,
        interim: true as const,
        createdAt: "2026-11-01T10:00:00.000Z",
      },
    });

    // Default ("Final results only"), and before the choices have loaded.
    useNotificationPreferencesStore.setState({ preferences: null });
    wsEvents.emit("ws:new_message", progress("msg-progress-1"));
    useNotificationPreferencesStore.setState({
      preferences: {
        directMessages: true,
        mentions: true,
        agentReplies: true,
        agentRequests: true,
        agentProgress: false,
        showPreviews: true,
      },
    });
    wsEvents.emit("ws:new_message", progress("msg-progress-2"));

    expect(fireNotification).not.toHaveBeenCalled();
    // A progress update is not something to catch up on.
    expect(useActivityStore.getState().handleIncomingMessage).not.toHaveBeenCalled();
    expect(useConversationsStore.getState().unreadDirectConversations).toEqual({});
    expect(useHermesIndicatorsStore.getState().unreadScopes).toEqual({});

    // "Every update".
    useNotificationPreferencesStore.setState({
      preferences: {
        ...useNotificationPreferencesStore.getState().preferences!,
        agentProgress: true,
      },
    });
    wsEvents.emit("ws:new_message", progress("msg-progress-3"));

    expect(fireNotification).toHaveBeenCalledTimes(1);
    expect(fireNotification).toHaveBeenCalledWith("Koda", "⏳ Working — 3 min", {
      dedupeKey: "message:msg-progress-3",
      coveredByBackgroundPush: true,
    });
    expect(useConversationsStore.getState().unreadDirectConversations).toEqual({});

    cleanup();
  });

  it("truncates direct-message desktop notification bodies", () => {
    useAuthStore.setState({
      token: "token-1",
      loading: false,
      user: {
        id: "u-me",
        name: "Me",
        email: "me@example.com",
        avatar: null,
        type: "human",
      },
    });
    const cleanup = registerGlobalWsHandlers(() => {});
    const longContent = Array.from({ length: 80 }, (_, index) => `word${index}`).join(" ");

    wsEvents.emit("ws:new_message", {
      conversationType: "direct",
      message: {
        id: "msg-2",
        conversationId: "conv-2",
        threadId: "background-thread",
        senderId: "u-bot",
        senderName: "Koda",
        senderType: "bot",
        content: longContent,
        parts: null,
        createdAt: "2026-06-11T10:00:00.000Z",
      },
    });

    expect(fireNotification).toHaveBeenCalledTimes(1);
    const [, body] = vi.mocked(fireNotification).mock.calls[0];
    expect(body.length).toBeLessThanOrEqual(240);
    expect(body.endsWith("…")).toBe(true);

    cleanup();
  });

  it("optimistically adds a joined member and refreshes workspace details", async () => {
    workspacesGetMock.mockResolvedValueOnce({
      data: {
        ...baseWorkspace,
        name: "Workspace (server)",
        members: [
          ...baseWorkspace.members,
          {
            userId: "u-bot",
            role: "member",
            joinedAt: "2026-01-02T00:00:00.000Z",
            user: {
              id: "u-bot",
              name: "Release Bot",
              email: null,
              avatar: null,
              type: "bot",
            },
          },
        ],
      },
      error: null,
    });

    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:member_joined", {
      workspaceId: "ws-1",
      member: {
        userId: "u-bot",
        role: "member",
        joinedAt: "2026-01-02T00:00:00.000Z",
        user: {
          id: "u-bot",
          name: "Release Bot",
          email: null,
          avatar: null,
          type: "bot",
        },
      },
    });

    expect(
      useWorkspacesStore.getState().activeWorkspace?.members.some((m) => m.userId === "u-bot"),
    ).toBe(true);

    await Promise.resolve();
    await Promise.resolve();

    expect(workspacesRouteMock).toHaveBeenCalledWith({ id: "ws-1" });
    expect(useWorkspacesStore.getState().activeWorkspace?.name).toBe("Workspace (server)");

    cleanup();
  });

  it("updates the current user's role for a non-active workspace", () => {
    useAuthStore.setState({
      token: "token-1",
      loading: false,
      user: {
        id: "u-owner",
        name: "Owner",
        email: "owner@example.com",
        avatar: null,
        type: "human",
      },
    });
    useWorkspacesStore.setState({
      workspaces: [
        {
          id: "ws-1",
          name: "Workspace",
          role: "owner",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ws-2",
          name: "Other Workspace",
          role: "member",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:member_role_changed", {
      workspaceId: "ws-2",
      userId: "u-owner",
      newRole: "admin",
    });

    expect(
      useWorkspacesStore.getState().workspaces.find((workspace) => workspace.id === "ws-2")
        ?.role,
    ).toBe("admin");
    expect(useWorkspacesStore.getState().activeWorkspace?.id).toBe("ws-1");
    cleanup();
  });

  it("updates both workspace-list and active-member roles after demotion", () => {
    useAuthStore.setState({
      token: "token-1",
      loading: false,
      user: {
        id: "u-owner",
        name: "Owner",
        email: "owner@example.com",
        avatar: null,
        type: "human",
      },
    });
    useWorkspacesStore.setState({
      workspaces: [
        {
          id: "ws-1",
          name: "Workspace",
          role: "owner",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:member_role_changed", {
      workspaceId: "ws-1",
      userId: "u-owner",
      newRole: "member",
    });

    expect(useWorkspacesStore.getState().workspaces[0]?.role).toBe("member");
    expect(
      useWorkspacesStore
        .getState()
        .activeWorkspace?.members.find((member) => member.userId === "u-owner")?.role,
    ).toBe("member");
    cleanup();
  });

  it("updates an active workspace member name and profile picture", () => {
    useWorkspacesStore.setState({
      activeWorkspace: {
        ...structuredClone(baseWorkspace),
        members: [
          ...structuredClone(baseWorkspace.members),
          {
            userId: "u-bot",
            role: "member",
            joinedAt: "2026-01-02T00:00:00.000Z",
            user: {
              id: "u-bot",
              name: "Old Bot Name",
              email: null,
              avatar: null,
              type: "bot",
            },
          },
        ],
      },
    });
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:member_updated", {
      workspaceId: "ws-1",
      userId: "u-bot",
      name: "Renamed Bot",
      avatar: "data:image/jpeg;base64,dXBkYXRlZA==",
    });

    expect(
      useWorkspacesStore
        .getState()
        .activeWorkspace?.members.find((member) => member.userId === "u-bot")?.user,
    ).toMatchObject({
      name: "Renamed Bot",
      avatar: "data:image/jpeg;base64,dXBkYXRlZA==",
    });

    wsEvents.emit("ws:member_updated", {
      workspaceId: "ws-1",
      userId: "u-bot",
      name: "Renamed Bot",
      avatar: null,
    });
    expect(
      useWorkspacesStore
        .getState()
        .activeWorkspace?.members.find((member) => member.userId === "u-bot")?.user.avatar,
    ).toBeNull();

    useAuthStore.setState({
      user: structuredClone(baseWorkspace.members[0]!.user),
    });
    wsEvents.emit("ws:member_updated", {
      workspaceId: "ws-1",
      userId: "u-owner",
      name: "Updated Owner",
      avatar: "data:image/jpeg;base64,b3duZXI=",
    });
    expect(useAuthStore.getState().user).toMatchObject({
      name: "Updated Owner",
      avatar: "data:image/jpeg;base64,b3duZXI=",
    });
    cleanup();
  });

  it("updates a bot's avatar along with its identity", () => {
    useWorkspacesStore.setState({
      activeWorkspace: {
        ...structuredClone(baseWorkspace),
        members: [
          ...structuredClone(baseWorkspace.members),
          {
            userId: "u-bot",
            role: "member",
            joinedAt: "2026-01-02T00:00:00.000Z",
            user: { id: "u-bot", name: "Koda", email: null, avatar: null, type: "bot" },
            bot: { id: "bot-1", kind: "hermes", avatar: { shape: "blob", color: "#2ECC71" } },
          },
        ],
      },
    });
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:member_updated", {
      workspaceId: "ws-1",
      userId: "u-bot",
      name: "Koda",
      botAvatar: { shape: "cat", color: "#6C5CE7" },
    });

    expect(
      useWorkspacesStore
        .getState()
        .activeWorkspace?.members.find((member) => member.userId === "u-bot")?.bot,
    ).toEqual({ id: "bot-1", kind: "hermes", avatar: { shape: "cat", color: "#6C5CE7" } });
    cleanup();
  });

  it("fires direct-message notifications with a stable message dedupe key", () => {
    useAuthStore.setState({
      token: "token-1",
      user: {
        id: "u-current",
        name: "Current User",
        email: "current@example.com",
        avatar: null,
        type: "human",
      },
      loading: false,
    });
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:new_message", {
      conversationType: "direct",
      message: {
        id: "msg-1",
        conversationId: "conv-1",
        threadId: null,
        senderId: "u-other",
        senderName: "Other User",
        content: "hello",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(fireNotification).toHaveBeenCalledWith("Other User", "hello", {
      dedupeKey: "message:msg-1",
      coveredByBackgroundPush: true,
    });

    cleanup();
  });

  it("hydrates a cached empty background DM from the global message event", () => {
    useAuthStore.setState({
      token: "token-1",
      user: {
        id: "u-current",
        name: "Current User",
        email: "current@example.com",
        avatar: null,
        type: "human",
      },
      loading: false,
    });
    const client = new QueryClient();
    const key = ["messages", "conv-1", "all"] as const;
    client.setQueryData(key, {
      pages: [{ messages: [], hasOlder: false }],
      pageParams: [null],
    });
    const cleanup = registerGlobalWsHandlers(() => {}, () => "/", client);
    const message = {
      id: "msg-background",
      conversationId: "conv-1",
      threadId: null,
      senderId: "u-other",
      senderName: "Other User",
      senderType: "human" as const,
      content: "arrived while the DM was closed",
      parts: null,
      attachments: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    try {
      wsEvents.emit("ws:new_message", {
        conversationType: "direct",
        message,
      });

      expect(
        client.getQueryData<{
          pages: Array<{ messages: Array<typeof message>; hasOlder: boolean }>;
          pageParams: Array<string | null>;
        }>(key)?.pages[0].messages,
      ).toEqual([message]);
    } finally {
      cleanup();
      client.clear();
    }
  });

  it("does not fire direct-message notifications for the current user's messages", () => {
    useAuthStore.setState({
      token: "token-1",
      user: {
        id: "u-current",
        name: "Current User",
        email: "current@example.com",
        avatar: null,
        type: "human",
      },
      loading: false,
    });
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:new_message", {
      conversationType: "direct",
      message: {
        id: "msg-1",
        conversationId: "conv-1",
        threadId: null,
        senderId: "u-current",
        senderName: "Current User",
        content: "hello",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(fireNotification).not.toHaveBeenCalled();
    expect(useHermesIndicatorsStore.getState().unreadScopes).toEqual({});

    cleanup();
  });

  it("does not mark the current user's group message unread", () => {
    useAuthStore.setState({
      token: "token-1",
      user: {
        id: "u-current",
        name: "Current User",
        email: "current@example.com",
        avatar: null,
        type: "human",
      },
      loading: false,
    });
    const cleanup = registerGlobalWsHandlers(() => {}, () => "/channel/ch-other");

    wsEvents.emit("ws:new_message", {
      conversationType: "group",
      message: {
        id: "msg-self",
        conversationId: "ch-active",
        threadId: null,
        senderId: "u-current",
        senderName: "Current User",
        content: "hello",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(useConversationsStore.getState().unreadChannels).toEqual(new Set());

    cleanup();
  });

  it("marks another user's group message unread only for a background channel", () => {
    useAuthStore.setState({
      token: "token-1",
      user: {
        id: "u-current",
        name: "Current User",
        email: "current@example.com",
        avatar: null,
        type: "human",
      },
      loading: false,
    });
    const path = "/channel/ch-active";
    const cleanup = registerGlobalWsHandlers(() => {}, () => path);

    wsEvents.emit("ws:new_message", {
      conversationType: "group",
      message: {
        id: "msg-visible",
        conversationId: "ch-active",
        threadId: null,
        senderId: "u-other",
        senderName: "Other User",
        content: "visible",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(useConversationsStore.getState().unreadChannels).toEqual(new Set());

    wsEvents.emit("ws:new_message", {
      conversationType: "group",
      message: {
        id: "msg-background",
        conversationId: "ch-background",
        threadId: null,
        senderId: "u-other",
        senderName: "Other User",
        content: "background",
        createdAt: "2026-01-01T00:01:00.000Z",
      },
    });
    expect(useConversationsStore.getState().unreadChannels).toEqual(
      new Set(["ch-background"]),
    );

    cleanup();
  });

  it("dedupes workspace invite OS notifications by invite id", () => {
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:invite_received", {
      invite: {
        id: "invite-1",
        workspaceId: "ws-1",
        workspaceName: "Workspace",
        inviterId: "u-owner",
        inviterName: "Owner",
        inviteeId: "u-current",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(fireNotification).toHaveBeenCalledWith(
      "Workspace Invite",
      "Owner invited you to Workspace",
      { dedupeKey: "workspace-invite:invite-1" },
    );
    expect(useNotificationsStore.getState().notifications).toHaveLength(1);

    cleanup();
  });

  it("reconciles channel state from the server after websocket authentication", async () => {
    const recovered: WorkspaceChannel = {
      id: "ch-recovered",
      workspaceId: "ws-1",
      name: "recovered",
      title: "Recovered",
      isPrivate: false,
      archivedAt: null,
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    };
    workspacesGetMock.mockResolvedValueOnce({
      data: { ...baseWorkspace, channels: [recovered] },
      error: null,
    });
    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:authenticated", {});

    await vi.waitFor(() => {
      expect(
        useWorkspacesStore.getState().activeWorkspace?.channels,
      ).toEqual([recovered]);
    });
    expect(workspacesRouteMock).toHaveBeenCalledWith({ id: "ws-1" });
    expect(
      useNotificationsStore.getState().fetchNotifications,
    ).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it("adds a private channel for someone added to it, and takes it away again when they are removed", () => {
    const general: WorkspaceChannel = {
      id: "ch-general",
      workspaceId: "ws-1",
      name: "general",
      title: "General",
      isPrivate: false,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const board: WorkspaceChannel = {
      ...general,
      id: "ch-board",
      name: "board",
      title: "Board",
      isPrivate: true,
    };
    const channelIds = () =>
      useWorkspacesStore.getState().activeWorkspace?.channels.map((channel) => channel.id);
    useAuthStore.setState({ user: { id: "u-current", name: "Me", type: "human" } as any });
    useWorkspacesStore.setState({
      activeWorkspace: { ...structuredClone(baseWorkspace), channels: [general] },
    });
    const messageQueryClient = new QueryClient();
    messageQueryClient.setQueryData(["messages", board.id], { secret: true });
    messageQueryClient.setQueryData(["message-thread", board.id, "root-1"], { secret: true });
    messageQueryClient.setQueryData(["conversation-detail", board.id], { secret: true });
    messageQueryClient.setQueryData(["bot-runtime", board.id], { secret: true });
    messageQueryClient.setQueryData(["messages", general.id], { kept: true });
    const invalidate = vi.spyOn(messageQueryClient, "invalidateQueries").mockResolvedValue();
    const navigate = vi.fn(({ to }: { to: string }) => {
      window.location.hash = `#${to}`;
    });
    const cleanup = registerGlobalWsHandlers(navigate, undefined, messageQueryClient);

    const withMembers = (...userIds: string[]): WorkspaceChannel => ({
      ...board,
      members: userIds.map((userId, index) => ({
        userId,
        role: index === 0 ? ("admin" as const) : ("member" as const),
      })),
    });

    // An update for a channel this client cannot see is not an invitation.
    wsEvents.emit("ws:channel_updated", { workspaceId: "ws-1", channel: withMembers("u-other") });
    expect(channelIds()).toEqual([general.id]);

    // Added: the channel appears without a reload.
    wsEvents.emit("ws:channel_joined", {
      workspaceId: "ws-1",
      channel: withMembers("u-other", "u-current"),
    });
    expect(channelIds()).toEqual([general.id, board.id]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["conversation-detail", board.id] });

    // Someone else leaving only updates the channel and its member list.
    invalidate.mockClear();
    wsEvents.emit("ws:channel_updated", { workspaceId: "ws-1", channel: withMembers("u-current") });
    expect(channelIds()).toEqual([general.id, board.id]);
    expect(
      useWorkspacesStore.getState().activeWorkspace?.channels[1]?.members?.map((m) => m.userId),
    ).toEqual(["u-current"]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["conversation-detail", board.id] });
    expect(navigate).not.toHaveBeenCalled();

    // Removed while reading it (the server sends channel_deleted to the person
    // removed): out of the list, off the screen, nothing cached.
    window.location.hash = `#/channel/${board.id}`;
    useConversationsStore.setState({ unreadChannels: new Set([board.id]) });
    wsEvents.emit("ws:channel_deleted", { workspaceId: "ws-1", channelId: board.id });
    expect(channelIds()).toEqual([general.id]);
    expect(navigate).toHaveBeenCalledWith({ to: `/channel/${general.id}` });
    expect(useConversationsStore.getState().unreadChannels.has(board.id)).toBe(false);
    expect(messageQueryClient.getQueryData(["messages", board.id])).toBeUndefined();
    expect(messageQueryClient.getQueryData(["message-thread", board.id, "root-1"])).toBeUndefined();
    expect(messageQueryClient.getQueryData(["conversation-detail", board.id])).toBeUndefined();
    expect(messageQueryClient.getQueryData(["bot-runtime", board.id])).toBeUndefined();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["followed-threads"] });
    expect(messageQueryClient.getQueryData(["messages", general.id])).toEqual({ kept: true });
    expect(useActivityStore.getState().fetchActivity).toHaveBeenCalled();

    // Stale events after the removal resurrect neither the channel nor its cache.
    wsEvents.emit("ws:channel_updated", { workspaceId: "ws-1", channel: withMembers("u-other") });
    wsEvents.emit("ws:new_message", {
      message: {
        id: "m-late",
        conversationId: board.id,
        senderId: "u-other",
        senderName: "Other",
        senderType: "human",
        content: "late",
        createdAt: "2026-01-03T00:00:00.000Z",
      },
      conversationType: "group",
    } as any);
    expect(channelIds()).toEqual([general.id]);
    expect(messageQueryClient.getQueryData(["messages", board.id])).toBeUndefined();
    expect(messageQueryClient.getQueryData(["conversation-detail", board.id])).toBeUndefined();
    expect(useConversationsStore.getState().unreadChannels.has(board.id)).toBe(false);

    // Added back later: it returns, although this client saw it go.
    wsEvents.emit("ws:channel_joined", { workspaceId: "ws-1", channel: withMembers("u-current") });
    expect(channelIds()).toEqual([general.id, board.id]);

    cleanup();
    window.location.hash = "";
  });

  it("marks a channel archived and unarchived in place, and prefers an active channel as a fallback", () => {
    const general: WorkspaceChannel = {
      id: "ch-general",
      workspaceId: "ws-1",
      name: "general",
      title: "General",
      isPrivate: false,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const old: WorkspaceChannel = { ...general, id: "ch-old", name: "old", title: "Old" };
    const doomed: WorkspaceChannel = { ...general, id: "ch-doomed", name: "doomed", title: "Doomed" };
    const channels = () => useWorkspacesStore.getState().activeWorkspace?.channels;
    useWorkspacesStore.setState({
      activeWorkspace: { ...structuredClone(baseWorkspace), channels: [old, doomed, general] },
    });
    const navigate = vi.fn();
    const cleanup = registerGlobalWsHandlers(navigate);

    const archivedAt = "2026-03-01T00:00:00.000Z";
    wsEvents.emit("ws:channel_updated", { workspaceId: "ws-1", channel: { ...old, archivedAt } });
    expect(channels()).toEqual([{ ...old, archivedAt }, doomed, general]);
    // The reader is not moved: an archived channel stays readable.
    expect(navigate).not.toHaveBeenCalled();

    // An update for a channel this client does not have is not an invitation.
    wsEvents.emit("ws:channel_updated", {
      workspaceId: "ws-1",
      channel: { ...old, id: "ch-unknown", archivedAt },
    });
    expect(channels()?.map((channel) => channel.id)).toEqual([old.id, doomed.id, general.id]);

    // Losing the open channel lands on an active one, not the archived neighbour.
    window.location.hash = `#/channel/${doomed.id}`;
    wsEvents.emit("ws:channel_deleted", { workspaceId: "ws-1", channelId: doomed.id });
    expect(navigate).toHaveBeenCalledWith({ to: `/channel/${general.id}` });

    wsEvents.emit("ws:channel_updated", { workspaceId: "ws-1", channel: old });
    expect(channels()).toEqual([old, general]);

    cleanup();
    window.location.hash = "";
  });

  it("follows being added to, changed in and removed from a private channel", () => {
    const general: WorkspaceChannel = {
      id: "ch-general",
      workspaceId: "ws-1",
      name: "general",
      title: "General",
      isPrivate: false,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const secret: WorkspaceChannel = {
      ...general,
      id: "ch-secret",
      name: "secret",
      title: "Secret",
      isPrivate: true,
      members: [{ userId: "u-other", role: "admin" }, { userId: "u-me", role: "member" }],
    };
    useWorkspacesStore.setState({
      activeWorkspace: { ...structuredClone(baseWorkspace), channels: [general] },
    });
    const channelIds = () =>
      useWorkspacesStore.getState().activeWorkspace?.channels.map((channel) => channel.id);
    window.location.hash = `#/channel/${general.id}`;
    const navigate = vi.fn(({ to }: { to: string }) => {
      window.location.hash = `#${to}`;
    });
    const cleanup = registerGlobalWsHandlers(navigate);

    // Added to a channel that already existed.
    wsEvents.emit("ws:channel_joined", { workspaceId: "ws-1", channel: secret });
    expect(channelIds()).toEqual([general.id, secret.id]);

    // Its member list changes while this user stays in it.
    const grown = { ...secret, members: [...secret.members!, { userId: "u-new", role: "member" as const }] };
    wsEvents.emit("ws:channel_updated", { workspaceId: "ws-1", channel: grown });
    expect(useWorkspacesStore.getState().activeWorkspace?.channels[1]).toEqual(grown);
    // An update for another workspace is ignored.
    wsEvents.emit("ws:channel_updated", { workspaceId: "ws-other", channel: { ...secret, name: "elsewhere" } });
    expect(useWorkspacesStore.getState().activeWorkspace?.channels[1]).toEqual(grown);

    // Someone removed from the workspace is no longer listed in the channel.
    wsEvents.emit("ws:member_removed", { workspaceId: "ws-1", userId: "u-new" });
    expect(
      useWorkspacesStore.getState().activeWorkspace?.channels[1]?.members,
    ).toEqual(secret.members);
    expect(useWorkspacesStore.getState().activeWorkspace?.channels[0]).toEqual(general);

    // Removed while reading it: the channel goes and the reader is moved on.
    window.location.hash = `#/channel/${secret.id}`;
    vi.mocked(useActivityStore.getState().fetchActivity).mockClear();
    wsEvents.emit("ws:channel_deleted", { workspaceId: "ws-1", channelId: secret.id });
    expect(channelIds()).toEqual([general.id]);
    expect(navigate).toHaveBeenCalledWith({ to: `/channel/${general.id}` });
    // Unread state of the channel went with the membership.
    expect(useActivityStore.getState().fetchActivity).toHaveBeenCalled();

    // A late update must not bring it back, but being added again does.
    wsEvents.emit("ws:channel_updated", { workspaceId: "ws-1", channel: grown });
    expect(channelIds()).toEqual([general.id]);
    wsEvents.emit("ws:channel_joined", { workspaceId: "ws-1", channel: secret });
    expect(channelIds()).toEqual([general.id, secret.id]);

    cleanup();
    window.location.hash = "";
  });

  it("applies channel lifecycle events idempotently and reroutes a deleted active channel", () => {
    const general: WorkspaceChannel = {
      id: "ch-general",
      workspaceId: "ws-1",
      name: "general",
      title: "General",
      isPrivate: false,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const product: WorkspaceChannel = {
      ...general,
      id: "ch-product",
      name: "product",
      title: "Product",
    };
    useWorkspacesStore.setState({
      activeWorkspace: { ...structuredClone(baseWorkspace), channels: [general] },
    });
    useConversationsStore.setState({
      unreadChannels: new Set([general.id]),
    });
    window.location.hash = `#/channel/${general.id}`;
    const navigate = vi.fn(({ to }: { to: string }) => {
      window.location.hash = `#${to}`;
    });
    const cleanup = registerGlobalWsHandlers(navigate);

    wsEvents.emit("ws:channel_created", {
      workspaceId: "ws-1",
      channel: product,
    });
    wsEvents.emit("ws:channel_created", {
      workspaceId: "ws-1",
      channel: product,
    });
    expect(
      useWorkspacesStore.getState().activeWorkspace?.channels.map((channel) =>
        channel.id,
      ),
    ).toEqual([general.id, product.id]);

    const renamedProduct = {
      ...product,
      name: "product-updates",
      title: "Product Updates",
    };
    wsEvents.emit("ws:channel_renamed", {
      workspaceId: "ws-1",
      channel: renamedProduct,
    });
    expect(
      useWorkspacesStore.getState().activeWorkspace?.channels[1],
    ).toEqual(renamedProduct);

    wsEvents.emit("ws:channel_deleted", {
      workspaceId: "ws-1",
      channelId: general.id,
    });
    expect(
      useWorkspacesStore.getState().activeWorkspace?.channels,
    ).toEqual([renamedProduct]);
    expect(useConversationsStore.getState().unreadChannels.has(general.id)).toBe(
      false,
    );
    expect(navigate).toHaveBeenCalledWith({ to: `/channel/${product.id}` });

    wsEvents.emit("ws:channel_renamed", {
      workspaceId: "ws-1",
      channel: { ...general, name: "late-rename", title: "Late Rename" },
    });
    wsEvents.emit("ws:channel_created", {
      workspaceId: "ws-1",
      channel: general,
    });
    wsEvents.emit("ws:channel_renamed", {
      workspaceId: "ws-1",
      channel: {
        ...product,
        id: "ch-never-created",
        name: "never-created",
        title: "Never Created",
      },
    });
    expect(
      useWorkspacesStore.getState().activeWorkspace?.channels,
    ).toEqual([renamedProduct]);

    cleanup();
    window.location.hash = "";
    wsEvents.emit("ws:channel_created", {
      workspaceId: "ws-1",
      channel: { ...product, id: "ch-after-cleanup" },
    });
    expect(
      useWorkspacesStore.getState().activeWorkspace?.channels,
    ).toEqual([renamedProduct]);
  });

  it("a renamed channel is shown by its new name in Activity, Threads and the Inbox", () => {
    const channel: WorkspaceChannel = {
      id: "ch-general",
      workspaceId: "ws-1",
      name: "general",
      title: "general",
      isPrivate: false,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    useWorkspacesStore.setState({
      activeWorkspace: { ...structuredClone(baseWorkspace), channels: [channel] },
    });
    const now = "2026-01-01T00:00:00.000Z";
    const request = (id: string, conversationId: string): BotRequestPublic => ({
      id,
      botId: "bot-1",
      botUserId: "bot-user-1",
      botName: "Koda",
      conversationId,
      conversationType: "group",
      conversationName: conversationId === channel.id ? "general" : "ops",
      conversationTitle: conversationId === channel.id ? "general" : "ops",
      workspaceId: "ws-1",
      threadId: null,
      threadTitle: null,
      invocationId: null,
      kind: "approval",
      title: "Deploy?",
      body: null,
      details: null,
      response: { type: "choice", choices: ["yes", "no"] },
      orderGroup: null,
      audienceUserId: null,
      status: "open",
      answer: null,
      answeredBy: null,
      answeredAt: null,
      deliveredAt: null,
      deliveryApplied: null,
      deliveryNote: null,
      cancelReason: null,
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
    });
    useBotRequestsStore.getState().reset();
    useBotRequestsStore.getState().upsertMany([
      request("req-here", channel.id),
      request("req-elsewhere", "ch-ops"),
    ]);
    const messageQueryClient = new QueryClient();
    const invalidateQueries = vi
      .spyOn(messageQueryClient, "invalidateQueries")
      .mockResolvedValue(undefined);
    const cleanup = registerGlobalWsHandlers(
      () => {},
      () => "/activity",
      messageQueryClient,
    );

    // Only the title changes: the slug stays "general".
    wsEvents.emit("ws:channel_renamed", {
      workspaceId: "ws-1",
      channel: { ...channel, title: "General" },
    });

    const byId = useBotRequestsStore.getState().byId;
    expect(byId["req-here"]).toMatchObject({ conversationName: "general", conversationTitle: "General" });
    expect(byId["req-elsewhere"]).toMatchObject({ conversationName: "ops", conversationTitle: "ops" });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["followed-threads"] });
    expect(useActivityStore.getState().fetchActivity).toHaveBeenCalled();
    cleanup();
    useBotRequestsStore.getState().reset();
  });

  it("feeds Hermes invocation progress lifecycle events into the indicators store", () => {
    useHermesIndicatorsStore.getState().resetForTests();
    const invocation: BotInvocationPublic = {
      id: "inv-1",
      botId: "bot-1",
      botUserId: "u-bot",
      botName: "Hermes",
      botKind: "hermes",
      conversationId: "conv-1",
      threadId: "t-1",
      triggerMessageId: "msg-1",
      responseMessageId: null,
      adapterKind: "hermes",
      status: "claimed",
      externalRunId: null,
      requestJson: null,
      responseJson: null,
      error: null,
      startedAt: "2026-06-11T10:00:00.000Z",
      completedAt: "2026-06-11T10:00:00.000Z",
      createdAt: "2026-06-11T10:00:00.000Z",
      updatedAt: "2026-06-11T10:00:00.000Z",
    };
    const approvalRequest: BotInvocationProgressEventPublic = {
      id: "evt-1",
      invocationId: "inv-1",
      botId: "bot-1",
      conversationId: "conv-1",
      threadId: "t-1",
      sequence: 1,
      type: "tool.started",
      status: null,
      toolCallId: null,
      toolName: null,
      label: null,
      preview: null,
      payload: null,
      occurredAt: "2026-06-11T10:01:00.000Z",
      createdAt: "2026-06-11T10:01:00.000Z",
    };

    const cleanup = registerGlobalWsHandlers(() => {});

    wsEvents.emit("ws:bot_invocation_progress", {
      conversationId: "conv-1",
      invocationId: "inv-1",
      event: approvalRequest,
      invocation,
    });

    expect(useHermesIndicatorsStore.getState().invocationMeta["inv-1"]).toBeDefined();

    const completedInvocation = {
      ...invocation,
      responseJson: { completion: { type: "silent" } },
    };
    wsEvents.emit("ws:bot_invocation_updated", {
      conversationId: "conv-1",
      invocation: completedInvocation,
    });

    wsEvents.emit("ws:bot_invocation_progress", {
      conversationId: "conv-1",
      invocationId: "inv-1",
      event: {
        ...approvalRequest,
        id: "evt-terminal",
        sequence: 2,
        type: "invocation.completed",
        status: "completed",
      },
      invocation,
    });

    const state = useHermesIndicatorsStore.getState();
    expect(state.invocationMeta["inv-1"]).toBeUndefined();
    expect(state.unreadScopes[hermesScopeKey("conv-1", "t-1")]).toBeDefined();

    cleanup();
  });
});
