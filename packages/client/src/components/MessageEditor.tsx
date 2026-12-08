import { useQueryClient } from "@tanstack/react-query";
import type { ChatMessage, MessageEdit } from "@thechat/shared";
import { trimInputParts } from "@thechat/shared";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import {
  composerFromStoredParts,
  composerFromText,
  messageRequestBody,
  sameComposerDocument,
  type ComposerDocument,
} from "../lib/composer-parts";
import { authHeaders, edenErrorMessage, edenErrorStatus } from "../lib/eden";
import { sessionGeneration } from "../lib/session-boundary";
import { wsEvents } from "../lib/ws-events";
import { useAuthStore } from "../stores/auth";
import type { MentionUser } from "./MentionList";
import { MESSAGE_TOOLBAR_QUERY } from "./MessageActionsToolbar";
import { useMediaQuery } from "./ResponsiveShell";
import { RichInput, type RichInputHandle } from "./RichInput";
import { showToast } from "./Toast";
import { buttonClass } from "./ui";

/** Shown when the edited text is empty: removing a message is what Delete is for. */
export const EMPTY_EDIT_TEXT = "A message can't be empty. To remove it, delete the message instead.";
const ERROR_TOAST_MS = 4000;
const NO_MENTIONS: MentionUser[] = [];

export type EditOutcome =
  | { kind: "saved"; edit: MessageEdit }
  | { kind: "gone" }
  | { kind: "failed"; message: string };

/** PATCH the message's body. Only the text changes; files, thread and author stay. */
export async function saveMessageEdit(message: ChatMessage, document: ComposerDocument): Promise<EditOutcome> {
  const token = useAuthStore.getState().token;
  try {
    const { data, error } = await api
      .messages({ conversationId: message.conversationId })({ messageId: message.id })
      .patch(messageRequestBody(document), authHeaders(token));
    if (!error && data && typeof data === "object" && "messageId" in data) {
      return { kind: "saved", edit: data as MessageEdit };
    }
    if (edenErrorStatus(error) === 404) return { kind: "gone" };
    return { kind: "failed", message: edenErrorMessage(error, "Could not save your edit. Try again.") };
  } catch {
    return { kind: "failed", message: "Could not reach the server. Check your connection and try again." };
  }
}

/** The editor's starting value: the stored parts (mentions stay mentions), else the text. */
function editorValue(message: ChatMessage): ComposerDocument {
  if (message.contentFormat === "parts-v1" && message.parts) {
    return composerFromStoredParts(message.parts as Parameters<typeof composerFromStoredParts>[0]);
  }
  return composerFromText(message.content ?? "");
}

const trimmed = (document: ComposerDocument): ComposerDocument => ({
  ...document,
  parts: trimInputParts(document.parts),
});

interface MessageEditorProps {
  message: ChatMessage;
  mentions?: MentionUser[];
  /** Saved, cancelled, unchanged or gone: the row shows the message again. */
  onClose: () => void;
}

/**
 * A message's text in the composer's editor, in place of the message. Enter
 * saves (a new line on touch keyboards, as in the composer), Escape cancels,
 * and Save and Cancel are buttons for touch. Empty text is refused; an
 * unchanged text saves nothing; a failed save keeps the editor and the text.
 */
export function MessageEditor({ message, mentions, onClose }: MessageEditorProps) {
  const queryClient = useQueryClient();
  const inputRef = useRef<RichInputHandle>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  // What the editor showed when it opened, as the editor writes it: "no
  // change" compares like with like, also for older plain-text messages.
  const baseline = useRef<ComposerDocument | null>(null);
  const latest = useRef<ComposerDocument | null>(null);
  const [initialValue] = useState(() => editorValue(message));
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const keyboardHints = useMediaQuery(MESSAGE_TOOLBAR_QUERY);
  // Up arrow came from a composer: Enter or Escape returns there.
  const [returnFocus] = useState(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && active.closest("[data-composer]") ? active : null;
  });

  const close = () => {
    onClose();
    if (returnFocus?.isConnected && boxRef.current?.contains(document.activeElement)) {
      returnFocus.focus({ preventScroll: true });
    }
  };

  // Keep the editor in view, also when an on-screen keyboard takes the
  // bottom of the screen.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    box.scrollIntoView({ block: "nearest" });
    const viewport = window.visualViewport;
    if (!viewport) return;
    const onResize = () => {
      if (box.contains(document.activeElement)) box.scrollIntoView({ block: "nearest" });
    };
    viewport.addEventListener("resize", onResize);
    return () => viewport.removeEventListener("resize", onResize);
  }, []);

  const save = async (document: ComposerDocument): Promise<boolean> => {
    if (busyRef.current) return false;
    if (document.parts.length === 0) {
      setNotice({ error: false, text: EMPTY_EDIT_TEXT });
      return false;
    }
    if (baseline.current && sameComposerDocument(trimmed(baseline.current), document)) {
      close();
      return false;
    }
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    const generation = sessionGeneration();
    const outcome = await saveMessageEdit(message, document);
    if (generation !== sessionGeneration()) return false;
    busyRef.current = false;
    setBusy(false);
    switch (outcome.kind) {
      case "saved":
        // The same path as the server's event, which then changes nothing.
        wsEvents.emit("ws:message_edited", outcome.edit);
        close();
        break;
      case "gone":
        close();
        void queryClient.invalidateQueries({ queryKey: ["messages", message.conversationId] });
        void queryClient.invalidateQueries({ queryKey: ["message-thread", message.conversationId] });
        showToast("This message was deleted", ERROR_TOAST_MS);
        break;
      case "failed":
        setNotice({ error: true, text: outcome.message });
        inputRef.current?.focus();
    }
    // The editor keeps its text; it closes on success.
    return false;
  };

  return (
    <div
      ref={boxRef}
      data-message-editor=""
      // The @ menu opens above this box, like the composer's.
      data-composer=""
      aria-busy={busy || undefined}
      className="mb-1 mt-1 rounded-xl border border-border-focus bg-raised shadow-input"
    >
      <RichInput
        ref={inputRef}
        initialValue={initialValue}
        mentions={mentions ?? NO_MENTIONS}
        ariaLabel="Edit message"
        placeholder="Edit message"
        autoFocus
        onChange={(document) => {
          // The editor also reports unchanged text (on re-renders): only a
          // real change, typing after the empty-text hint, takes the hint away.
          const previous = latest.current;
          latest.current = document;
          baseline.current ??= document;
          if (previous && !sameComposerDocument(previous, document)) {
            setNotice((current) => (current && !current.error ? null : current));
          }
        }}
        onSubmit={save}
        onEmptySubmitAttempt={() => {
          setNotice({ error: false, text: EMPTY_EDIT_TEXT });
          return false;
        }}
        onEscape={close}
        contentClassName="message-editor-content"
      />
      {notice && (
        <p
          data-message-editor-notice={notice.error ? "error" : "hint"}
          role={notice.error ? "alert" : "status"}
          className={`m-0 px-4 pb-1 text-[0.786rem] leading-5 ${notice.error ? "text-error-bright" : "text-text-muted"}`}
        >
          {notice.text}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 px-2 pb-2">
        {keyboardHints && (
          <span className="mr-auto pl-2 text-[0.714rem] text-text-dimmed">
            Enter to save · Esc to cancel · Shift+Enter for a new line
          </span>
        )}
        <button type="button" className={buttonClass("ghost", "sm")} onClick={close}>
          Cancel
        </button>
        {/* Not disabled while it runs: that would drop the focus. */}
        <button
          type="button"
          aria-disabled={busy || undefined}
          className={`${buttonClass("primary", "sm")} aria-disabled:cursor-wait aria-disabled:opacity-70`}
          onClick={() => inputRef.current?.submit()}
        >
          {busy ? "Saving..." : "Save"}
        </button>
      </div>
    </div>
  );
}
