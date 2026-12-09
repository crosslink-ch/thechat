import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { fromMarkdown } from "mdast-util-from-markdown";
import {
  MESSAGE_QUOTE_MAX_LENGTH, normalizeQuoteText,
  type BotMessageQuote, type MessageQuote, type MessageQuoteDraft,
} from "@thechat/shared";
import { db } from "../db";
import { messageQuotes, messages, users } from "../db/schema";
import { ServiceError } from "./errors";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const messageQuoteSchema = z.object({
  messageId: z.string().uuid().transform(id => id.toLowerCase()),
  text: z.string().max(MESSAGE_QUOTE_MAX_LENGTH).transform(normalizeQuoteText)
    .pipe(z.string().min(1, "Quoted text is required")).optional(),
}).strict().nullish();

export function selectionHash(quote?: MessageQuoteDraft | null) {
  return quote?.text === undefined ? null : createHash("sha256").update(quote.text).digest("hex");
}

/** Called for the winning insert, after checking destination mutation access. A
 * thread/task does not have a narrower readership than its conversation. */
export async function bindQuote(tx: Tx, messageId: string, conversationId: string, quote: MessageQuoteDraft) {
  const [source] = await tx.select({ editedAt: messages.editedAt }).from(messages)
    .where(and(eq(messages.id, quote.messageId), eq(messages.conversationId, conversationId)))
    .for("key share"); // Block deletion, not unrelated reply-count updates.
  if (!source) throw new ServiceError("The quoted message is not in this conversation", 400);
  await tx.insert(messageQuotes).values({
    messageId, sourceId: quote.messageId, selection: quote.text, sourceEditedAt: source.editedAt,
  });
}

// A single statement reads the relation and the live source. It cannot mix
// text from before an edit/delete with the version from after that change.
function liveQuoteRows(ids: string[]) {
  return db.select({
    messageId: messageQuotes.messageId, sourceId: messageQuotes.sourceId,
    selection: messageQuotes.selection, capturedEdit: messageQuotes.sourceEditedAt,
    currentEdit: messages.editedAt, content: messages.content,
    senderId: users.id, senderName: users.name,
  }).from(messageQuotes)
    .innerJoin(messages, eq(messages.id, messageQuotes.sourceId))
    .innerJoin(users, eq(users.id, messages.senderId))
    .where(inArray(messageQuotes.messageId, ids));
}

type LiveQuote = Awaited<ReturnType<typeof liveQuoteRows>>[number];
function publicQuote(row: LiveQuote): MessageQuote {
  const edited = row.currentEdit?.getTime() !== row.capturedEdit?.getTime();
  const text = row.selection === null ? row.content : edited ? null : row.selection;
  // Readers see who is quoted, as bots do: a selection is attributed only when
  // its source shows those words, so a quote cannot put words in a mouth.
  const attributed = row.selection === null || text === null || matchesDisplayedText(text, row.content);
  return {
    messageId: row.sourceId, kind: row.selection === null ? "whole" : "selection",
    status: edited ? "edited" : "available", sourceEditedAt: row.currentEdit?.toISOString() ?? null,
    text, senderId: attributed ? row.senderId : null, senderName: attributed ? row.senderName : null,
  };
}

type QuoteOwner = Pick<typeof messages.$inferSelect, "id" | "quoteSourceId" | "quoteSelectionHash">;
export async function quotesForMessages(rows: QuoteOwner[]): Promise<Map<string, MessageQuote>> {
  const quotes = new Map<string, MessageQuote>();
  for (const row of rows) {
    if (!row.quoteSourceId) continue;
    quotes.set(row.id, {
      messageId: row.quoteSourceId, kind: row.quoteSelectionHash === null ? "whole" : "selection",
      status: "deleted", text: null, sourceEditedAt: null, senderId: null, senderName: null,
    });
  }
  if (quotes.size) {
    for (const live of await liveQuoteRows([...quotes.keys()])) quotes.set(live.messageId, publicQuote(live));
  }
  return quotes;
}

function matchesDisplayedText(selection: string, markdown: string) {
  type Node = ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>["children"][number];
  function display(node: Node): string {
    switch (node.type) {
      case "text": case "inlineCode": case "code": return node.value;
      case "break": return "\n";
      case "paragraph": case "heading": case "emphasis": case "strong": case "link": case "linkReference":
        return node.children.map(display).join("");
      case "list": case "listItem": case "blockquote": case "root":
        return node.children.map(display).join("\n");
      // Do not match *across* omitted content either.
      default: return "\u0000";
    }
  }
  const flat = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ");
  return flat(display(fromMarkdown(markdown))).includes(flat(selection));
}

export async function botMessageQuote(messageId: string): Promise<BotMessageQuote | null> {
  const [row] = await liveQuoteRows([messageId]);
  if (!row) return null;
  const { text, senderId, senderName } = publicQuote(row);
  if (text === null) return null;
  // Attribute selections only when the displayed words can be verified. Link
  // destinations, Markdown definitions and hidden HTML are not visible words.
  return { messageId: row.sourceId, text, senderId: senderId ?? null, senderName: senderName ?? null };
}
