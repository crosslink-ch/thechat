import * as Dialog from "@radix-ui/react-dialog";
import { useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import type { ChatMessage, MessageDeletion, MessageThreadPage } from "@thechat/shared";
import { MessageSquareOff, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { create } from "zustand";
import { messageThreadQueryKey } from "../hooks/useMessageThread";
import { api } from "../lib/api";
import { authHeaders, edenErrorMessage, edenErrorStatus } from "../lib/eden";
import { formatFullMessageTimestamp } from "../lib/message-timestamp";
import { onSessionReset, sessionGeneration } from "../lib/session-boundary";
import { wsEvents } from "../lib/ws-events";
import { useAuthStore } from "../stores/auth";
import { showToast } from "./Toast";
import { buttonClass, dialogContentClass, dialogOverlayClass, dialogTitleClass, iconButtonClass } from "./ui";

/** The server's answer when other people replied in the message's thread. */
const OTHERS_REPLIED_CODE = "THREAD_HAS_OTHER_REPLIES";
/** Why a thread's first message cannot go. */
export const OTHERS_REPLIED_TEXT = "Others have replied in this thread, so it cannot be deleted. You can edit it instead.";
/** Error toasts are sentences: give them time to be read. */
const ERROR_TOAST_MS = 4000;

interface DeleteDialogState {
  message: ChatMessage | null;
  open: boolean;
  /** Each request starts the dialog afresh; closing keeps the message for the closing animation. */
  requestId: number;
}

const useDeleteDialogStore = create<DeleteDialogState>()(() => ({ message: null, open: false, requestId: 0 }));
onSessionReset(() => useDeleteDialogStore.setState({ message: null, open: false }));

/** Ask to delete one of the signed-in user's messages for everyone (opens the confirmation). */
export function requestMessageDeletion(message: ChatMessage) {
  useDeleteDialogStore.setState((state) => ({ message, open: true, requestId: state.requestId + 1 }));
}

export type DeleteOutcome =
  | { kind: "deleted"; deletion: MessageDeletion }
  | { kind: "others-replied" }
  | { kind: "gone" }
  | { kind: "failed"; message: string };

export async function deleteMessageForEveryone(message: ChatMessage): Promise<DeleteOutcome> {
  const token = useAuthStore.getState().token;
  try {
    const { data, error } = await api
      .messages({ conversationId: message.conversationId })({ messageId: message.id })
      .delete(undefined, authHeaders(token));
    if (!error && data && "ok" in data && data.ok) {
      return {
        kind: "deleted",
        deletion: {
          conversationId: data.conversationId,
          messageId: data.messageId,
          deletedMessageIds: data.deletedMessageIds,
          threadId: data.threadId,
          parentMessageId: data.parentMessageId,
          rootThread: data.rootThread,
        },
      };
    }
    const status = edenErrorStatus(error);
    const body = (error as { value?: unknown } | null)?.value;
    if (status === 409 && body && typeof body === "object" && (body as { code?: unknown }).code === OTHERS_REPLIED_CODE) {
      return { kind: "others-replied" };
    }
    if (status === 404) return { kind: "gone" };
    return { kind: "failed", message: edenErrorMessage(error, "Could not delete the message. Try again.") };
  } catch {
    return { kind: "failed", message: "Could not reach the server. Check your connection and try again." };
  }
}

/**
 * Replies this client has seen in the message's thread: its summary (the
 * most recent repliers), the loaded thread and replies also sent to the
 * conversation. Absence proves nothing; the server decides.
 */
function knownReplies(queryClient: QueryClient, message: ChatMessage) {
  if (message.parentMessageId) return { othersReplied: false, count: 0 };
  const isOther = (id: string, type?: string) => id !== message.senderId && type !== "bot";
  const thread = queryClient.getQueryData<InfiniteData<MessageThreadPage>>(
    messageThreadQueryKey(message.conversationId, message.id),
  );
  const summaries = [message.thread, thread?.pages[0]?.root.thread];
  const replies = [
    ...(thread?.pages.flatMap((page) => page.replies) ?? []),
    ...queryClient
      .getQueriesData<InfiniteData<{ messages: ChatMessage[] }>>({ queryKey: ["messages", message.conversationId] })
      .flatMap(([, window]) => window?.pages?.flatMap((page) => page.messages) ?? [])
      .filter((candidate) => candidate.parentMessageId === message.id),
  ].filter((reply) => !reply.id.startsWith("optimistic:"));
  return {
    othersReplied:
      summaries.some((summary) => summary?.participants.some((person) => isOther(person.id, person.type))) ||
      replies.some((reply) => isOther(reply.senderId, reply.senderType)),
    count: Math.max(0, ...summaries.map((summary) => summary?.replyCount ?? 0)),
  };
}

/** The confirmation, mounted once; message rows ask for it with requestMessageDeletion. */
export function DeleteMessageDialogHost() {
  const { message, open, requestId } = useDeleteDialogStore();
  if (!message) return null;
  return (
    <DeleteMessageDialog
      key={requestId}
      message={message}
      open={open}
      onClose={() => useDeleteDialogStore.setState({ open: false })}
    />
  );
}

function DeleteMessageDialog({ message, open, onClose }: { message: ChatMessage; open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  // Decided when the dialog opens, from what this client has loaded.
  const [known] = useState(() => knownReplies(queryClient, message));
  const [refused, setRefused] = useState(false);
  const [busy, setBusy] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const othersReplied = known.othersReplied || refused;

  // The server's refusal swaps the confirmation for the explanation.
  useEffect(() => {
    if (refused) okRef.current?.focus();
  }, [refused]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || othersReplied) return;
    setBusy(true);
    const generation = sessionGeneration();
    const outcome = await deleteMessageForEveryone(message);
    if (generation !== sessionGeneration()) return;
    setBusy(false);
    switch (outcome.kind) {
      case "deleted":
        // Also when this client's realtime connection is down; the server's
        // event for the same deletion changes nothing afterwards.
        wsEvents.emit("ws:message_deleted", outcome.deletion);
        onClose();
        showToast("Message deleted");
        return;
      case "others-replied":
        setRefused(true);
        return;
      case "gone":
        // Deleted elsewhere while this client missed the event: show what is there.
        onClose();
        void queryClient.invalidateQueries({ queryKey: ["messages", message.conversationId] });
        void queryClient.invalidateQueries({ queryKey: ["message-thread", message.conversationId] });
        showToast("This message was already deleted", ERROR_TOAST_MS);
        return;
      case "failed":
        onClose();
        showToast(outcome.message, ERROR_TOAST_MS);
    }
  };

  const replies = known.count;
  const Icon = othersReplied ? MessageSquareOff : Trash2;
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={`z-50 ${dialogOverlayClass}`} />
        <Dialog.Content
          asChild
          data-delete-dialog={othersReplied ? "others-replied" : "confirm"}
          onOpenAutoFocus={(event) => {
            // Cancel is the safe default.
            event.preventDefault();
            (othersReplied ? okRef : cancelRef).current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <form
            onSubmit={submit}
            className={`fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-[440px] -translate-x-1/2 -translate-y-1/2 overflow-hidden ${dialogContentClass}`}
          >
            <div className="flex items-start gap-3 px-5 pb-3 pt-5">
              <div
                className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${
                  othersReplied ? "bg-accent/10 text-accent" : "bg-error/10 text-error-bright"
                }`}
              >
                <Icon size={18} aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <Dialog.Title asChild>
                  <h2 className={dialogTitleClass}>
                    {othersReplied ? "This message can't be deleted" : "Delete message?"}
                  </h2>
                </Dialog.Title>
                <Dialog.Description asChild>
                  <p className="mt-1 text-[0.857rem] leading-5 text-text-muted">
                    {othersReplied
                      ? OTHERS_REPLIED_TEXT
                      : "It will be deleted for everyone in this conversation, along with its reactions and files. This can't be undone."}
                  </p>
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-disabled={busy || undefined}
                  className={`-mr-1.5 -mt-1 ${iconButtonClass("md")}`}
                  aria-label="Close dialog"
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            <div className="px-5 pb-1">
              <MessagePreview message={message} />
              {!othersReplied && replies > 0 && (
                <p data-delete-replies className="mt-3 text-[0.857rem] font-medium leading-5 text-text-secondary">
                  {replies === 1
                    ? "The reply in its thread is deleted with it."
                    : `The ${replies} replies in its thread are deleted with it.`}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2 px-5 pb-5 pt-4">
              {othersReplied ? (
                <Dialog.Close asChild>
                  <button ref={okRef} type="button" className={buttonClass("secondary", "md")}>
                    OK
                  </button>
                </Dialog.Close>
              ) : (
                <>
                  <Dialog.Close asChild>
                    <button
                      ref={cancelRef}
                      type="button"
                      aria-disabled={busy || undefined}
                      className={buttonClass("ghost", "md")}
                    >
                      Cancel
                    </button>
                  </Dialog.Close>
                  {/* Not disabled while it runs: that would drop the focus. */}
                  <button
                    type="submit"
                    aria-disabled={busy || undefined}
                    className={`${buttonClass("danger", "md")} aria-disabled:cursor-wait aria-disabled:opacity-70`}
                  >
                    {busy ? "Deleting..." : "Delete for everyone"}
                  </button>
                </>
              )}
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Which message the dialog is about: author, time, text and files. */
function MessagePreview({ message }: { message: ChatMessage }) {
  const files = message.attachments ?? [];
  const text = message.content.trim();
  return (
    <figure
      data-delete-preview
      className="m-0 max-h-40 overflow-hidden rounded-[10px] border border-border bg-raised px-3 py-2 text-[0.929rem]"
    >
      <figcaption className="flex items-baseline gap-2">
        <span className="font-semibold text-text">{message.senderName}</span>
        <time dateTime={message.createdAt} className="text-[0.714rem] text-text-dimmed">
          {formatFullMessageTimestamp(message.createdAt)}
        </time>
      </figcaption>
      {text && <p className="m-0 mt-0.5 line-clamp-4 whitespace-pre-wrap break-words text-text-secondary">{text}</p>}
      {files.length > 0 && (
        <p className="m-0 mt-0.5 truncate text-[0.857rem] text-text-muted">
          {files.length === 1 ? files[0]!.fileName : `${files.length} files`}
        </p>
      )}
    </figure>
  );
}
