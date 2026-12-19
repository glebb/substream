import { describe, expect, it } from "vitest";
import { adjacentEpisode, nextEpisodePromptDue, orderedEpisodes } from "./episode-sequence.ts";

const episodes = [
  { id: "s2e1", season: 2 }, { id: "s2e2", season: 2 },
  { id: "s1e1", season: 1 }, { id: "s1e2", season: 1 },
  { id: "special" },
];

describe("episode sequence", () => {
  it("orders seasons ascending and keeps provider order inside a season", () => {
    expect(orderedEpisodes(episodes).map((episode) => episode.id)).toEqual(["s1e1", "s1e2", "s2e1", "s2e2", "special"]);
  });

  it("continues from the last episode of a season into the next season", () => {
    expect(adjacentEpisode(episodes, "s1e2", 1)?.id).toBe("s2e1");
    expect(adjacentEpisode(episodes, "s2e1", -1)?.id).toBe("s1e2");
  });

  it("returns null at either end and for an unknown episode", () => {
    expect(adjacentEpisode(episodes, "s1e1", -1)).toBeNull();
    expect(adjacentEpisode(episodes, "special", 1)).toBeNull();
    expect(adjacentEpisode(episodes, "missing", 1)).toBeNull();
    expect(adjacentEpisode([], "s1e1", 1)).toBeNull();
  });

  it("offers the next episode only in the last 45 seconds of a real episode", () => {
    expect(nextEpisodePromptDue(1_760, 1_800)).toBe(true);
    expect(nextEpisodePromptDue(1_700, 1_800)).toBe(false);
    expect(nextEpisodePromptDue(1_800, 1_800)).toBe(false);
    expect(nextEpisodePromptDue(50, 60)).toBe(false);
    expect(nextEpisodePromptDue(10, Number.NaN)).toBe(false);
  });
});
