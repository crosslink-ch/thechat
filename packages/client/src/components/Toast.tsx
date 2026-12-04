import { useEffect } from "react";
import { create } from "zustand";

const TOAST_MS = 1600;

interface ToastStore {
  toast: { id: number; text: string } | null;
  show: (text: string) => void;
  dismiss: (id: number) => void;
}

let nextId = 0;

const useToastStore = create<ToastStore>()((set, get) => ({
  toast: null,
  show: (text) => set({ toast: { id: ++nextId, text } }),
  dismiss: (id) => {
    if (get().toast?.id === id) set({ toast: null });
  },
}));

/**
 * A short confirmation at the bottom of the window ("Link copied"), for
 * actions whose button is gone when they finish, such as a menu item.
 */
export function showToast(text: string) {
  useToastStore.getState().show(text);
}

/** Renders the current toast; mounted once, as the last child of the main pane. */
export function Toaster() {
  const toast = useToastStore((state) => state.toast);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => useToastStore.getState().dismiss(toast.id), TOAST_MS);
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
          className="absolute bottom-28 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-border-strong bg-elevated px-3.5 py-2 text-[0.929rem] text-text shadow-input animate-slide-up"
        >
          {toast.text}
        </span>
      )}
    </div>
  );
}
