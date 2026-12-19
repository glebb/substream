import { describe, expect, it } from "vitest";
import { subtitleQuickInitialRow, subtitleQuickKeyAction, subtitleQuickResolvedRow, type SubtitleQuickContext } from "./subtitle-quick-panel.ts";

const attached: SubtitleQuickContext = { subtitleAttached: true, timingAdjustable: true, sizeAdjustable: true, candidateCount: 3, canSearch: true };
const none: SubtitleQuickContext = { subtitleAttached: false, timingAdjustable: true, sizeAdjustable: true, candidateCount: 0, canSearch: true };

describe("subtitle quick panel keys", () => {
  it("starts on timing when a subtitle is attached, otherwise on choosing one", () => {
    expect(subtitleQuickInitialRow(attached)).toBe("timing");
    expect(subtitleQuickInitialRow(none)).toBe("subtitle");
    expect(subtitleQuickInitialRow({ ...none, canSearch: false })).toBe("more");
  });

  it("shifts timing by half a second per Left or Right press", () => {
    expect(subtitleQuickKeyAction("ArrowRight", { row: "timing", candidateIndex: 0 }, attached)).toEqual({ kind: "timing", deltaSeconds: 0.5 });
    expect(subtitleQuickKeyAction("ArrowLeft", { row: "timing", candidateIndex: 0 }, attached)).toEqual({ kind: "timing", deltaSeconds: -0.5 });
    expect(subtitleQuickKeyAction("Enter", { row: "timing", candidateIndex: 0 }, attached)).toEqual({ kind: "none" });
  });

  it("moves between rows with Up and Down and skips disabled rows", () => {
    expect(subtitleQuickKeyAction("ArrowDown", { row: "timing", candidateIndex: 0 }, attached)).toEqual({ kind: "move", row: "subtitle" });
    expect(subtitleQuickKeyAction("ArrowUp", { row: "timing", candidateIndex: 0 }, attached)).toEqual({ kind: "none" });
    expect(subtitleQuickKeyAction("ArrowDown", { row: "subtitle", candidateIndex: 0 }, none)).toEqual({ kind: "move", row: "more" });
    expect(subtitleQuickKeyAction("ArrowDown", { row: "enabled", candidateIndex: 0 }, { ...attached, sizeAdjustable: false })).toEqual({ kind: "move", row: "more" });
    expect(subtitleQuickKeyAction("ArrowDown", { row: "more", candidateIndex: 0 }, attached)).toEqual({ kind: "none" });
  });

  it("browses candidates without loading them and loads only on Enter", () => {
    expect(subtitleQuickKeyAction("ArrowRight", { row: "subtitle", candidateIndex: 0 }, attached)).toEqual({ kind: "candidate", index: 1 });
    expect(subtitleQuickKeyAction("ArrowRight", { row: "subtitle", candidateIndex: 2 }, attached)).toEqual({ kind: "none" });
    expect(subtitleQuickKeyAction("ArrowLeft", { row: "subtitle", candidateIndex: 0 }, attached)).toEqual({ kind: "none" });
    expect(subtitleQuickKeyAction("Enter", { row: "subtitle", candidateIndex: 1 }, attached)).toEqual({ kind: "use-candidate", index: 1 });
    expect(subtitleQuickKeyAction("Enter", { row: "subtitle", candidateIndex: 9 }, attached)).toEqual({ kind: "use-candidate", index: 2 });
  });

  it("starts a search when there is nothing to choose from", () => {
    expect(subtitleQuickKeyAction("Enter", { row: "subtitle", candidateIndex: 0 }, none)).toEqual({ kind: "search" });
    expect(subtitleQuickKeyAction("ArrowRight", { row: "subtitle", candidateIndex: 0 }, none)).toEqual({ kind: "search" });
  });

  it("toggles, resizes and opens the full options", () => {
    expect(subtitleQuickKeyAction("Enter", { row: "enabled", candidateIndex: 0 }, attached)).toEqual({ kind: "toggle" });
    expect(subtitleQuickKeyAction("ArrowLeft", { row: "enabled", candidateIndex: 0 }, attached)).toEqual({ kind: "toggle" });
    expect(subtitleQuickKeyAction("ArrowLeft", { row: "size", candidateIndex: 0 }, attached)).toEqual({ kind: "size", delta: -0.2 });
    expect(subtitleQuickKeyAction("Enter", { row: "more", candidateIndex: 0 }, attached)).toEqual({ kind: "more" });
    expect(subtitleQuickKeyAction("ArrowRight", { row: "more", candidateIndex: 0 }, attached)).toEqual({ kind: "more" });
  });

  it("leaves media keys and Back to the player and recovers from a row that became disabled", () => {
    expect(subtitleQuickKeyAction("MediaPlayPause", { row: "timing", candidateIndex: 0 }, attached)).toBeNull();
    expect(subtitleQuickKeyAction("Back", { row: "timing", candidateIndex: 0 }, attached)).toBeNull();
    expect(subtitleQuickResolvedRow("timing", none)).toBe("subtitle");
    expect(subtitleQuickKeyAction("Enter", { row: "timing", candidateIndex: 0 }, none)).toEqual({ kind: "search" });
  });
});
