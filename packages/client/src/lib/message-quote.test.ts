import { describe, expect, it } from "vitest";
import type { MessageQuote } from "@thechat/shared";
import { rememberDeletedMessages } from "./deleted-messages";
import { rememberMessageEdit } from "./message-edits";
import { composerQuoteStale, liveQuote, type ComposerQuote } from "./message-quote";
import { composerFromText, messageRequestBody, withComposerQuote } from "./composer-parts";
import { useComposerDraftsStore } from "../stores/composer-drafts";

let counter = 0;
const newId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

function serverQuote(messageId: string, kind: MessageQuote["kind"], text: string, sourceEditedAt: string | null = null): MessageQuote {
  return { messageId, kind, status: "available", text, sourceEditedAt, senderId: "bob", senderName: "Bob" };
}

function edit(messageId: string, content: string, editedAt: string) {
  return rememberMessageEdit({
    messageId,
    conversationId: "c1",
    threadId: null,
    parentMessageId: null,
    content,
    contentFormat: "legacy-text",
    parts: null,
    editedAt,
  });
}

describe("quotes follow what this session knows about their source", () => {
  it("a whole quote takes a newer edit's text; a selection is withheld instead of misquoting", () => {
    const source = newId();
    edit(source, "Moved to Friday.", "2026-12-09T10:00:00.000Z");
    expect(liveQuote(serverQuote(source, "whole", "At noon."))).toMatchObject({
      status: "edited", text: "Moved to Friday.", sourceEditedAt: "2026-12-09T10:00:00.000Z", senderName: "Bob",
    });
    expect(liveQuote(serverQuote(source, "selection", "noon"))).toMatchObject({ status: "edited", text: null });
  });

  it("a response that already shows that revision, or a newer one, is left as it is", () => {
    const source = newId();
    edit(source, "Second", "2026-12-09T10:00:00.000Z");
    const current = serverQuote(source, "selection", "Second", "2026-12-09T10:00:00.000Z");
    expect(liveQuote(current)).toBe(current);
    // An older edit arriving late changes nothing either.
    expect(edit(source, "First", "2026-12-09T09:00:00.000Z")).toBe(false);
    const newer = serverQuote(source, "whole", "Third", "2026-12-09T11:00:00.000Z");
    expect(liveQuote(newer)).toBe(newer);
  });

  it("deletion wins: a late history page or edit cannot bring the words or the author back", () => {
    const source = newId();
    edit(source, "Secret plan", "2026-12-09T10:00:00.000Z");
    rememberDeletedMessages([source]);
    // An edit published after the deletion is refused...
    expect(edit(source, "Even more secret", "2026-12-09T12:00:00.000Z")).toBe(false);
    // ...and a stale page that still carries the text is redacted.
    expect(liveQuote(serverQuote(source, "whole", "Secret plan", "2026-12-09T10:00:00.000Z"))).toEqual({
      messageId: source, kind: "whole", status: "deleted", text: null, sourceEditedAt: null, senderId: null, senderName: null,
    });
  });
});

describe("quotes waiting in a composer", () => {
  const draft = (messageId: string, kind: ComposerQuote["kind"]): ComposerQuote => ({
    messageId,
    kind,
    ...(kind === "selection" ? { text: "noon" } : {}),
    preview: kind === "selection" ? "noon" : "At noon.",
    senderId: "bob",
    senderName: "Bob",
    sourceEditedAt: null,
  });

  it("are taken out when the source is deleted, or (selections) edited; whole quotes stay", () => {
    const edited = newId(), deleted = newId();
    const store = useComposerDraftsStore.getState();
    store.quoteInto("channel:a", draft(edited, "whole"));
    store.quoteInto("channel:b", draft(edited, "selection"));
    store.quoteInto("thread:c", draft(deleted, "whole"));
    edit(edited, "Moved to Friday.", "2026-12-09T10:00:00.000Z");
    rememberDeletedMessages([deleted]);
    expect(store.dropQuoteDrafts((quote) => composerQuoteStale(quote) !== null)).toBe(2);
    const { quoteDrafts } = useComposerDraftsStore.getState();
    expect(Object.keys(quoteDrafts).filter((key) => quoteDrafts[key]!.messageId === edited || quoteDrafts[key]!.messageId === deleted))
      .toEqual(["channel:a"]);
  });

  it("send the source and, for a selection only, the selected words", () => {
    const source = newId();
    expect(messageRequestBody(withComposerQuote(composerFromText("Agreed"), draft(source, "whole")))).toEqual({
      contentFormat: "parts-v1", parts: [{ type: "text", text: "Agreed" }], quote: { messageId: source },
    });
    expect(messageRequestBody(withComposerQuote(composerFromText("Agreed"), draft(source, "selection")))).toMatchObject({
      quote: { messageId: source, text: "noon" },
    });
    // Files without text: the same empty legacy body as without a quote.
    expect(messageRequestBody(withComposerQuote("", draft(source, "whole")))).toEqual({ content: "", quote: { messageId: source } });
  });
});
