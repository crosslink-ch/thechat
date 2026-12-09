import { create } from "zustand";
import type { MessageQuote } from "@thechat/shared";
import { liveQuote } from "../lib/message-quote";

/**
 * Bumped whenever this session learns that a message was edited or deleted,
 * so quote cards re-read the newest state of their source.
 */
export const useQuoteSourcesStore = create(() => ({ revision: 0 }));

export function quoteSourcesChanged() {
  useQuoteSourcesStore.setState((state) => ({ revision: state.revision + 1 }));
}

/** A sent message's quote as this session last saw its source. */
export function useLiveQuote(quote: MessageQuote | null | undefined) {
  // Subscribed so the card renders again when a source changes.
  useQuoteSourcesStore((state) => state.revision);
  return quote ? liveQuote(quote) : null;
}
