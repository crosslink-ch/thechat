import { onSessionReset } from "../lib/session-boundary";
import { create } from "zustand";
import type { ImageAttachment } from "../lib/image-types";
import type { SharedAttachmentDraft } from "../lib/shared-attachments";
import type { ComposerQuote } from "../lib/message-quote";
import {
  composerFromText,
  sameComposerDocument,
  type ComposerDocument,
  type MessageInput,
} from "../lib/composer-parts";

/**
 * A draft is a composer document: its readable text plus the ordered parts,
 * so mentions picked from the @ menu keep their user IDs when a draft is
 * restored, moved or put back after a failed send.
 */
export type ComposerDraft = ComposerDocument;

interface ComposerDraftsStore {
  drafts: Record<string, ComposerDraft>;
  revisions: Record<string, number>;
  imageDrafts: Record<string, ImageAttachment[]>;
  attachmentDrafts: Record<string, SharedAttachmentDraft[]>;
  sendingAttachments: Record<string, boolean>;
  /** The message the next send quotes, per composer. */
  quoteDrafts: Record<string, ComposerQuote>;
  /** Bumped per composer when a quote is put in, so that composer takes the focus. */
  quoteFocus: Record<string, number>;
  /** Text (no mentions) or a composer document. */
  setDraft: (key: string, value: MessageInput) => void;
  restoreDraft: (key: string, expectedRevision: number, value: MessageInput) => boolean;
  setImageDrafts: (key: string, drafts: ImageAttachment[]) => void;
  setAttachmentDrafts: (key: string, drafts: SharedAttachmentDraft[]) => void;
  setSendingAttachments: (key: string, sending: boolean) => void;
  moveDraft: (fromKey: string, toKey: string) => void;
  /** Put a quote into a composer (replacing its quote) and focus that composer. */
  quoteInto: (key: string, quote: ComposerQuote) => void;
  removeQuoteDraft: (key: string) => void;
  /** Clear the quote only if it is still `expected`, so a newer pick survives. */
  clearQuoteDraft: (key: string, expected: ComposerQuote) => void;
  /** Put a quote back after a rejected send unless another one was picked. */
  restoreQuoteDraft: (key: string, quote: ComposerQuote) => void;
  /** Drop the quotes `stale` rejects (their source was deleted or changed). */
  dropQuoteDrafts: (stale: (quote: ComposerQuote) => boolean) => number;
}

const accountScope = (userId: string | undefined) =>
  `account:${userId ?? "anonymous"}`;

export const composerDraftKey = {
  agent: (routeConversationId: string | undefined) =>
    `agent:${routeConversationId ?? "new"}`,
  channel: (userId: string | undefined, conversationId: string) =>
    `${accountScope(userId)}:channel:${conversationId}`,
  dm: (
    userId: string | undefined,
    conversationId: string,
    threadId: string | null = null,
  ) =>
    `${accountScope(userId)}:dm:${conversationId}:${
      threadId ? `thread:${threadId}` : "general"
    }`,
  /** The composer of one reply thread (Slack-style), kept per root message. */
  replyThread: (userId: string | undefined, conversationId: string, rootMessageId: string) =>
    `${accountScope(userId)}:reply:${conversationId}:${rootMessageId}`,
};

function asDraft(value: MessageInput): ComposerDraft {
  return typeof value === "string" ? composerFromText(value) : value;
}

/** The text of a stored draft ("" when there is none). */
export function draftText(draft: ComposerDraft | undefined) {
  return draft?.text ?? "";
}

/** Same text (whitespace included) and the same mention IDs. */
export function sameDraft(left: ComposerDraft | undefined, right: ComposerDraft | undefined) {
  return sameComposerDocument(left ?? composerFromText(""), right ?? composerFromText(""));
}

function updatedDraftState(
  state: Pick<ComposerDraftsStore, "drafts" | "revisions">,
  key: string,
  draft: ComposerDraft,
) {
  const drafts = { ...state.drafts };
  if (draft.parts.length === 0) delete drafts[key];
  else drafts[key] = draft;
  return {
    drafts,
    revisions: {
      ...state.revisions,
      [key]: (state.revisions[key] ?? 0) + 1,
    },
  };
}

function updatedScopedList<T>(
  current: Record<string, T[]>,
  key: string,
  value: T[],
) {
  const next = { ...current };
  if (value.length === 0) delete next[key];
  else next[key] = value;
  return next;
}

/** In-memory only: unsent text, files, and attachment metadata never persist to disk. */
export const useComposerDraftsStore = create<ComposerDraftsStore>()((set) => ({
  drafts: {},
  revisions: {},
  imageDrafts: {},
  attachmentDrafts: {},
  sendingAttachments: {},
  quoteDrafts: {},
  quoteFocus: {},

  quoteInto: (key, quote) => {
    set((state) => ({
      quoteDrafts: { ...state.quoteDrafts, [key]: quote },
      quoteFocus: { ...state.quoteFocus, [key]: (state.quoteFocus[key] ?? 0) + 1 },
    }));
  },

  removeQuoteDraft: (key) => {
    set((state) => {
      if (!state.quoteDrafts[key]) return state;
      const quoteDrafts = { ...state.quoteDrafts };
      delete quoteDrafts[key];
      return { quoteDrafts };
    });
  },

  clearQuoteDraft: (key, expected) => {
    set((state) => {
      if (state.quoteDrafts[key] !== expected) return state;
      const quoteDrafts = { ...state.quoteDrafts };
      delete quoteDrafts[key];
      return { quoteDrafts };
    });
  },

  restoreQuoteDraft: (key, quote) => {
    set((state) => {
      if (state.quoteDrafts[key] !== undefined) return state;
      return { quoteDrafts: { ...state.quoteDrafts, [key]: quote } };
    });
  },

  dropQuoteDrafts: (stale) => {
    let dropped = 0;
    set((state) => {
      const quoteDrafts = { ...state.quoteDrafts };
      for (const [key, quote] of Object.entries(state.quoteDrafts)) {
        if (!stale(quote)) continue;
        delete quoteDrafts[key];
        dropped += 1;
      }
      return dropped ? { quoteDrafts } : state;
    });
    return dropped;
  },

  setDraft: (key, value) => {
    const draft = asDraft(value);
    set((state) => {
      if (sameDraft(state.drafts[key], draft)) return state;
      return updatedDraftState(state, key, draft);
    });
  },

  restoreDraft: (key, expectedRevision, value) => {
    const draft = asDraft(value);
    let restored = false;
    set((state) => {
      if ((state.revisions[key] ?? 0) !== expectedRevision) return state;
      restored = true;
      if (sameDraft(state.drafts[key], draft)) return state;
      return updatedDraftState(state, key, draft);
    });
    return restored;
  },

  setImageDrafts: (key, drafts) => {
    set((state) => {
      if (state.imageDrafts[key] === drafts) return state;
      return { imageDrafts: updatedScopedList(state.imageDrafts, key, drafts) };
    });
  },

  setAttachmentDrafts: (key, drafts) => {
    set((state) => {
      if (state.attachmentDrafts[key] === drafts) return state;
      return {
        attachmentDrafts: updatedScopedList(
          state.attachmentDrafts,
          key,
          drafts,
        ),
      };
    });
  },

  setSendingAttachments: (key, sending) => {
    set((state) => {
      if ((state.sendingAttachments[key] ?? false) === sending) return state;
      const sendingAttachments = { ...state.sendingAttachments };
      if (sending) sendingAttachments[key] = true;
      else delete sendingAttachments[key];
      return { sendingAttachments };
    });
  },

  moveDraft: (fromKey, toKey) => {
    if (fromKey === toKey) return;
    set((state) => {
      const text = state.drafts[fromKey];
      const images = state.imageDrafts[fromKey];
      const attachments = state.attachmentDrafts[fromKey];
      const sending = state.sendingAttachments[fromKey];
      const quote = state.quoteDrafts[fromKey];
      if (
        text === undefined &&
        images === undefined &&
        attachments === undefined &&
        sending === undefined &&
        quote === undefined
      ) {
        return state;
      }

      const drafts = { ...state.drafts };
      const imageDrafts = { ...state.imageDrafts };
      const attachmentDrafts = { ...state.attachmentDrafts };
      const sendingAttachments = { ...state.sendingAttachments };
      const quoteDrafts = { ...state.quoteDrafts };
      delete quoteDrafts[fromKey];
      if (quoteDrafts[toKey] === undefined && quote !== undefined) quoteDrafts[toKey] = quote;
      delete drafts[fromKey];
      delete imageDrafts[fromKey];
      delete attachmentDrafts[fromKey];
      delete sendingAttachments[fromKey];
      if (drafts[toKey] === undefined && text !== undefined) drafts[toKey] = text;
      if (imageDrafts[toKey] === undefined && images !== undefined) {
        imageDrafts[toKey] = images;
      }
      if (attachmentDrafts[toKey] === undefined && attachments !== undefined) {
        attachmentDrafts[toKey] = attachments;
      }
      if (sendingAttachments[toKey] === undefined && sending !== undefined) {
        sendingAttachments[toKey] = sending;
      }

      return {
        drafts,
        imageDrafts,
        attachmentDrafts,
        sendingAttachments,
        quoteDrafts,
        revisions: {
          ...state.revisions,
          [fromKey]: (state.revisions[fromKey] ?? 0) + 1,
          [toKey]: (state.revisions[toKey] ?? 0) + 1,
        },
      };
    });
  },
}));

onSessionReset(() => {
  const state = useComposerDraftsStore.getState();
  for (const drafts of Object.values(state.attachmentDrafts)) {
    for (const draft of drafts) if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
  }
  // Advance old revisions so pending send rollback cannot resurrect a cleared draft.
  const revisions = Object.fromEntries(Object.entries(state.revisions).map(([key, value]) => [key, value + 1]));
  useComposerDraftsStore.setState({ ...useComposerDraftsStore.getInitialState(), revisions });
});
