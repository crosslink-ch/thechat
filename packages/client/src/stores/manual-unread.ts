import { useEffect, useId, useMemo } from "react";
import { create } from "zustand";
import type { ChatMessage, UnreadAnchor } from "@thechat/shared";
import { api } from "../lib/api";
import { isAuthenticated } from "../lib/auth-identity";
import { authHeaders, edenErrorMessage } from "../lib/eden";
import { onSessionReset, sessionGeneration } from "../lib/session-boundary";
import { settleActivityReads, useActivityStore } from "./activity";
import { useAuthStore } from "./auth";

/**
 * "Mark unread" from a message, on the client.
 *
 * The server keeps the unread rows and one anchor (the New divider) per
 * conversation, Hermes task or reply thread. Here we keep what only this
 * client knows: which open views ("visits") must not mark anything read
 * again until the user leaves them, and where each visit shows New.
 */

/** What one open view shows: a timeline (channel, DM, Hermes task or General) or one reply thread. */
export interface UnreadView {
  conversationId: string;
  /** Hermes task of a timeline; null for a channel, a DM or Hermes General. */
  threadId: string | null;
  /** Root of the reply thread shown in the thread panel; null for a timeline. */
  rootMessageId: string | null;
}

interface HeldAnchor {
  anchor: UnreadAnchor;
  /** Shown before the server answered; a failed request takes it back. */
  provisional: boolean;
  /** The confirmed mark of the same scope that a provisional one replaced. */
  replaced: HeldAnchor | null;
}

interface Visit {
  view: UnreadView;
  /** Marks made while this view is open: its reads stay off for them until it closes. */
  held: HeldAnchor[];
  /** The New divider: taken when the view opened, or from a mark made while it is open. */
  divider: string | null;
  /** The divider before a provisional mark replaced it. */
  dividerBefore: string | null;
}

interface ManualUnreadState {
  visits: Record<string, Visit>;
}

export const useManualUnreadStore = create<ManualUnreadState>()(() => ({ visits: {} }));

const sameScope = (a: UnreadAnchor, b: UnreadAnchor) =>
  a.conversationId === b.conversationId
  && (a.parentMessageId !== null || b.parentMessageId !== null
    ? a.parentMessageId === b.parentMessageId
    : a.threadId === b.threadId);

/** The anchor marks the scope this view shows (so its divider belongs here). */
export function anchorOwnedBy(view: UnreadView, anchor: UnreadAnchor) {
  if (anchor.conversationId !== view.conversationId) return false;
  return view.rootMessageId
    ? anchor.parentMessageId === view.rootMessageId
    : anchor.parentMessageId === null && anchor.threadId === view.threadId;
}

/**
 * The view can show messages the anchor made unread: its own scope, and a
 * reply also sent to the conversation, which is one unread row for both the
 * timeline and its reply thread.
 */
function anchorTouches(view: UnreadView, anchor: UnreadAnchor) {
  return anchor.conversationId === view.conversationId;
}

/** The message is one the anchor made unread (or a later one of the same scope). */
export function anchorCovers(anchor: UnreadAnchor, message: Pick<ChatMessage,
  "conversationId" | "threadId" | "parentMessageId" | "alsoSentToConversation">) {
  if (message.conversationId !== anchor.conversationId) return false;
  if (anchor.parentMessageId) return message.parentMessageId === anchor.parentMessageId;
  return (message.threadId ?? null) === anchor.threadId
    && (!message.parentMessageId || Boolean(message.alsoSentToConversation));
}

function startVisit(id: string, view: UnreadView) {
  const anchor = useActivityStore.getState().unreadAnchors
    .find((candidate) => anchorOwnedBy(view, candidate));
  useManualUnreadStore.setState((state) => ({
    visits: { ...state.visits, [id]: { view, held: [], divider: anchor?.messageId ?? null, dividerBefore: null } },
  }));
}

function endVisit(id: string) {
  useManualUnreadStore.setState((state) => {
    if (!state.visits[id]) return state;
    const visits = { ...state.visits };
    delete visits[id];
    return { visits };
  });
}

function holdAnchor(anchor: UnreadAnchor, provisional: boolean) {
  useManualUnreadStore.setState((state) => {
    const visits = { ...state.visits };
    for (const [id, visit] of Object.entries(state.visits)) {
      if (!anchorTouches(visit.view, anchor)) continue;
      const owned = anchorOwnedBy(visit.view, anchor);
      const current = visit.held.find((held) => sameScope(held.anchor, anchor)) ?? null;
      const next: HeldAnchor = provisional
        ? { anchor, provisional: true, replaced: current?.provisional ? current.replaced : current }
        : { anchor, provisional: false, replaced: null };
      visits[id] = {
        ...visit,
        held: [...visit.held.filter((held) => held !== current), next],
        divider: owned ? anchor.messageId : visit.divider,
        dividerBefore: owned && provisional ? visit.divider : visit.dividerBefore,
      };
    }
    return { visits };
  });
}

/**
 * A mark that failed: the views it stopped read again (an earlier confirmed
 * mark of the same scope stays held), unless the server confirmed it meanwhile.
 */
function releaseProvisional(anchor: UnreadAnchor) {
  useManualUnreadStore.setState((state) => {
    const visits = { ...state.visits };
    for (const [id, visit] of Object.entries(state.visits)) {
      const held = visit.held.find((candidate) => candidate.provisional
        && candidate.anchor.messageId === anchor.messageId);
      if (!held) continue;
      visits[id] = {
        ...visit,
        held: held.replaced
          ? visit.held.map((candidate) => (candidate === held ? held.replaced! : candidate))
          : visit.held.filter((candidate) => candidate !== held),
        divider: visit.divider === anchor.messageId ? visit.dividerBefore : visit.divider,
        dividerBefore: null,
      };
    }
    return { visits };
  });
}

/**
 * The server marked messages unread for this user: the answer to this
 * client's request, or the realtime event in every client of the user.
 * Idempotent. Open views of that scope stop reading until they close; the
 * badges come from a fresh Activity snapshot, never from the event.
 */
export function applyUnreadAnchor(anchor: UnreadAnchor) {
  holdAnchor({
    conversationId: anchor.conversationId,
    messageId: anchor.messageId,
    threadId: anchor.threadId ?? null,
    parentMessageId: anchor.parentMessageId ?? null,
  }, false);
  void useActivityStore.getState().fetchActivity();
}

/**
 * Marks the message and everything after it in its conversation (or Hermes
 * task, or reply thread) unread for the signed-in user.
 */
export async function markMessageUnread(message: Pick<ChatMessage,
  "id" | "conversationId" | "threadId" | "parentMessageId">) {
  const token = useAuthStore.getState().token;
  if (!isAuthenticated(token)) throw new Error("Not signed in");
  const generation = sessionGeneration();
  const provisional: UnreadAnchor = {
    conversationId: message.conversationId,
    messageId: message.id,
    threadId: message.threadId ?? null,
    parentMessageId: message.parentMessageId ?? null,
  };
  // Stop this client's open views from reading first, then let reads that
  // already started land, so none of them consumes what is marked now.
  holdAnchor(provisional, true);
  try {
    await settleActivityReads();
    const { data, error } = await api.activity
      .conversations({ conversationId: message.conversationId })
      .unread.post({ messageId: message.id }, authHeaders(token));
    if (error || !data) throw new Error(edenErrorMessage(error, "Could not mark as unread"));
    if (generation !== sessionGeneration()) return;
    applyUnreadAnchor(data as UnreadAnchor);
  } catch (error) {
    if (generation === sessionGeneration()) {
      releaseProvisional(provisional);
      // The answer may be lost after the server marked it: show what it holds.
      void useActivityStore.getState().fetchActivity();
    }
    throw error;
  }
}

export interface UnreadVisit {
  /** The view may read: its New divider has been taken from fresh Activity. */
  ready: boolean;
  /** Message ID to show New before, for this visit. */
  divider: string | null;
  /** The view's own scope was marked while it is open: it reads nothing. */
  holdsAll: boolean;
  /** This message must not be marked read by this view now. */
  holds: (message: Pick<ChatMessage, "conversationId" | "threadId" | "parentMessageId" | "alsoSentToConversation">) => boolean;
}

const NOT_READY: UnreadVisit = { ready: false, divider: null, holdsAll: false, holds: () => true };

/**
 * One open view of a timeline or reply thread. Its New divider is taken from
 * the Activity anchors when it opens, before it reads anything; marks made
 * while it stays open keep it from reading until it closes.
 */
export function useUnreadVisit(view: UnreadView | null): UnreadVisit {
  const id = useId();
  const generation = sessionGeneration();
  const conversationId = view?.conversationId ?? null;
  const threadId = view?.threadId ?? null;
  const rootMessageId = view?.rootMessageId ?? null;
  const activityLoaded = useActivityStore((state) => state.loaded);

  useEffect(() => {
    // Normally loaded at sign-in; a view must not wait on it forever. The
    // store keeps its own error, and a failed load still lets reads go on.
    if (!activityLoaded && !useActivityStore.getState().loading) {
      useActivityStore.getState().fetchActivity().catch(() => {});
    }
  }, [activityLoaded, generation]);

  useEffect(() => {
    if (!conversationId || !activityLoaded) return;
    startVisit(id, { conversationId, threadId, rootMessageId });
    return () => endVisit(id);
  }, [activityLoaded, conversationId, generation, id, rootMessageId, threadId]);

  const visit = useManualUnreadStore((state) => state.visits[id]);
  return useMemo(() => {
    if (!visit || visit.view.conversationId !== conversationId
      || visit.view.threadId !== threadId || visit.view.rootMessageId !== rootMessageId) return NOT_READY;
    const anchors = visit.held.map((held) => held.anchor);
    return {
      ready: true,
      divider: visit.divider,
      holdsAll: anchors.some((anchor) => anchorOwnedBy(visit.view, anchor)),
      holds: (message) => anchors.some((anchor) => anchorCovers(anchor, message)),
    };
  }, [conversationId, rootMessageId, threadId, visit]);
}

onSessionReset(() => useManualUnreadStore.setState({ visits: {} }));
