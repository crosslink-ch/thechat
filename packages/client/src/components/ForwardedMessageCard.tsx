import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ChatAttachment, MessageForward } from "@thechat/shared";
import { ArrowUpRight, Forward } from "lucide-react";
import { isDeletedMessage } from "../lib/deleted-messages";
import { formatFullMessageTimestamp, formatMessageTimestamp, getValidMessageDateTime } from "../lib/message-timestamp";
import { fetchMessageContext } from "../lib/search-api";
import { useAuthStore } from "../stores/auth";
import { useQuoteSourcesStore } from "../stores/quote-sources";
import { SharedMessageAttachments } from "./SharedMessageAttachments";

/** Where a forwarded message came from. Private places are never named. */
export function forwardSourceLabel(forwarded: Pick<MessageForward, "sourceKind" | "conversationName">) {
  switch (forwarded.sourceKind) {
    case "public_channel":
      return forwarded.conversationName ? `#${forwarded.conversationName}` : "Channel";
    case "private_channel":
      return "Private channel";
    case "dm":
      return "Direct message";
  }
}

/** Shared by the card and the dialog's preview: the quote card's look (without its width). */
export const forwardCardClass =
  "block rounded-md border-0 border-l-[3px] border-solid border-border-strong bg-white/[0.035] py-1.5 pl-2.5 pr-3 text-left";

type ForwardHeaderFields = Pick<MessageForward, "sourceKind" | "conversationName" | "senderName" | "createdAt">;

/** The header of a forwarded card: label, original author, place and time. */
export function ForwardedHeader({ forwarded }: { forwarded: ForwardHeaderFields }) {
  const fullTime = formatFullMessageTimestamp(forwarded.createdAt);
  return (
    <>
      <span className="mb-0.5 flex items-center gap-1 text-[0.714rem] font-medium text-text-dimmed">
        <Forward size={12} aria-hidden="true" />
        Forwarded
      </span>
      <span className="mb-0.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[0.786rem]">
        <span data-forward-author="" className="max-w-full truncate font-semibold text-text-secondary">
          {forwarded.senderName}
        </span>
        <span data-forward-source="" className="max-w-full truncate text-text-dimmed">
          {forwardSourceLabel(forwarded)}
        </span>
        <time
          dateTime={getValidMessageDateTime(forwarded.createdAt)}
          title={fullTime}
          className="shrink-0 text-[0.714rem] text-text-dimmed"
        >
          {formatMessageTimestamp(forwarded.createdAt)}
        </time>
      </span>
    </>
  );
}

/**
 * The card of a forwarded message: the forward's own copy (author, place,
 * time, text and the files copied with it). It never reads the original, so
 * editing or deleting that changes nothing here. "View original" shows only
 * to people who can still open it.
 */
export function ForwardedMessageCard({
  forwarded,
  attachments,
}: {
  forwarded: MessageForward;
  attachments: ChatAttachment[];
}) {
  const navigate = useNavigate();
  const canOpen = useCanOpenOriginal(forwarded.messageId);
  return (
    // As wide as its content (a short text with a picture stays small), up to the quote card's width.
    <div data-forwarded-card="" className={`${forwardCardClass} mb-1 mt-0.5 w-fit min-w-[min(100%,16rem)] max-w-[min(100%,34rem)]`}>
      <span className="sr-only">Forwarded message: </span>
      <ForwardedHeader forwarded={forwarded} />
      {forwarded.text && (
        <span
          data-forward-text=""
          className="block whitespace-pre-wrap break-words text-[0.929rem] leading-[1.5] text-text [overflow-wrap:anywhere]"
        >
          {forwarded.text}
        </span>
      )}
      <SharedMessageAttachments attachments={attachments} />
      {canOpen && (
        <button
          type="button"
          data-forward-original=""
          onClick={() => void navigate({ to: "/message/$messageId", params: { messageId: forwarded.messageId } })}
          className="mt-1.5 inline-flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 font-[inherit] text-[0.786rem] text-accent hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
        >
          View original
          <ArrowUpRight size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/**
 * Whether the viewer can open the original: the server's message context
 * answers only people who can read it, and 404 once it is gone. A deletion
 * seen live hides the link at once.
 */
function useCanOpenOriginal(messageId: string) {
  // Bumped by realtime edits and deletions.
  useQuoteSourcesStore((state) => state.revision);
  const signedIn = useAuthStore((state) => Boolean(state.user || state.token));
  const deleted = isDeletedMessage(messageId);
  const query = useQuery({
    queryKey: ["forward-original", messageId],
    queryFn: ({ signal }) => fetchMessageContext(messageId, { before: 0, after: 0 }, signal),
    enabled: signedIn && !deleted,
    staleTime: 5 * 60_000,
    retry: false,
  });
  return !deleted && query.isSuccess;
}
