import { describe, it, expect } from "vitest";
import { levelFromXp, bucketCharactersByLevel } from "./db.js";

// A 5-level fixture: level 1 = [0, 100), level 2 = [100, 300),
// level 3 = [300, 600), level 4 = [600, 1000), level 5 = [1000, ...).
// Cumulative thresholds = [0, 100, 300, 600, 1000].
const FIXTURE_THRESHOLDS = [0, 100, 300, 600, 1000];

describe("levelFromXp", () => {
  it("returns 1 for xp at the floor", () => {
    expect(levelFromXp(0, FIXTURE_THRESHOLDS)).toBe(1);
  });

  it("returns 1 for xp just below the level-2 threshold", () => {
    expect(levelFromXp(99, FIXTURE_THRESHOLDS)).toBe(1);
  });

  it("returns 2 exactly at the level-2 threshold", () => {
    expect(levelFromXp(100, FIXTURE_THRESHOLDS)).toBe(2);
  });

  it("returns the correct level for mid-bucket xp", () => {
    expect(levelFromXp(450, FIXTURE_THRESHOLDS)).toBe(3);
  });

  it("returns the top fixture level for xp at its threshold", () => {
    expect(levelFromXp(1000, FIXTURE_THRESHOLDS)).toBe(5);
  });

  it("returns the top fixture level for xp far above its threshold", () => {
    expect(levelFromXp(1_000_000, FIXTURE_THRESHOLDS)).toBe(5);
  });

  it("caps at level 20 for an over-long thresholds array", () => {
    // 21 thresholds → level 21 would be reachable without the cap.
    const longThresholds = Array.from({ length: 21 }, (_, i) => i * 100);
    expect(levelFromXp(2_000_000, longThresholds)).toBe(20);
  });
});

describe("bucketCharactersByLevel", () => {
  // Brackets covering levels 1-2, 3-4, 5+
  const BRACKETS = [
    { label: "1-2", min: 1, max: 2 },
    { label: "3-4", min: 3, max: 4 },
    { label: "5-5", min: 5, max: 5 },
  ];

  it("assigns each character to the bracket containing its level", () => {
    const result = bucketCharactersByLevel(
      [
        { character_id: "a", xp: 0 },     // level 1
        { character_id: "b", xp: 450 },   // level 3
        { character_id: "c", xp: 1000 },  // level 5
      ],
      BRACKETS,
      FIXTURE_THRESHOLDS
    );

    expect([...result["1-2"]]).toEqual(["a"]);
    expect([...result["3-4"]]).toEqual(["b"]);
    expect([...result["5-5"]]).toEqual(["c"]);
  });

  it("deduplicates the same character_id appearing multiple times", () => {
    const result = bucketCharactersByLevel(
      [
        { character_id: "a", xp: 0 },
        { character_id: "a", xp: 0 },
        { character_id: "a", xp: 0 },
      ],
      BRACKETS,
      FIXTURE_THRESHOLDS
    );

    expect(result["1-2"].size).toBe(1);
  });

  it("dedupes by an alternate key field when keyField is provided", () => {
    const result = bucketCharactersByLevel(
      [
        { character_id: "a", player_id: "P1", xp: 0 },
        { character_id: "b", player_id: "P1", xp: 0 },   // same player, level 1
        { character_id: "c", player_id: "P2", xp: 450 }, // level 3
      ],
      BRACKETS,
      FIXTURE_THRESHOLDS,
      "player_id"
    );

    expect([...result["1-2"]]).toEqual(["P1"]);
    expect([...result["3-4"]]).toEqual(["P2"]);
  });

  it("drops characters whose level lies outside every bracket", () => {
    const narrowBrackets = [{ label: "3-4", min: 3, max: 4 }];

    const result = bucketCharactersByLevel(
      [
        { character_id: "below", xp: 0 },     // level 1
        { character_id: "inside", xp: 450 },  // level 3
        { character_id: "above", xp: 1000 },  // level 5
      ],
      narrowBrackets,
      FIXTURE_THRESHOLDS
    );

    expect([...result["3-4"]]).toEqual(["inside"]);
    expect(Object.keys(result)).toEqual(["3-4"]);
  });
});

import { xpToNextLevel, bracketForLevel, filterAndSortPcs } from "./db.js";

describe("xpToNextLevel", () => {
  it("returns remaining xp to the next threshold", () => {
    expect(xpToNextLevel(150, 2, FIXTURE_THRESHOLDS)).toBe(150);
  });

  it("returns the full step at the floor of a level", () => {
    expect(xpToNextLevel(0, 1, FIXTURE_THRESHOLDS)).toBe(100);
  });

  it("returns null past the end of the levels table", () => {
    expect(xpToNextLevel(2000, 5, FIXTURE_THRESHOLDS)).toBeNull();
  });

  it("returns null at level 20", () => {
    const longThresholds = Array.from({ length: 25 }, (_, i) => i * 100);
    expect(xpToNextLevel(1950, 20, longThresholds)).toBeNull();
  });
});

describe("bracketForLevel", () => {
  const brackets = [
    { label: "1-2", min: 1, max: 2 },
    { label: "3-4", min: 3, max: 4 },
  ];

  it("finds the bracket containing the level", () => {
    expect(bracketForLevel(4, brackets)).toBe("3-4");
  });

  it("returns null when no bracket matches", () => {
    expect(bracketForLevel(9, brackets)).toBeNull();
  });
});

describe("filterAndSortPcs", () => {
  const pcs = [
    { name: "Ash", player_name: "zed", level: 3, xp: 300, tier: "3-4", event_id: null, days_since_last: 10 },
    { name: "Bram", player_name: "amy", level: 5, xp: 1000, tier: "5-7", event_id: 7, days_since_last: 2 },
    { name: "Cyd", player_name: "bo", level: 4, xp: 700, tier: "3-4", event_id: null, days_since_last: null },
    { name: "Dov", player_name: "cal", level: 1, xp: 0, tier: "1-2", event_id: null, days_since_last: 40 },
  ];
  const names = (rows) => rows.map((r) => r.name);

  it("defaults to longest wait first: never, then most days, in-event last", () => {
    expect(names(filterAndSortPcs([...pcs]))).toEqual(["Cyd", "Dov", "Ash", "Bram"]);
  });

  it("filters by PC or player name, case-insensitively", () => {
    expect(names(filterAndSortPcs([...pcs], { q: "AS" }))).toEqual(["Ash"]);
    expect(names(filterAndSortPcs([...pcs], { q: " ca " }))).toEqual(["Dov"]);
    expect(names(filterAndSortPcs([...pcs], { q: "" }))).toEqual(["Cyd", "Dov", "Ash", "Bram"]);
  });

  it("combines the text filter with other filters", () => {
    expect(names(filterAndSortPcs([...pcs], { q: "y", status: "available" }))).toEqual(["Cyd"]);
  });

  it("filters by tier", () => {
    expect(names(filterAndSortPcs([...pcs], { tier: "3-4" }))).toEqual(["Cyd", "Ash"]);
  });

  it("filters by level range", () => {
    expect(names(filterAndSortPcs([...pcs], { minLevel: 3, maxLevel: 4, sort: "level" }))).toEqual(["Ash", "Cyd"]);
  });

  it("filters available and in-event", () => {
    expect(names(filterAndSortPcs([...pcs], { status: "available" }))).toEqual(["Cyd", "Dov", "Ash"]);
    expect(names(filterAndSortPcs([...pcs], { status: "in_event" }))).toEqual(["Bram"]);
  });

  it("sorts by level descending", () => {
    expect(names(filterAndSortPcs([...pcs], { sort: "level", dir: "desc" }))).toEqual(["Bram", "Cyd", "Ash", "Dov"]);
  });

  it("sorts by player name", () => {
    expect(names(filterAndSortPcs([...pcs], { sort: "player" }))).toEqual(["Bram", "Cyd", "Dov", "Ash"]);
  });

  it("falls back to defaults for unknown sort/dir", () => {
    expect(names(filterAndSortPcs([...pcs], { sort: "bogus", dir: "sideways" }))).toEqual(["Cyd", "Dov", "Ash", "Bram"]);
  });
});
