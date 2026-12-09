import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { MessageQuote } from "@thechat/shared";
import { TextQuote, X } from "lucide-react";
import { composerQuotePreview, type ComposerQuote } from "../lib/message-quote";
import { useComposerDraftsStore } from "../stores/composer-drafts";
import { useLiveQuote, useQuoteSourcesStore } from "../stores/quote-sources";

/**
 * The composer a quote goes into: the conversation's, or the thread panel's
 * for messages shown in the panel. Absent where nothing can be sent (an
 * archived channel, a message link).
 */
const QuoteComposerContext = createContext<((quote: ComposerQuote) => void) | null>(null);

export function QuoteComposerProvider({ draftKey, children }: { draftKey: string | null; children: ReactNode }) {
  const quoteInto = useComposerDraftsStore((state) => state.quoteInto);
  const value = useMemo(
    () => (draftKey ? (quote: ComposerQuote) => quoteInto(draftKey, quote) : null),
    [draftKey, quoteInto],
  );
  return <QuoteComposerContext.Provider value={value}>{children}</QuoteComposerContext.Provider>;
}

/** Puts a quote into this view's composer, or null where none can be sent. */
export function useQuoteComposer() {
  return useContext(QuoteComposerContext);
}

/**
 * The card above a sent message that quotes another one. It follows its
 * source live: a whole quote shows the newest text, an edited selection and
 * a deleted source say so instead of showing old words. It opens the source
 * while that still exists.
 */
export function MessageQuoteCard({ quote }: { quote: MessageQuote }) {
  const live = useLiveQuote(quote)!;
  const navigate = useNavigate();
  const deleted = live.status === "deleted";
  const withheld = !deleted && live.text === null;
  const author = deleted ? null : live.senderName ?? null;
  const body = deleted
    ? "Original message was deleted"
    : withheld
      ? "Original message was edited"
      : live.text || "Message without text";
  const notice = deleted || withheld || !live.text;
  const content = (
    <>
      {author && (
        <span className="mb-0.5 flex items-baseline gap-1.5 text-[0.786rem] font-semibold text-text-secondary">
          <span className="truncate">{author}</span>
          {live.status === "edited" && !withheld && (
            <span className="shrink-0 font-normal text-text-dimmed">(edited)</span>
          )}
        </span>
      )}
      <span
        data-quote-text=""
        className={`block whitespace-pre-line break-words text-[0.857rem] leading-[1.45] [overflow-wrap:anywhere] ${
          notice ? "italic text-text-dimmed" : "line-clamp-4 text-text-secondary"
        }`}
      >
        {body}
      </span>
    </>
  );
  const className =
    "mb-1 mt-0.5 block w-full max-w-[34rem] rounded-md border-0 border-l-[3px] border-solid border-border-strong bg-white/[0.035] py-1.5 pl-2.5 pr-3 text-left font-[inherit]";
  if (deleted) {
    return (
      <div data-message-quote="" data-quote-status={live.status} className={className}>
        <span className="sr-only">Quote: </span>
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      data-message-quote=""
      data-quote-status={live.status}
      title="Open the quoted message"
      onClick={() => void navigate({ to: "/message/$messageId", params: { messageId: live.messageId } })}
      className={`${className} cursor-pointer transition-colors duration-100 hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus`}
    >
      <span className="sr-only">Quote{author ? ` from ${author}` : ""}: </span>
      {content}
    </button>
  );
}

/** The quote waiting in a composer, with a button to take it out. */
export function ComposerQuoteCard({ quote, onRemove }: { quote: ComposerQuote; onRemove: () => void }) {
  // A whole quote shows the source's newest text while it waits.
  useQuoteSourcesStore((state) => state.revision);
  const preview = composerQuotePreview(quote);
  return (
    <div
      data-composer-quote=""
      data-quote-kind={quote.kind}
      role="group"
      aria-label={`Quoting ${quote.senderName}`}
      className="composer-quote relative flex min-w-0 max-w-full items-start gap-2 rounded-lg border border-border bg-base py-1.5 pl-2.5 pr-9"
    >
      <TextQuote size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-text-dimmed" />
      <div className="min-w-0 flex-1 border-l-[3px] border-border-strong pl-2">
        <div className="truncate text-[0.786rem] font-semibold text-text-secondary">{quote.senderName}</div>
        <div
          data-quote-text=""
          className={`line-clamp-2 whitespace-pre-line break-words text-[0.857rem] leading-[1.4] [overflow-wrap:anywhere] ${
            preview ? "text-text-muted" : "italic text-text-dimmed"
          }`}
        >
          {preview || "Message without text"}
        </div>
      </div>
      <button
        type="button"
        data-composer-quote-remove=""
        className="composer-quote-remove absolute right-1.5 top-1.5 flex size-6 cursor-pointer items-center justify-center rounded-md border-none bg-transparent text-text-dimmed transition-colors duration-100 hover:bg-hover hover:text-text"
        onClick={onRemove}
        title="Remove quote"
        aria-label="Remove quote"
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

