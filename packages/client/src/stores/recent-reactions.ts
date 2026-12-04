import { create } from "zustand";
import type { SkinTone } from "../lib/emoji-search";

const RECENT_KEY = "thechat:recent-reactions";
const SKIN_TONE_KEY = "thechat:emoji-skin-tone";
const MAX_RECENT = 24;

/** What a new device starts with; the quick reactions show the first three. */
export const DEFAULT_RECENT_REACTIONS: readonly string[] = ["👍", "❤️", "😂"];

interface RecentReactionsStore {
  /** Emojis this device reacted with, newest first. */
  recent: string[];
  skinTone: SkinTone;
  record: (emoji: string) => void;
  setSkinTone: (tone: SkinTone) => void;
}

function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage denied or full: the choice lasts for this session only.
  }
}

function loadRecent(): string[] {
  try {
    const stored: unknown = JSON.parse(read(RECENT_KEY) ?? "null");
    if (Array.isArray(stored)) {
      const recent = stored
        .filter((emoji): emoji is string => typeof emoji === "string" && emoji.length > 0)
        .slice(0, MAX_RECENT);
      if (recent.length > 0) return recent;
    }
  } catch {
    // Unreadable value: start over with the defaults.
  }
  return [...DEFAULT_RECENT_REACTIONS];
}

function loadSkinTone(): SkinTone {
  const stored = Number(read(SKIN_TONE_KEY));
  return Number.isInteger(stored) && stored >= 0 && stored <= 5 ? (stored as SkinTone) : 0;
}

/**
 * Recently used reactions and the chosen skin tone, kept on this device in
 * localStorage. The emoji picker's "Recently used" section and the quick
 * reactions read it; every successful reaction updates it.
 */
export const useRecentReactionsStore = create<RecentReactionsStore>()((set, get) => ({
  recent: loadRecent(),
  skinTone: loadSkinTone(),

  record: (emoji) => {
    const { recent } = get();
    if (!emoji || recent[0] === emoji) return;
    const next = [emoji, ...recent.filter((existing) => existing !== emoji)].slice(0, MAX_RECENT);
    set({ recent: next });
    write(RECENT_KEY, JSON.stringify(next));
  },

  setSkinTone: (skinTone) => {
    set({ skinTone });
    write(SKIN_TONE_KEY, String(skinTone));
  },
}));

export function recordRecentReaction(emoji: string) {
  useRecentReactionsStore.getState().record(emoji);
}
