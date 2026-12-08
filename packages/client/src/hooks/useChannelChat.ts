import { isAuthenticated } from "../lib/auth-identity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  hashKey,
  useInfiniteQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
  type InfiniteData,
} from "@tanstack/react-query";
import type {
  AuthUser,
  ChatMessage,
  MessageDeletion,
  MessageEdit,
  MessageReactionSummary,
  MessageThreadSummary,
} from "@thechat/shared";
import { api } from "../lib/api";
import { isDeletedMessage, withoutDeletedMessages } from "../lib/deleted-messages";
import { withEditInList, withLatestEdit, withLatestEdits, withMessageEdit } from "../lib/message-edits";
import { sessionGeneration } from "../lib/session-boundary";
import { useAuthStore } from "../stores/auth";
import { recordRecentReaction } from "../stores/recent-reactions";
import { authHeaders, edenErrorMessage, edenErrorStatus } from "../lib/eden";
import { wsEvents, type WsEvents } from "../lib/ws-events";
import {
  messageInputSignature,
  messageRequestBody,
  messageText,
  optimisticParts,
  type MessageInput,
} from "../lib/composer-parts";
import {
  recordSanitizedException,
  SpanKind,
  SpanStatusCode,
  traceHeaders,
  withDesktopSpan,
} from "../lib/telemetry";

const MESSAGE_CACHE_TTL_MS = 60_000;
export const MESSAGE_PAGE_SIZE = 20;
export const MESSAGE_WINDOW_SIZE = 120;
export const MESSAGE_WINDOW_TRIM_THRESHOLD = 160;

// Realtime can populate the query cache before the hook's local optimistic
// state has reconciled. Keep the correlation on the server message object so
// that transient overlap renders only the acknowledged server copy.
const clientMessageIdsByServerMessage = new WeakMap<ChatMessage, string>();

interface UseChannelChatOptions {
  conversationId: string | null;
  threadId?: string | null;
  unthreadedOnly?: boolean;
  /** Capture the opening backlog only for Hermes task/General views. */
  taskRead?: boolean;
  enabled?: boolean;
  token: string | null;
  wsSendMessage: (
    conversationId: string,
    content: MessageInput,
    threadId?: string | null,
    clientMessageId?: string,
    attachmentIds?: string[],
  ) => void;
  selfUser?: AuthUser | null;
}

export const messagesQueryKey = (
  conversationId: string,
  threadId?: string | null,
  unthreadedOnly = false,
) =>
  [
    "messages",
    conversationId,
    unthreadedOnly ? "general" : (threadId ?? "all"),
  ] as const;

export interface TaskReadSnapshot {
  conversationId: string;
  threadId: string | null;
  messageIds: string[];
  token: string | null;
  userId: string | undefined;
  generation: number;
}

interface MessagePage {
  messages: ChatMessage[];
  hasOlder: boolean;
  taskReadSnapshot?: TaskReadSnapshot;
}

type MessageWindow = InfiniteData<MessagePage, string | null>;

/** A reply that lives only in its reply thread, not in the main timeline. */
export function isThreadOnlyReply(message: Pick<ChatMessage, "parentMessageId" | "alsoSentToConversation">) {
  return Boolean(message.parentMessageId) && !message.alsoSentToConversation;
}

/** Show a root message's new reply count, participants and last reply time. */
export function cacheRootThreadSummary(
  queryClient: QueryClient,
  conversationId: string,
  rootMessageId: string,
  summary: MessageThreadSummary,
) {
  queryClient.setQueriesData<MessageWindow>(
    { queryKey: ["messages", conversationId] },
    (previous) => {
      if (!previous) return previous;
      let changed = false;
      const pages = previous.pages.map((page) => ({
        ...page,
        messages: page.messages.map((message) => {
          if (message.id !== rootMessageId) return message;
          changed = true;
          return { ...message, thread: summary };
        }),
      }));
      return changed ? { ...previous, pages } : previous;
    },
  );
}

export function cacheIncomingMessage(
  queryClient: QueryClient,
  message: ChatMessage,
  clientMessageId?: string,
  rootThread?: MessageThreadSummary,
) {
  // A late echo of a deleted message, or of a reply in a deleted thread
  // (its root summary is out of date too).
  if (isDeletedMessage(message.id)) return;
  if (message.parentMessageId && isDeletedMessage(message.parentMessageId)) return;
  if (message.parentMessageId && rootThread) {
    cacheRootThreadSummary(queryClient, message.conversationId, message.parentMessageId, rootThread);
  }
  // A thread reply updates its root's summary; the timeline shows it only
  // when it was also sent to the conversation.
  if (isThreadOnlyReply(message)) return;
  // An echo that left the server before an edit shows the edited text.
  message = withLatestEdit(message);
  associateClientMessageId(message, clientMessageId);
  const cachedWindows = queryClient.getQueriesData<MessageWindow>({
    queryKey: ["messages", message.conversationId],
  });

  // Do not seed an unfetched conversation with one live event: that would make
  // a partial history look complete until the cache becomes stale. Reconcile
  // only windows that were fetched before the conversation went into the
  // background.
  for (const [key, window] of cachedWindows) {
    if (!window || !messageBelongsToQueryKey(message, key)) continue;
    queryClient.setQueryData<MessageWindow>(key, (previous) =>
      appendMessageToWindow(previous, message),
    );
  }
}

/**
 * Take deleted messages out of every cached timeline of their conversation
 * (all, General, each task) and give a surviving thread root its new reply
 * summary, or none when its last reply went.
 */
export function removeDeletedTimelineMessages(
  queryClient: QueryClient,
  deletion: MessageDeletion,
  ids: ReadonlySet<string>,
) {
  queryClient.setQueriesData<MessageWindow>(
    { queryKey: ["messages", deletion.conversationId] },
    (previous) => {
      if (!previous?.pages) return previous;
      let changed = false;
      const pages = previous.pages.map((page) => {
        let pageChanged = false;
        const messages = page.messages.flatMap((message) => {
          if (ids.has(message.id)) {
            pageChanged = true;
            return [];
          }
          if (deletion.parentMessageId && message.id === deletion.parentMessageId) {
            pageChanged = true;
            return [withThreadSummary(message, deletion.rootThread)];
          }
          return [message];
        });
        if (!pageChanged) return page;
        changed = true;
        return { ...page, messages };
      });
      return changed ? { ...previous, pages } : previous;
    },
  );
}

/**
 * Give an edited message its new body in every cached timeline of its
 * conversation (all, General, each task). Only rows a cache already holds
 * change: an edit never inserts one.
 */
export function patchEditedTimelineMessages(queryClient: QueryClient, edit: MessageEdit) {
  queryClient.setQueriesData<MessageWindow>(
    { queryKey: ["messages", edit.conversationId] },
    (previous) => {
      if (!previous?.pages) return previous;
      let changed = false;
      const pages = previous.pages.map((page) => {
        const messages = withEditInList(page.messages, edit);
        if (messages === page.messages) return page;
        changed = true;
        return { ...page, messages };
      });
      return changed ? { ...previous, pages } : previous;
    },
  );
}

export function withThreadSummary(message: ChatMessage, summary: MessageThreadSummary | null) {
  if (summary) return { ...message, thread: summary };
  const next = { ...message };
  delete next.thread;
  return next;
}

export function cacheMessageReactions(
  queryClient: QueryClient,
  conversationId: string,
  messageId: string,
  reactions: MessageReactionSummary[],
) {
  queryClient.setQueriesData<MessageWindow>(
    { queryKey: ["messages", conversationId] },
    (previous) => {
      if (!previous) return previous;
      return mapMessageReactions(previous, messageId, () => reactions);
    },
  );
}

interface ReactionRollbackSnapshot {
  key: QueryKey;
  previousReaction: MessageReactionSummary | undefined;
  previousIndex: number;
  optimisticReaction: MessageReactionSummary | undefined;
}

export function optimisticallySetMessageReaction(
  queryClient: QueryClient,
  conversationId: string,
  messageId: string,
  emoji: string,
  active: boolean,
  currentUserName?: string,
) {
  const snapshots: ReactionRollbackSnapshot[] = [];
  const cachedWindows = queryClient.getQueriesData<MessageWindow>({
    queryKey: ["messages", conversationId],
  });

  for (const [key, window] of cachedWindows) {
    if (!window) continue;
    let snapshot: ReactionRollbackSnapshot | null = null;
    const optimisticWindow = mapMessageReactions(
      window,
      messageId,
      (previous) => {
        const optimistic = applyOptimisticReaction(
          previous,
          emoji,
          active,
          currentUserName,
        );
        if (optimistic === previous) return previous;
        snapshot = {
          key,
          previousReaction: previous.find(
            (reaction) => reaction.emoji === emoji,
          ),
          previousIndex: previous.findIndex(
            (reaction) => reaction.emoji === emoji,
          ),
          optimisticReaction: optimistic.find(
            (reaction) => reaction.emoji === emoji,
          ),
        };
        return optimistic;
      },
    );
    if (!snapshot) continue;
    snapshots.push(snapshot);
    queryClient.setQueryData<MessageWindow>(key, optimisticWindow);
  }

  return () => {
    for (const snapshot of snapshots) {
      queryClient.setQueryData<MessageWindow>(snapshot.key, (current) => {
        if (!current) return current;
        return mapMessageReactions(current, messageId, (reactions) => {
          const currentReaction = reactions.find(
            (reaction) => reaction.emoji === emoji,
          );
          if (
            !sameReactionSummary(
              currentReaction,
              snapshot.optimisticReaction,
            )
          ) {
            return reactions;
          }

          const restored = reactions.filter(
            (reaction) => reaction.emoji !== emoji,
          );
          if (!snapshot.previousReaction) return restored;
          const index = Math.min(
            Math.max(snapshot.previousIndex, 0),
            restored.length,
          );
          restored.splice(index, 0, snapshot.previousReaction);
          return restored;
        });
      });
    }
  };
}

export function reconcileMessageReactions(
  queryClient: QueryClient,
  conversationId: string,
  messageId: string,
  reactions: MessageReactionSummary[],
) {
  cacheMessageReactions(queryClient, conversationId, messageId, reactions);
  void queryClient.invalidateQueries({
    queryKey: ["messages", conversationId],
  });
}

function mapMessageReactions(
  window: MessageWindow,
  messageId: string,
  update: (
    reactions: MessageReactionSummary[],
  ) => MessageReactionSummary[],
): MessageWindow {
  let changed = false;
  const pages = window.pages.map((page) => ({
    ...page,
    messages: page.messages.map((message) => {
      if (message.id !== messageId) return message;
      const previous = message.reactions ?? [];
      const reactions = update(previous);
      if (reactions === previous) return message;
      changed = true;
      return { ...message, reactions };
    }),
  }));
  return changed ? { ...window, pages } : window;
}

function applyOptimisticReaction(
  reactions: MessageReactionSummary[],
  emoji: string,
  active: boolean,
  currentUserName?: string,
) {
  const index = reactions.findIndex((reaction) => reaction.emoji === emoji);
  const current = reactions[index];

  if (active) {
    if (current?.reactedByMe) return reactions;
    const optimistic: MessageReactionSummary = current
      ? {
          ...current,
          count: current.count + 1,
          reactedByMe: true,
          userNames: currentUserName
            ? [...current.userNames, currentUserName]
            : current.userNames,
        }
      : {
          emoji,
          count: 1,
          reactedByMe: true,
          userNames: currentUserName ? [currentUserName] : [],
        };
    if (!current) return [...reactions, optimistic];
    return reactions.map((reaction, reactionIndex) =>
      reactionIndex === index ? optimistic : reaction,
    );
  }

  if (!current?.reactedByMe) return reactions;
  if (current.count <= 1) {
    return reactions.filter((_, reactionIndex) => reactionIndex !== index);
  }
  const optimistic: MessageReactionSummary = {
    ...current,
    count: current.count - 1,
    reactedByMe: false,
    userNames: currentUserName
      ? removeFirstName(current.userNames, currentUserName)
      : current.userNames,
  };
  return reactions.map((reaction, reactionIndex) =>
    reactionIndex === index ? optimistic : reaction,
  );
}

function removeFirstName(names: string[], name: string) {
  const index = names.indexOf(name);
  if (index === -1) return names;
  return names.filter((_, nameIndex) => nameIndex !== index);
}

function sameReactionSummary(
  left: MessageReactionSummary | undefined,
  right: MessageReactionSummary | undefined,
) {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.emoji === right.emoji &&
      left.count === right.count &&
      left.reactedByMe === right.reactedByMe &&
      left.userNames.length === right.userNames.length &&
      left.userNames.every((name, index) => name === right.userNames[index]))
  );
}

function messageBelongsToQueryKey(message: ChatMessage, key: QueryKey) {
  const scope = key[2];
  if (scope === "all") return true;
  if (scope === "general") return message.threadId === null;
  return scope === message.threadId;
}

interface LocalSentMessage {
  clientMessageId: string;
  message: ChatMessage;
  confirmed: boolean;
}

interface SendCommand {
  clientMessageId: string;
  signature: string;
}

async function fetchMessages(
  conversationId: string,
  token: string | null,
  threadId?: string | null,
  unthreadedOnly = false,
  before?: string | null,
): Promise<ChatMessage[]> {
  const query: Record<string, string | number> = { limit: MESSAGE_PAGE_SIZE };
  if (before) {
    query.before = before;
  }
  if (threadId) {
    query.threadId = threadId;
  } else if (unthreadedOnly) {
    query.unthreaded = "true";
  }

  const { data, error } = await api.messages({ conversationId }).get({
    query,
    ...authHeaders(token),
  });

  if (error) {
    throw new Error(edenErrorMessage(error, "Failed to load messages"));
  }

  return Array.isArray(data) ? withLatestEdits(withoutDeletedMessages(data as ChatMessage[])) : [];
}

async function fetchMessagePage(
  conversationId: string,
  token: string | null,
  threadId: string | null,
  unthreadedOnly: boolean,
  before: string | null,
  taskRead: boolean,
): Promise<MessagePage> {
  if (taskRead && !before) {
    const owner = { token, userId: useAuthStore.getState().user?.id, generation: sessionGeneration() };
    const { data, error } = await api.messages({ conversationId })["task-page"].get({
      query: { limit: MESSAGE_PAGE_SIZE, ...(threadId ? { threadId } : { unthreaded: "true" }) },
      ...authHeaders(token),
    });
    if (error || !data || !("messages" in data)) {
      throw new Error(edenErrorMessage(error, "Failed to load messages"));
    }
    return {
      messages: withLatestEdits(withoutDeletedMessages(data.messages)),
      hasOlder: data.messages.length === MESSAGE_PAGE_SIZE,
      taskReadSnapshot: { ...owner, conversationId, threadId, messageIds: data.unreadMessageIds },
    };
  }
  const messages = await fetchMessages(
    conversationId,
    token,
    threadId,
    unthreadedOnly,
    before,
  );
  return {
    messages,
    hasOlder: messages.length === MESSAGE_PAGE_SIZE,
  };
}

export function useChannelChat({
  conversationId,
  threadId = null,
  unthreadedOnly = false,
  taskRead = false,
  enabled = true,
  token,
  wsSendMessage,
  selfUser = null,
}: UseChannelChatOptions) {
  const queryClient = useQueryClient();
  const [localSentMessages, setLocalSentMessages] = useState<
    LocalSentMessage[]
  >([]);
  const [sendError, setSendError] = useState<string | null>(null);
  const failedSendRef = useRef<SendCommand | null>(null);
  const pendingSendsRef = useRef(new Map<string, SendCommand>());
  const query = useInfiniteQuery<
    MessagePage,
    Error,
    MessageWindow,
    readonly unknown[],
    string | null
  >({
    queryKey: conversationId
      ? messagesQueryKey(conversationId, threadId, unthreadedOnly)
      : ["messages", "disabled"],
    queryFn: ({ pageParam }) =>
      fetchMessagePage(
        conversationId!,
        token!,
        threadId,
        unthreadedOnly,
        pageParam,
        taskRead,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.hasOlder ? oldestMessageCursor(lastPage.messages) : undefined,
    enabled: enabled && !!conversationId && isAuthenticated(token),
    // Reopening a task must capture its current backlog, not reuse the prior
    // opening's snapshot while realtime keeps the message cache fresh.
    staleTime: taskRead ? 0 : MESSAGE_CACHE_TTL_MS,
  });

  // Older pages accumulate while the user scrolls up. Rendering them all
  // again when the user returns to a scope makes switching feel slow, so
  // unload a scope's history back to the initial page on switch-away.
  const activeKeyRef = useRef<QueryKey | null>(null);
  useEffect(() => {
    const key = conversationId
      ? messagesQueryKey(conversationId, threadId, unthreadedOnly)
      : null;
    const previousKey = activeKeyRef.current;
    if (previousKey && (!key || hashKey(previousKey) !== hashKey(key))) {
      trimCachedWindowToInitialPage(queryClient, previousKey);
    }
    activeKeyRef.current = key;
  }, [conversationId, queryClient, threadId, unthreadedOnly]);

  useEffect(() => {
    return () => {
      if (activeKeyRef.current) {
        trimCachedWindowToInitialPage(queryClient, activeKeyRef.current);
      }
    };
  }, [queryClient]);

  const addMessage = useCallback(
    (msg: ChatMessage, clientMessageId?: string) => {
      if (msg.conversationId !== conversationId) return;
      if (isThreadOnlyReply(msg)) return;
      if (isDeletedMessage(msg.id)) {
        // The send's answer came after the message was deleted: drop the
        // pending copy instead of bringing the message back.
        if (clientMessageId) pendingSendsRef.current.delete(clientMessageId);
        setLocalSentMessages((previous) =>
          previous.filter(
            (local) =>
              local.message.id !== msg.id &&
              (!clientMessageId || local.clientMessageId !== clientMessageId),
          ),
        );
        return;
      }
      // The send's answer can come after the author already edited it.
      msg = withLatestEdit(msg);
      associateClientMessageId(msg, clientMessageId);
      if (clientMessageId) {
        pendingSendsRef.current.delete(clientMessageId);
      }
      setLocalSentMessages((previous) =>
        clientMessageId
          ? confirmLocalSentMessage(previous, clientMessageId, msg)
          : confirmMatchingLiveEcho(previous, msg),
      );

      const updateCache = (
        cacheThreadId: string | null,
        cacheUnthreadedOnly: boolean,
        createIfMissing: boolean,
      ) => {
        const key = messagesQueryKey(
          conversationId,
          cacheThreadId,
          cacheUnthreadedOnly,
        );
        if (!createIfMissing && queryClient.getQueryData(key) === undefined)
          return;
        queryClient.setQueryData<MessageWindow>(key, (prev) =>
          appendMessageToWindow(prev, msg),
        );
      };

      if (msg.threadId) {
        updateCache(
          msg.threadId,
          false,
          !unthreadedOnly && msg.threadId === threadId,
        );
        updateCache(null, false, !unthreadedOnly && threadId === null);
      } else {
        updateCache(null, true, unthreadedOnly && threadId === null);
        updateCache(null, false, !unthreadedOnly && threadId === null);
      }
    },
    [conversationId, queryClient, threadId, unthreadedOnly],
  );

  const addOptimisticSentMessage = useCallback(
    (
      content: MessageInput,
      targetThreadId: string | null = threadId ?? null,
      clientMessageId: string = newClientMessageId(),
    ) => {
      if (!conversationId) return null;
      const localMessage = createLocalSentMessage(
        conversationId,
        targetThreadId,
        content,
        selfUser,
        clientMessageId,
      );
      if (!localMessage) return null;
      setSendError(null);
      setLocalSentMessages((previous) =>
        appendLocalSentMessage(previous, localMessage),
      );
      return localMessage.clientMessageId;
    },
    [conversationId, selfUser, threadId],
  );

  const sendMessageToThread = useCallback(
    (
      content: MessageInput,
      targetThreadId: string | null,
      attachmentIds: string[] = [],
    ) => {
      if (!conversationId) return null;
      // A retry reuses the failed send's ID only for the same command: same
      // text and the same mentioned user IDs.
      const signature = JSON.stringify([
        conversationId,
        targetThreadId,
        messageInputSignature(content),
        attachmentIds,
      ]);
      const failedCommand = failedSendRef.current;
      if (failedCommand && failedCommand.signature !== signature) {
        failedSendRef.current = null;
      }
      const preferredClientMessageId =
        failedCommand?.signature === signature
          ? failedCommand.clientMessageId
          : newClientMessageId();
      const clientMessageId =
        addOptimisticSentMessage(
          content,
          targetThreadId,
          preferredClientMessageId,
        ) ?? preferredClientMessageId;
      const command = { clientMessageId, signature };
      pendingSendsRef.current.set(clientMessageId, command);
      const markFailed = (message: string) => {
        pendingSendsRef.current.delete(clientMessageId);
        failedSendRef.current = command;
        setLocalSentMessages((previous) =>
          previous.filter((local) => local.clientMessageId !== clientMessageId),
        );
        setSendError(message);
        return false;
      };
      const markSucceeded = () => {
        pendingSendsRef.current.delete(clientMessageId);
        if (failedSendRef.current?.clientMessageId === clientMessageId) {
          failedSendRef.current = null;
        }
      };
      setSendError(null);
      const endpoint = api.messages({ conversationId }) as unknown as {
        post?: (
          body: {
            clientMessageId: string;
            threadId: string | null;
            attachmentIds: string[];
          } & ReturnType<typeof messageRequestBody>,
          options: ReturnType<typeof authHeaders>,
        ) => Promise<{ data?: ChatMessage | null; error?: unknown }>;
      };

      // Compatibility fallback for older API clients and the existing WS
      // protocol. Current Eden clients always expose the canonical REST post.
      if (typeof endpoint.post !== "function" || !isAuthenticated(token)) {
        if (attachmentIds.length > 0) {
          wsSendMessage(
            conversationId,
            content,
            targetThreadId,
            clientMessageId,
            attachmentIds,
          );
        } else {
          wsSendMessage(
            conversationId,
            content,
            targetThreadId,
            clientMessageId,
          );
        }
        return clientMessageId;
      }
      return withDesktopSpan(
        "message.send.request",
        {
          "http.request.method": "POST",
          "http.route": "/messages/:conversationId",
          "thechat.message.attachment_count": attachmentIds.length,
        },
        async (span, requestContext) => {
          let response: Awaited<ReturnType<NonNullable<typeof endpoint.post>>>;
          try {
            response = await endpoint.post!(
              {
                clientMessageId,
                ...messageRequestBody(content),
                threadId: targetThreadId,
                attachmentIds,
              },
              authHeaders(token, traceHeaders(requestContext)),
            );
          } catch (error) {
            span.setAttribute("thechat.message.outcome", "failed");
            span.setStatus({ code: SpanStatusCode.ERROR });
            throw error;
          }
          const { data, error } = response;
          if (error || !data) {
            span.setAttribute("thechat.message.outcome", "failed");
            recordSanitizedException(span, error);
            const status = edenErrorStatus(error);
            if (status) {
              span.setAttribute("http.response.status_code", status);
            }
            span.setStatus({ code: SpanStatusCode.ERROR });
            return markFailed(
              edenErrorMessage(error, "Failed to send message"),
            );
          }
          span.setAttribute("http.response.status_code", 200);
          span.setAttribute("thechat.message.outcome", "sent");
          markSucceeded();
          addMessage(data, clientMessageId);
          return true;
        },
        { kind: SpanKind.CLIENT },
      ).catch((error) =>
        markFailed(
          error instanceof Error ? error.message : "Failed to send message",
        ),
      );
    },
    [
      addMessage,
      addOptimisticSentMessage,
      conversationId,
      token,
      wsSendMessage,
    ],
  );

  const sendMessage = useCallback(
    (content: MessageInput, attachmentIds: string[] = []) =>
      sendMessageToThread(content, threadId ?? null, attachmentIds),
    [sendMessageToThread, threadId],
  );

  const setReaction = useCallback(
    async (messageId: string, emoji: string, active: boolean) => {
      if (!conversationId || !isAuthenticated(token)) {
        throw new Error("Authentication required");
      }

      const cancelPendingQueries = queryClient.cancelQueries({
        queryKey: ["messages", conversationId],
      });
      const rollback = optimisticallySetMessageReaction(
        queryClient,
        conversationId,
        messageId,
        emoji,
        active,
        selfUser?.name,
      );

      try {
        await cancelPendingQueries;
        const { data, error } = await api
          .messages({ conversationId })({ messageId })
          .reactions.post({ emoji, active }, authHeaders(token));
        if (error || !data || !("reactions" in data)) {
          throw new Error(
            edenErrorMessage(error, "Failed to update reaction"),
          );
        }
        reconcileMessageReactions(
          queryClient,
          data.conversationId,
          data.messageId,
          data.reactions,
        );
        if (active) recordRecentReaction(emoji);
      } catch (caught) {
        rollback();
        void queryClient.invalidateQueries({
          queryKey: ["messages", conversationId],
        });
        throw caught;
      }
    },
    [conversationId, queryClient, selfUser?.name, token],
  );

  const refetchMessages = useCallback(() => {
    if (!enabled || !conversationId || !isAuthenticated(token)) return;
    void query.refetch();
  }, [conversationId, enabled, query.refetch, token]);

  const loadOlderMessages = useCallback(async () => {
    if (
      !enabled ||
      !conversationId ||
      !isAuthenticated(token) ||
      !query.hasNextPage ||
      query.isFetchingNextPage
    ) {
      return false;
    }
    const result = await query.fetchNextPage();
    const pages = result.data?.pages ?? [];
    const loadedPage = pages[pages.length - 1];
    return (loadedPage?.messages.length ?? 0) > 0;
  }, [
    conversationId,
    enabled,
    query.fetchNextPage,
    query.hasNextPage,
    query.isFetchingNextPage,
    token,
  ]);

  useEffect(() => {
    failedSendRef.current = null;
    pendingSendsRef.current.clear();
  }, [conversationId]);

  useEffect(() => {
    const onMessageError = ({
      conversationId: failedConversationId,
      clientMessageId,
      message,
    }: WsEvents["ws:message_error"]) => {
      if (failedConversationId !== conversationId) return;
      const command = pendingSendsRef.current.get(clientMessageId);
      if (command) {
        failedSendRef.current = command;
      }
      pendingSendsRef.current.delete(clientMessageId);
      setLocalSentMessages((previous) =>
        previous.filter((local) => local.clientMessageId !== clientMessageId),
      );
      setSendError(message);
    };

    // A sent message kept here until history catches up can be edited
    // (from another device too) or deleted.
    const onMessageEdited = (edit: WsEvents["ws:message_edited"]) => {
      if (edit.conversationId !== conversationId) return;
      setLocalSentMessages((previous) => {
        let changed = false;
        const next = previous.map((local) => {
          const message = withMessageEdit(local.message, edit);
          if (message === local.message) return local;
          changed = true;
          return { ...local, message };
        });
        return changed ? next : previous;
      });
    };
    // A sent message kept here until history catches up can be deleted.
    const onMessageDeleted = (deletion: WsEvents["ws:message_deleted"]) => {
      if (deletion.conversationId !== conversationId) return;
      setLocalSentMessages((previous) => {
        const kept = previous.filter((local) => !isDeletedMessage(local.message.id));
        return kept.length === previous.length ? previous : kept;
      });
    };

    wsEvents.on("ws:message_error", onMessageError);
    wsEvents.on("ws:message_deleted", onMessageDeleted);
    wsEvents.on("ws:message_edited", onMessageEdited);
    return () => {
      wsEvents.off("ws:message_error", onMessageError);
      wsEvents.off("ws:message_deleted", onMessageDeleted);
      wsEvents.off("ws:message_edited", onMessageEdited);
    };
  }, [conversationId]);

  // A live echo can arrive while an older history request is still running.
  // Keep its server payload locally until that request settles, then restore it
  // to the active cache before dropping the local overlay.
  useEffect(() => {
    if (!conversationId || query.isFetching) return;
    const key = messagesQueryKey(conversationId, threadId, unthreadedOnly);
    if (queryClient.isFetching({ queryKey: key, exact: true }) > 0) return;

    const confirmedInScope = localSentMessages.filter(
      (local) =>
        local.confirmed &&
        !isDeletedMessage(local.message.id) &&
        local.message.conversationId === conversationId &&
        messageBelongsToScope(local.message, threadId, unthreadedOnly),
    );
    if (confirmedInScope.length === 0) return;

    queryClient.setQueryData<MessageWindow>(key, (previous) =>
      confirmedInScope.reduce(
        (window, local) => appendMessageToWindow(window, local.message),
        previous,
      ),
    );
    const restoredIds = new Set(
      confirmedInScope.map((local) => local.clientMessageId),
    );
    setLocalSentMessages((previous) =>
      previous.filter((local) => !restoredIds.has(local.clientMessageId)),
    );
  }, [
    conversationId,
    localSentMessages,
    query.isFetching,
    queryClient,
    threadId,
    unthreadedOnly,
  ]);

  useEffect(() => {
    setLocalSentMessages([]);
    setSendError(null);
  }, [conversationId]);

  const messages = useMemo(
    () =>
      appendVisibleLocalMessages(
        flattenMessageWindow(query.data),
        localSentMessages,
        conversationId,
        threadId,
        unthreadedOnly,
      ),
    [conversationId, localSentMessages, query.data, threadId, unthreadedOnly],
  );

  return {
    messages,
    loading: enabled ? query.isLoading : false,
    taskReadSnapshot: taskRead && enabled && query.isSuccess && !query.isFetching
      ? query.data.pages[0]?.taskReadSnapshot ?? null
      : null,
    loadingOlder: enabled ? query.isFetchingNextPage : false,
    hasOlderMessages: enabled ? query.hasNextPage : false,
    addMessage,
    addOptimisticSentMessage,
    sendMessage,
    sendMessageToThread,
    setReaction,
    sendError,
    refetchMessages,
    loadOlderMessages,
  };
}

function createLocalSentMessage(
  conversationId: string,
  threadId: string | null,
  content: MessageInput,
  selfUser: AuthUser | null,
  clientMessageId: string = newClientMessageId(),
): LocalSentMessage | null {
  if (!selfUser) return null;
  return {
    clientMessageId,
    confirmed: false,
    message: {
      id: `optimistic:${clientMessageId}`,
      conversationId,
      threadId,
      senderId: selfUser.id,
      senderName: selfUser.name,
      senderType: selfUser.type,
      // The optimistic copy shows the same mention pills as the server's.
      content: messageText(content),
      ...optimisticParts(content),
      attachments: [],
      createdAt: new Date().toISOString(),
    },
  };
}

function appendMessage(messages: ChatMessage[], msg: ChatMessage) {
  if (messages.some((m) => m.id === msg.id)) return messages;
  return [...messages, msg];
}

function appendLocalSentMessage(
  messages: LocalSentMessage[],
  message: LocalSentMessage,
) {
  if (
    messages.some(
      (candidate) => candidate.clientMessageId === message.clientMessageId,
    )
  ) {
    return messages;
  }
  return [...messages, message];
}

function confirmLocalSentMessage(
  messages: LocalSentMessage[],
  clientMessageId: string,
  serverMessage: ChatMessage,
) {
  const index = messages.findIndex(
    (candidate) => candidate.clientMessageId === clientMessageId,
  );
  if (index < 0) return messages;
  const confirmed: LocalSentMessage = {
    clientMessageId,
    message: serverMessage,
    confirmed: true,
  };
  return [...messages.slice(0, index), confirmed, ...messages.slice(index + 1)];
}

function confirmMatchingLiveEcho(
  messages: LocalSentMessage[],
  serverMessage: ChatMessage,
) {
  const index = messages.findIndex(
    (candidate) =>
      !candidate.confirmed &&
      candidate.message.conversationId === serverMessage.conversationId &&
      candidate.message.threadId === serverMessage.threadId &&
      candidate.message.senderId === serverMessage.senderId &&
      candidate.message.content === serverMessage.content,
  );
  if (index < 0) return messages;
  const local = messages[index];
  const confirmed: LocalSentMessage = {
    ...local,
    message: serverMessage,
    confirmed: true,
  };
  return [...messages.slice(0, index), confirmed, ...messages.slice(index + 1)];
}

function appendVisibleLocalMessages(
  messages: ChatMessage[],
  localMessages: LocalSentMessage[],
  conversationId: string | null,
  threadId: string | null,
  unthreadedOnly: boolean,
) {
  const acknowledgedClientMessageIds = new Set(
    messages.flatMap((message) => {
      const clientMessageId = clientMessageIdsByServerMessage.get(message);
      return clientMessageId ? [clientMessageId] : [];
    }),
  );
  let next = messages;
  for (const local of localMessages) {
    if (local.message.conversationId !== conversationId) continue;
    if (isDeletedMessage(local.message.id)) continue;
    if (!messageBelongsToScope(local.message, threadId, unthreadedOnly))
      continue;
    if (
      !local.confirmed &&
      acknowledgedClientMessageIds.has(local.clientMessageId)
    ) {
      continue;
    }
    next = appendMessage(next, local.message);
  }
  return next;
}

function associateClientMessageId(
  message: ChatMessage,
  clientMessageId?: string,
) {
  if (clientMessageId) {
    clientMessageIdsByServerMessage.set(message, clientMessageId);
  }
}

function messageBelongsToScope(
  msg: ChatMessage,
  threadId: string | null,
  unthreadedOnly: boolean,
) {
  if (threadId) return msg.threadId === threadId;
  if (unthreadedOnly) return msg.threadId === null;
  return true;
}

function appendMessageToWindow(
  window: MessageWindow | undefined,
  msg: ChatMessage,
): MessageWindow {
  if (!window) {
    return {
      pages: [{ messages: [msg], hasOlder: false }],
      pageParams: [null],
    };
  }
  if (window.pages.some((page) => page.messages.some((m) => m.id === msg.id))) {
    return window;
  }

  const pages = window.pages.map((page) => ({
    ...page,
    messages: [...page.messages],
  }));
  if (pages.length === 0) {
    pages.push({ messages: [], hasOlder: false });
  }
  pages[0].messages = appendMessage(pages[0].messages, msg);
  const nextWindow = { ...window, pages };
  return (
    trimWindowToRecentMessages(nextWindow, MESSAGE_WINDOW_TRIM_THRESHOLD) ??
    nextWindow
  );
}

function newClientMessageId() {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

function trimCachedWindowToInitialPage(
  queryClient: QueryClient,
  key: QueryKey,
) {
  const window = queryClient.getQueryData<MessageWindow>(key);
  if (!window) return;
  const messages = flattenMessageWindow(window);
  if (messages.length <= MESSAGE_PAGE_SIZE) return;
  queryClient.setQueryData<MessageWindow>(key, {
    pages: [{ ...window.pages[0], messages: messages.slice(-MESSAGE_PAGE_SIZE), hasOlder: true }],
    pageParams: [null],
  });
}

function trimWindowToRecentMessages(
  window: MessageWindow | undefined,
  trimThreshold = MESSAGE_WINDOW_SIZE,
): MessageWindow | undefined {
  if (!window) return window;
  if (countWindowMessages(window) <= trimThreshold) return window;

  const messages = flattenMessageWindow(window);

  const recentMessages = messages.slice(-MESSAGE_WINDOW_SIZE);
  const pages = buildNewestFirstPages(recentMessages, true);
  pages[0].taskReadSnapshot = window.pages[0]?.taskReadSnapshot;
  return {
    pages,
    pageParams: buildPageParams(pages),
  };
}

function flattenMessageWindow(
  window: MessageWindow | undefined,
): ChatMessage[] {
  if (!window) return [];
  const seen = new Set<string>();
  const messages: ChatMessage[] = [];

  for (const page of [...window.pages].reverse()) {
    for (const message of page.messages) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      messages.push(message);
    }
  }

  return messages;
}

function countWindowMessages(window: MessageWindow) {
  return window.pages.reduce((count, page) => count + page.messages.length, 0);
}

function buildNewestFirstPages(
  messages: ChatMessage[],
  hasOlder: boolean,
): MessagePage[] {
  const pages: MessagePage[] = [];
  for (let end = messages.length; end > 0; end -= MESSAGE_PAGE_SIZE) {
    const start = Math.max(0, end - MESSAGE_PAGE_SIZE);
    pages.push({
      messages: messages.slice(start, end),
      hasOlder: false,
    });
  }
  if (pages.length === 0) {
    pages.push({ messages: [], hasOlder });
  } else {
    pages[pages.length - 1].hasOlder = hasOlder;
  }
  return pages;
}

function oldestMessageCursor(messages: ChatMessage[]) {
  return messages[0]?.createdAt;
}

function buildPageParams(pages: MessagePage[]) {
  return pages.map((_, index) =>
    index === 0
      ? null
      : (oldestMessageCursor(pages[index - 1].messages) ?? null),
  );
}
