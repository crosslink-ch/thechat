import { describe, expect, it } from "vitest";
import { searchPickerEmoji } from "./emoji-search";

const names = (query: string) => searchPickerEmoji(query, 240).map((entry) => entry.shortName);

describe("searchPickerEmoji", () => {
  it("matches every word of the query anywhere in the names, in any order", () => {
    const results = names("face smiling");
    // The mockup's picker finds the same 19 emojis.
    expect(results).toHaveLength(19);
    // 😃 is "smiling face with open mouth", 🙂 slightly_smiling_face.
    expect(results).toEqual(expect.arrayContaining(["smiley", "slightly_smiling_face", "smile_cat"]));
    expect([...names("smiling face")].sort()).toEqual([...results].sort());
    // A word that matches nothing leaves nothing.
    expect(names("face smiling zebra")).toEqual([]);
  });

  it("keeps names typed with spaces and single words first", () => {
    expect(names("thumbs up")).toEqual(["+1"]);
    expect(names(":tada:")).toEqual(["tada"]);
    // smile_cat as one name, then the cats that match both words.
    expect(names("smile cat")).toEqual(["smile_cat", "smiley_cat", "smirk_cat"]);
    expect(names("party")).toEqual([
      "partying_face",
      "men-with-bunny-ears-partying",
      "women-with-bunny-ears-partying",
      "tada",
    ]);
  });
});
