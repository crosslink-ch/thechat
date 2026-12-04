import { useEffect, useRef, type MouseEvent, type PointerEvent, type RefObject } from "react";

/** How long a finger rests on a message before its actions open. */
export const MESSAGE_HOLD_MS = 450;
/** Movement that turns a press into a scroll or a swipe instead of a hold. */
const MOVE_SLOP = 8;
/** Horizontal travel before a press counts as a swipe. */
const SWIPE_START = 12;
/** Swipe distance (after damping) at which letting go opens the thread. */
const SWIPE_ARMED = 60;
const SWIPE_FULL = 64;
const SWIPE_MAX = 96;
/**
 * Swipes that start this close to the left screen edge are left to the
 * system (Safari's back gesture).
 */
const EDGE_ZONE = 24;
/** A click this soon after a hold or swipe ends, before any new touch, comes from that gesture. */
const CLICK_GRACE_MS = 600;

// Parts of a message that keep their own touch behaviour: the reaction chips
// stay one tap, and fields stay editable and selectable.
const OWN_TOUCH =
  "[data-message-reactions], input, textarea, select, [contenteditable=''], [contenteditable='true']";
// With a mouse, right-click keeps the browser's menu on links, media and fields.
const NATIVE_MENU = "a[href], img, video, audio, input, textarea, select, [contenteditable=''], [contenteditable='true']";

let suppressClicksUntil = 0;
if (typeof window !== "undefined") {
  // The finger that held or swiped a message lifts over a link or an image:
  // the click of that release must not open it. A new touch is a new click.
  window.addEventListener("pointerdown", () => { suppressClicksUntil = 0; }, true);
  window.addEventListener(
    "click",
    (event) => {
      if (performance.now() >= suppressClicksUntil) return;
      suppressClicksUntil = 0;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
}

interface Gesture {
  pointerId: number;
  x: number;
  y: number;
  timer: number;
  held: boolean;
  swiping: boolean;
  armed: boolean;
}

interface MessageGestureOptions {
  rowRef: RefObject<HTMLElement | null>;
  /** A touch device: holding and swiping are on, and every long press is ours. */
  touch: boolean;
  /** Opens the message's actions. Without it nothing reacts to a hold or right-click. */
  onHold?: (via: "hold" | "contextmenu") => void;
  /** Opens the message's thread. Without it a swipe does nothing. */
  onSwipe?: () => void;
}

/**
 * Touch gestures on a message row: holding it opens its actions, swiping it
 * to the right opens its thread. Right-click does the same as a hold with a
 * mouse. Visual state goes on the row as data attributes (no re-render per
 * pointer move): data-pressing while a hold is pending, data-swipe with
 * --message-swipe-x and --message-swipe-progress while it is dragged.
 */
export function useMessageGestures({ rowRef, touch, onHold, onSwipe }: MessageGestureOptions) {
  const gesture = useRef<Gesture | null>(null);
  const callbacks = useRef({ onHold, onSwipe });
  callbacks.current = { onHold, onSwipe };
  const detach = useRef<(() => void) | null>(null);
  const releaseTimer = useRef(0);

  const row = () => rowRef.current;

  const showSwipe = (offset: number | null, armed = false, phase: "move" | "release" = "move") => {
    const element = row();
    if (!element) return;
    window.clearTimeout(releaseTimer.current);
    if (offset === null) {
      element.removeAttribute("data-swipe");
      element.removeAttribute("data-swipe-armed");
      element.style.removeProperty("--message-swipe-x");
      element.style.removeProperty("--message-swipe-progress");
      return;
    }
    element.setAttribute("data-swipe", phase);
    element.toggleAttribute("data-swipe-armed", armed);
    element.style.setProperty("--message-swipe-x", `${offset}px`);
    element.style.setProperty("--message-swipe-progress", Math.min(1, offset / SWIPE_FULL).toFixed(2));
    if (phase === "release") {
      // Spring back, then drop the swipe state.
      releaseTimer.current = window.setTimeout(() => showSwipe(null), 240);
    }
  };

  const finish = () => {
    const current = gesture.current;
    if (current) window.clearTimeout(current.timer);
    gesture.current = null;
    row()?.removeAttribute("data-pressing");
    detach.current?.();
    detach.current = null;
  };

  useEffect(() => () => {
    finish();
    window.clearTimeout(releaseTimer.current);
  }, []);

  const hold = () => {
    const current = gesture.current;
    if (!current || current.held || current.swiping) return;
    window.clearTimeout(current.timer);
    current.held = true;
    row()?.removeAttribute("data-pressing");
    // Until the finger lifts, and a moment after.
    suppressClicksUntil = performance.now() + 10_000;
    if (typeof navigator.vibrate === "function") navigator.vibrate(8);
    callbacks.current.onHold?.("hold");
  };

  const onMove = (event: globalThis.PointerEvent) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId || current.held) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (!current.swiping) {
      if (Math.abs(dx) <= MOVE_SLOP && Math.abs(dy) <= MOVE_SLOP) return;
      // Moving the finger is never a hold.
      window.clearTimeout(current.timer);
      current.timer = 0;
      row()?.removeAttribute("data-pressing");
      // No thread to open, or the system's edge gesture: nothing more to do.
      if (!callbacks.current.onSwipe || current.x < EDGE_ZONE) {
        finish();
        return;
      }
      if (!(dx > SWIPE_START && Math.abs(dx) > Math.abs(dy) * 1.5)) {
        // A scroll or a swipe to the left is not ours; a short sideways move
        // is not decided yet.
        if (Math.abs(dy) > MOVE_SLOP || dx < -MOVE_SLOP) finish();
        return;
      }
      current.swiping = true;
    }
    const distance = Math.max(0, Math.min(dx, SWIPE_MAX));
    const damped = distance < SWIPE_FULL ? distance : SWIPE_FULL + (distance - SWIPE_FULL) * 0.35;
    const armed = damped >= SWIPE_ARMED;
    if (armed && !current.armed && typeof navigator.vibrate === "function") navigator.vibrate(5);
    current.armed = armed;
    showSwipe(damped, armed);
  };

  const onEnd = (event: globalThis.PointerEvent) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const cancelled = event.type === "pointercancel";
    if (current.held || current.swiping) suppressClicksUntil = performance.now() + CLICK_GRACE_MS;
    if (current.swiping) {
      showSwipe(0, false, "release");
      if (current.armed && !cancelled) {
        const open = callbacks.current.onSwipe;
        // Let the message spring back first.
        if (open) window.setTimeout(open, 120);
      }
    }
    finish();
  };

  // A scroll of the list (or of anything else) under the finger: not a hold.
  const onScroll = () => {
    const current = gesture.current;
    if (current && !current.held && !current.swiping) finish();
  };

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!touch || (event.pointerType !== "touch" && event.pointerType !== "pen") || !event.isPrimary) return;
    if (!callbacks.current.onHold && !callbacks.current.onSwipe) return;
    if ((event.target as Element).closest?.(OWN_TOUCH)) return;
    finish();
    const current: Gesture = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      timer: 0,
      held: false,
      swiping: false,
      armed: false,
    };
    gesture.current = current;
    if (callbacks.current.onHold) {
      row()?.setAttribute("data-pressing", "");
      current.timer = window.setTimeout(hold, MESSAGE_HOLD_MS);
    }
    // On the window: once the sheet opens over the finger, the release no
    // longer reaches the row.
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onEnd, true);
    window.addEventListener("pointercancel", onEnd, true);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    detach.current = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  };

  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    if (!callbacks.current.onHold) return;
    if (touch) {
      // A long press (Android fires contextmenu for it): never the browser's
      // menu, and the hold opens now if the browser was quicker than us.
      event.preventDefault();
      if (gesture.current) hold();
      return;
    }
    // A mouse: links, media, fields and selected text keep the browser's menu.
    const target = event.target as Element;
    if (target.closest?.(NATIVE_MENU)) return;
    const selection = window.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      selection.anchorNode &&
      event.currentTarget.contains(selection.anchorNode)
    ) {
      return;
    }
    event.preventDefault();
    callbacks.current.onHold("contextmenu");
  };

  return { onPointerDown, onContextMenu };
}
