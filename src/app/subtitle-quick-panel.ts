/*
 * Subtitle quick panel: the few subtitle adjustments viewers make while
 * watching, reachable with one key press from fullscreen playback. Rows are
 * stacked so Up/Down chooses a row and Left/Right changes its value directly,
 * the way TV picture settings work. This module holds the key logic only.
 */

export type SubtitleQuickRow = "timing" | "subtitle" | "enabled" | "size" | "more";

export const SUBTITLE_QUICK_TIMING_STEP_SECONDS = 0.5;
export const SUBTITLE_QUICK_SIZE_STEP = 0.2;
/** The panel closes itself after this long without a key press. */
export const SUBTITLE_QUICK_IDLE_CLOSE_MS = 8_000;

export interface SubtitleQuickContext {
  /** A subtitle is attached, so it can be switched on and off. */
  subtitleAttached: boolean;
  /** The attached subtitle's timing can be shifted on this device. */
  timingAdjustable: boolean;
  /** The subtitle text size can be changed on this device. */
  sizeAdjustable: boolean;
  /** Subtitles that can be chosen: tracks in the video, then search results. */
  candidateCount: number;
  /** A search can be started (an API key is configured and none is running). */
  canSearch: boolean;
}

export interface SubtitleQuickState {
  row: SubtitleQuickRow;
  /** Highlighted entry in the candidate list; not necessarily the active one. */
  candidateIndex: number;
}

export type SubtitleQuickAction =
  | { kind: "move"; row: SubtitleQuickRow }
  | { kind: "timing"; deltaSeconds: number }
  | { kind: "candidate"; index: number }
  | { kind: "use-candidate"; index: number }
  | { kind: "search" }
  | { kind: "toggle" }
  | { kind: "size"; delta: number }
  | { kind: "more" }
  | { kind: "none" };

const ROW_ORDER: readonly SubtitleQuickRow[] = ["timing", "subtitle", "enabled", "size", "more"];

export function subtitleQuickRowEnabled(row: SubtitleQuickRow, context: SubtitleQuickContext): boolean {
  switch (row) {
    case "timing": return context.subtitleAttached && context.timingAdjustable;
    case "subtitle": return context.candidateCount > 0 || context.canSearch;
    case "enabled": return context.subtitleAttached;
    case "size": return context.subtitleAttached && context.sizeAdjustable;
    case "more": return true;
  }
}

/** Rows in display order; disabled rows stay visible but are skipped. */
export function subtitleQuickRows(): readonly SubtitleQuickRow[] {
  return ROW_ORDER;
}

/** Timing is what viewers adjust most; fall back to choosing a subtitle. */
export function subtitleQuickInitialRow(context: SubtitleQuickContext): SubtitleQuickRow {
  return ROW_ORDER.find((row) => subtitleQuickRowEnabled(row, context)) ?? "more";
}

/** Keeps the highlighted row valid when the context changes under the panel. */
export function subtitleQuickResolvedRow(row: SubtitleQuickRow, context: SubtitleQuickContext): SubtitleQuickRow {
  return subtitleQuickRowEnabled(row, context) ? row : subtitleQuickInitialRow(context);
}

function neighbouringRow(row: SubtitleQuickRow, direction: 1 | -1, context: SubtitleQuickContext): SubtitleQuickRow {
  for (let index = ROW_ORDER.indexOf(row) + direction; index >= 0 && index < ROW_ORDER.length; index += direction) {
    const candidate = ROW_ORDER[index]!;
    if (subtitleQuickRowEnabled(candidate, context)) return candidate;
  }
  return row;
}

/**
 * Resolves an arrow or Enter key while the panel is open. Returns null for
 * keys the panel does not own (media keys, Back), which the player handles.
 */
export function subtitleQuickKeyAction(key: string, state: SubtitleQuickState, context: SubtitleQuickContext): SubtitleQuickAction | null {
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter"].includes(key)) return null;
  const row = subtitleQuickResolvedRow(state.row, context);
  if (key === "ArrowUp" || key === "ArrowDown") {
    const target = neighbouringRow(row, key === "ArrowDown" ? 1 : -1, context);
    return target === row && target === state.row ? { kind: "none" } : { kind: "move", row: target };
  }
  const direction = key === "ArrowLeft" ? -1 : 1;
  switch (row) {
    case "timing":
      // Enter has no direction, so it does nothing here.
      return key === "Enter" ? { kind: "none" } : { kind: "timing", deltaSeconds: direction * SUBTITLE_QUICK_TIMING_STEP_SECONDS };
    case "subtitle": {
      if (context.candidateCount === 0) return context.canSearch ? { kind: "search" } : { kind: "none" };
      const index = Math.max(0, Math.min(context.candidateCount - 1, state.candidateIndex));
      if (key === "Enter") return { kind: "use-candidate", index };
      const target = Math.max(0, Math.min(context.candidateCount - 1, index + direction));
      return target === index ? { kind: "none" } : { kind: "candidate", index: target };
    }
    case "enabled":
      return { kind: "toggle" };
    case "size":
      return key === "Enter" ? { kind: "none" } : { kind: "size", delta: direction * SUBTITLE_QUICK_SIZE_STEP };
    case "more":
      return key === "ArrowLeft" ? { kind: "none" } : { kind: "more" };
  }
}
