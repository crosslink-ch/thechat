import { Hand } from "lucide-react";
import { create } from "zustand";
import { MESSAGE_TOOLBAR_QUERY } from "./MessageActionsToolbar";
import { useMediaQuery } from "./ResponsiveShell";

const SEEN_KEY = "thechat:message-gesture-hint-seen";

function readSeen() {
  try {
    return localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

const useHintStore = create<{ seen: boolean }>()(() => ({ seen: readSeen() }));

/**
 * The hint has done its job: dismissed, or the person held or swiped a
 * message. Remembered on this device.
 */
export function dismissMessageGestureHint() {
  if (useHintStore.getState().seen) return;
  useHintStore.setState({ seen: true });
  try {
    localStorage.setItem(SEEN_KEY, "1");
  } catch {
    // Storage denied: the hint stays away for this session.
  }
}

/**
 * Touch devices show no buttons on messages, so a one-time note above the
 * composer explains how to reach the actions.
 */
export function MessageGestureHint({ swipeForThread = false }: { swipeForThread?: boolean }) {
  const hover = useMediaQuery(MESSAGE_TOOLBAR_QUERY);
  const seen = useHintStore((state) => state.seen);
  if (hover || seen) return null;
  return (
    <div
      role="note"
      data-message-gesture-hint
      className="mx-2 mb-0.5 mt-1 flex shrink-0 items-center gap-2.5 rounded-[14px] border border-border-accent bg-accent/10 py-1 pl-3 pr-1 text-[0.929rem] text-text-secondary animate-slide-up"
    >
      <span
        aria-hidden="true"
        className="inline-flex size-[30px] shrink-0 items-center justify-center rounded-full bg-accent-fill text-text"
      >
        <Hand size={16} />
      </span>
      <p className="m-0 min-w-0 flex-1 text-pretty">
        {swipeForThread
          ? "Hold a message to react or reply. Swipe right for its thread."
          : "Hold a message to react or copy it."}
      </p>
      <button
        type="button"
        className="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center rounded-lg border-none bg-transparent px-2.5 font-[inherit] text-[0.929rem] font-semibold text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        onClick={dismissMessageGestureHint}
      >
        Got it
      </button>
    </div>
  );
}
