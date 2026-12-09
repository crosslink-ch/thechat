import { authHeaders as auth } from "./eden";
import { isAuthenticated } from "./auth-identity";
import { wsEvents } from "./ws-events";
import { useAuthStore } from "../stores/auth";
import {
  updateExistingWorkspaceChannel,
  upsertWorkspaceChannel,
  useWorkspacesStore,
} from "../stores/workspaces";
import { useNotificationsStore } from "../stores/notifications";
import { useActivityStore } from "../stores/activity";
import { applyUnreadAnchor } from "../stores/manual-unread";
import { useConversationsStore } from "../stores/conversations";
import { usePresenceStore } from "../stores/presence";
import {
  hermesScopeKey,
  useHermesIndicatorsStore,
} from "../stores/hermes-indicators";
import { fireNotification } from "./notifications";
import {
  agentProgressNotificationsEnabled,
  mentionNotificationsEnabled,
  threadReplyNotificationsEnabled,
  useNotificationPreferencesStore,
} from "../stores/notification-preferences";
import { messageMentionsUser } from "./remark-mentions";
import { useBotRequestsStore } from "../stores/bot-requests";
import { queryClient } from "./query-client";
import {
  cacheIncomingMessage,
  isThreadOnlyReply,
  patchEditedTimelineMessages,
  removeDeletedTimelineMessages,
} from "../hooks/useChannelChat";
import {
  cacheIncomingThreadReply,
  cacheThreadFollowing,
  messageThreadQueryKey,
  patchEditedThreadMessages,
  removeDeletedThreadMessages,
} from "../hooks/useMessageThread";
import { clearMessageSearchCache } from "../hooks/useMessageSearch";
import { conversationDetailQueryKey } from "../hooks/useConversationDetail";
import { useThreadPanelStore } from "../stores/thread-panel";
import { showToast } from "../components/Toast";
import { deletionMessageIds, isDeletedMessage, rememberDeletedMessages } from "./deleted-messages";
import { forgetMessageEdits, isNewerEdit, rememberMessageEdit, withEditInList, withMessageEdit } from "./message-edits";
import { api } from "./api";
import { composerQuoteStale } from "./message-quote";
import { quoteSourcesChanged } from "../stores/quote-sources";
import { useComposerDraftsStore } from "../stores/composer-drafts";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type {
  FollowedThreadsPage,
  MessageContext,
  MessageThreadPage,
  WorkspaceWithDetails,
} from "@thechat/shared";
import type { WsEvents } from "./ws-events";

type Navigate = (opts: { to: string }) => void;

const DIRECT_NOTIFICATION_BODY_MAX_CHARS = 240;



async function refreshWorkspaceDetails(
  workspaceId: string,
  isLatestRequest: () => boolean = () => true,
  onChannelsListed: (channelIds: string[]) => void = () => {},
) {
  const token = useAuthStore.getState().token;
  if (!isAuthenticated(token)) return;

  const current = useWorkspacesStore.getState().activeWorkspace;
  if (!current || current.id !== workspaceId) return;

  try {
    const { data, error } = await api.workspaces({ id: workspaceId }).get(auth(token));
    if (error || !data) return;

    const latest = data as WorkspaceWithDetails;
    const stillCurrent = useWorkspacesStore.getState().activeWorkspace;
    if (
      !stillCurrent ||
      stillCurrent.id !== workspaceId ||
      !isLatestRequest()
    ) return;

    // Only the latest listing counts: an older response may predate a
    // removal and must not make a channel this user lost visible again.
    onChannelsListed(latest.channels.map((channel) => channel.id));
    useWorkspacesStore.setState({ activeWorkspace: latest });
  } catch {
    // Keep optimistic state if refresh fails.
  }
}

/** Take quotes whose source went away or changed out of every composer. */
function dropStaleComposerQuotes() {
  const reasons = new Set<string>();
  useComposerDraftsStore.getState().dropQuoteDrafts((quote) => {
    const stale = composerQuoteStale(quote);
    if (stale) reasons.add(stale);
    return stale !== null;
  });
  if (reasons.has("deleted")) showToast("The quoted message was deleted, so the quote was removed");
  else if (reasons.has("edited")) showToast("The quoted message was edited, so the quote was removed");
}

function currentWindowRoutePath() {
  const hashPath = window.location.hash.replace(/^#/, "").split("?")[0];
  return hashPath.startsWith("/") ? hashPath : window.location.pathname;
}

export function registerGlobalWsHandlers(
  navigate: Navigate,
  currentPath: () => string = currentWindowRoutePath,
  messageQueryClient: QueryClient = queryClient,
): () => void {
  const deletedChannelIds = new Set<string>();
  let workspaceRefreshGeneration = 0;

  const reconcileWorkspace = (workspaceId: string) => {
    if (useWorkspacesStore.getState().activeWorkspace?.id !== workspaceId) return;
    const generation = ++workspaceRefreshGeneration;
    void refreshWorkspaceDetails(
      workspaceId,
      () => generation === workspaceRefreshGeneration,
      // A channel the server lists exists for this user again (re-added to a
      // private channel while disconnected): stop ignoring its events.
      (channelIds) => {
        for (const id of channelIds) deletedChannelIds.delete(id);
      },
    );
  };

  const onAuthenticated = () => {
    const workspaceId = useWorkspacesStore.getState().activeWorkspace?.id;
    if (workspaceId) reconcileWorkspace(workspaceId);
    // Realtime is not a durable log: deletions (and other changes) made
    // while disconnected show only in fresh server state.
    clearMessageSearchCache();
    void messageQueryClient.invalidateQueries({ queryKey: ["messages"] });
    void messageQueryClient.invalidateQueries({ queryKey: ["message-thread"] });
    void messageQueryClient.invalidateQueries({ queryKey: ["message-context"] });
    void useNotificationsStore.getState().fetchNotifications();
    void useActivityStore.getState().fetchActivity();
    void useNotificationPreferencesStore.getState().ensureLoaded();
    // Reconcile requests answered, cancelled or expired while disconnected.
    void useBotRequestsStore.getState().fetchInbox();
  };

  const onMessageReactionsUpdated = ({
    conversationId,
  }: WsEvents["ws:message_reactions_updated"]) => {
    void messageQueryClient.invalidateQueries({
      queryKey: ["messages", conversationId],
    });
    void messageQueryClient.invalidateQueries({
      queryKey: ["message-thread", conversationId],
    });
  };

  // Marked unread in one of this user's clients (this one included): the
  // views open on it stop reading, and the badges come from a fresh snapshot.
  const onMessagesMarkedUnread = (anchor: WsEvents["ws:messages_marked_unread"]) => {
    applyUnreadAnchor(anchor);
  };
  // Another client read what was marked unread: refresh, never count down here.
  const onManualUnreadsRead = () => {
    void useActivityStore.getState().fetchActivity();
  };

  // One handler for the server's event and this client's own DELETE answer:
  // applying the same deletion twice changes nothing.
  const onMessageDeleted = (deletion: WsEvents["ws:message_deleted"]) => {
    const ids = deletionMessageIds(deletion);
    rememberDeletedMessages(ids);
    forgetMessageEdits(ids);
    // Quote cards of these messages say so; a quote of one waiting in a
    // composer is taken out (the server would refuse it).
    quoteSourcesChanged();
    dropStaleComposerQuotes();
    const { conversationId, parentMessageId } = deletion;

    // A thread whose first message went closes for everyone who has it open.
    const panel = useThreadPanelStore.getState();
    if (
      panel.openConversationId === conversationId &&
      panel.openRootMessageId &&
      ids.has(panel.openRootMessageId)
    ) {
      const root = messageQueryClient.getQueryData<InfiniteData<MessageThreadPage>>(
        messageThreadQueryKey(conversationId, panel.openRootMessageId),
      )?.pages[0]?.root;
      panel.closeThread();
      if (root && root.senderId !== useAuthStore.getState().user?.id) {
        showToast("The thread was deleted");
      }
    }

    removeDeletedTimelineMessages(messageQueryClient, deletion, ids);
    removeDeletedThreadMessages(messageQueryClient, deletion, ids);
    // Answers already on their way can predate the deletion: fetch the
    // surviving state again (a refetch replaces a running one).
    void messageQueryClient.invalidateQueries({ queryKey: ["messages", conversationId] });
    if (parentMessageId) {
      void messageQueryClient.invalidateQueries({
        queryKey: messageThreadQueryKey(conversationId, parentMessageId),
      });
    }

    // Search results, message links and the Threads view.
    clearMessageSearchCache();
    messageQueryClient.setQueriesData<MessageContext>({ queryKey: ["message-context"] }, (context) =>
      context?.messages?.some((message) => ids.has(message.id))
        ? { ...context, messages: context.messages.filter((message) => !ids.has(message.id)) }
        : context,
    );
    for (const id of ids) {
      // An open link to the deleted message itself now says it is gone.
      void messageQueryClient.invalidateQueries({ queryKey: ["message-context", id], exact: true });
    }
    messageQueryClient.setQueriesData<InfiniteData<FollowedThreadsPage>>(
      { queryKey: ["followed-threads"] },
      (window) =>
        window?.pages
          ? {
              ...window,
              pages: window.pages.map((page) => ({
                ...page,
                items: page.items
                  .filter((thread) => !ids.has(thread.root.id))
                  .map((thread) => ({
                    ...thread,
                    latestReplies: thread.latestReplies.filter((reply) => !ids.has(reply.id)),
                  })),
              })),
            }
          : window,
    );
    void messageQueryClient.invalidateQueries({ queryKey: ["followed-threads"] });
    // A deleted bot answer also leaves the run inspector.
    void messageQueryClient.invalidateQueries({ queryKey: ["bot-runtime", conversationId] });

    // Unread counts, Activity and notifications: only the server knows what
    // each person had read.
    void useActivityStore.getState().fetchActivity();
    void useNotificationsStore.getState().fetchNotifications();
  };

  // One handler for the server's event and this client's own PATCH answer.
  // It changes only messages a cache already holds (an edit never inserts
  // one), ignores an edit older than one already shown, and never brings a
  // deleted message back: the server can publish an edit after a deletion.
  // No unread state, Activity count or notification changes.
  const onMessageEdited = (edit: WsEvents["ws:message_edited"]) => {
    if (!rememberMessageEdit(edit)) return;
    // Quote cards follow the new text; a selected quote of the old words
    // waiting in a composer is taken out rather than sent as if current.
    quoteSourcesChanged();
    dropStaleComposerQuotes();
    patchEditedTimelineMessages(messageQueryClient, edit);
    patchEditedThreadMessages(messageQueryClient, edit);
    // Message links and the Threads view.
    messageQueryClient.setQueriesData<MessageContext>({ queryKey: ["message-context"] }, (context) => {
      if (!context?.messages) return context;
      const messages = withEditInList(context.messages, edit);
      return messages === context.messages ? context : { ...context, messages };
    });
    messageQueryClient.setQueriesData<InfiniteData<FollowedThreadsPage>>(
      { queryKey: ["followed-threads"] },
      (window) => {
        if (!window?.pages) return window;
        let changed = false;
        const pages = window.pages.map((page) => {
          let pageChanged = false;
          const items = page.items.map((thread) => {
            const root = withMessageEdit(thread.root, edit);
            const latestReplies = withEditInList(thread.latestReplies, edit);
            if (root === thread.root && latestReplies === thread.latestReplies) return thread;
            pageChanged = true;
            return { ...thread, root, latestReplies };
          });
          if (!pageChanged) return page;
          changed = true;
          return { ...page, items };
        });
        return changed ? { ...window, pages } : window;
      },
    );
    // Activity previews show the current text; counts stay as they are.
    const activity = useActivityStore.getState();
    const previewEdited = <T extends { content: string; editedAt?: string | null }>(preview: T): T =>
      isNewerEdit(preview, edit) ? { ...preview, content: edit.content, editedAt: edit.editedAt } : preview;
    let activityChanged = false;
    const items = activity.items.map((item) => {
      if (item.latestMessage.id !== edit.messageId) return item;
      const latestMessage = previewEdited(item.latestMessage);
      if (latestMessage === item.latestMessage) return item;
      activityChanged = true;
      return { ...item, latestMessage };
    });
    const threads = (activity.threads ?? []).map((thread) => {
      const root = thread.rootMessageId === edit.messageId ? previewEdited(thread.root) : thread.root;
      const latestMessage =
        thread.latestMessage.id === edit.messageId ? previewEdited(thread.latestMessage) : thread.latestMessage;
      if (root === thread.root && latestMessage === thread.latestMessage) return thread;
      activityChanged = true;
      return { ...thread, root, latestMessage };
    });
    if (activityChanged) useActivityStore.setState({ items, threads });
  };

  const onPresenceSnapshot = ({
    userIds,
  }: WsEvents["ws:presence_snapshot"]) => {
    usePresenceStore.getState().replaceOnlineUsers(userIds);
  };

  const onPresenceChanged = ({
    userId,
    online,
  }: WsEvents["ws:presence_changed"]) => {
    usePresenceStore.getState().setUserOnline(userId, online);
  };

  const onNewMessage = ({
    message: msg,
    conversationType,
    clientMessageId,
    rootThread,
  }: WsEvents["ws:new_message"]) => {
    // A late delivery for a channel this user just lost must not bring its
    // cache (or an unread badge) back.
    if (deletedChannelIds.has(msg.conversationId)) return;
    // Nor may a late delivery of a deleted message (or of a reply in a
    // deleted thread) bring it back, mark anything unread or notify.
    if (isDeletedMessage(msg.id) || (msg.parentMessageId && isDeletedMessage(msg.parentMessageId))) return;
    cacheIncomingMessage(messageQueryClient, msg, clientMessageId, rootThread);
    cacheIncomingThreadReply(messageQueryClient, msg, rootThread);
    const currentUserId = useAuthStore.getState().user?.id;
    // An agent's progress update ("⏳ Working") is not something to catch up
    // on: it marks nothing unread and notifies only people who opted in.
    if (msg.interim && msg.senderType === "bot") {
      if (
        msg.senderId !== currentUserId &&
        conversationType === "direct" &&
        !isVisibleHermesConversation(msg.conversationId) &&
        agentProgressNotificationsEnabled()
      ) {
        fireNotification(msg.senderName, notificationBodyPreview(notificationText(msg)), {
          dedupeKey: `message:${msg.id}`,
          coveredByBackgroundPush: true,
        });
      }
      return;
    }
    if (msg.senderId !== currentUserId && !isThreadOnlyReply(msg)) {
      const route = currentPath();
      const conversationVisible =
        route === `/channel/${msg.conversationId}` ||
        route === `/dm/${msg.conversationId}`;
      void useActivityStore
        .getState()
        .handleIncomingMessage(msg, conversationVisible);
    }
    if (isThreadOnlyReply(msg)) {
      // Thread replies leave the channel/DM read; followed threads surface in
      // Activity and Threads. Notify when the reply is in a followed thread
      // that is not open on screen.
      if (msg.senderId !== currentUserId && msg.parentMessageId) {
        const rootId = msg.parentMessageId;
        void useActivityStore.getState().handleIncomingMessage(msg, false).then(() => {
          const followed = (useActivityStore.getState().threads ?? []).some(
            (thread) => thread.rootMessageId === rootId,
          );
          const open = useThreadPanelStore.getState().openRootMessageId === rootId;
          if (followed && !open && threadReplyNotificationsEnabled()) {
            fireNotification(
              `${msg.senderName} replied in a thread`,
              notificationBodyPreview(notificationText(msg)),
              { dedupeKey: `message:${msg.id}`, coveredByBackgroundPush: true },
            );
          }
        });
      }
      return;
    }
    if (
      conversationType === "group" &&
      msg.senderId !== currentUserId &&
      currentPath() !== `/channel/${msg.conversationId}`
    ) {
      useConversationsStore.getState().markChannelUnread(msg.conversationId);
      // A mention of you elsewhere notifies, like a direct message. For a
      // parts-v1 message that means you were picked from the @ menu; a typed
      // "@Name" is plain text.
      const user = useAuthStore.getState().user;
      if (
        user &&
        mentionNotificationsEnabled() &&
        messageMentionsUser(msg, { id: user.id, name: user.name })
      ) {
        fireNotification(
          `${msg.senderName} mentioned you`,
          notificationBodyPreview(notificationText(msg)),
          { dedupeKey: `message:${msg.id}`, coveredByBackgroundPush: true },
        );
      }
    }
    if (conversationType === "direct" && msg.senderId !== currentUserId) {
      useConversationsStore
        .getState()
        .markDirectConversationUnread(msg.conversationId, msg.senderId);
    }
    if (
      conversationType === "direct" &&
      msg.senderId !== currentUserId &&
      !isVisibleHermesConversation(msg.conversationId)
    ) {
      fireNotification(msg.senderName, notificationBodyPreview(notificationText(msg)), {
        dedupeKey: `message:${msg.id}`,
        coveredByBackgroundPush: true,
      });
    }
  };

  const onThreadFollowUpdated = ({
    conversationId,
    rootMessageId,
    following,
  }: WsEvents["ws:thread_follow_updated"]) => {
    cacheThreadFollowing(messageQueryClient, conversationId, rootMessageId, following);
    void useActivityStore.getState().fetchActivity();
  };

  const onMemberJoined = ({
    workspaceId,
    member,
  }: WsEvents["ws:member_joined"]) => {
    const { activeWorkspace } = useWorkspacesStore.getState();
    if (!activeWorkspace || activeWorkspace.id !== workspaceId) return;
    if (activeWorkspace.members.some((m) => m.userId === member.userId)) {
      void refreshWorkspaceDetails(workspaceId);
      return;
    }

    useWorkspacesStore.setState({
      activeWorkspace: {
        ...activeWorkspace,
        members: [...activeWorkspace.members, member],
      },
    });

    void refreshWorkspaceDetails(workspaceId);
  };

  const onMemberRoleChanged = ({
    workspaceId,
    userId,
    newRole,
  }: WsEvents["ws:member_role_changed"]) => {
    const { activeWorkspace, workspaces } = useWorkspacesStore.getState();
    const currentUserId = useAuthStore.getState().user?.id;
    useWorkspacesStore.setState({
      workspaces:
        userId === currentUserId
          ? workspaces.map((workspace) =>
              workspace.id === workspaceId ? { ...workspace, role: newRole } : workspace,
            )
          : workspaces,
      activeWorkspace:
        activeWorkspace?.id === workspaceId
          ? {
              ...activeWorkspace,
              members: activeWorkspace.members.map((member) =>
                member.userId === userId ? { ...member, role: newRole } : member,
              ),
            }
          : activeWorkspace,
    });
  };

  const onMemberUpdated = ({
    workspaceId,
    userId,
    name,
    avatar,
    botAvatar,
  }: WsEvents["ws:member_updated"]) => {
    const updateUser = <T extends { name: string; avatar: string | null }>(user: T) => ({
      ...user,
      name,
      ...(avatar !== undefined ? { avatar } : {}),
    });
    const authUser = useAuthStore.getState().user;
    if (authUser?.id === userId) {
      useAuthStore.setState({ user: updateUser(authUser) });
    }
    const { activeWorkspace } = useWorkspacesStore.getState();
    if (!activeWorkspace || activeWorkspace.id !== workspaceId) return;
    useWorkspacesStore.setState({
      activeWorkspace: {
        ...activeWorkspace,
        members: activeWorkspace.members.map((member) =>
          member.userId === userId
            ? {
                ...member,
                user: updateUser(member.user),
                bot:
                  member.bot && botAvatar
                    ? { ...member.bot, avatar: botAvatar }
                    : member.bot,
              }
            : member,
        ),
      },
    });
  };

  const onMemberRemoved = ({
    workspaceId,
    userId,
  }: WsEvents["ws:member_removed"]) => {
    const { activeWorkspace } = useWorkspacesStore.getState();
    if (!activeWorkspace || activeWorkspace.id !== workspaceId) return;

    const currentUserId = useAuthStore.getState().user?.id;
    if (userId === currentUserId) {
      useWorkspacesStore.setState({ activeWorkspace: null });
      useWorkspacesStore.getState().initialize();
      navigate({ to: "/" });
      return;
    }

    useWorkspacesStore.setState({
      activeWorkspace: {
        ...activeWorkspace,
        members: activeWorkspace.members.filter((m) => m.userId !== userId),
        // Leaving the workspace also takes a person or bot out of its
        // private channels.
        channels: activeWorkspace.channels.map((channel) =>
          channel.members?.some((member) => member.userId === userId)
            ? {
                ...channel,
                members: channel.members.filter(
                  (member) => member.userId !== userId,
                ),
              }
            : channel,
        ),
      },
    });
  };

  const onChannelCreated = ({
    workspaceId,
    channel,
  }: WsEvents["ws:channel_created"]) => {
    if (deletedChannelIds.has(channel.id)) return;
    useWorkspacesStore.setState((state) => {
      if (state.activeWorkspace?.id !== workspaceId) return state;
      return {
        activeWorkspace: {
          ...state.activeWorkspace,
          channels: upsertWorkspaceChannel(
            state.activeWorkspace.channels,
            channel,
          ),
        },
      };
    });
    reconcileWorkspace(workspaceId);
  };

  const onChannelRenamed = ({
    workspaceId,
    channel,
  }: WsEvents["ws:channel_renamed"]) => {
    if (deletedChannelIds.has(channel.id)) return;
    useWorkspacesStore.setState((state) => {
      if (state.activeWorkspace?.id !== workspaceId) return state;
      return {
        activeWorkspace: {
          ...state.activeWorkspace,
          channels: updateExistingWorkspaceChannel(
            state.activeWorkspace.channels,
            channel,
          ),
        },
      };
    });
    reconcileWorkspace(workspaceId);
    // Activity, Threads and the Inbox carry the channel's name too.
    useBotRequestsStore
      .getState()
      .renameConversation(channel.id, channel.name, channel.title ?? null);
    void messageQueryClient.invalidateQueries({ queryKey: ["followed-threads"] });
    void useActivityStore.getState().fetchActivity();
  };

  // The member list shown in channel details comes from this query.
  const refreshChannelDetail = (channelId: string) => {
    void messageQueryClient.invalidateQueries({
      queryKey: conversationDetailQueryKey(channelId),
    });
  };

  // Members, visibility or archive state changed for a channel this user
  // is still in. The sidebar section, header badge and composer all read
  // the channel from the workspace store.
  const onChannelUpdated = ({
    workspaceId,
    channel,
  }: WsEvents["ws:channel_updated"]) => {
    if (deletedChannelIds.has(channel.id)) return;
    useWorkspacesStore.setState((state) => {
      if (state.activeWorkspace?.id !== workspaceId) return state;
      return {
        activeWorkspace: {
          ...state.activeWorkspace,
          channels: updateExistingWorkspaceChannel(
            state.activeWorkspace.channels,
            channel,
          ),
        },
      };
    });
    refreshChannelDetail(channel.id);
    reconcileWorkspace(workspaceId);
  };

  // This user was added to a channel, possibly one they were removed from
  // earlier in this session.
  const onChannelJoined = ({
    workspaceId,
    channel,
  }: WsEvents["ws:channel_joined"]) => {
    deletedChannelIds.delete(channel.id);
    useWorkspacesStore.setState((state) => {
      if (state.activeWorkspace?.id !== workspaceId) return state;
      return {
        activeWorkspace: {
          ...state.activeWorkspace,
          channels: upsertWorkspaceChannel(
            state.activeWorkspace.channels,
            channel,
          ),
        },
      };
    });
    void messageQueryClient.invalidateQueries({
      queryKey: ["messages", channel.id],
    });
    refreshChannelDetail(channel.id);
    reconcileWorkspace(workspaceId);
  };

  // The channel was deleted, or this user left or was removed from it. The
  // server already refuses it: drop everything cached of it, so nothing of
  // a private channel stays readable here.
  const purgeChannelCaches = (channelId: string) => {
    for (const queryKey of [
      ["messages", channelId],
      ["message-thread", channelId],
      conversationDetailQueryKey(channelId),
      ["bot-runtime", channelId],
    ]) {
      // Cancel first so an in-flight fetch cannot write it back.
      void messageQueryClient.cancelQueries({ queryKey });
      messageQueryClient.removeQueries({ queryKey });
    }
    void messageQueryClient.invalidateQueries({ queryKey: ["followed-threads"] });
  };

  const onChannelDeleted = ({
    workspaceId,
    channelId,
  }: WsEvents["ws:channel_deleted"]) => {
    deletedChannelIds.add(channelId);
    purgeChannelCaches(channelId);
    let fallbackChannelId: string | null = null;
    useWorkspacesStore.setState((state) => {
      if (state.activeWorkspace?.id !== workspaceId) return state;
      const deletedIndex = state.activeWorkspace.channels.findIndex(
        (channel) => channel.id === channelId,
      );
      const channels = state.activeWorkspace.channels.filter(
        (channel) => channel.id !== channelId,
      );
      // Land on an active channel when there is one.
      const candidates = channels.some((channel) => !channel.archivedAt)
        ? channels.filter((channel) => !channel.archivedAt)
        : channels;
      fallbackChannelId =
        candidates[Math.min(Math.max(deletedIndex, 0), candidates.length - 1)]?.id ??
        null;
      return {
        activeWorkspace: { ...state.activeWorkspace, channels },
      };
    });
    useConversationsStore.getState().markChannelRead(channelId);
    // Unread state of a channel this user left or was removed from is gone.
    void useActivityStore.getState().fetchActivity();

    if (currentPath() === `/channel/${channelId}`) {
      navigate({
        to: fallbackChannelId ? `/channel/${fallbackChannelId}` : "/",
      });
    }
    reconcileWorkspace(workspaceId);
  };

  const onInviteReceived = ({
    invite,
  }: WsEvents["ws:invite_received"]) => {
    useNotificationsStore.getState().addNotification({
      type: "workspace_invite",
      invite,
    });
    fireNotification(
      "Workspace Invite",
      `${invite.inviterName} invited you to ${invite.workspaceName}`,
      { dedupeKey: `workspace-invite:${invite.id}` },
    );
  };

  const onBotWorkspaceInviteReceived = ({
    invite,
  }: WsEvents["ws:bot_workspace_invite_received"]) => {
    useNotificationsStore.getState().addNotification({
      type: "bot_workspace_invite",
      invite,
    });
    fireNotification(
      "Bot approval requested",
      `${invite.requesterName} wants to add ${invite.botName} to ${invite.workspaceName}`,
      { dedupeKey: `bot-workspace-invite:${invite.id}` },
    );
  };

  const onBotWorkspaceInviteResolved = (
    event: WsEvents["ws:bot_workspace_invite_resolved"],
  ) => {
    useNotificationsStore.getState().handleRealtimeEvent({
      type: "bot_workspace_invite_resolved",
      ...event,
    });
  };

  const onBotInvocationUpdated = ({
    invocation,
  }: WsEvents["ws:bot_invocation_updated"]) => {
    useHermesIndicatorsStore.getState().trackInvocation(invocation);
  };

  const onBotInvocationProgress = ({
    event,
    invocation,
  }: WsEvents["ws:bot_invocation_progress"]) => {
    useHermesIndicatorsStore.getState().trackProgressEvent(event, invocation);
  };

  // Push/email for new requests waits on the notification-controls work; the
  // Inbox badge and inline cards are the signal for now.
  const onBotRequestUpdated = ({
    request,
  }: WsEvents["ws:bot_request_updated"]) => {
    useBotRequestsStore.getState().upsert(request);
  };

  wsEvents.on("ws:authenticated", onAuthenticated);
  wsEvents.on("ws:bot_request_updated", onBotRequestUpdated);
  wsEvents.on("ws:presence_snapshot", onPresenceSnapshot);
  wsEvents.on("ws:presence_changed", onPresenceChanged);
  wsEvents.on("ws:new_message", onNewMessage);
  wsEvents.on("ws:thread_follow_updated", onThreadFollowUpdated);
  wsEvents.on("ws:message_reactions_updated", onMessageReactionsUpdated);
  wsEvents.on("ws:message_deleted", onMessageDeleted);
  wsEvents.on("ws:message_edited", onMessageEdited);
  wsEvents.on("ws:messages_marked_unread", onMessagesMarkedUnread);
  wsEvents.on("ws:manual_unreads_read", onManualUnreadsRead);
  wsEvents.on("ws:member_joined", onMemberJoined);
  wsEvents.on("ws:member_role_changed", onMemberRoleChanged);
  wsEvents.on("ws:member_updated", onMemberUpdated);
  wsEvents.on("ws:member_removed", onMemberRemoved);
  wsEvents.on("ws:channel_created", onChannelCreated);
  wsEvents.on("ws:channel_renamed", onChannelRenamed);
  wsEvents.on("ws:channel_updated", onChannelUpdated);
  wsEvents.on("ws:channel_joined", onChannelJoined);
  wsEvents.on("ws:channel_deleted", onChannelDeleted);
  wsEvents.on("ws:invite_received", onInviteReceived);
  wsEvents.on("ws:bot_workspace_invite_received", onBotWorkspaceInviteReceived);
  wsEvents.on("ws:bot_workspace_invite_resolved", onBotWorkspaceInviteResolved);
  wsEvents.on("ws:bot_invocation_updated", onBotInvocationUpdated);
  wsEvents.on("ws:bot_invocation_progress", onBotInvocationProgress);

  return () => {
    workspaceRefreshGeneration += 1;
    wsEvents.off("ws:authenticated", onAuthenticated);
    wsEvents.off("ws:bot_request_updated", onBotRequestUpdated);
    wsEvents.off("ws:presence_snapshot", onPresenceSnapshot);
    wsEvents.off("ws:presence_changed", onPresenceChanged);
    wsEvents.off("ws:new_message", onNewMessage);
    wsEvents.off("ws:thread_follow_updated", onThreadFollowUpdated);
    wsEvents.off("ws:message_reactions_updated", onMessageReactionsUpdated);
    wsEvents.off("ws:message_deleted", onMessageDeleted);
    wsEvents.off("ws:message_edited", onMessageEdited);
    wsEvents.off("ws:messages_marked_unread", onMessagesMarkedUnread);
    wsEvents.off("ws:manual_unreads_read", onManualUnreadsRead);
    wsEvents.off("ws:member_joined", onMemberJoined);
    wsEvents.off("ws:member_role_changed", onMemberRoleChanged);
    wsEvents.off("ws:member_updated", onMemberUpdated);
    wsEvents.off("ws:member_removed", onMemberRemoved);
    wsEvents.off("ws:channel_created", onChannelCreated);
    wsEvents.off("ws:channel_renamed", onChannelRenamed);
    wsEvents.off("ws:channel_updated", onChannelUpdated);
    wsEvents.off("ws:channel_joined", onChannelJoined);
    wsEvents.off("ws:channel_deleted", onChannelDeleted);
    wsEvents.off("ws:invite_received", onInviteReceived);
    wsEvents.off("ws:bot_workspace_invite_received", onBotWorkspaceInviteReceived);
    wsEvents.off("ws:bot_workspace_invite_resolved", onBotWorkspaceInviteResolved);
    wsEvents.off("ws:bot_invocation_updated", onBotInvocationUpdated);
    wsEvents.off("ws:bot_invocation_progress", onBotInvocationProgress);
  };
}

function isVisibleHermesConversation(conversationId: string) {
  const visibleScope = useHermesIndicatorsStore.getState().visibleScope;
  return (
    visibleScope === hermesScopeKey(conversationId, null) ||
    visibleScope?.startsWith(`${conversationId}:thread:`) === true
  );
}

/** A forward without a comment has no text of its own. */
function notificationText(message: { content: string; forwarded?: unknown }) {
  return message.content.trim() || (message.forwarded ? "Forwarded a message" : message.content);
}

function notificationBodyPreview(content: string) {
  const normalized = content.trim().replace(/\s+/g, " ");
  if (normalized.length <= DIRECT_NOTIFICATION_BODY_MAX_CHARS) return normalized;
  return `${normalized.slice(0, DIRECT_NOTIFICATION_BODY_MAX_CHARS - 1).trimEnd()}…`;
}
