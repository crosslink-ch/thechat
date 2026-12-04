import * as Popover from "@radix-ui/react-popover";
import {
  Apple,
  Clock,
  Flag,
  Hand,
  Heart,
  Lightbulb,
  PawPrint,
  Plane,
  Search,
  Smile,
  Trophy,
  type LucideIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  type SyntheticEvent,
} from "react";
import {
  EMOJI_CATEGORIES,
  PICKER_EMOJI_COUNT,
  SKIN_TONES,
  describeEmoji,
  emojiForShortName,
  lookupEmoji,
  searchPickerEmoji,
  withSkinTone,
  type EmojiCategoryName,
  type SkinTone,
} from "../lib/emoji-search";
import { useRecentReactionsStore } from "../stores/recent-reactions";
import { EmojiImage } from "./EmojiImage";
import { useMediaQuery } from "./ResponsiveShell";

/** The same condition as mobile.css's 44 px touch targets. */
export const EMOJI_PICKER_TOUCH_QUERY = "(max-width: 1023px), (pointer: coarse)";
/**
 * Devices without a mouse, whatever the window width: the search field waits
 * for a tap there, so the on-screen keyboard does not cover the emojis, and
 * there is no hover preview.
 */
export const EMOJI_PICKER_NO_HOVER_QUERY = "(pointer: coarse), (hover: none)";

const SEARCH_LIMIT = 240;
const RECENT_ROWS = 2;
const EMOJI_COUNT_LABEL = PICKER_EMOJI_COUNT.toLocaleString("en");
const TONE_SAMPLE = emojiForShortName("raised_hand")!;

const CATEGORY_ICONS: Record<EmojiCategoryName, LucideIcon> = {
  "Smileys & Emotion": Smile,
  "People & Body": Hand,
  "Animals & Nature": PawPrint,
  "Food & Drink": Apple,
  Activities: Trophy,
  "Travel & Places": Plane,
  Objects: Lightbulb,
  Symbols: Heart,
  Flags: Flag,
};

interface PickerSection {
  title: string;
  icon: LucideIcon;
  emojis: readonly string[];
}

/** A cell of the list: the section's index and the emoji's index in it. */
interface CellKey {
  section: number;
  index: number;
}

interface GridMetrics {
  columns: number;
  cell: number;
  header: number;
  viewport: number;
  emojiSize: number;
}

export interface EmojiPickerProps {
  onPick: (emoji: string) => void;
  /** Emojis the user already reacted with: marked, and picking one again removes it. */
  selected?: readonly string[];
  className?: string;
}

/**
 * Every emoji of the app's set (emoji-datasource, drawn with Twemoji), with
 * search, categories, skin tones and the recently used reactions. It fills
 * its container, so it works in a popover (EmojiPickerPopover) as well as in
 * a sheet. Containers close it on Escape (Radix Popover and Dialog do).
 *
 * Only the sections near the visible part of the list, and the one with the
 * focused emoji, mount their emojis; the others keep their height, so
 * scrolling and the category tabs work as if every emoji were there.
 */
export function EmojiPicker({ onPick, selected = [], className = "" }: EmojiPickerProps) {
  const touch = useMediaQuery(EMOJI_PICKER_TOUCH_QUERY);
  const noHover = useMediaQuery(EMOJI_PICKER_NO_HOVER_QUERY);
  const recent = useRecentReactionsStore((state) => state.recent);
  const tone = useRecentReactionsStore((state) => state.skinTone);
  const setSkinTone = useRecentReactionsStore((state) => state.setSkinTone);
  const [query, setQuery] = useState("");
  const [tonesOpen, setTonesOpen] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  // The emoji that has the focus, while the focus is in the list.
  const [focusedCell, setFocusedCell] = useState<CellKey | null>(null);
  const focusPending = useRef(false);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pendingJump = useRef<number | null>(null);
  const metrics = useGridMetrics(scrollerRef, touch);
  const { columns, cell, header, viewport } = metrics;

  // Keyed by content: callers pass a new array on every render.
  const selectedKey = selected.join("\u0000");
  const selectedSet = useMemo(
    () => new Set(selectedKey ? selectedKey.split("\u0000") : []),
    [selectedKey],
  );

  const categorySections = useMemo<PickerSection[]>(
    () =>
      EMOJI_CATEGORIES.map((category) => ({
        title: category.name,
        icon: CATEGORY_ICONS[category.name],
        emojis: category.entries.map((entry) => withSkinTone(entry, tone)),
      })),
    [tone],
  );
  const sections = useMemo<PickerSection[]>(
    () => [
      {
        title: "Recently used",
        icon: Clock,
        emojis: recent.slice(0, columns * RECENT_ROWS),
      },
      ...categorySections,
    ],
    [categorySections, columns, recent],
  );
  const offsets = useMemo(() => {
    let top = 0;
    return sections.map((section) => {
      const rows = Math.ceil(section.emojis.length / columns);
      // An empty section renders nothing, not even its heading.
      const height = rows > 0 ? header + rows * cell : 0;
      const offset = { top, height };
      top += height;
      return offset;
    });
  }, [cell, columns, header, sections]);

  const searching = query.trim().length > 0;
  const results = useMemo(
    () =>
      searching
        ? searchPickerEmoji(query, SEARCH_LIMIT).map((entry) => withSkinTone(entry, tone))
        : [],
    [query, searching, tone],
  );

  const listed: PickerSection[] = searching
    ? [{ title: "Search results", icon: Search, emojis: results }]
    : sections;

  let activeSection = -1;
  if (!searching) {
    offsets.forEach((offset, index) => {
      if (offset.top <= scrollTop + 1) activeSection = index;
    });
  }

  // The one emoji Tab and ArrowDown from the search field go to: the focused
  // one, else the first one in view (after a category jump, its first emoji).
  let tabStop: CellKey | null = null;
  if (focusedCell && focusedCell.index < (listed[focusedCell.section]?.emojis.length ?? 0)) {
    tabStop = focusedCell;
  } else if (searching) {
    tabStop = results.length ? { section: 0, index: 0 } : null;
  } else {
    for (let index = Math.max(activeSection, 0); index < sections.length; index++) {
      // The first row below the sticky heading.
      const row =
        index === activeSection
          ? Math.max(0, Math.ceil((scrollTop - offsets[index]!.top - 2) / cell))
          : 0;
      if (row * columns < sections[index]!.emojis.length) {
        tabStop = { section: index, index: row * columns };
        break;
      }
    }
  }

  const scrollToSection = useCallback(
    (index: number) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      scroller.scrollTop = offsets[index]?.top ?? 0;
      setScrollTop(scroller.scrollTop);
    },
    [offsets],
  );

  useLayoutEffect(() => {
    if (pendingJump.current === null || searching) return;
    scrollToSection(pendingJump.current);
    pendingJump.current = null;
  });

  // Focus a cell once it is rendered: its section stays mounted while it has
  // the focus, wherever the list is scrolled.
  useLayoutEffect(() => {
    if (!focusPending.current) return;
    focusPending.current = false;
    if (!focusedCell) return;
    const target = scrollerRef.current?.querySelector<HTMLElement>(
      `[data-emoji-cell="${focusedCell.section}:${focusedCell.index}"]`,
    );
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  });

  const focusCell = (key: CellKey) => {
    focusPending.current = true;
    setFocusedCell({ ...key });
  };

  const jumpTo = (index: number) => {
    if (searching) {
      pendingJump.current = index;
      setQuery("");
    } else {
      scrollToSection(index);
    }
  };

  const changeQuery = (value: string) => {
    setQuery(value);
    const scroller = scrollerRef.current;
    if (scroller) scroller.scrollTop = 0;
    setScrollTop(0);
  };

  const chooseTone = (next: SkinTone) => {
    setSkinTone(next);
    setTonesOpen(false);
  };

  const cellFrom = (event: SyntheticEvent) =>
    (event.target as HTMLElement).closest<HTMLButtonElement>("[data-emoji-cell]");

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && searching) {
      event.preventDefault();
      if (results[0]) onPick(results[0]);
    } else if (event.key === "ArrowDown" && tabStop) {
      event.preventDefault();
      focusCell(tabStop);
    }
  };

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = cellKey(cellFrom(event));
    if (!from) return;
    const pageRows = Math.max(1, Math.floor((viewport - header) / cell));
    const target = moveCell(listed, columns, from, event.key, pageRows);
    if (target === undefined) return;
    event.preventDefault();
    if (target) focusCell(target);
    else if (event.key === "ArrowUp") searchRef.current?.focus();
  };

  // Mount what is visible plus half a screen above and below, and the section
  // of the focused emoji, so the focus never drops out of the list.
  const isMounted = (index: number) => {
    if (searching || index === tabStop?.section) return true;
    const offset = offsets[index]!;
    return offset.top < scrollTop + viewport * 1.5 && offset.top + offset.height > scrollTop - viewport / 2;
  };

  return (
    <div
      data-emoji-picker
      className={`flex min-h-0 w-full flex-1 flex-col text-text ${className}`}
    >
      <div className="flex items-center gap-1.5 px-2.5 pb-1.5 pt-2.5">
        <label className={`flex ${touch ? "h-[44px]" : "h-9"} min-w-0 flex-1 items-center gap-2 rounded-lg border border-border-strong bg-base px-2.5 text-text-dimmed transition-[border-color,box-shadow] duration-150 focus-within:border-accent/60 focus-within:ring-3 focus-within:ring-accent/15`}>
          <Search size={16} aria-hidden="true" className="shrink-0" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            onKeyDown={onSearchKeyDown}
            placeholder={`Search ${EMOJI_COUNT_LABEL} emojis`}
            aria-label="Search emoji"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="search"
            className="h-full min-w-0 flex-1 border-none bg-transparent p-0 font-[inherit] text-[0.929rem] text-text outline-none placeholder:text-text-placeholder"
          />
        </label>
        <button
          type="button"
          data-emoji-tone-toggle
          className={`inline-flex ${touch ? "size-[44px]" : "size-9"} shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border-strong bg-base transition-colors duration-150 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent aria-expanded:bg-hover`}
          aria-label={`Skin tone: ${SKIN_TONES[tone].toLowerCase()}`}
          aria-expanded={tonesOpen}
          title="Skin tone"
          onClick={() => setTonesOpen((open) => !open)}
        >
          <EmojiImage emoji={withSkinTone(TONE_SAMPLE, tone)} size={20} />
        </button>
      </div>

      {tonesOpen && (
        <div
          role="group"
          aria-label="Skin tone"
          className="flex justify-end gap-1 px-2.5 pb-1.5"
        >
          {SKIN_TONES.map((label, index) => (
            <button
              key={label}
              type="button"
              className="inline-flex size-8 cursor-pointer items-center justify-center rounded-md border-none bg-transparent transition-colors duration-150 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent aria-pressed:bg-accent/15 aria-pressed:ring-1 aria-pressed:ring-accent aria-pressed:ring-inset"
              aria-label={`${label} skin tone`}
              aria-pressed={tone === index}
              onClick={() => chooseTone(index as SkinTone)}
            >
              <EmojiImage emoji={withSkinTone(TONE_SAMPLE, index as SkinTone)} size={20} />
            </button>
          ))}
        </div>
      )}

      <nav aria-label="Emoji categories" className="flex border-b border-border px-1.5">
        {sections.map((section, index) => {
          const Icon = section.icon;
          return (
            <button
              key={section.title}
              type="button"
              data-emoji-category
              className="-mb-px inline-flex h-9 min-w-0 flex-1 cursor-pointer items-center justify-center border-x-0 border-b-2 border-t-0 border-transparent bg-transparent text-text-dimmed transition-colors duration-150 hover:text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent aria-[current=true]:border-accent aria-[current=true]:text-text"
              aria-label={section.title}
              aria-current={index === activeSection ? "true" : undefined}
              title={section.title}
              onClick={() => jumpTo(index)}
            >
              <Icon size={17} aria-hidden="true" />
            </button>
          );
        })}
      </nav>

      <div
        ref={scrollerRef}
        data-emoji-grid
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2"
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        onClick={(event) => {
          const target = cellFrom(event);
          if (target?.dataset.emoji) onPick(target.dataset.emoji);
        }}
        onMouseOver={(event) => {
          const target = cellFrom(event);
          if (target?.dataset.emoji) setPreview(target.dataset.emoji);
        }}
        onFocus={(event) => {
          const target = cellFrom(event);
          if (target?.dataset.emoji) setPreview(target.dataset.emoji);
          const key = cellKey(target);
          if (key) {
            setFocusedCell((current) =>
              current?.section === key.section && current.index === key.index ? current : key,
            );
          }
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setFocusedCell(null);
          }
        }}
        onKeyDown={onGridKeyDown}
      >
        {listed.map((section, index) => (
          <EmojiSection
            key={section.title}
            section={index}
            title={section.title}
            emojis={section.emojis}
            mounted={isMounted(index)}
            metrics={metrics}
            selected={selectedSet}
            tabStop={tabStop?.section === index ? tabStop.index : -1}
          />
        ))}
        {searching && results.length === 0 && (
          <p className="px-1 py-4 text-[0.929rem] text-text-dimmed">No emoji match “{query.trim()}”</p>
        )}
      </div>
      <p className="sr-only" aria-live="polite">
        {searching ? (results.length ? `${results.length} emoji found` : "No emoji found") : ""}
      </p>

      {!noHover && (
        <div className="flex h-11 shrink-0 items-center gap-2.5 border-t border-border px-3 text-[0.857rem] text-text-muted">
          {preview ? (
            <>
              <EmojiImage emoji={preview} size={26} />
              <span className="min-w-0 truncate">:{lookupEmoji(preview)?.entry.shortName ?? preview}:</span>
            </>
          ) : (
            <span className="text-text-dimmed">Hover an emoji</span>
          )}
          <span className="ml-auto shrink-0 text-[0.786rem] text-text-dimmed">
            {EMOJI_COUNT_LABEL} emojis
          </span>
        </div>
      )}
    </div>
  );
}

const EmojiSection = memo(function EmojiSection({
  section,
  title,
  emojis,
  mounted,
  metrics,
  selected,
  tabStop,
}: {
  section: number;
  title: string;
  emojis: readonly string[];
  mounted: boolean;
  metrics: GridMetrics;
  selected: ReadonlySet<string>;
  /** The index of the emoji that is in the tab order, or -1. */
  tabStop: number;
}) {
  const { columns, cell, header, emojiSize } = metrics;
  if (emojis.length === 0) return null;
  return (
    <section aria-label={title} data-emoji-section={title}>
      <h3
        className="sticky top-0 z-[1] m-0 flex items-end bg-surface px-1 pb-1 text-[0.786rem] font-semibold text-text-dimmed"
        style={{ height: header }}
      >
        {title}
      </h3>
      {mounted ? (
        <div
          className="grid"
          style={{
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            gridAutoRows: `${cell}px`,
          }}
        >
          {emojis.map((emoji, index) => {
            const mine = selected.has(emoji);
            return (
              <button
                key={emoji}
                type="button"
                data-emoji-cell={`${section}:${index}`}
                data-emoji={emoji}
                tabIndex={index === tabStop ? 0 : -1}
                aria-label={describeEmoji(emoji)}
                aria-pressed={mine || undefined}
                className={`flex h-full w-full scroll-mt-8 cursor-pointer items-center justify-center rounded-lg border-none p-0 outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
                  mine ? "bg-accent/15 hover:bg-accent/25" : "bg-transparent hover:bg-hover focus-visible:bg-hover"
                }`}
              >
                <EmojiImage emoji={emoji} size={emojiSize} />
              </button>
            );
          })}
        </div>
      ) : (
        <div style={{ height: Math.ceil(emojis.length / columns) * cell }} />
      )}
    </section>
  );
});

/**
 * Columns and row heights follow the list's width and the root font size, so
 * the placeholder heights of unmounted sections match the mounted ones.
 */
function useGridMetrics(scroller: RefObject<HTMLDivElement | null>, touch: boolean): GridMetrics {
  const measure = useCallback((): GridMetrics => {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 14;
    const cell = touch ? Math.max(44, rem * 3.15) : rem * 2.5;
    const width = scroller.current?.clientWidth ?? 0;
    // The list has 0.5rem of padding on each side.
    const columns = width > 0 ? Math.max(1, Math.floor((width - rem) / cell)) : touch ? 8 : 9;
    return {
      columns,
      cell,
      header: rem * 2,
      viewport: scroller.current?.clientHeight || 400,
      emojiSize: Math.round(cell * (touch ? 0.6 : 0.63)),
    };
  }, [scroller, touch]);
  const [metrics, setMetrics] = useState(measure);

  useLayoutEffect(() => {
    const update = () =>
      setMetrics((previous) => {
        const next = measure();
        return previous.columns === next.columns &&
          previous.cell === next.cell &&
          previous.header === next.header &&
          previous.viewport === next.viewport &&
          previous.emojiSize === next.emojiSize
          ? previous
          : next;
      });
    update();
    const element = scroller.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measure, scroller]);

  return metrics;
}

function cellKey(cell: HTMLElement | null): CellKey | null {
  const match = /^(\d+):(\d+)$/.exec(cell?.dataset.emojiCell ?? "");
  return match ? { section: Number(match[1]), index: Number(match[2]) } : null;
}

/**
 * The cell a key moves the focus to: arrows by one emoji or one row, Page Up
 * and Page Down by a page of rows, across sections (the same column, or the
 * last emoji of a shorter row). `null` means there is no cell in that
 * direction, `undefined` that the key does not move the focus.
 */
function moveCell(
  sections: readonly PickerSection[],
  columns: number,
  from: CellKey,
  key: string,
  pageRows: number,
): CellKey | null | undefined {
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const step = key === "ArrowRight" ? 1 : -1;
    let section = from.section;
    let index = from.index + step;
    while (section >= 0 && section < sections.length) {
      if (index >= 0 && index < sections[section]!.emojis.length) return { section, index };
      section += step;
      index = step > 0 ? 0 : (sections[section]?.emojis.length ?? 0) - 1;
    }
    return null;
  }
  const steps: Partial<Record<string, number>> = {
    ArrowUp: -1,
    ArrowDown: 1,
    PageUp: -pageRows,
    PageDown: pageRows,
  };
  const step = steps[key];
  if (step === undefined) return undefined;
  // The first cell of every row, in order.
  const rows: CellKey[] = [];
  sections.forEach((section, index) => {
    for (let start = 0; start < section.emojis.length; start += columns) {
      rows.push({ section: index, index: start });
    }
  });
  const column = from.index % columns;
  const row = rows.findIndex(
    (start) => start.section === from.section && start.index === from.index - column,
  );
  let to = row + step;
  if (to < 0 || to >= rows.length) {
    if (Math.abs(step) === 1) return null;
    to = Math.min(Math.max(to, 0), rows.length - 1);
  }
  const start = rows[to]!;
  const length = sections[start.section]!.emojis.length;
  return { section: start.section, index: Math.min(start.index + column, length - 1) };
}

export interface EmojiPickerPopoverProps extends Omit<EmojiPickerProps, "className"> {
  /** The button that opens the picker. */
  children: ReactElement;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  align?: "start" | "center" | "end";
  /** Block the page behind the picker: the first click outside only closes it. */
  modal?: boolean;
}

/** The picker in a popover below (or, without room, above) its trigger. */
export function EmojiPickerPopover({
  children,
  open,
  onOpenChange,
  onPick,
  selected,
  align = "end",
  modal = false,
}: EmojiPickerPopoverProps) {
  const noHover = useMediaQuery(EMOJI_PICKER_NO_HOVER_QUERY);
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange} modal={modal}>
      <Popover.Trigger asChild>{children}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align={align}
          sideOffset={6}
          collisionPadding={8}
          aria-label="Choose a reaction"
          // Without a mouse the search field waits for a tap, so the on-screen
          // keyboard does not cover the emojis as soon as the picker opens.
          onOpenAutoFocus={(event) => {
            if (noHover) event.preventDefault();
          }}
          className="z-50 flex h-[min(29rem,var(--radix-popover-content-available-height))] w-[min(25.5rem,calc(100vw_-_1rem))] flex-col overflow-hidden rounded-xl border border-border-strong bg-surface shadow-card animate-fade-in"
        >
          <EmojiPicker
            selected={selected}
            onPick={(emoji) => {
              onOpenChange(false);
              onPick(emoji);
            }}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
