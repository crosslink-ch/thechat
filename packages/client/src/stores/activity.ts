import { create } from "zustand";
import type {
  ActivityItem,
  ActivitySnapshot,
  ActivityThreadItem,
  ChatMessage,
  UnreadAnchor,
} from "@thechat/shared";
import { api } from "../lib/api";
import { authHeaders, edenErrorMessage } from "../lib/eden";
import { isAuthenticated } from "../lib/auth-identity";
import { onSessionReset, sessionGeneration } from "../lib/session-boundary";
import { useAuthStore } from "./auth";
import { useConversationsStore } from "./conversations";
import { useHermesIndicatorsStore } from "./hermes-indicators";

interface ActivityState extends ActivitySnapshot {
  /** Followed threads with unread replies (always present client-side). */
  threads: ActivityThreadItem[];
  /** Where the user marked a conversation, task or reply thread unread (always present client-side). */
  unreadAnchors: UnreadAnchor[];
  /**
   * The first load of this session finished (or failed). A view takes its
   * New divider from the anchors only after that, before it reads anything.
   */
  loaded: boolean;
  loading: boolean;
  error: string | null;
  fetchActivity: () => Promise<void>;
  markConversationRead: (
    conversationId: string,
    messageIds?: string[],
    threadId?: string | null,
  ) => Promise<void>;
  markAllRead: () => Promise<void>;
  /** Mark every reply of one followed thread read. */
  markThreadRead: (conversationId: string, rootMessageId: string) => Promise<void>;
  handleIncomingMessage: (
    message: ChatMessage,
    conversationVisible: boolean,
  ) => Promise<void>;
  reset: () => void;
}

let activityFetchGeneration = 0;
let activityMutationVersion = 0;
let activityMutationRequestCounter = 0;
let latestActivityMutationRequest = 0;
let activityOperationCounter = 0;
let latestActivityOperation = 0;
/** Read requests under way; marking unread waits until they have landed. */
const readsInFlight = new Set<Promise<unknown>>();

function trackRead<T>(request: Promise<T>): Promise<T> {
  readsInFlight.add(request);
  const forget = () => { readsInFlight.delete(request); };
  request.then(forget, forget);
  return request;
}

/** Resolves once every read request already sent has finished, whatever its outcome. */
export async function settleActivityReads() {
  while (readsInFlight.size > 0) await Promise.allSettled([...readsInFlight]);
}

function normalizeSnapshot(value: unknown): ActivitySnapshot & { threads: ActivityThreadItem[]; unreadAnchors: UnreadAnchor[] } {
  if (!value || typeof value !== "object") {
    throw new Error("Failed to load activity");
  }
  const candidate = value as Partial<ActivitySnapshot>;
  if (
    !Array.isArray(candidate.items) ||
    typeof candidate.totalUnreadMessages !== "number"
  ) {
    throw new Error("Failed to load activity");
  }
  return {
    items: candidate.items as ActivityItem[],
    threads: Array.isArray(candidate.threads)
      ? (candidate.threads as ActivityThreadItem[])
      : [],
    unreadAnchors: Array.isArray(candidate.unreadAnchors) ? candidate.unreadAnchors : [],
    totalUnreadMessages: candidate.totalUnreadMessages,
  };
}

function currentToken() {
  return useAuthStore.getState().token;
}

function activitySession(token: string | null) {
  const generation = sessionGeneration();
  const userId = useAuthStore.getState().user?.id;
  return () => currentToken() === token && sessionGeneration() === generation
    && useAuthStore.getState().user?.id === userId;
}

function syncConversationUnread(snapshot: ActivitySnapshot) {
  useConversationsStore.setState({
    unreadChannels: new Set(
      snapshot.items
        .filter((item) => item.conversationType === "group")
        .map((item) => item.conversationId),
    ),
    unreadDirectConversations: Object.fromEntries(
      snapshot.items
        .filter((item) => item.conversationType === "direct")
        .map((item) => [item.conversationId, item.latestMessage.senderId]),
    ),
  });
}

export const useActivityStore = create<ActivityState>((set, get) => ({
  items: [],
  threads: [],
  unreadAnchors: [],
  totalUnreadMessages: 0,
  loaded: false,
  loading: false,
  error: null,

  fetchActivity: async () => {
    const token = currentToken();
    if (!isAuthenticated(token)) return;
    const isCurrent = activitySession(token);

    const requestGeneration = ++activityFetchGeneration;
    const operation = ++activityOperationCounter;
    latestActivityOperation = operation;
    const mutationVersion = activityMutationVersion;
    set({ loading: true, error: null });
    try {
      const { data, error } = await api.activity.get(authHeaders(token));
      if (
        requestGeneration !== activityFetchGeneration ||
        operation !== latestActivityOperation ||
        !isCurrent()
      ) {
        return;
      }
      if (error) {
        throw new Error(edenErrorMessage(error, "Failed to load activity"));
      }
      if (mutationVersion !== activityMutationVersion) {
        void get().fetchActivity();
        return;
      }
      const snapshot = normalizeSnapshot(data);
      set({ ...snapshot, error: null });
      syncConversationUnread(snapshot);
    } catch (error) {
      if (
        requestGeneration === activityFetchGeneration &&
        operation === latestActivityOperation &&
        isCurrent()
      ) {
        set({
          error:
            error instanceof Error ? error.message : "Failed to load activity",
        });
      }
    } finally {
      if (
        requestGeneration === activityFetchGeneration &&
        isCurrent()
      ) {
        set({ loading: false, loaded: true });
      }
    }
  },

  markConversationRead: async (conversationId, messageIds, threadId) => {
    const token = currentToken();
    if (!isAuthenticated(token)) return;
    // Freeze the selection before awaiting anything; a started view may finish
    // after navigation, but must never acquire later arrivals or another account.
    const ids = messageIds ? [...new Set(messageIds)] : undefined;
    if (ids?.length === 0) return;
    const isCurrent = activitySession(token);
    const completionScopes = messageIds ? [] : Object.values(
      useHermesIndicatorsStore.getState().unreadScopes,
    ).filter((scope) => scope.conversationId === conversationId);
    const mutationRequest = ++activityMutationRequestCounter;
    latestActivityMutationRequest = mutationRequest;
    const operation = ++activityOperationCounter;
    latestActivityOperation = operation;
    activityMutationVersion += 1;
    set({ error: null });

    const endpoint = api.activity.conversations({ conversationId }).read;
    let data: unknown;
    try {
      for (let offset = 0; offset < (ids?.length ?? 1); offset += 200) {
        if (!isCurrent()) return;
        const body = ids
          ? { messageIds: ids.slice(offset, offset + 200), ...(threadId !== undefined ? { threadId } : {}) }
          : { all: true as const };
        const response = await trackRead(endpoint.post(body, authHeaders(token))).finally(() => {
          if (isCurrent()) activityMutationVersion += 1;
        });
        if (response.error) {
          throw new Error(edenErrorMessage(response.error, "Failed to mark activity as read"));
        }
        data = response.data;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to mark activity as read";
      if (
        isCurrent() &&
        mutationRequest === latestActivityMutationRequest &&
        operation === latestActivityOperation
      ) {
        set({ error: message });
      }
      throw new Error(message);
    }
    if (isCurrent()) useHermesIndicatorsStore.getState().clearUnreadScopes(completionScopes);
    if (
      isCurrent() &&
      mutationRequest === latestActivityMutationRequest &&
      operation === latestActivityOperation
    ) {
      const snapshot = normalizeSnapshot(data);
      set({ ...snapshot, error: null });
      syncConversationUnread(snapshot);
    } else if (isCurrent()) {
      await get().fetchActivity();
    }
  },

  markAllRead: async () => {
    const token = currentToken();
    if (!isAuthenticated(token)) return;
    const isCurrent = activitySession(token);
    const completionScopes = Object.values(useHermesIndicatorsStore.getState().unreadScopes);
    const mutationRequest = ++activityMutationRequestCounter;
    latestActivityMutationRequest = mutationRequest;
    const operation = ++activityOperationCounter;
    latestActivityOperation = operation;
    activityMutationVersion += 1;
    set({ error: null });

    const { data, error } = await trackRead(api.activity["read-all"].post(
      {},
      authHeaders(token),
    )).finally(() => {
      if (isCurrent()) activityMutationVersion += 1;
    });
    if (error) {
      const message = edenErrorMessage(error, "Failed to mark all activity as read");
      if (
        isCurrent() &&
        mutationRequest === latestActivityMutationRequest &&
        operation === latestActivityOperation
      ) {
        set({ error: message });
      }
      throw new Error(message);
    }
    if (isCurrent()) useHermesIndicatorsStore.getState().clearUnreadScopes(completionScopes);
    if (
      isCurrent() &&
      mutationRequest === latestActivityMutationRequest &&
      operation === latestActivityOperation
    ) {
      const snapshot = normalizeSnapshot(data);
      set({ ...snapshot, error: null });
      syncConversationUnread(snapshot);
    } else if (isCurrent()) {
      await get().fetchActivity();
    }
  },

  markThreadRead: async (conversationId, rootMessageId) => {
    const token = currentToken();
    if (!isAuthenticated(token)) return;
    const isCurrent = activitySession(token);
    activityMutationVersion += 1;
    const { data, error } = await trackRead(api.activity
      .conversations({ conversationId })
      .read.post({ all: true, rootMessageId }, authHeaders(token)))
      .finally(() => {
        if (isCurrent()) activityMutationVersion += 1;
      });
    if (error) {
      throw new Error(edenErrorMessage(error, "Failed to mark the thread as read"));
    }
    if (!isCurrent()) return;
    const snapshot = normalizeSnapshot(data);
    set({ ...snapshot, error: null });
    syncConversationUnread(snapshot);
  },

  handleIncomingMessage: async (message, _conversationVisible) => {
    const currentUserId = useAuthStore.getState().user?.id;
    if (currentUserId && message.senderId === currentUserId) return;
    // Always reconcile from the server. A selected DM can render only one Hermes
    // thread, so conversation-level route visibility cannot prove this message
    // is actually on screen. The rendered-message hook clears it if it is.
    await get().fetchActivity();
  },

  reset: () => {
    activityFetchGeneration += 1;
    activityMutationVersion += 1;
    latestActivityMutationRequest = ++activityMutationRequestCounter;
    latestActivityOperation = ++activityOperationCounter;
    set({
      items: [],
      threads: [],
      unreadAnchors: [],
      totalUnreadMessages: 0,
      loaded: false,
      loading: false,
      error: null,
    });
    syncConversationUnread({ items: [], totalUnreadMessages: 0 });
  },
}));

onSessionReset(() => useActivityStore.getState().reset());
