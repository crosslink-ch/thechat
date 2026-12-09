import { TextQuote } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { ChatMessage } from "@thechat/shared";
import { quoteFromSelection, quoteSelection } from "../lib/message-quote";
import { useQuoteComposer } from "./MessageQuote";

const EDGE_GAP = 8;
const BUTTON_CLEARANCE = 44;
/** Matches the button's `h-8`. */
const BUTTON_HEIGHT = 32;

interface QuoteTarget {
  messageId: string;
  text: string;
  top: number;
  left: number;
  placement: "above" | "below";
}

/**
 * A Quote button over words selected inside one message of this list. It
 * appears once a mouse selection is made and leaves the selection alone, so
 * the browser's own copy keeps working. Choosing it puts the selected words
 * into this view's composer as a quote.
 */
export function SelectionQuoteButton({
  scrollContainerRef,
  messages,
}: {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** The messages shown in the list, to name the quoted author. */
  messages: readonly ChatMessage[];
}) {
  const quoteInto = useQuoteComposer();
  const [target, setTarget] = useState<QuoteTarget | null>(null);
  const pointerDownRef = useRef(false);
  const frameRef = useRef<number | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const measure = useCallback(() => {
    frameRef.current = null;
    const container = scrollContainerRef.current;
    const anchor = container?.parentElement;
    if (!container || !anchor || pointerDownRef.current) {
      setTarget(null);
      return;
    }
    const quote = quoteFromSelection(window.getSelection(), container);
    if (!quote || !messagesRef.current.some((message) => message.id === quote.messageId)) {
      setTarget(null);
      return;
    }
    const selection = quote.range.getBoundingClientRect();
    const visible = container.getBoundingClientRect();
    if (selection.bottom < visible.top || selection.top > visible.bottom) {
      setTarget(null);
      return;
    }
    const frame = anchor.getBoundingClientRect();
    const roomAbove = selection.top - Math.max(frame.top, visible.top);
    const placement = roomAbove >= BUTTON_CLEARANCE ? "above" : "below";
    const centre = (selection.left + selection.right) / 2 - frame.left;
    setTarget({
      messageId: quote.messageId,
      text: quote.text,
      placement,
      // Below a selection that runs past the list, the button stays inside
      // the list instead of covering the composer.
      top:
        placement === "above"
          ? selection.top - frame.top - EDGE_GAP
          : Math.min(
              selection.bottom - frame.top + EDGE_GAP,
              visible.bottom - frame.top - EDGE_GAP - BUTTON_HEIGHT,
            ),
      left: Math.min(Math.max(centre, BUTTON_CLEARANCE + EDGE_GAP), frame.width - BUTTON_CLEARANCE - EDGE_GAP),
    });
  }, [scrollContainerRef]);

  const schedule = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(measure);
  }, [measure]);

  useEffect(() => {
    if (!quoteInto) return;
    const container = scrollContainerRef.current;
    const onPointerDown = (event: PointerEvent) => {
      // Mouse selections are measured once the drag ends. Only the primary
      // button selects text: a right-click opens a menu that may swallow
      // the matching pointerup.
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      if (!container?.contains(event.target as Node)) return;
      pointerDownRef.current = true;
      setTarget(null);
    };
    const onPointerUp = () => {
      if (!pointerDownRef.current) return;
      pointerDownRef.current = false;
      schedule();
    };
    document.addEventListener("selectionchange", schedule);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    // A drag can end without a pointerup reaching the page.
    document.addEventListener("pointercancel", onPointerUp);
    document.addEventListener("contextmenu", onPointerUp);
    window.addEventListener("blur", onPointerUp);
    window.addEventListener("resize", schedule);
    container?.addEventListener("scroll", schedule, { passive: true });
    return () => {
      document.removeEventListener("selectionchange", schedule);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerUp);
      document.removeEventListener("contextmenu", onPointerUp);
      window.removeEventListener("blur", onPointerUp);
      window.removeEventListener("resize", schedule);
      container?.removeEventListener("scroll", schedule);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [quoteInto, schedule, scrollContainerRef]);

  if (!target || !quoteInto) return null;
  const quote = () => {
    const message = messagesRef.current.find((candidate) => candidate.id === target.messageId);
    setTarget(null);
    if (!message) return;
    window.getSelection()?.removeAllRanges();
    quoteInto(quoteSelection(message, target.text));
  };
  return (
    <button
      type="button"
      data-selection-quote=""
      // Keep the selection alive: a default mousedown would collapse it.
      onMouseDown={(event) => event.preventDefault()}
      // A tap can clear the native selection, and with it this button,
      // before the click arrives, so touch and pen quote when they press.
      onPointerDown={(event) => {
        if (event.pointerType === "mouse") return;
        event.preventDefault();
        quote();
      }}
      onClick={quote}
      style={{ top: target.top, left: target.left }}
      className={`absolute z-20 flex h-8 -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-2.5 font-[inherit] text-[0.857rem] font-medium text-text shadow-card transition-colors duration-100 hover:bg-elevated animate-fade-in ${
        target.placement === "above" ? "-translate-y-full" : ""
      }`}
    >
      <TextQuote size={14} aria-hidden="true" />
      Quote
    </button>
  );
}
