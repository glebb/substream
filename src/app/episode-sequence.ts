/*
 * Episode order for "next episode" and "previous episode". Providers list
 * episodes per season; viewers expect the last episode of a season to lead
 * into the first of the following one.
 */

export interface SequencedEpisode {
  id: string;
  season?: number;
}

/** Seasons ascending, provider order kept within a season, unnumbered last. */
export function orderedEpisodes<T extends SequencedEpisode>(episodes: readonly T[]): T[] {
  return episodes
    .map((episode, index) => ({ episode, index }))
    .sort((left, right) => (left.episode.season ?? Infinity) - (right.episode.season ?? Infinity) || left.index - right.index)
    .map(({ episode }) => episode);
}

/** The episode after (1) or before (-1) the given one, or null at either end. */
export function adjacentEpisode<T extends SequencedEpisode>(episodes: readonly T[], id: string, direction: 1 | -1): T | null {
  const ordered = orderedEpisodes(episodes);
  const index = ordered.findIndex((episode) => episode.id === id);
  return index < 0 ? null : ordered[index + direction] ?? null;
}

/** Seconds before the end at which the next-episode prompt appears. */
export const NEXT_EPISODE_PROMPT_SECONDS = 45;

/** Whether playback is close enough to the end to offer the next episode. */
export function nextEpisodePromptDue(currentTimeSeconds: number, durationSeconds: number): boolean {
  if (!Number.isFinite(durationSeconds) || durationSeconds < 3 * 60) return false;
  const remaining = durationSeconds - currentTimeSeconds;
  return remaining > 0 && remaining <= NEXT_EPISODE_PROMPT_SECONDS;
}
