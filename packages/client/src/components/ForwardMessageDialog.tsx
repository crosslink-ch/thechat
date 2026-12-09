import * as Dialog from "@radix-ui/react-dialog";
import { useQuery } from "@tanstack/react-query";
import type { ChatMessage, ConversationDetail, SearchDestination } from "@thechat/shared";
import { Check, Forward, Hash, Lock, Paperclip, Search, ShieldAlert, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { create } from "zustand";
import { cacheIncomingMessage } from "../hooks/useChannelChat";
import { conversationDetailQueryKey, fetchConversationDetail } from "../hooks/useConversationDetail";
import { api } from "../lib/api";
import { authHeaders, edenErrorMessage, edenErrorStatus } from "../lib/eden";
import { queryClient } from "../lib/query-client";
import { destinationKey, destinationName, rankDestinations } from "../lib/search";
import { openDirectConversationId } from "../lib/search-api";
import { openSearchLocation } from "../lib/search-navigation";
import { onSessionReset, sessionGeneration } from "../lib/session-boundary";
import { useAuthStore } from "../stores/auth";
import { useConversationsStore } from "../stores/conversations";
import { useRecentLocationsStore } from "../stores/recent-locations";
import { useSearchDirectoryStore } from "../stores/search-directory";
import { useWorkspacesStore } from "../stores/workspaces";
import { Avatar } from "./Avatar";
import { forwardCardClass, ForwardedHeader } from "./ForwardedMessageCard";
import { MESSAGE_TOOLBAR_QUERY } from "./MessageActionsToolbar";
import { useMediaQuery } from "./ResponsiveShell";
import { showToast } from "./Toast";
import { buttonClass, dialogContentClass, dialogOverlayClass, dialogTitleClass, iconButtonClass, inputClass } from "./ui";

/** A channel or a person (their DM) of the source's workspace. */
export type ForwardDestination = Extract<SearchDestination, { kind: "channel" | "person" }>;

/** One user action: retries send exactly this, with the same key. */
export interface ForwardCommand {
  key: string;
  sourceConversationId: string;
  sourceMessageId: string;
  destination: ForwardDestination;
  comment: string;
}

export type ForwardOutcome =
  | { kind: "sent"; message: ChatMessage; destination: ForwardDestination }
  /** No answer, or the server could not finish (5xx): the same command may be sent again. */
  | { kind: "uncertain"; error: string; destination: ForwardDestination }
  | { kind: "failed"; error: string };

type ForwardRun =
  | { state: "sending" }
  | { state: "failed"; error: string; retryable: boolean };

interface ForwardStore {
  message: ChatMessage | null;
  open: boolean;
  /** Each request starts the dialog afresh; closing keeps the message for the closing animation. */
  requestId: number;
  /** The command the open dialog sent last (its result shows there, not as a toast). */
  shownKey: string | null;
  runs: Record<string, ForwardRun>;
  /** The forward of a source message still being sent: reopening the dialog shows it, not a second Forward. */
  sending: Record<string, ForwardCommand>;
  /** An uncertain forward per source message: forwarding it again resumes it with the same key. */
  unfinished: Record<string, ForwardCommand>;
}

const initialState = (): ForwardStore => ({
  message: null,
  open: false,
  requestId: 0,
  shownKey: null,
  runs: {},
  sending: {},
  unfinished: {},
});

const useForwardStore = create<ForwardStore>()(initialState);
onSessionReset(() => useForwardStore.setState(initialState()));

const RESULT_TOAST_MS = 6000;
const ERROR_TOAST_MS = 5000;
const UNCERTAIN_TEXT =
  "The message may not have arrived. Press Try again to finish it; it will not be posted twice.";

/** Open the Forward dialog for a saved message. */
export function requestMessageForward(message: ChatMessage) {
  useForwardStore.setState((state) => ({
    message,
    open: true,
    shownKey: state.sending[message.id]?.key ?? null,
    requestId: state.requestId + 1,
  }));
}

function newKey() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Send one forward: the server copies the text and files itself (for files
 * that can take up to about a minute). A person without a DM yet gets one
 * first. Network loss and 5xx answers are uncertain: the same command, with
 * the same key, may be sent again without a second message appearing.
 */
export async function sendForward(command: ForwardCommand): Promise<ForwardOutcome> {
  const token = useAuthStore.getState().token;
  let destination = command.destination;
  if (!destination.conversationId && destination.kind === "person") {
    try {
      const conversationId = await openDirectConversationId(destination.workspaceId, destination.userId);
      useSearchDirectoryStore
        .getState()
        .rememberDirectConversation(destination.workspaceId, destination.userId, conversationId);
      destination = { ...destination, conversationId };
    } catch (error) {
      return { kind: "failed", error: error instanceof Error ? error.message : "Could not open the conversation" };
    }
  }
  try {
    const { data, error } = await api
      .messages({ conversationId: command.sourceConversationId })({ messageId: command.sourceMessageId })
      .forward.post(
        {
          destinationConversationId: destination.conversationId!,
          clientMessageId: command.key,
          ...(command.comment ? { comment: command.comment } : {}),
        },
        authHeaders(token),
      );
    if (!error && data && typeof data === "object" && "id" in data) {
      return { kind: "sent", message: data as unknown as ChatMessage, destination };
    }
    const status = edenErrorStatus(error);
    if (status === undefined || status >= 500) {
      return { kind: "uncertain", error: edenErrorMessage(error, "The server could not finish the forward."), destination };
    }
    return { kind: "failed", error: edenErrorMessage(error, "Could not forward the message.") };
  } catch {
    return { kind: "uncertain", error: "Could not reach the server.", destination };
  }
}

function destinationLabel(destination: ForwardDestination) {
  return destination.kind === "channel" ? `#${destinationName(destination)}` : destinationName(destination);
}

/**
 * Runs a forward outside the dialog, so closing the dialog loses nothing:
 * the result shows in the dialog while it is open on this command, and as a
 * toast otherwise (success always, with a way to go there).
 */
export async function startForward(command: ForwardCommand) {
  const generation = sessionGeneration();
  const setRun = (run: ForwardRun | null) =>
    useForwardStore.setState((state) => {
      const runs = { ...state.runs };
      if (run) runs[command.key] = run;
      else delete runs[command.key];
      return { runs };
    });
  setRun({ state: "sending" });
  useForwardStore.setState((state) => ({ sending: { ...state.sending, [command.sourceMessageId]: command } }));
  const outcome = await sendForward(command);
  if (generation !== sessionGeneration()) return;
  useForwardStore.setState((state) => {
    const sending = { ...state.sending };
    delete sending[command.sourceMessageId];
    return { sending };
  });
  const store = useForwardStore.getState();
  const shown = store.open && store.shownKey === command.key;
  const unfinished = { ...store.unfinished };
  switch (outcome.kind) {
    case "sent": {
      delete unfinished[command.sourceMessageId];
      useForwardStore.setState({ unfinished, ...(shown ? { open: false, shownKey: null } : {}) });
      setRun(null);
      // Also when this client's realtime connection is down; the server's
      // event for the same message changes nothing afterwards.
      cacheIncomingMessage(queryClient, outcome.message, command.key);
      const { destination, message } = outcome;
      showToast(`Forwarded to ${destinationLabel(destination)}`, RESULT_TOAST_MS, {
        label: "Open",
        run: () =>
          void openSearchLocation({
            workspaceId: destination.workspaceId,
            conversationId: message.conversationId,
            conversationType: destination.kind === "channel" ? "group" : "direct",
            messageId: message.id,
          }).catch(() => undefined),
      });
      return;
    }
    case "uncertain":
      // Keep the command (with its DM, once resolved) for Try again.
      unfinished[command.sourceMessageId] = { ...command, destination: outcome.destination };
      useForwardStore.setState({ unfinished });
      setRun({ state: "failed", error: `${outcome.error} ${UNCERTAIN_TEXT}`, retryable: true });
      if (!shown) {
        showToast(
          `Could not forward the message to ${destinationLabel(command.destination)}. Forward it again to finish.`,
          ERROR_TOAST_MS,
        );
      }
      return;
    case "failed":
      delete unfinished[command.sourceMessageId];
      useForwardStore.setState({ unfinished });
      setRun({ state: "failed", error: outcome.error, retryable: false });
      if (!shown) showToast(`Could not forward the message: ${outcome.error}`, ERROR_TOAST_MS);
  }
}

/** The dialog, mounted once; message rows ask for it with requestMessageForward. */
export function ForwardMessageDialogHost() {
  const message = useForwardStore((state) => state.message);
  const open = useForwardStore((state) => state.open);
  const requestId = useForwardStore((state) => state.requestId);
  if (!message) return null;
  return (
    <ForwardMessageDialog
      key={requestId}
      message={message}
      open={open}
      onClose={() => useForwardStore.setState({ open: false, shownKey: null })}
    />
  );
}

/** A source in a private channel or a DM: people in the destination will see what was private. */
export function privateSourceWarning(source: Pick<ConversationDetail, "type" | "isPrivate">) {
  if (source.type === "direct") {
    return "This message is from a direct message. Everyone in the conversation you forward it to will see its text and files.";
  }
  if (source.isPrivate) {
    return "This message is from a private channel. Everyone in the conversation you forward it to will see its text and files.";
  }
  return null;
}

/**
 * The channels and DMs of one workspace the user can post in: no archived
 * channels, no Hermes tasks. People without a DM yet get one when chosen.
 */
export function forwardDestinations(
  directory: readonly SearchDestination[],
  workspaceId: string,
  activeWorkspace: { id: string; channels: { id: string; archivedAt: string | null }[] } | null,
  knownDirect: Record<string, string>,
): ForwardDestination[] {
  const liveChannels =
    activeWorkspace?.id === workspaceId ? new Map(activeWorkspace.channels.map((channel) => [channel.id, channel])) : null;
  const result: ForwardDestination[] = [];
  for (const destination of directory) {
    if (destination.workspaceId !== workspaceId) continue;
    if (destination.kind === "channel") {
      if (liveChannels?.get(destination.conversationId)?.archivedAt) continue;
      result.push(destination);
    } else if (destination.kind === "person") {
      const conversationId = destination.conversationId ?? (liveChannels ? knownDirect[destination.userId] : undefined) ?? null;
      result.push({ ...destination, conversationId });
    }
  }
  const byName = (a: ForwardDestination, b: ForwardDestination) =>
    destinationName(a).localeCompare(destinationName(b), undefined, { sensitivity: "base" });
  return [
    ...result.filter((destination) => destination.kind === "channel").sort(byName),
    ...result.filter((destination) => destination.kind === "person").sort(byName),
  ];
}

function ForwardMessageDialog({ message, open, onClose }: { message: ChatMessage; open: boolean; onClose: () => void }) {
  const token = useAuthStore((state) => state.token);
  const source = useQuery({
    queryKey: conversationDetailQueryKey(message.conversationId),
    queryFn: () => fetchConversationDetail(message.conversationId, token),
    staleTime: 60_000,
  });
  const directory = useSearchDirectoryStore((state) => state.destinations);
  const directoryLoaded = useSearchDirectoryStore((state) => state.loaded);
  const directoryError = useSearchDirectoryStore((state) => state.error);
  const activeWorkspace = useWorkspacesStore((state) => state.activeWorkspace);
  const knownDirect = useConversationsStore((state) => state.directConversationIdsByUserId);
  const recent = useRecentLocationsStore((state) => state.keys);
  const hoverDevice = useMediaQuery(MESSAGE_TOOLBAR_QUERY);

  // A forward of this message still being sent shows its progress; one
  // that may not have arrived resumes with its key.
  const [inFlight] = useState(() => useForwardStore.getState().sending[message.id] ?? null);
  const [unfinished] = useState(() => useForwardStore.getState().unfinished[message.id] ?? null);
  const resumed = inFlight ?? unfinished;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ForwardDestination | null>(resumed?.destination ?? null);
  const [comment, setComment] = useState(resumed?.comment ?? "");
  const [runKey, setRunKey] = useState<string | null>(inFlight?.key ?? null);
  const run = useForwardStore((state) => (runKey ? state.runs[runKey] : undefined));
  const sending = run?.state === "sending";
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void useSearchDirectoryStore.getState().ensure();
  }, []);

  const workspaceId = source.data?.workspaceId ?? null;
  const destinations = useMemo(
    () => (workspaceId ? forwardDestinations(directory, workspaceId, activeWorkspace, knownDirect) : []),
    [directory, workspaceId, activeWorkspace, knownDirect],
  );
  const shown = useMemo(() => {
    const text = query.trim();
    if (!text) {
      // Recent places first, then every channel and person.
      const recentOrder = new Map(recent.map((key, index) => [key, index]));
      const rank = (destination: ForwardDestination) =>
        destination.conversationId ? recentOrder.get(destination.conversationId) ?? Infinity : Infinity;
      return [...destinations].sort((a, b) => rank(a) - rank(b));
    }
    return rankDestinations(destinations, text, { limit: 50 }) as ForwardDestination[];
  }, [destinations, query, recent]);

  const warning = source.data ? privateSourceWarning(source.data) : null;
  const unfinishedMatches =
    unfinished !== null &&
    selected !== null &&
    destinationKey(unfinished.destination) === destinationKey(selected) &&
    unfinished.comment === comment.trim();
  const retryable = run?.state === "failed" ? run.retryable : unfinishedMatches;
  const ready = Boolean(source.data && selected) && !sending;

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!ready || !selected) return;
    // The same command after an uncertain try keeps its key: no second message.
    const pending = useForwardStore.getState().unfinished[message.id];
    const same =
      pending &&
      destinationKey(pending.destination) === destinationKey(selected) &&
      pending.comment === comment.trim();
    const command: ForwardCommand = same
      ? pending
      : {
          key: newKey(),
          sourceConversationId: message.conversationId,
          sourceMessageId: message.id,
          destination: selected,
          comment: comment.trim(),
        };
    setRunKey(command.key);
    useForwardStore.setState({ shownKey: command.key });
    void startForward(command);
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("[data-forward-destination]") ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = buttons[Math.max(0, Math.min(buttons.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
    next?.focus();
    next?.click();
  };

  const files = message.attachments ?? [];
  const previewText = (message.content || message.forwarded?.text || "").trim();
  const status = sending
    ? files.length > 0
      ? "Forwarding... Copying the files can take up to a minute. You can close this window; you will be told when it is done."
      : "Forwarding..."
    : null;

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className={`z-50 ${dialogOverlayClass}`} />
        <Dialog.Content
          asChild
          data-forward-dialog=""
          aria-busy={sending || undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            // A phone keyboard would cover the list: focus the search only with a mouse.
            if (hoverDevice) searchRef.current?.focus();
          }}
        >
          <form
            onSubmit={submit}
            className={`fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-[480px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden ${dialogContentClass}`}
          >
            <div className="flex shrink-0 items-start gap-3 px-5 pb-3 pt-5">
              <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
                <Forward size={18} aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <Dialog.Title asChild>
                  <h2 className={dialogTitleClass}>Forward message</h2>
                </Dialog.Title>
                <Dialog.Description asChild>
                  <p className="mt-1 text-[0.857rem] leading-5 text-text-muted">
                    Post a copy in another channel or direct message. Changes to the original will not change the copy.
                  </p>
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button type="button" className={`-mr-1.5 -mt-1 ${iconButtonClass("md")}`} aria-label="Close dialog">
                  <X size={16} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-1">
              {warning && (
                <p
                  data-forward-warning=""
                  className="m-0 mb-3 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-bg px-3 py-2 text-[0.857rem] leading-5 text-warning-text"
                >
                  <ShieldAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
                  <span>{warning}</span>
                </p>
              )}

              <figure data-forward-preview="" className={`m-0 mb-3 w-full ${forwardCardClass}`}>
                <ForwardedHeader
                  forwarded={{
                    senderName: message.senderName,
                    createdAt: message.createdAt,
                    sourceKind: !source.data
                      ? "dm"
                      : source.data.type === "direct"
                        ? "dm"
                        : source.data.isPrivate
                          ? "private_channel"
                          : "public_channel",
                    conversationName: source.data?.type === "group" ? source.data.title || source.data.name : null,
                  }}
                />
                {previewText && (
                  <p className="m-0 line-clamp-4 whitespace-pre-wrap break-words text-[0.857rem] leading-[1.45] text-text-secondary [overflow-wrap:anywhere]">
                    {previewText}
                  </p>
                )}
                {files.length > 0 && (
                  <p className="m-0 mt-0.5 flex items-center gap-1 truncate text-[0.786rem] text-text-muted">
                    <Paperclip size={12} aria-hidden="true" className="shrink-0" />
                    <span className="truncate">
                      {files.length === 1 ? files[0]!.fileName : `${files.length} files`}
                    </span>
                  </p>
                )}
              </figure>

              <label className="relative block">
                <span className="sr-only">Search channels and people</span>
                <Search
                  size={15}
                  aria-hidden="true"
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-dimmed"
                />
                <input
                  ref={searchRef}
                  type="search"
                  data-forward-search=""
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    // Enter picks the first match instead of sending.
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (shown[0]) setSelected(shown[0]);
                    }
                  }}
                  placeholder="Search channels and people"
                  autoComplete="off"
                  className={`${inputClass} pl-9`}
                />
              </label>
              <div
                ref={listRef}
                role="radiogroup"
                aria-label="Forward to"
                onKeyDown={onListKeyDown}
                className="mt-2 max-h-[14rem] overflow-y-auto rounded-lg border border-border bg-base/60 p-1.5"
              >
                {!directoryLoaded || !source.data ? (
                  <p className="m-0 px-2.5 py-2 text-[0.857rem] text-text-dimmed">
                    {directoryError ?? (source.isError ? "Could not load this conversation." : "Loading...")}
                  </p>
                ) : shown.length === 0 ? (
                  <p className="m-0 px-2.5 py-2 text-[0.857rem] text-text-dimmed">No channel or person matches.</p>
                ) : (
                  shown.map((destination, index) => {
                    const key = destinationKey(destination);
                    const checked = selected !== null && destinationKey(selected) === key;
                    // One tab stop: the chosen row, else the first.
                    const tabStop = checked || (index === 0 && !shown.some((row) => selected && destinationKey(row) === destinationKey(selected)));
                    return (
                      <DestinationRow
                        key={key}
                        destination={destination}
                        checked={checked}
                        tabStop={tabStop}
                        isPrivate={
                          destination.kind === "channel" &&
                          Boolean(activeWorkspace?.channels.find((channel) => channel.id === destination.conversationId)?.isPrivate)
                        }
                        onSelect={() => setSelected(destination)}
                      />
                    );
                  })
                )}
              </div>

              <label className="mt-3 block">
                <span className="mb-1.5 block text-[0.857rem] font-medium text-text-secondary">
                  {selected ? (
                    <>
                      Add a comment for <span data-forward-to="" className="text-text">{destinationLabel(selected)}</span>{" "}
                      (optional)
                    </>
                  ) : (
                    "Add a comment (optional)"
                  )}
                </span>
                <textarea
                  data-forward-comment=""
                  value={comment}
                  onChange={(event) => setComment(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit(event);
                  }}
                  rows={2}
                  placeholder="Say something about it"
                  className={`${inputClass} block max-h-32 min-h-[3.25rem] resize-y`}
                />
              </label>
            </div>

            <div className="shrink-0 px-5 pb-5 pt-3">
              <div aria-live="polite" className="text-[0.857rem] leading-5 text-text-muted">
                {status && <p data-forward-status="" className="m-0 mb-2">{status}</p>}
              </div>
              {run?.state === "failed" && (
                <p role="alert" data-forward-error="" className="m-0 mb-2 text-[0.857rem] leading-5 text-error-bright">
                  {run.error}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Dialog.Close asChild>
                  <button type="button" className={buttonClass("ghost", "md")}>
                    {sending ? "Close" : "Cancel"}
                  </button>
                </Dialog.Close>
                {/* Not disabled while it runs: that would drop the focus. */}
                <button
                  type="submit"
                  data-forward-submit=""
                  aria-disabled={!ready || undefined}
                  className={`${buttonClass("primary", "md")} aria-disabled:cursor-not-allowed aria-disabled:opacity-60 ${
                    sending ? "aria-disabled:cursor-wait" : ""
                  }`}
                >
                  {sending ? "Forwarding..." : retryable ? "Try again" : "Forward"}
                </button>
              </div>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function DestinationRow({
  destination,
  checked,
  tabStop,
  isPrivate,
  onSelect,
}: {
  destination: ForwardDestination;
  checked: boolean;
  tabStop: boolean;
  isPrivate: boolean;
  onSelect: () => void;
}) {
  const name = destinationName(destination);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      data-forward-destination={destinationKey(destination)}
      tabIndex={tabStop ? 0 : -1}
      onClick={onSelect}
      className={`flex w-full cursor-pointer items-center gap-2.5 rounded-md border-none px-2.5 py-1.5 text-left font-[inherit] text-[0.929rem] outline-none transition-colors duration-100 focus-visible:ring-1 focus-visible:ring-border-focus ${
        checked ? "bg-accent/15 text-text" : "bg-transparent text-text-secondary hover:bg-hover hover:text-text"
      }`}
    >
      {destination.kind === "channel" ? (
        <span className="flex size-6 shrink-0 items-center justify-center text-text-dimmed">
          {isPrivate ? <Lock size={14} role="img" aria-label="Private channel" /> : <Hash size={15} aria-hidden="true" />}
        </span>
      ) : (
        <Avatar
          aria-hidden="true"
          name={destination.name}
          colorKey={destination.userId}
          bot={destination.userType === "bot"}
          botAvatar={destination.botAvatar}
          size={24}
          className="size-6 text-[0.714rem]"
        />
      )}
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {checked && <Check size={15} aria-hidden="true" className="shrink-0 text-accent" />}
    </button>
  );
}
