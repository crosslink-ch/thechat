import { useEffect } from "react";
import { create } from "zustand";

const TOAST_MS = 1600;

/** A button in the toast, e.g. "Open" to go where something was sent. */
export interface ToastAction {
  label: string;
  run: () => void;
}

interface ToastStore {
  toast: { id: number; text: string; durationMs: number; action?: ToastAction } | null;
  show: (text: string, durationMs: number, action?: ToastAction) => void;
  dismiss: (id: number) => void;
}

let nextId = 0;

const useToastStore = create<ToastStore>()((set, get) => ({
  toast: null,
  show: (text, durationMs, action) => set({ toast: { id: ++nextId, text, durationMs, action } }),
  dismiss: (id) => {
    if (get().toast?.id === id) set({ toast: null });
  },
}));

/**
 * A short confirmation at the bottom of the window ("Link copied"), for
 * actions whose button is gone when they finish, such as a menu item.
 */
export function showToast(text: string, durationMs = TOAST_MS, action?: ToastAction) {
  useToastStore.getState().show(text, durationMs, action);
}

/** Renders the current toast; mounted once, as the last child of the main pane. */
export function Toaster() {
  const toast = useToastStore((state) => state.toast);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => useToastStore.getState().dismiss(toast.id), toast.durationMs);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // The live region stays mounted so screen readers announce each new text.
  // No status role: the connection banner is the page's status. It sits at
  // the bottom of the main pane, so the toast is centred over the chat.
  return (
    <div aria-live="polite" aria-atomic="true" data-toast className="pointer-events-none relative z-50 h-0 shrink-0">
      {toast && (
        <span
          key={toast.id}
          // One line when it fits; a longer sentence (an error) wraps
          // inside the pane instead of running off a phone screen.
          className="absolute bottom-28 left-1/2 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 rounded-[1.25rem] border border-border-strong bg-elevated px-3.5 py-2 text-center text-[0.929rem] text-text shadow-input animate-slide-up"
        >
          {toast.text}
          {toast.action && (
            <button
              type="button"
              data-toast-action=""
              onClick={() => {
                const { action, id } = toast;
                useToastStore.getState().dismiss(id);
                action!.run();
              }}
              className="pointer-events-auto ml-2.5 cursor-pointer rounded-md border-none bg-transparent px-1 py-0 font-[inherit] text-[0.929rem] font-semibold text-accent hover:underline"
            >
              {toast.action.label}
            </button>
          )}
        </span>
      )}
    </div>
  );
}
