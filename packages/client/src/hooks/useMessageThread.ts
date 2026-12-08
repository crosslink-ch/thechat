import { useCallback, useEffect, useMemo, useState } from "react";
import {
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import type {
  AuthUser,
  ChatMessage,
  MessageDeletion,
  MessageEdit,
  MessageThreadPage,
  MessageThreadSummary,
} from "@thechat/shared";
import { api } from "../lib/api";
import { authHeaders, edenErrorMessage } from "../lib/eden";
import { isAuthenticated } from "../lib/auth-identity";
import { isDeletedMessage, withoutDeletedMessages } from "../lib/deleted-messages";
import { withEditInList, withLatestEdit, withLatestEdits, withMessageEdit } from "../lib/message-edits";
import { recordRecentReaction } from "../stores/recent-reactions";
import { cacheRootThreadSummary, withThreadSummary } from "./useChannelChat";
import {
  messageRequestBody,
  messageText,
  optimisticParts,
  type MessageInput,
} from "../lib/composer-parts";

type ThreadWindow = InfiniteData<MessageThreadPage, string | null>;

export const messageThreadQueryKey = (conversationId: string, rootMessageId: string) =>
  ["message-thread", conversationId, rootMessageId] as const;

/** Server replies acknowledged for a client-generated send ID. */
const acknowledgedClientIds = new Map<string, string>();

function appendReply(window: ThreadWindow | undefined, reply: ChatMessage, summary?: MessageThreadSummary) {
  if (!window || window.pages.length === 0) return window;
  const exists = window.pages.some((page) => page.replies.some((item) => item.id === reply.id));
  const pages = window.pages.map((page, index) => {
    if (index !== 0) return page;
    return {
      ...page,
      root: summary ? { ...page.root, thread: summary } : page.root,
      replies: exists ? page.replies : [...page.replies, reply],
    };
  });
  return { ...window, pages };
}

/** Add a live reply to its open thread (if that thread was loaded). */
export function cacheIncomingThreadReply(
  queryClient: QueryClient,
  message: ChatMessage,
  rootThread?: MessageThreadSummary,
  clientMessageId?: string,
) {
  if (!message.parentMessageId) return;
  if (clientMessageId) acknowledgedClientIds.set(clientMessageId, message.id);
  // A late echo of a deleted reply, or a reply in a deleted thread.
  if (isDeletedMessage(message.id) || isDeletedMessage(message.parentMessageId)) return;
  // An echo that left the server before an edit shows the edited text.
  const reply = withLatestEdit(message);
  queryClient.setQueryData<ThreadWindow>(
    messageThreadQueryKey(message.conversationId, message.parentMessageId),
    (previous) => appendReply(previous, reply, rootThread),
  );
}

/**
 * Give an edited message its new body in the loaded reply threads of its
 * conversation, as their first message or as a reply. Nothing is inserted.
 */
export function patchEditedThreadMessages(queryClient: QueryClient, edit: MessageEdit) {
  queryClient.setQueriesData<ThreadWindow>(
    { queryKey: ["message-thread", edit.conversationId] },
    (previous) => {
      if (!previous?.pages) return previous;
      let changed = false;
      const pages = previous.pages.map((page) => {
        const root = withMessageEdit(page.root, edit);
        const replies = withEditInList(page.replies, edit);
        if (root === page.root && replies === page.replies) return page;
        changed = true;
        return { ...page, root, replies };
      });
      return changed ? { ...previous, pages } : previous;
    },
  );
}

/**
 * Take deleted messages out of the loaded reply threads of their
 * conversation: a deleted root's thread is dropped, a deleted reply leaves
 * its thread, and the surviving root gets its new reply summary.
 */
export function removeDeletedThreadMessages(
  queryClient: QueryClient,
  deletion: MessageDeletion,
  ids: ReadonlySet<string>,
) {
  const { conversationId, parentMessageId, rootThread } = deletion;
  for (const id of ids) {
    queryClient.removeQueries({ queryKey: messageThreadQueryKey(conversationId, id), exact: true });
  }
  queryClient.setQueriesData<ThreadWindow>(
    { queryKey: ["message-thread", conversationId] },
    (previous) => {
      if (!previous?.pages) return previous;
      let changed = false;
      const pages = previous.pages.map((page) => {
        const replies = page.replies.filter((reply) => !ids.has(reply.id));
        const root =
          parentMessageId && page.root.id === parentMessageId
            ? withThreadSummary(page.root, rootThread)
            : page.root;
        if (replies.length === page.replies.length && root === page.root) return page;
        changed = true;
        return { ...page, root, replies };
      });
      return changed ? { ...previous, pages } : previous;
    },
  );
}

/** Reflect a follow change made here or on another device. */
export function cacheThreadFollowing(
  queryClient: QueryClient,
  conversationId: string,
  rootMessageId: string,
  following: boolean,
) {
  queryClient.setQueryData<ThreadWindow>(
    messageThreadQueryKey(conversationId, rootMessageId),
    (previous) =>
      previous
        ? {
            ...previous,
            pages: previous.pages.map((page, index) =>
              index === 0 ? { ...page, following } : page,
            ),
          }
        : previous,
  );
}

async function fetchThreadPage(
  conversationId: string,
  rootMessageId: string,
  token: string | null,
  before: string | null,
): Promise<MessageThreadPage> {
  const { data, error } = await api
    .messages({ conversationId })
    .threads({ rootMessageId })
    .get({ query: before ? { before } : {}, ...authHeaders(token) });
  if (error || !data || !("root" in data)) {
    throw new Error(edenErrorMessage(error, "Failed to load the thread"));
  }
  const page = data as MessageThreadPage;
  // An answer that left the server before a reply was deleted or edited.
  const root = withLatestEdit(page.root);
  const replies = withLatestEdits(withoutDeletedMessages(page.replies));
  return replies === page.replies && root === page.root ? page : { ...page, root, replies };
}

interface LocalReply {
  clientMessageId: string;
  message: ChatMessage;
}

/** One reply thread: its root, replies, follow state and a reply sender. */
export function useMessageThread({
  conversationId,
  rootMessageId,
  token,
  selfUser,
}: {
  conversationId: string | null;
  rootMessageId: string | null;
  token: string | null;
  selfUser: AuthUser | null;
}) {
  const queryClient = useQueryClient();
  const [localReplies, setLocalReplies] = useState<LocalReply[]>([]);
  const [sendError, setSendError] = useState<string | null>(null);
  const [followPending, setFollowPending] = useState(false);
  const enabled = Boolean(conversationId && rootMessageId && isAuthenticated(token));

  const query = useInfiniteQuery<
    MessageThreadPage,
    Error,
    ThreadWindow,
    readonly unknown[],
    string | null
  >({
    queryKey: enabled
      ? messageThreadQueryKey(conversationId!, rootMessageId!)
      : ["message-thread", "disabled"],
    queryFn: ({ pageParam }) =>
      fetchThreadPage(conversationId!, rootMessageId!, token, pageParam),
    initialPageParam: null,
    getNextPageParam: (lastPage) =>
      lastPage.hasOlder ? (lastPage.replies[0]?.createdAt ?? undefined) : undefined,
    enabled,
    staleTime: 0,
  });

  useEffect(() => {
    setLocalReplies([]);
    setSendError(null);
  }, [conversationId, rootMessageId]);

  const firstPage = query.data?.pages[0];
  const replies = useMemo(() => {
    const seen = new Set<string>();
    const result: ChatMessage[] = [];
    for (const page of [...(query.data?.pages ?? [])].reverse()) {
      for (const reply of page.replies) {
        if (seen.has(reply.id)) continue;
        seen.add(reply.id);
        result.push(reply);
      }
    }
    for (const local of localReplies) {
      const acknowledged = acknowledgedClientIds.get(local.clientMessageId);
      if (acknowledged && (seen.has(acknowledged) || isDeletedMessage(acknowledged))) continue;
      result.push(local.message);
    }
    return result;
  }, [localReplies, query.data]);

  const sendReply = useCallback(
    async (content: MessageInput, attachmentIds: string[] = [], alsoSendToConversation = false) => {
      if (!conversationId || !rootMessageId || !isAuthenticated(token)) return false;
      const clientMessageId = globalThis.crypto?.randomUUID?.() ??
        `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (selfUser) {
        setLocalReplies((previous) => [
          ...previous,
          {
            clientMessageId,
            message: {
              id: `optimistic:${clientMessageId}`,
              conversationId,
              threadId: firstPage?.root.threadId ?? null,
              parentMessageId: rootMessageId,
              senderId: selfUser.id,
              senderName: selfUser.name,
              senderType: selfUser.type,
              content: messageText(content),
              ...optimisticParts(content),
              attachments: [],
              createdAt: new Date().toISOString(),
            },
          },
        ]);
      }
      setSendError(null);
      const dropLocal = () =>
        setLocalReplies((previous) =>
          previous.filter((local) => local.clientMessageId !== clientMessageId),
        );
      try {
        const { data, error } = await api.messages({ conversationId }).post(
          {
            clientMessageId,
            ...messageRequestBody(content),
            parentMessageId: rootMessageId,
            alsoSendToConversation,
            attachmentIds,
          },
          authHeaders(token),
        );
        if (error || !data || !("id" in data)) {
          dropLocal();
          setSendError(edenErrorMessage(error, "Failed to send reply"));
          return false;
        }
        acknowledgedClientIds.set(clientMessageId, data.id);
        cacheIncomingThreadReply(queryClient, data as ChatMessage);
        dropLocal();
        return true;
      } catch (caught) {
        dropLocal();
        setSendError(caught instanceof Error ? caught.message : "Failed to send reply");
        return false;
      }
    },
    [conversationId, firstPage?.root.threadId, queryClient, rootMessageId, selfUser, token],
  );

  const setFollowing = useCallback(
    async (following: boolean) => {
      if (!conversationId || !rootMessageId || !isAuthenticated(token)) return;
      setFollowPending(true);
      const previous = firstPage?.following ?? false;
      cacheThreadFollowing(queryClient, conversationId, rootMessageId, following);
      try {
        const { error } = await api
          .messages({ conversationId })
          .threads({ rootMessageId })
          .follow.post({ following }, authHeaders(token));
        if (error) throw new Error(edenErrorMessage(error, "Could not update the thread"));
      } catch (caught) {
        cacheThreadFollowing(queryClient, conversationId, rootMessageId, previous);
        setSendError(caught instanceof Error ? caught.message : "Could not update the thread");
      } finally {
        setFollowPending(false);
      }
    },
    [conversationId, firstPage?.following, queryClient, rootMessageId, token],
  );

  const setReaction = useCallback(
    async (messageId: string, emoji: string, active: boolean) => {
      if (!conversationId || !isAuthenticated(token)) throw new Error("Authentication required");
      const { data, error } = await api
        .messages({ conversationId })({ messageId })
        .reactions.post({ emoji, active }, authHeaders(token));
      if (error || !data || !("reactions" in data)) {
        throw new Error(edenErrorMessage(error, "Failed to update reaction"));
      }
      if (active) recordRecentReaction(emoji);
      void queryClient.invalidateQueries({ queryKey: ["message-thread", conversationId] });
      void queryClient.invalidateQueries({ queryKey: ["messages", conversationId] });
    },
    [conversationId, queryClient, token],
  );

  // Keep the root's summary in the timeline in step with what the thread shows.
  useEffect(() => {
    if (!conversationId || !firstPage?.root.thread) return;
    cacheRootThreadSummary(queryClient, conversationId, firstPage.root.id, firstPage.root.thread);
  }, [conversationId, firstPage?.root.id, firstPage?.root.thread, queryClient]);

  return {
    root: firstPage?.root ?? null,
    replies,
    following: firstPage?.following ?? false,
    loading: enabled && query.isLoading,
    error: query.error?.message ?? null,
    hasOlder: query.hasNextPage,
    loadingOlder: query.isFetchingNextPage,
    loadOlder: () => void query.fetchNextPage(),
    sendReply,
    sendError,
    setFollowing,
    followPending,
    setReaction,
  };
}
