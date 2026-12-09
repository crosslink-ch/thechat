import { isAuthenticated } from "../lib/auth-identity";
import { useMentionNames } from "../hooks/useMentionNames";
import { Fragment, useRef, useEffect, useCallback, useMemo, useLayoutEffect, type ReactNode } from "react";
import { InputBar, type InputSendResult } from "./InputBar";
import { Markdown } from "./Markdown";
import { useAutoScroll } from "../hooks/useAutoScroll";
import { useMessageTopCommand } from "../hooks/useMessageTopCommand";
import { useOlderHistoryScroll } from "../hooks/useOlderHistoryScroll";
import { useMessageJump, type MessageJumpRequest } from "../hooks/useMessageJump";
import { useScrollStability } from "../hooks/useScrollStability";
import { MessageSendError } from "./MessageSendError";
import { MessageGestureHint } from "./MessageGestureHint";
import { HermesProgressInline } from "./HermesProgressInline";
import type { ActiveHermesInvocationProgress } from "../lib/hermes-progress";
import type { SecureInputCallback } from "./HermesSecureInput";
import type { VaultUnlockCallback } from "./HermesVaultUnlock";
import {
  BotRequestTimelineItems,
  useBotRequestTimeline,
} from "./BotRequestTimeline";
import { ArrowDown } from "lucide-react";
import { buttonClass } from "./ui";
import type { ChatMessage } from "@thechat/shared";
import type { MentionUser } from "./MentionList";
import {
  SharedChatMessage,
  shouldMergeChatMessage,
} from "./SharedChatMessage";
import type { MessageInput } from "../lib/composer-parts";
import { useAuthStore } from "../stores/auth";
import { lastOwnMessageId, requestMessageEdit } from "../stores/message-edit";
import { QuoteComposerProvider } from "./MessageQuote";
import { SelectionQuoteButton } from "./SelectionQuoteButton";
import { UnreadDivider } from "./UnreadDivider";

const noop = () => {};
const NO_PROGRESS: ActiveHermesInvocationProgress[] = [];

interface ChannelChatViewProps {
  messages: ChatMessage[];
  loading: boolean;
  loadingOlder?: boolean;
  hasOlderMessages?: boolean;
  sendError?: string | null;
  typingUsers: Map<string, string>; // userId -> userName
  onSend: (
    content: MessageInput,
    attachmentIds?: string[],
  ) => InputSendResult | Promise<InputSendResult>;
  onLoadOlderMessages?: () => boolean | void | Promise<boolean | void>;
  onSetReaction?: (
    messageId: string,
    emoji: string,
    active: boolean,
  ) => void | Promise<void>;
  mentions?: MentionUser[];
  scrollKey?: string | null;
  draftKey?: string;
  conversationId?: string;
  token?: string | null;
  progressInvocations?: ActiveHermesInvocationProgress[];
  onSecureInput?: SecureInputCallback;
  onVaultUnlock?: VaultUnlockCallback;
  /** Open at this message (loading older history as needed) and highlight it. */
  jump?: MessageJumpRequest;
  onJumpDone?: (found: boolean) => void;
  /** Open a message's reply thread in the side panel. */
  onOpenThread?: (rootMessageId: string, options?: { focus?: boolean }) => void;
  /** The root whose thread is open in the side panel. */
  openThreadRootId?: string | null;
  /** Roots of followed threads with unread replies. */
  unreadThreadRootIds?: ReadonlySet<string>;
  /** Shown instead of the composer when the conversation takes no messages. */
  readOnlyNotice?: ReactNode;
  /** Show "New" before this message (where the user marked the conversation unread). */
  unreadDividerId?: string | null;
}

export function ChannelChatView({
  messages,
  loading,
  loadingOlder = false,
  hasOlderMessages = false,
  sendError,
  typingUsers,
  onSend,
  onLoadOlderMessages,
  onSetReaction,
  mentions,
  scrollKey,
  draftKey,
  conversationId,
  token,
  progressInvocations = NO_PROGRESS,
  onSecureInput,
  onVaultUnlock,
  jump,
  onJumpDone,
  onOpenThread,
  openThreadRootId = null,
  unreadThreadRootIds,
  readOnlyNotice,
  unreadDividerId = null,
}: ChannelChatViewProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const { isAtBottom, pauseAutoScroll, scrollToBottom, shouldFollowBottom } =
    useAutoScroll(scrollContainerRef);
  useMessageTopCommand(
    scrollContainerRef,
    messages.length > 0,
    pauseAutoScroll,
  );
  const forceNextContentScrollRef = useRef(false);
  const initializedScrollKeyRef = useRef<string | null>(null);

  const visibleTypingNames = useMemo(
    () => Array.from(typingUsers.values()).filter(Boolean),
    [typingUsers],
  );
  const hasLiveActivity = visibleTypingNames.length > 0 || progressInvocations.length > 0;
  // Requests from any bot in this conversation, placed where they were asked.
  // Any participant may answer unless the bot addressed one person.
  const requestTimeline = useBotRequestTimeline({
    scope: conversationId ? { conversationId } : null,
    messages,
    hasOlderMessages,
    enabled: !loading,
  });

  // Workspace names shown as @mention pills; mentions of you are highlighted.
  const { mentionNames, mentionsYou } = useMentionNames(mentions);
  const messageScrollSignature = useMemo(
    () => chatMessageWindowSignature(messages),
    [messages],
  );
  const typingScrollSignature = useMemo(
    () => visibleTypingNames.join("|"),
    [visibleTypingNames],
  );
  const scrollScopeKey = scrollKey ?? "__channel_chat_default__";

  const { requestOlderMessages, consumeSkipContentScroll } = useOlderHistoryScroll({
    containerRef: scrollContainerRef,
    loading,
    loadingOlder,
    hasOlderMessages,
    onLoadOlderMessages,
    messageScrollSignature,
  });
  useScrollStability(scrollContainerRef, shouldFollowBottom);

  useLayoutEffect(() => {
    if (loading || initializedScrollKeyRef.current === scrollScopeKey) return;
    initializedScrollKeyRef.current = scrollScopeKey;
    scrollToBottom({ force: true });
  }, [loading, scrollScopeKey, scrollToBottom]);

  useLayoutEffect(() => {
    if (forceNextContentScrollRef.current) {
      forceNextContentScrollRef.current = false;
      scrollToBottom({ force: true });
      return;
    }
    if (consumeSkipContentScroll()) return;
    scrollToBottom();
  }, [consumeSkipContentScroll, messageScrollSignature, scrollToBottom]);

  // After the scroll-to-bottom effects above: the jump scrolls last.
  const highlightedMessageId = useMessageJump({
    containerRef: scrollContainerRef,
    jump,
    messages,
    loading,
    loadingOlder,
    hasOlderMessages,
    requestOlderMessages,
    pauseAutoScroll,
    onDone: onJumpDone,
  });

  useEffect(() => {
    scrollToBottom();
  }, [typingScrollSignature, scrollToBottom]);

  useEffect(() => {
    // Honor the same explicit scroll-away pause as ordinary messages/typing.
    scrollToBottom();
  }, [progressInvocations, scrollToBottom]);

  // Up arrow in the empty composer edits the user's last message here.
  const selfId = useAuthStore((state) => state.user?.id);
  const editableMessagesRef = useRef(messages);
  editableMessagesRef.current = messages;
  const editLastMessage = useCallback(() => {
    const id = lastOwnMessageId(editableMessagesRef.current, selfId);
    if (id) requestMessageEdit(id, "timeline");
    return id !== null;
  }, [selfId]);

  const handleSend = useCallback(
    (content: MessageInput, attachmentIds: string[] = []) => {
      forceNextContentScrollRef.current = true;
      const result =
        attachmentIds.length > 0
          ? onSend(content, attachmentIds)
          : onSend(content);
      requestAnimationFrame(() => scrollToBottom({ force: true }));
      return result;
    },
    [onSend, scrollToBottom],
  );

  const composerDraftKey = draftKey ?? `channel:${conversationId ?? scrollScopeKey}`;

  return (
    // Quotes from this list go into this composer (none when read-only).
    <QuoteComposerProvider draftKey={readOnlyNotice ? null : composerDraftKey}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <SelectionQuoteButton scrollContainerRef={scrollContainerRef} messages={messages} />
        <div
          ref={scrollContainerRef}
          data-testid="channel-chat-scroll"
          className="flex flex-1 flex-col overflow-y-auto [overflow-anchor:none]"
        >
          {loading && (
            <div className="flex flex-1 flex-col items-center justify-center text-[1rem] text-text-dimmed">Loading messages...</div>
          )}
          {!loading && hasOlderMessages && (
            <div className="flex justify-center px-5 py-3">
              <button
                type="button"
                onClick={() => void requestOlderMessages()}
                disabled={loadingOlder}
                className={buttonClass("secondary", "sm")}
              >
                {loadingOlder ? "Loading earlier messages..." : "Load earlier messages"}
              </button>
            </div>
          )}
          {!loading && messages.length === 0 && (
            <div className="flex flex-1 flex-col items-center justify-center text-[1rem] text-text-dimmed">No messages yet. Start the conversation!</div>
          )}
          {messages.map((msg, index) => {
            const requestsBefore = requestTimeline.beforeMessage.get(msg.id);
            return (
              <Fragment key={msg.id}>
                <BotRequestTimelineItems
                  requests={requestsBefore}
                  blocked={requestTimeline.blocked}
                />
                {msg.id === unreadDividerId && <UnreadDivider />}
                <SharedChatMessage
                  message={msg}
                  merged={
                    !requestsBefore &&
                    msg.id !== unreadDividerId &&
                    shouldMergeChatMessage(messages[index - 1], msg)
                  }
                  mentionsYou={mentionsYou(msg)}
                  highlighted={msg.id === highlightedMessageId}
                  onSetReaction={onSetReaction}
                  onOpenThread={onOpenThread}
                  threadOpen={openThreadRootId === msg.id}
                  threadUnread={unreadThreadRootIds?.has(msg.id) ?? false}
                  writable={!readOnlyNotice}
                  mentions={mentions}
                >
                  {msg.content && <Markdown content={msg.content} message={msg} mentions={mentionNames} />}
                </SharedChatMessage>
              </Fragment>
            );
          })}
          <BotRequestTimelineItems
            requests={requestTimeline.trailing}
            blocked={requestTimeline.blocked}
          />
          <HermesProgressInline
            key={conversationId ?? scrollScopeKey}
            invocations={progressInvocations}
            onSecureInput={onSecureInput}
            onVaultUnlock={onVaultUnlock}
          />
          {visibleTypingNames.length > 0 && (
            <div className="animate-pulse px-5 py-1 pb-2 text-[0.786rem] text-text-dimmed">
              {visibleTypingNames.join(", ")} {visibleTypingNames.length === 1 ? "is" : "are"} typing...
            </div>
          )}
        </div>
        {!isAtBottom && hasLiveActivity && (
          <button
            type="button"
            onClick={() => scrollToBottom({ force: true })}
            className="absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface/95 px-3 py-1.5 text-[0.857rem] font-medium text-text-secondary shadow-card backdrop-blur-xl transition-colors duration-150 hover:bg-elevated hover:text-text animate-fade-in"
          >
            <ArrowDown size={14} aria-hidden="true" />
            Jump to bottom
          </button>
        )}
      </div>
      {!loading && messages.length > 0 && <MessageGestureHint swipeForThread={Boolean(onOpenThread)} />}
      <MessageSendError error={sendError} />
      {readOnlyNotice ?? (
        <InputBar
          convId={undefined}
          draftKey={composerDraftKey}
          optimisticSend
          onSend={(content, _images, attachmentIds) =>
            handleSend(content, attachmentIds)
          }
          onStop={noop}
          mentions={mentions}
          onEditLastMessage={editLastMessage}
          sharedUpload={
            conversationId && isAuthenticated(token) ? { conversationId, token: token ?? null } : undefined
          }
        />
      )}
    </QuoteComposerProvider>
  );
}

function chatMessageWindowSignature(messages: ChatMessage[]) {
  const firstMessage = messages[0];
  const lastMessage = messages[messages.length - 1];
  return [
    messages.length,
    firstMessage?.id ?? "",
    firstMessage?.createdAt ?? "",
    firstMessage?.content.length ?? 0,
    lastMessage?.id ?? "",
    lastMessage?.createdAt ?? "",
    lastMessage?.content.length ?? 0,
  ].join(":");
}
