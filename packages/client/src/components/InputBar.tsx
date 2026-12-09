import { onSessionReset } from "../lib/session-boundary";
import { ArrowUp, FileText, Paperclip, Square, X } from "lucide-react";
import { memo, useEffect, useRef, useState, useCallback, type DragEvent, type ReactNode } from "react";
import { useIsStreaming } from "../stores/streaming";
import { claimInputBarFocus, useInputFocusStore } from "../stores/input-focus";
import {
  sameDraft,
  useComposerDraftsStore,
  type ComposerDraft,
} from "../stores/composer-drafts";
import {
  composerFromText,
  EMPTY_COMPOSER_DOCUMENT,
  withComposerQuote,
  type MessageInput,
} from "../lib/composer-parts";
import { composerQuoteStale } from "../lib/message-quote";
import { ComposerQuoteCard } from "./MessageQuote";
import { RichInput, type RichInputHandle } from "./RichInput";
import { VoiceRecorder } from "./VoiceRecorder";
import { SlashCommandMenu } from "./SlashCommandMenu";
import { iconButtonClass } from "./ui";
import type { MentionUser } from "./MentionList";
import type { ImageAttachment } from "../lib/image-types";
import {
  cancelSharedAttachment,
  SHARED_ATTACHMENT_MAX_BYTES,
  SHARED_ATTACHMENT_MAX_COUNT,
  uploadSharedAttachment,
  type SharedAttachmentDraft,
} from "../lib/shared-attachments";
import {
  filterHermesSlashCommands,
  slashCommandRequiresArgs,
  type HermesSlashCommand,
} from "../lib/hermes-slash-commands";
import {
  isTauriRuntime,
  listenForNativeFileDrops,
} from "../lib/native-file-drop";

const ACCEPTED_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp"]);
const EMPTY_IMAGE_DRAFTS: ImageAttachment[] = [];
const EMPTY_SHARED_DRAFTS: SharedAttachmentDraft[] = [];
const sharedUploadControllers = new Map<string, AbortController>();

const sharedUploadControllerKey = (draftKey: string, localId: string) =>
  `${draftKey}\u0000${localId}`;

function fileToAttachment(file: File): Promise<ImageAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const base64 = dataUrl.split(",")[1];
      resolve({ id: crypto.randomUUID(), mimeType: file.type, base64 });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export type InputSendResult = void | boolean | string | null;

interface InputBarProps {
  convId: string | undefined;
  draftKey: string;
  /**
   * `message` is what the composer holds: its text plus the users picked in
   * the @ menu (a parts-v1 document). A slash command or an attachment-only
   * send passes plain text.
   */
  onSend: (
    message: MessageInput,
    images?: ImageAttachment[],
    attachmentIds?: string[],
  ) => InputSendResult | Promise<InputSendResult>;
  onStop: () => void;
  mentions?: MentionUser[];
  autoFocusKey?: string;
  isStreamingOverride?: boolean;
  queuedCount?: number;
  slashCommands?: HermesSlashCommand[];
  /** Clear text immediately, then reconcile the scoped draft if transport rejects. */
  optimisticSend?: boolean;
  sharedUpload?: {
    conversationId: string;
    token: string | null;
  };
  /** Placeholder when nothing is streaming (default "Send a message..."). */
  placeholder?: string;
  /** Accessible name of the message editor (default "Message"). */
  ariaLabel?: string;
  /** Extra controls shown at the start of the action row (e.g. "Also send to General"). */
  footer?: ReactNode;
  /**
   * Up arrow in the empty composer: edit the signed-in user's last message
   * here. Returns false when there is none (the key then does nothing special).
   */
  onEditLastMessage?: () => boolean;
}

export const InputBar = memo(function InputBar(props: InputBarProps) {
  return <ScopedInputBar key={props.draftKey} {...props} />;
});

function ScopedInputBar({
  convId,
  draftKey,
  onSend,
  onStop,
  mentions,
  autoFocusKey,
  isStreamingOverride,
  queuedCount = 0,
  slashCommands,
  optimisticSend = false,
  sharedUpload,
  placeholder = "Send a message...",
  ariaLabel,
  footer,
  onEditLastMessage,
}: InputBarProps) {
  const storeStreaming = useIsStreaming(convId);
  const isStreaming = isStreamingOverride ?? storeStreaming;
  const inputRef = useRef<RichInputHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [canSubmit, setCanSubmit] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const voiceBusyRef = useRef(false);
  const handleVoiceBusyChange = useCallback((busy: boolean) => {
    voiceBusyRef.current = busy;
    setVoiceBusy(busy);
  }, []);
  const storedImages = useComposerDraftsStore(
    (state) => state.imageDrafts[draftKey],
  );
  const images = storedImages ?? EMPTY_IMAGE_DRAFTS;
  const storedSharedDrafts = useComposerDraftsStore(
    (state) => state.attachmentDrafts[draftKey],
  );
  const sharedDrafts = storedSharedDrafts ?? EMPTY_SHARED_DRAFTS;
  const sendingShared = useComposerDraftsStore(
    (state) => state.sendingAttachments[draftKey] ?? false,
  );
  const [sharedError, setSharedError] = useState<string | null>(null);
  const sharedDraftsRef = useRef<SharedAttachmentDraft[]>(sharedDrafts);
  sharedDraftsRef.current = sharedDrafts;
  const inFlightAttachmentIdsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const sharedScopeRef = useRef(sharedUpload);
  const [dragOver, setDragOver] = useState(false);
  const [initialDraft] = useState<ComposerDraft>(
    () => useComposerDraftsStore.getState().drafts[draftKey] ?? EMPTY_COMPOSER_DOCUMENT,
  );
  const [inputText, setInputText] = useState(initialDraft.text);
  const localDraftRef = useRef<ComposerDraft>(initialDraft);
  const sendPendingRef = useRef(false);
  const storedDraft = useComposerDraftsStore((state) => state.drafts[draftKey]);
  const setDraft = useComposerDraftsStore((state) => state.setDraft);
  const restoreDraft = useComposerDraftsStore((state) => state.restoreDraft);
  const setImageDrafts = useComposerDraftsStore((state) => state.setImageDrafts);
  const setAttachmentDrafts = useComposerDraftsStore(
    (state) => state.setAttachmentDrafts,
  );
  const setSendingAttachments = useComposerDraftsStore(
    (state) => state.setSendingAttachments,
  );
  // The message the next send quotes (Quote on a selection or a message).
  const quoteDraft = useComposerDraftsStore((state) => state.quoteDrafts[draftKey]);
  const quoteFocus = useComposerDraftsStore((state) => state.quoteFocus[draftKey]);
  const removeQuoteDraft = useComposerDraftsStore((state) => state.removeQuoteDraft);
  const clearQuoteDraft = useComposerDraftsStore((state) => state.clearQuoteDraft);
  const restoreQuoteDraft = useComposerDraftsStore((state) => state.restoreQuoteDraft);
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);

  const updateImages = useCallback(
    (
      update:
        | ImageAttachment[]
        | ((current: ImageAttachment[]) => ImageAttachment[]),
    ) => {
      const current =
        useComposerDraftsStore.getState().imageDrafts[draftKey] ??
        EMPTY_IMAGE_DRAFTS;
      const next = typeof update === "function" ? update(current) : update;
      setImageDrafts(draftKey, next);
    },
    [draftKey, setImageDrafts],
  );

  const updateInputDraft = useCallback(
    (draft: ComposerDraft) => {
      localDraftRef.current = draft;
      setInputText(draft.text);
      setDraft(draftKey, draft);
    },
    [draftKey, setDraft],
  );
  const updateInputText = useCallback(
    (text: string) => updateInputDraft(composerFromText(text)),
    [updateInputDraft],
  );

  useEffect(() => {
    // Ignore effects from a render that predates a synchronous local store
    // write. Otherwise a slash-menu insertion can be overwritten by the old
    // draft value before Zustand delivers the next subscribed render.
    const liveStoredDraft = useComposerDraftsStore.getState().drafts[draftKey];
    if (storedDraft !== liveStoredDraft || sameDraft(storedDraft, localDraftRef.current)) {
      return;
    }
    const next = storedDraft ?? EMPTY_COMPOSER_DOCUMENT;
    localDraftRef.current = next;
    setInputText(next.text);
    // A restored draft (e.g. after a failed send) brings its mentions back.
    inputRef.current?.setValue(next);
  }, [draftKey, storedDraft]);

  const sharedReady =
    sharedDrafts.length === 0 ||
    sharedDrafts.every((draft) => draft.phase === "ready");
  const hasContent =
    canSubmit || images.length > 0 || sharedDrafts.length > 0;
  const canSend =
    hasContent && !voiceBusy && (!sharedUpload || (sharedReady && !sendingShared));
  const slashSuggestions = slashCommands
    ? filterHermesSlashCommands(inputText, slashCommands)
    : [];
  const slashMenuOpen = slashSuggestions.length > 0 && !slashMenuDismissed;
  const highlightedSlashIndex = Math.min(
    slashSelectedIndex,
    Math.max(slashSuggestions.length - 1, 0),
  );

  useEffect(() => {
    if (!autoFocusKey) return;
    inputRef.current?.focus();
  }, [autoFocusKey]);

  // A quote was just put in here: type the reply. After the menu or sheet it
  // came from has closed, so their focus handling does not take it back.
  useEffect(() => {
    if (!quoteFocus) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [quoteFocus]);

  // Re-focus when another UI surface (command palette, picker, etc.) requests
  // it. Each request is taken once, by the composer open at the time or the
  // first one to open after it (a jump's destination), and never pulls focus
  // out of an open dialog such as a reopened quick switcher.
  const focusTick = useInputFocusStore((s) => s.focusTick);
  useEffect(() => {
    if (!claimInputBarFocus()) return;
    if (document.activeElement?.closest('[role="dialog"]:not([data-state="closed"])')) return;
    inputRef.current?.focus();
  }, [focusTick]);

  const updateSharedDrafts = useCallback(
    (
      update:
        | SharedAttachmentDraft[]
        | ((current: SharedAttachmentDraft[]) => SharedAttachmentDraft[]),
    ) => {
      const current =
        useComposerDraftsStore.getState().attachmentDrafts[draftKey] ??
        EMPTY_SHARED_DRAFTS;
      const next =
        typeof update === "function"
          ? update(current)
          : update;
      sharedDraftsRef.current = next;
      setAttachmentDrafts(draftKey, next);
    },
    [draftKey, setAttachmentDrafts],
  );

  const updateSharedDraft = useCallback(
    (
      localId: string,
      patch: Partial<Omit<SharedAttachmentDraft, "localId" | "file">>,
    ) => {
      updateSharedDrafts((previous) =>
        previous.map((draft) =>
          draft.localId === localId ? { ...draft, ...patch } : draft,
        ),
      );
    },
    [updateSharedDrafts],
  );

  const startSharedUpload = useCallback(
    (draft: SharedAttachmentDraft) => {
      if (!sharedUpload) return;
      const controller = new AbortController();
      const controllerKey = sharedUploadControllerKey(draftKey, draft.localId);
      sharedUploadControllers.get(controllerKey)?.abort();
      sharedUploadControllers.set(controllerKey, controller);
      void uploadSharedAttachment(
        {
          conversationId: sharedUpload.conversationId,
          token: sharedUpload.token,
          file: draft.file,
          signal: controller.signal,
        },
        (update) => {
          const current = sharedDraftsRef.current.find(
            (candidate) => candidate.localId === draft.localId,
          );
          const previewUrl =
            current &&
            update.phase === "ready" &&
            update.attachment?.kind === "image" &&
            !current.previewUrl
              ? URL.createObjectURL(
                  draft.file.slice(
                    0,
                    draft.file.size,
                    update.attachment.mediaType,
                  ),
                )
              : null;
          updateSharedDraft(draft.localId, {
            phase: update.phase,
            progress: update.progress,
            ...(update.attachment
              ? { attachment: update.attachment }
              : {}),
            ...(previewUrl ? { previewUrl } : {}),
            error: null,
          });
        },
      )
        .catch((error) => {
          if (controller.signal.aborted) {
            if (
              mountedRef.current &&
              !(error instanceof DOMException && error.name === "AbortError")
            ) {
              setSharedError(
                error instanceof Error
                  ? error.message
                  : "Failed to clean up cancelled attachment",
              );
            }
            return;
          }
          updateSharedDraft(draft.localId, {
            phase: "error",
            error:
              error instanceof Error ? error.message : "Attachment upload failed",
          });
          if (mountedRef.current) {
            setSharedError(
              error instanceof Error ? error.message : "Attachment upload failed",
            );
          }
        })
        .finally(() => {
          if (sharedUploadControllers.get(controllerKey) === controller) {
            sharedUploadControllers.delete(controllerKey);
          }
        });
    },
    [draftKey, sharedUpload, updateSharedDraft],
  );

  const addFiles = useCallback(async (files: FileList | File[]) => {
    if (sharedUpload) {
      if (sendingShared) return;
      const remaining = Math.max(
        0,
        SHARED_ATTACHMENT_MAX_COUNT - sharedDrafts.length,
      );
      const candidates = Array.from(files).slice(0, remaining);
      const rejected = candidates.find(
        (file) =>
          file.size < 1 ||
          file.size > SHARED_ATTACHMENT_MAX_BYTES,
      );
      if (remaining === 0 || candidates.length < Array.from(files).length) {
        setSharedError(
          `A message can contain at most ${SHARED_ATTACHMENT_MAX_COUNT} files`,
        );
      } else if (rejected) {
        setSharedError(
          `File must be non-empty and no larger than ${Math.round(
            SHARED_ATTACHMENT_MAX_BYTES / 1024 / 1024,
          )} MiB: ${rejected.name}`,
        );
      } else {
        setSharedError(null);
      }
      const accepted = candidates.filter(
        (file) =>
          file.size > 0 &&
          file.size <= SHARED_ATTACHMENT_MAX_BYTES,
      );
      const drafts = accepted.map<SharedAttachmentDraft>((file) => ({
        localId: crypto.randomUUID(),
        file,
        previewUrl: null,
        phase: "queued",
        progress: 0,
        attachment: null,
        error: null,
      }));
      updateSharedDrafts((previous) => [...previous, ...drafts]);
      for (const draft of drafts) startSharedUpload(draft);
      return;
    }
    const validFiles = Array.from(files).filter((f) => ACCEPTED_MIME.has(f.type));
    if (validFiles.length === 0) return;
    const attachments = await Promise.all(validFiles.map(fileToAttachment));
    updateImages((previous) => [...previous, ...attachments]);
  }, [
    sendingShared,
    sharedDrafts.length,
    sharedUpload,
    startSharedUpload,
    updateImages,
    updateSharedDrafts,
  ]);

  const addFilesRef = useRef(addFiles);
  useEffect(() => {
    addFilesRef.current = addFiles;
  }, [addFiles]);

  useEffect(() => {
    if (!isTauriRuntime()) return;

    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenForNativeFileDrops({
      onDragStateChange: (dragging) => {
        if (!disposed) setDragOver(dragging);
      },
      onFiles: (files) => {
        if (!disposed) return addFilesRef.current(files);
      },
      onError: (message) => {
        if (!disposed) setSharedError(message);
      },
    })
      .then((stopListening) => {
        if (disposed) stopListening();
        else unlisten = stopListening;
      })
      .catch((error) => {
        if (!disposed) {
          setSharedError(
            error instanceof Error
              ? error.message
              : "Failed to listen for dropped files",
          );
        }
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const removeImage = useCallback((id: string) => {
    updateImages((previous) => previous.filter((image) => image.id !== id));
  }, [updateImages]);

  const removeSharedDraft = useCallback(
    async (draft: SharedAttachmentDraft) => {
      if (sendingShared) return;
      const controllerKey = sharedUploadControllerKey(draftKey, draft.localId);
      sharedUploadControllers.get(controllerKey)?.abort();
      sharedUploadControllers.delete(controllerKey);
      if (draft.attachment && sharedUpload) {
        updateSharedDraft(draft.localId, {
          phase: "cancelling",
          error: null,
        });
        try {
          await cancelSharedAttachment(
            draft.attachment.id,
            sharedUpload.token,
          );
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "Failed to cancel attachment";
          updateSharedDraft(draft.localId, {
            phase: "error",
            error: message,
          });
          setSharedError(message);
          return;
        }
      }
      if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      updateSharedDrafts((previous) =>
        previous.filter((candidate) => candidate.localId !== draft.localId),
      );
    },
    [
      draftKey,
      sendingShared,
      sharedUpload,
      updateSharedDraft,
      updateSharedDrafts,
    ],
  );

  const retrySharedDraft = useCallback(
    async (draft: SharedAttachmentDraft) => {
      if (sendingShared) return;
      const controllerKey = sharedUploadControllerKey(draftKey, draft.localId);
      sharedUploadControllers.get(controllerKey)?.abort();
      sharedUploadControllers.delete(controllerKey);
      if (draft.attachment && sharedUpload) {
        updateSharedDraft(draft.localId, {
          phase: "cancelling",
          error: null,
        });
        try {
          await cancelSharedAttachment(
            draft.attachment.id,
            sharedUpload.token,
          );
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "Failed to cancel attachment before retry";
          updateSharedDraft(draft.localId, { phase: "error", error: message });
          setSharedError(message);
          return;
        }
      }
      const reset = {
        ...draft,
        phase: "queued" as const,
        progress: 0,
        attachment: null,
        error: null,
      };
      updateSharedDrafts((previous) =>
        previous.map((candidate) =>
          candidate.localId === draft.localId ? reset : candidate,
        ),
      );
      startSharedUpload(reset);
    },
    [
      draftKey,
      sendingShared,
      sharedUpload,
      startSharedUpload,
      updateSharedDraft,
      updateSharedDrafts,
    ],
  );

  useEffect(() => {
    const previous = sharedScopeRef.current;
    sharedScopeRef.current = sharedUpload;
    if (
      !previous ||
      (previous.conversationId === sharedUpload?.conversationId &&
        previous.token === sharedUpload?.token)
    ) {
      return;
    }
    for (const draft of sharedDraftsRef.current) {
      const controllerKey = sharedUploadControllerKey(draftKey, draft.localId);
      const controller = sharedUploadControllers.get(controllerKey);
      controller?.abort();
      sharedUploadControllers.delete(controllerKey);
      if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      if (
        !controller &&
        draft.attachment &&
        !inFlightAttachmentIdsRef.current.has(draft.attachment.id)
      ) {
        void cancelSharedAttachment(
          draft.attachment.id,
          previous.token,
        ).catch(() => undefined);
      }
    }
    updateSharedDrafts([]);
    setSharedError(null);
  }, [draftKey, sharedUpload, updateSharedDrafts]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSubmit = useCallback(() => {
    inputRef.current?.submit();
  }, []);

  const requestSend = useCallback(
    async (
      content: MessageInput,
      submittedImages?: ImageAttachment[],
      attachmentIds?: string[],
    ) => {
      if (sendPendingRef.current) return false;
      sendPendingRef.current = true;
      try {
        const result =
          attachmentIds !== undefined
            ? await onSend(content, submittedImages, attachmentIds)
            : submittedImages !== undefined
              ? await onSend(content, submittedImages)
              : await onSend(content);
        return result !== false && result !== null;
      } finally {
        sendPendingRef.current = false;
      }
    },
    [onSend],
  );

  const sendSharedContent = useCallback(
    async (text: MessageInput) => {
      if (!sharedUpload || voiceBusyRef.current) return false;
      const state = useComposerDraftsStore.getState();
      if (state.sendingAttachments[draftKey]) return false;
      const draftsToSend =
        state.attachmentDrafts[draftKey] ?? EMPTY_SHARED_DRAFTS;
      if (draftsToSend.some((draft) => draft.phase !== "ready")) return false;
      const attachmentIds = draftsToSend.map(
        (draft) => draft.attachment!.id,
      );
      const localIds = new Set(draftsToSend.map((draft) => draft.localId));
      for (const id of attachmentIds) {
        inFlightAttachmentIdsRef.current.add(id);
      }
      setSendingAttachments(draftKey, true);
      setSharedError(null);
      try {
        const accepted = await requestSend(text, undefined, attachmentIds);
        if (!accepted) return false;
        updateSharedDrafts((current) =>
          current.filter((draft) => !localIds.has(draft.localId)),
        );
        for (const draft of draftsToSend) {
          if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
        }
        return true;
      } catch (error) {
        if (mountedRef.current) {
          setSharedError(
            error instanceof Error ? error.message : "Failed to send message",
          );
        }
        return false;
      } finally {
        for (const id of attachmentIds) {
          inFlightAttachmentIdsRef.current.delete(id);
        }
        setSendingAttachments(draftKey, false);
      }
    },
    [
      draftKey,
      requestSend,
      setSendingAttachments,
      sharedUpload,
      updateSharedDrafts,
    ],
  );

  const removeAcceptedImages = useCallback(
    (acceptedImages: ImageAttachment[]) => {
      const acceptedIds = new Set(acceptedImages.map((image) => image.id));
      updateImages((current) =>
        current.filter((image) => !acceptedIds.has(image.id)),
      );
    },
    [updateImages],
  );

  const clearSubmittedText = useCallback(
    (submittedRevision: number) => {
      if (!restoreDraft(draftKey, submittedRevision, "")) return null;
      return useComposerDraftsStore.getState().revisions[draftKey] ?? 0;
    },
    [draftKey, restoreDraft],
  );

  const handleRichInputSubmit = useCallback(
    (text: ComposerDraft) => {
      // Voice Send is standalone. Never clear a text/mention draft, including
      // the optimistic editor path, while capture or review owns the composer.
      if (voiceBusyRef.current) return false;
      const draftState = useComposerDraftsStore.getState();
      const submittedRevision = draftState.revisions[draftKey] ?? 0;
      // The whole draft, mentions included, so a failed send restores them.
      const submittedDraft = draftState.drafts[draftKey] ?? text;
      const submittedImages = images.length > 0 ? [...images] : undefined;
      const submittedQuote = draftState.quoteDrafts[draftKey];
      const content = withComposerQuote(text, submittedQuote);
      const send = () =>
        sharedUpload
          ? sendSharedContent(content)
          : requestSend(content, submittedImages);
      // A rejected send puts the quote back with its text, unless another
      // quote was picked meanwhile or its source is gone or changed.
      const restoreQuote = () => {
        if (submittedQuote && !composerQuoteStale(submittedQuote)) {
          restoreQuoteDraft(draftKey, submittedQuote);
        }
      };

      if (!optimisticSend) {
        return (async () => {
          try {
            const accepted = await send();
            if (!accepted) return false;
            clearSubmittedText(submittedRevision);
            if (submittedImages) removeAcceptedImages(submittedImages);
            if (submittedQuote) clearQuoteDraft(draftKey, submittedQuote);
            return true;
          } catch {
            return false;
          }
        })();
      }

      if (
        sendPendingRef.current ||
        (sharedUpload && (!sharedReady || sendingShared))
      ) {
        return false;
      }

      const clearedRevision = clearSubmittedText(submittedRevision);
      if (clearedRevision === null) return false;
      if (submittedQuote) clearQuoteDraft(draftKey, submittedQuote);

      // Clearing the scoped draft makes the send feel immediate. The transport
      // still owns acceptance; a rejected send restores only if the user has
      // not typed a newer draft or navigated through another mutation.
      void (async () => {
        try {
          const accepted = await send();
          if (!accepted) {
            if (restoreDraft(draftKey, clearedRevision, submittedDraft)) restoreQuote();
            return;
          }
          if (submittedImages) removeAcceptedImages(submittedImages);
        } catch {
          if (restoreDraft(draftKey, clearedRevision, submittedDraft)) restoreQuote();
        }
      })();
      return true;
    },
    [
      clearQuoteDraft,
      restoreQuoteDraft,
      clearSubmittedText,
      draftKey,
      images,
      optimisticSend,
      removeAcceptedImages,
      requestSend,
      restoreDraft,
      sendSharedContent,
      sendingShared,
      sharedReady,
      sharedUpload,
    ],
  );

  // Called when RichInput has empty text but user presses Enter — allow if images exist
  const handleEmptySubmitAttempt = useCallback(async () => {
    // Files sent without text still carry the quote shown above them.
    const quote = useComposerDraftsStore.getState().quoteDrafts[draftKey];
    const content = withComposerQuote("", quote);
    const sent = (accepted: boolean) => {
      if (accepted && quote) clearQuoteDraft(draftKey, quote);
      return accepted;
    };
    if (sharedUpload && sharedDrafts.length > 0 && sharedReady) {
      return sent(await sendSharedContent(content));
    }
    if (images.length > 0) {
      const submittedImages = [...images];
      try {
        const accepted = await requestSend(content, submittedImages);
        if (accepted) removeAcceptedImages(submittedImages);
        return sent(accepted);
      } catch {
        return false;
      }
    }
    return false;
  }, [
    clearQuoteDraft,
    draftKey,
    images,
    removeAcceptedImages,
    requestSend,
    sendSharedContent,
    sharedDrafts.length,
    sharedReady,
    sharedUpload,
  ]);

  const handleInputChange = useCallback((draft: ComposerDraft) => {
    updateInputDraft(draft);
    // Typing re-opens an Esc-dismissed menu and resets the highlight.
    setSlashMenuDismissed(false);
    setSlashSelectedIndex(0);
  }, [updateInputDraft]);

  // Telegram-style selection: commands that need arguments are inserted for
  // further typing, argument-less commands are sent immediately.
  const handleSlashCommandSelect = useCallback(
    (command: HermesSlashCommand) => {
      if (slashCommandRequiresArgs(command)) {
        const text = `${command.command} `;
        inputRef.current?.setText(text);
        updateInputText(text);
        return;
      }
      // Route command sends through the same acknowledgement-aware RichInput
      // path so a rejected send keeps the exact command available for retry.
      inputRef.current?.setText(command.command);
      updateInputText(command.command);
      inputRef.current?.submit();
    },
    [updateInputText],
  );

  // RichInput reads this through a ref, so the latest render's state is used.
  const handleSlashMenuKey = useCallback(
    (event: KeyboardEvent) => {
      if (!slashMenuOpen) {
        if (
          event.key === "/" &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          inputText.length === 0 &&
          slashCommands &&
          slashCommands.length > 0
        ) {
          updateInputText("/");
          setSlashMenuDismissed(false);
          setSlashSelectedIndex(0);
        }
        if (
          event.key === "ArrowUp" &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.isComposing &&
          onEditLastMessage &&
          inputText.length === 0 &&
          images.length === 0 &&
          sharedDrafts.length === 0 &&
          onEditLastMessage()
        ) {
          event.preventDefault();
          return true;
        }
        return false;
      }
      switch (event.key) {
        case "ArrowDown":
          setSlashSelectedIndex((highlightedSlashIndex + 1) % slashSuggestions.length);
          return true;
        case "ArrowUp":
          setSlashSelectedIndex(
            (highlightedSlashIndex - 1 + slashSuggestions.length) % slashSuggestions.length,
          );
          return true;
        case "Enter": {
          if (event.shiftKey) return false;
          handleSlashCommandSelect(slashSuggestions[highlightedSlashIndex]);
          return true;
        }
        case "Tab": {
          const text = `${slashSuggestions[highlightedSlashIndex].command} `;
          inputRef.current?.setText(text);
          updateInputText(text);
          return true;
        }
        case "Escape":
          setSlashMenuDismissed(true);
          return true;
        default:
          return false;
      }
    },
    [
      handleSlashCommandSelect,
      highlightedSlashIndex,
      images.length,
      inputText,
      onEditLastMessage,
      sharedDrafts.length,
      slashCommands,
      slashMenuOpen,
      slashSuggestions,
      updateInputText,
    ],
  );

  // Allow submit with only images (no text)
  const handleSendClick = useCallback(() => {
    if (sharedUpload) {
      if (!sharedReady || sendingShared) return;
      if (canSubmit || localDraftRef.current.text.trim().length > 0) {
        handleSubmit();
      } else if (sharedDrafts.length > 0) {
        void handleEmptySubmitAttempt();
      }
      return;
    }
    if (canSubmit || localDraftRef.current.text.trim().length > 0) {
      handleSubmit();
    } else if (images.length > 0) {
      void handleEmptySubmitAttempt();
    }
  }, [
    canSubmit,
    handleEmptySubmitAttempt,
    handleSubmit,
    images.length,
    sendSharedContent,
    sendingShared,
    sharedDrafts.length,
    sharedReady,
    sharedUpload,
  ]);

  const handleDragOver = useCallback((e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDragOver(false);
      if (e.dataTransfer.files.length > 0) {
        addFiles(e.dataTransfer.files);
      }
    },
    [addFiles],
  );

  const handlePaste = useCallback(
    (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (const item of items) {
        if (
          item.kind === "file" &&
          (sharedUpload || ACCEPTED_MIME.has(item.type))
        ) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        addFiles(imageFiles);
      }
    },
    [addFiles, sharedUpload],
  );

  // Attach paste listener to the container
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.addEventListener("paste", handlePaste as EventListener);
    return () => el.removeEventListener("paste", handlePaste as EventListener);
  }, [handlePaste]);

  return (
    <div className="chat-composer min-w-0 shrink-0 px-4 pb-4 pt-2">
      <div
        ref={containerRef}
        // The @ menu opens above this box, not over it.
        data-composer=""
        className={`relative rounded-xl border bg-raised shadow-input transition-colors duration-150 focus-within:border-border-focus ${dragOver ? "border-accent border-dashed bg-accent/5" : "border-border"}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        // Telegram-style: the command menu hides while focus is elsewhere
        // and reappears when the input regains focus.
        onBlur={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setSlashMenuDismissed(true);
        }}
        onFocus={() => setSlashMenuDismissed(false)}
      >
        {quoteDraft && (
          <div className="composer-attachment-tray flex px-3 pt-3">
            <ComposerQuoteCard
              quote={quoteDraft}
              onRemove={() => {
                removeQuoteDraft(draftKey);
                inputRef.current?.focus();
              }}
            />
          </div>
        )}
        {/* Image preview strip */}
        {images.length > 0 && (
          <div className="composer-attachment-tray flex flex-wrap gap-2 px-3 pt-3">
            {images.map((img) => (
              <div key={img.id} className="group relative">
                <img
                  src={`data:${img.mimeType};base64,${img.base64}`}
                  alt=""
                  className="size-16 rounded-lg border border-border object-cover"
                />
                <button
                  type="button"
                  className="absolute -top-1.5 -right-1.5 flex size-5 cursor-pointer items-center justify-center rounded-full border border-border-strong bg-elevated text-text-muted opacity-0 shadow-sm transition-[opacity,background-color,color] duration-100 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-button-hover hover:text-text"
                  onClick={() => removeImage(img.id)}
                  title="Remove image"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}
        {sharedDrafts.length > 0 && (
          <div
            className="composer-attachment-tray flex flex-wrap gap-2 px-3 pt-3"
            aria-label="Attachment drafts"
          >
            {sharedDrafts.map((draft) => (
              <div
                key={draft.localId}
                data-testid="attachment-draft"
                data-attachment-file-name={draft.file.name}
                data-attachment-phase={draft.phase}
                data-attachment-progress={draft.progress}
                data-attachment-id={draft.attachment?.id ?? ""}
                className="composer-attachment-draft relative flex min-w-44 max-w-64 items-center gap-2 rounded-lg border border-border bg-base p-2 pr-8"
              >
                {draft.previewUrl ? (
                  <img
                    src={draft.previewUrl}
                    alt=""
                    className="size-12 shrink-0 rounded-md object-cover"
                  />
                ) : (
                  <div className="flex size-12 shrink-0 items-center justify-center rounded-md bg-elevated text-text-dimmed" aria-hidden="true">
                    <FileText size={18} aria-hidden="true" />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[0.857rem] font-medium text-text">
                    {draft.file.name}
                  </div>
                  <div className={`text-[0.786rem] ${draft.phase === "error" ? "text-error-bright" : "text-text-dimmed"}`}>
                    {formatFileSize(draft.file.size)} ·{" "}
                    {draft.phase === "error"
                      ? draft.error
                      : attachmentPhaseLabel(draft.phase)}
                  </div>
                  {draft.phase === "uploading" && (
                    <progress
                      value={draft.progress}
                      max={100}
                      aria-label={`Uploading ${draft.file.name}`}
                      className="mt-1.5 h-1 w-full accent-accent"
                    />
                  )}
                  {draft.phase === "error" && (
                    <button
                      type="button"
                      className="mt-1 cursor-pointer border-none bg-transparent p-0 font-[inherit] text-[0.786rem] font-medium text-accent hover:underline disabled:cursor-not-allowed disabled:opacity-45"
                      onClick={() => void retrySharedDraft(draft)}
                      disabled={sendingShared}
                    >
                      Retry
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="absolute right-1.5 top-1.5 flex size-5 cursor-pointer items-center justify-center rounded-md border-none bg-transparent text-text-dimmed transition-colors duration-100 hover:bg-hover hover:text-text disabled:cursor-not-allowed disabled:opacity-45"
                  onClick={() => void removeSharedDraft(draft)}
                  disabled={draft.phase === "cancelling" || sendingShared}
                  title={`Remove ${draft.file.name}`}
                  aria-label={`Remove ${draft.file.name}`}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}
        {sharedError && (
          <div role="alert" className="px-4 pt-2 text-[0.857rem] text-error-bright">
            {sharedError}
          </div>
        )}
        {!voiceBusy && slashMenuOpen && (
          <SlashCommandMenu
            commands={slashSuggestions}
            selectedIndex={highlightedSlashIndex}
            onSelect={handleSlashCommandSelect}
            onHighlight={setSlashSelectedIndex}
          />
        )}
        <div hidden={voiceBusy}>
        <RichInput
          ref={inputRef}
          initialValue={initialDraft}
          onSubmit={handleRichInputSubmit}
          onEmptySubmitAttempt={handleEmptySubmitAttempt}
          placeholder={isStreaming ? "Queue a message..." : placeholder}
          ariaLabel={ariaLabel}
          mentions={mentions}
          onCanSubmitChange={setCanSubmit}
          onChange={handleInputChange}
          onKeyIntercept={handleSlashMenuKey}
        />
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept={
            sharedUpload
              ? undefined
              : "image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/bmp"
          }
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <div
          data-testid="input-actions"
          className="flex min-h-10 items-center justify-end gap-1.5 px-2 pb-2"
        >
          {footer && !voiceBusy && (
            <div className="mr-auto flex min-w-0 items-center pl-2">{footer}</div>
          )}
          {sharedUpload && (
            <VoiceRecorder
              key={`${sharedUpload.conversationId}\u0000${sharedUpload.token}`}
              disabled={sendingShared}
              onBusyChange={handleVoiceBusyChange}
              scope={sharedUpload}
              onSend={async (attachmentId) => {
                const quote = useComposerDraftsStore.getState().quoteDrafts[draftKey];
                const accepted = await requestSend(withComposerQuote("", quote), undefined, [attachmentId]);
                if (accepted && quote) clearQuoteDraft(draftKey, quote);
                return accepted;
              }}
            />
          )}
          <div hidden={voiceBusy} className={voiceBusy ? "hidden" : "contents"}>
          {queuedCount > 0 && (
            <span className="mr-1 rounded-full border border-border bg-base px-2 py-0.5 text-[0.714rem] font-medium uppercase tracking-wide tabular-nums text-text-dimmed">
              {queuedCount} queued
            </span>
          )}
          <button
            type="button"
            className={iconButtonClass("md")}
            onClick={() => fileInputRef.current?.click()}
            disabled={Boolean(sharedUpload && sendingShared)}
            title={sharedUpload ? "Attach files" : "Attach image"}
          >
            <Paperclip size={16} aria-hidden="true" />
          </button>
          {isStreaming && canSend && (
            <button
              className="flex size-8 cursor-pointer items-center justify-center rounded-md border-none bg-accent/15 text-accent shadow-none transition-colors duration-150 hover:bg-accent/25"
              onClick={handleSendClick}
              title="Queue message"
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
          )}
          {isStreaming ? (
            <button
              className="flex size-8 cursor-pointer items-center justify-center rounded-md border-none bg-error/15 text-error-bright shadow-none transition-colors duration-150 hover:bg-error/25"
              onClick={onStop}
              title="Stop generating"
            >
              <Square size={12} fill="currentColor" aria-hidden="true" />
            </button>
          ) : (
            <button
              className="flex size-8 cursor-pointer items-center justify-center rounded-md border-none bg-accent-fill text-white shadow-none transition-colors duration-150 hover:not-disabled:bg-accent-hover disabled:cursor-default disabled:bg-elevated disabled:text-text-dimmed"
              disabled={!canSend}
              onClick={handleSendClick}
              title="Send message"
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
          )}
          </div>
        </div>
      </div>
    </div>
  );
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function attachmentPhaseLabel(
  phase: SharedAttachmentDraft["phase"],
) {
  switch (phase) {
    case "queued":
      return "Queued";
    case "hashing":
      return "Preparing";
    case "uploading":
      return "Uploading";
    case "processing":
      return "Validating";
    case "cancelling":
      return "Removing";
    case "ready":
      return "Ready";
    case "error":
      return "Failed";
  }
}

onSessionReset(() => {
  for (const controller of sharedUploadControllers.values()) controller.abort();
  sharedUploadControllers.clear();
});
