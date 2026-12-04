import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, MoreHorizontal, SmilePlus } from "lucide-react";
import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type KeyboardEvent,
} from "react";
import type { MessageReactionsController } from "../hooks/useMessageReactions";
import { describeEmoji, lookupEmoji } from "../lib/emoji-search";
import type { MessageAction, MessageActionTarget } from "../lib/message-actions";
import { useRecentReactionsStore } from "../stores/recent-reactions";
import { EmojiImage } from "./EmojiImage";
import { EmojiPickerPopover } from "./EmojiPicker";
import { menuContentClass, menuItemClass } from "./ui";

/**
 * Devices with a mouse or trackpad get the hover toolbar, whatever the window
 * width; touch devices keep the buttons under the message.
 */
export const MESSAGE_TOOLBAR_QUERY = "(hover: hover) and (pointer: fine)";

const QUICK_REACTIONS = 3;
/** How far the toolbar sticks out above the message (Tailwind -top-4 at the 14 px root). */
const TOOLBAR_OVERHANG = 14;
const TOOLTIP_ROOM = 34;

interface MessageActionsToolbarProps {
  visible: boolean;
  reactions: MessageReactionsController;
  target: MessageActionTarget;
  actions: readonly MessageAction[];
  /** The picker or the More menu opened or closed. */
  onMenuOpenChange: (open: boolean) => void;
  onActionResult: (error: string | null) => void;
}

/**
 * The floating toolbar on the top-right corner of the hovered (or keyboard
 * focused) message: quick reactions, the emoji picker, then the message
 * actions, with the ones marked "more" in a menu.
 */
export function MessageActionsToolbar({
  visible,
  reactions,
  target,
  actions,
  onMenuOpenChange,
  onActionResult,
}: MessageActionsToolbarProps) {
  const ref = useRef<HTMLDivElement>(null);
  const recent = useRecentReactionsStore((state) => state.recent);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(0);
  const [inside, setInside] = useState(false);
  const [tipsBelow, setTipsBelow] = useState(false);
  const [done, setDone] = useState<MessageAction | null>(null);

  const quick = reactions.canReact ? recent.slice(0, QUICK_REACTIONS) : [];
  const bar = actions.filter((action) => action.toolbar === "bar");
  const more = actions.filter((action) => action.toolbar === "more");

  // Straddle the message's top edge, unless the scroll area would clip the
  // toolbar (the first message): then sit inside the message, with tooltips
  // below the buttons.
  useLayoutEffect(() => {
    if (!visible) return;
    // The message row: the toolbar is positioned against it.
    const row = ref.current?.offsetParent;
    if (!(row instanceof HTMLElement)) return;
    const rowTop = row.getBoundingClientRect().top;
    const scroller = scrollParent(row);
    const edge = scroller ? scroller.getBoundingClientRect().top : 0;
    const roomAbove = rowTop - edge;
    const fitsAbove = roomAbove >= TOOLBAR_OVERHANG + 4;
    setInside(!fitsAbove);
    setTipsBelow(!fitsAbove || roomAbove - TOOLBAR_OVERHANG < TOOLTIP_ROOM);
  }, [visible]);

  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(null), 2000);
    return () => window.clearTimeout(timer);
  }, [done]);

  const run = async (action: MessageAction) => {
    setDone(null);
    onActionResult(null);
    try {
      await action.run(target);
      if (action.done) setDone(action);
    } catch {
      onActionResult(action.failed ?? `Could not ${action.label.toLowerCase()}. Try again.`);
    }
  };

  const items = () =>
    Array.from(ref.current?.querySelectorAll<HTMLElement>("[data-toolbar-item]") ?? []);

  // One Tab stop per toolbar; the arrow keys move between its buttons.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items();
    const index = list.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    const next =
      event.key === "ArrowRight" ? (index + 1) % list.length
      : event.key === "ArrowLeft" ? (index - 1 + list.length) % list.length
      : event.key === "Home" ? 0
      : event.key === "End" ? list.length - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    list[next]!.focus();
  };

  let position = 0;
  const tabIndex = () => (position++ === focusIndex ? 0 : -1);

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Message actions"
      data-message-toolbar
      data-visible={visible ? "true" : "false"}
      data-tips={tipsBelow ? "below" : "above"}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        const index = items().indexOf(event.target as HTMLElement);
        if (index >= 0) setFocusIndex(index);
      }}
      className={`absolute right-4 z-10 flex items-center gap-px rounded-[10px] border border-border-strong bg-surface p-[3px] shadow-input transition-opacity duration-100 ${
        inside ? "top-1" : "-top-4"
      } ${visible ? "opacity-100" : "pointer-events-none opacity-0"}`}
    >
      {quick.map((emoji) => {
        const mine = reactions.mine.includes(emoji);
        const shortName = lookupEmoji(emoji)?.entry.shortName;
        const tip = shortName ? `:${shortName}:` : emoji;
        return (
          <ToolbarButton
            key={emoji}
            tabIndex={tabIndex()}
            aria-label={`React with ${describeEmoji(emoji)}`}
            aria-pressed={mine}
            data-tooltip={mine ? `Remove ${tip}` : `React with ${tip}`}
            disabled={reactions.pending !== null}
            className={mine ? "bg-accent/15 hover:bg-accent/25" : undefined}
            onClick={() => reactions.pick(emoji)}
          >
            <EmojiImage emoji={emoji} size={18} />
          </ToolbarButton>
        );
      })}
      {reactions.canReact && (
        <EmojiPickerPopover
          modal
          open={pickerOpen}
          onOpenChange={(open) => {
            setPickerOpen(open);
            onMenuOpenChange(open);
          }}
          selected={reactions.mine}
          onPick={reactions.pick}
        >
          <ToolbarButton tabIndex={tabIndex()} aria-label="Add reaction" data-tooltip="Add reaction">
            <SmilePlus size={16} aria-hidden="true" />
          </ToolbarButton>
        </EmojiPickerPopover>
      )}
      {reactions.canReact && actions.length > 0 && (
        <span aria-hidden="true" className="mx-1 h-[18px] w-px bg-border-strong" />
      )}
      {bar.map((action) => {
        const Icon = done === action ? Check : action.icon;
        return (
          <ToolbarButton
            key={action.id}
            tabIndex={tabIndex()}
            aria-label={action.label}
            data-action={action.id}
            data-tooltip={done === action ? "Copied!" : action.label}
            onClick={() => void run(action)}
          >
            <Icon size={16} aria-hidden="true" className={done === action ? "text-success" : undefined} />
          </ToolbarButton>
        );
      })}
      {more.length > 0 && (
        <DropdownMenu.Root
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            onMenuOpenChange(open);
          }}
        >
          <DropdownMenu.Trigger asChild>
            <ToolbarButton
              tabIndex={tabIndex()}
              aria-label="More actions"
              data-tooltip={(done && more.includes(done) && done.done) || "More actions"}
            >
              {done && more.includes(done) ? (
                <Check size={16} aria-hidden="true" className="text-success" />
              ) : (
                <MoreHorizontal size={16} aria-hidden="true" />
              )}
            </ToolbarButton>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={6} collisionPadding={8} className={`${menuContentClass} z-50`}>
              {more.map((action) => (
                <DropdownMenu.Item
                  key={action.id}
                  data-action={action.id}
                  className={menuItemClass}
                  onSelect={() => void run(action)}
                >
                  <action.icon size={16} aria-hidden="true" className="text-text-dimmed" />
                  {action.label}
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      )}
      <span role={done ? "status" : undefined} aria-live="polite" className="sr-only">
        {done?.done ?? ""}
      </span>
    </div>
  );
}

const ToolbarButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<"button"> & { "data-tooltip": string }>(
  function ToolbarButton({ className, ...props }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        data-toolbar-item
        {...props}
        className={`relative inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent p-0 text-text-muted transition-colors duration-100 hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-wait data-[state=open]:bg-hover data-[state=open]:text-text ${className ?? ""}`}
      />
    );
  },
);

function scrollParent(element: HTMLElement) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}
