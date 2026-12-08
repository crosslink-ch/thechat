import { useEffect } from "react";
import { create } from "zustand";

const TOAST_MS = 1600;

interface ToastStore {
  toast: { id: number; text: string; durationMs: number } | null;
  show: (text: string, durationMs: number) => void;
  dismiss: (id: number) => void;
}

let nextId = 0;

const useToastStore = create<ToastStore>()((set, get) => ({
  toast: null,
  show: (text, durationMs) => set({ toast: { id: ++nextId, text, durationMs } }),
  dismiss: (id) => {
    if (get().toast?.id === id) set({ toast: null });
  },
}));

/**
 * A short confirmation at the bottom of the window ("Link copied"), for
 * actions whose button is gone when they finish, such as a menu item.
 */
export function showToast(text: string, durationMs = TOAST_MS) {
  useToastStore.getState().show(text, durationMs);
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
        </span>
      )}
    </div>
  );
}
