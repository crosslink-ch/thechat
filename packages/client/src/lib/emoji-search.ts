import emojiData from "emoji-datasource/emoji.json";

/** One emoji from emoji-datasource, by its short names. */
export interface EmojiEntry {
  /** The unicode character(s). */
  emoji: string;
  /** The first short name, e.g. "smile". */
  shortName: string;
  shortNames: string[];
  /** The lower-case Unicode name, e.g. "thumbs up sign". */
  name: string;
  /** The five skin tone versions, light to dark, for emojis that have them. */
  skins?: readonly string[];
}

interface EmojiDataEntry {
  unified: string;
  name: string;
  short_name: string;
  short_names: string[];
  category: string;
  sort_order: number;
  obsoleted_by?: string;
  skin_variations?: Record<string, { unified: string }>;
}

/** Skin tone choices: 0 is the default (yellow), 1 to 5 are light to dark. */
export const SKIN_TONES = [
  "Default",
  "Light",
  "Medium-light",
  "Medium",
  "Medium-dark",
  "Dark",
] as const;
export type SkinTone = 0 | 1 | 2 | 3 | 4 | 5;
const SKIN_TONE_CODES = ["1F3FB", "1F3FC", "1F3FD", "1F3FE", "1F3FF"];

/**
 * Picker categories, in the order Slack shows them. "Component" (the bare
 * skin tone swatches and hair parts) is not offered on its own.
 */
const PICKER_CATEGORIES = [
  "Smileys & Emotion",
  "People & Body",
  "Animals & Nature",
  "Food & Drink",
  "Activities",
  "Travel & Places",
  "Objects",
  "Symbols",
  "Flags",
] as const;
export type EmojiCategoryName = (typeof PICKER_CATEGORIES)[number];

const toEmoji = (unified: string) =>
  String.fromCodePoint(...unified.split("-").map((hex) => parseInt(hex, 16)));

function skinsOf(entry: EmojiDataEntry) {
  const variations = entry.skin_variations;
  if (!variations) return undefined;
  // Two-person emojis key "both people in this tone" as "1F3FB-1F3FB".
  const skins = SKIN_TONE_CODES.map(
    (code) => variations[code] ?? variations[`${code}-${code}`],
  );
  return skins.every(Boolean)
    ? skins.map((variation) => toEmoji(variation!.unified))
    : undefined;
}

const SOURCE = (emojiData as EmojiDataEntry[])
  .filter((entry) => !entry.obsoleted_by)
  .sort((a, b) => a.sort_order - b.sort_order);

const ENTRIES: EmojiEntry[] = SOURCE.map((entry) => ({
  emoji: toEmoji(entry.unified),
  shortName: entry.short_name,
  shortNames: entry.short_names,
  name: entry.name.toLowerCase(),
  skins: skinsOf(entry),
}));

/** Every emoji the picker offers, by category. */
export const EMOJI_CATEGORIES: readonly {
  name: EmojiCategoryName;
  entries: readonly EmojiEntry[];
}[] = PICKER_CATEGORIES.map((name) => ({
  name,
  entries: ENTRIES.filter((_, index) => SOURCE[index]!.category === name),
}));

const PICKER_ENTRIES = EMOJI_CATEGORIES.flatMap((category) => category.entries);
export const PICKER_EMOJI_COUNT = PICKER_ENTRIES.length;

const BY_NAME = new Map<string, EmojiEntry>();
for (const entry of ENTRIES) {
  for (const name of entry.shortNames) if (!BY_NAME.has(name)) BY_NAME.set(name, entry);
}

const BY_EMOJI = new Map<string, { entry: EmojiEntry; tone: SkinTone }>();
for (const entry of ENTRIES) {
  BY_EMOJI.set(entry.emoji, { entry, tone: 0 });
  entry.skins?.forEach((skin, index) =>
    BY_EMOJI.set(skin, { entry, tone: (index + 1) as SkinTone }),
  );
}

/** The emoji for an exact short name ("smile" -> 😄), if any. */
export function emojiForShortName(name: string): EmojiEntry | undefined {
  return BY_NAME.get(name.toLowerCase());
}

/** The entry and skin tone of an emoji character: 👍🏽 is +1 in tone 3. */
export function lookupEmoji(emoji: string) {
  return BY_EMOJI.get(emoji);
}

/** A name for screen readers: "thumbs up sign, medium skin tone". */
export function describeEmoji(emoji: string) {
  const found = BY_EMOJI.get(emoji);
  if (!found) return emoji;
  return found.tone
    ? `${found.entry.name}, ${SKIN_TONES[found.tone].toLowerCase()} skin tone`
    : found.entry.name;
}

/** The emoji in the chosen skin tone, when it has skin tones. */
export function withSkinTone(entry: EmojiEntry, tone: SkinTone) {
  return tone && entry.skins ? entry.skins[tone - 1]! : entry.emoji;
}

function rank(entry: EmojiEntry, query: string, matchNames: boolean) {
  let best = Infinity;
  for (const name of entry.shortNames) {
    if (name === query) best = Math.min(best, 0);
    else if (name.startsWith(query)) best = Math.min(best, 1);
    else if (name.split("_").some((word) => word.startsWith(query))) best = Math.min(best, 2);
    else if (name.includes(query)) best = Math.min(best, 3);
  }
  // "party" also finds 🎉 by its Unicode name, "party popper".
  if (best === Infinity && matchNames && ` ${entry.name}`.includes(` ${query.replace(/_/g, " ")}`)) {
    best = 4;
  }
  return best;
}

function search(
  entries: readonly EmojiEntry[],
  limit: number,
  rankOf: (entry: EmojiEntry) => number,
) {
  const scored: { entry: EmojiEntry; rank: number; order: number }[] = [];
  entries.forEach((entry, order) => {
    const value = rankOf(entry);
    if (value !== Infinity) scored.push({ entry, rank: value, order });
  });
  return scored
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, limit)
    .map((item) => item.entry);
}

/**
 * Best matches for a query: exact short name, then names that start with
 * the query, then names with a word ("_"-separated) that starts with it,
 * then any name containing it. Ties keep emoji-datasource's sort order.
 */
export function searchEmoji(query: string, limit = 8): EmojiEntry[] {
  const normalized = query.toLowerCase();
  if (!normalized) return [];
  return search(ENTRIES, limit, (entry) => rank(entry, normalized, false));
}

/**
 * The picker's search: the same ranking over the emojis the picker shows,
 * then emojis with a word of their Unicode name starting with the query.
 * Accepts ":tada:" and "thumbs up" as well as "tada" and "thumbs_up".
 *
 * Several words first match as one name ("thumbs up" is thumbs_up, "smile
 * cat" is smile_cat). After those come the emojis that every word matches on
 * its own, in any order ("face smiling"), best matches first.
 */
export function searchPickerEmoji(query: string, limit: number): EmojiEntry[] {
  const words = query
    .trim()
    .toLowerCase()
    .replace(/^:|:$/g, "")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [];
  const phrase = words.join("_");
  return search(PICKER_ENTRIES, limit, (entry) => {
    const asPhrase = rank(entry, phrase, true);
    if (asPhrase !== Infinity || words.length === 1) return asPhrase;
    // Ranks 0 to 4 belong to the phrase; each word adds its own rank.
    return words.reduce((total, word) => total + rank(entry, word, true), 5);
  });
}
