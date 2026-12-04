import { create } from "zustand";

interface MessageToolbarStore {
  /** The message row whose hover toolbar is shown; one at a time. */
  activeId: string | null;
  /** A row whose picker or menu is open: it keeps the toolbar. */
  lockedId: string | null;
  activate: (id: string) => void;
  deactivate: (id: string) => void;
  setLocked: (id: string, locked: boolean) => void;
}

let keyboardInput = false;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", () => { keyboardInput = true; }, true);
  window.addEventListener("pointerdown", () => { keyboardInput = false; }, true);
}

/**
 * The last input came from the keyboard: focus moving into a message then
 * shows its toolbar. Focus a menu hands back after a click does not.
 */
export function usingKeyboard() {
  return keyboardInput;
}

export const useMessageToolbarStore = create<MessageToolbarStore>()((set, get) => ({
  activeId: null,
  lockedId: null,
  activate: (id) => {
    const { activeId, lockedId } = get();
    if (activeId === id || (lockedId && lockedId !== id)) return;
    set({ activeId: id });
  },
  deactivate: (id) => {
    const { activeId, lockedId } = get();
    if (activeId === id && lockedId !== id) set({ activeId: null });
  },
  setLocked: (id, locked) => {
    if (locked) set({ activeId: id, lockedId: id });
    else if (get().lockedId === id) set({ lockedId: null });
  },
}));
