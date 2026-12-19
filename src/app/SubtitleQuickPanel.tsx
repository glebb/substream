import { useContext } from "react";
import { LanguageContext, Localized } from "./language.tsx";
import { subtitleQuickRowEnabled, subtitleQuickRows, type SubtitleQuickContext, type SubtitleQuickRow } from "./subtitle-quick-panel.ts";

export interface SubtitleQuickPanelProps {
  row: SubtitleQuickRow;
  context: SubtitleQuickContext;
  /** Already formatted, for example "+0.5 s (later)". */
  timingLabel: string;
  /** Highlighted candidate, verbatim provider text. Empty when there is none. */
  candidateLabel: string;
  /** 1-based position of the highlighted candidate. */
  candidatePosition: number;
  /** The highlighted candidate is the subtitle currently shown. */
  candidateActive: boolean;
  subtitlesOn: boolean;
  sizeLabel: string;
  /** Latest subtitle status message, for search and download feedback. */
  status: string;
  /** Row hint when no subtitle can be searched for. */
  apiKeyMissing: boolean;
  tvProfile: boolean;
  /** Pointer users act through the same key actions as the remote. */
  onKey: (row: SubtitleQuickRow, key: "ArrowLeft" | "ArrowRight" | "Enter") => void;
}

const ROW_LABELS: Record<SubtitleQuickRow, string> = {
  timing: "Timing",
  subtitle: "Subtitle",
  enabled: "Subtitles",
  size: "Text size",
  more: "More subtitle options",
};

/**
 * Overlay for the subtitle adjustments made while watching. It never takes
 * DOM focus: the video area keeps it, so playback keys continue to work.
 */
export function SubtitleQuickPanel(props: SubtitleQuickPanelProps) {
  const { language } = useContext(LanguageContext);
  const { row: focusedRow, context } = props;
  const stepper = (row: SubtitleQuickRow, value: React.ReactNode, previousLabel: string, nextLabel: string) => <span className="subtitle-quick-stepper">
    <button type="button" tabIndex={-1} aria-label={previousLabel} onClick={() => props.onKey(row, "ArrowLeft")}>◀</button>
    <span className="subtitle-quick-value">{value}</span>
    <button type="button" tabIndex={-1} aria-label={nextLabel} onClick={() => props.onKey(row, "ArrowRight")}>▶</button>
  </span>;
  const content = (row: SubtitleQuickRow) => {
    switch (row) {
      case "timing":
        return context.subtitleAttached
          ? context.timingAdjustable ? stepper(row, props.timingLabel, "Show subtitles earlier", "Show subtitles later") : <span className="subtitle-quick-value">Not adjustable for this subtitle</span>
          : <span className="subtitle-quick-value">No subtitle loaded</span>;
      case "subtitle":
        if (context.candidateCount === 0) {
          return <button type="button" tabIndex={-1} className="subtitle-quick-value subtitle-quick-action" onClick={() => props.onKey(row, "Enter")}>
            {props.apiKeyMissing ? "Add an OpenSubtitles API key in Settings" : "Find subtitles"}
          </button>;
        }
        return stepper(row, <button type="button" tabIndex={-1} className="subtitle-quick-candidate" onClick={() => props.onKey(row, "Enter")}>
          <span translate="no">{props.candidatePosition}/{context.candidateCount} · {props.candidateLabel}</span>
          <span className="subtitle-quick-note">{props.candidateActive ? "In use" : "Press OK to use"}</span>
        </button>, "Previous subtitle", "Next subtitle");
      case "enabled":
        return context.subtitleAttached
          ? <button type="button" tabIndex={-1} className="subtitle-quick-value subtitle-quick-action" onClick={() => props.onKey(row, "Enter")}>{props.subtitlesOn ? "On" : "Off"}</button>
          : <span className="subtitle-quick-value">No subtitle loaded</span>;
      case "size":
        return stepper(row, <span translate="no">{props.sizeLabel}</span>, "Smaller subtitle text", "Larger subtitle text");
      case "more":
        return <button type="button" tabIndex={-1} className="subtitle-quick-value subtitle-quick-action" onClick={() => props.onKey(row, "Enter")}>Search by title, audio, picture</button>;
    }
  };
  return <Localized language={language}><div className="subtitle-quick-panel" role="group" aria-label="Subtitle quick settings">
    <p className="subtitle-quick-title">Subtitles</p>
    {subtitleQuickRows().map((row) => <div key={row} className={"subtitle-quick-row" + (row === focusedRow ? " is-focused" : "") + (subtitleQuickRowEnabled(row, context) ? "" : " is-disabled")}>
      <span className="subtitle-quick-label">{ROW_LABELS[row]}</span>
      {content(row)}
    </div>)}
    {props.status && <p className="subtitle-quick-status" role="status" aria-live="polite">{props.status}</p>}
    {props.tvProfile && <p className="subtitle-quick-hint">▲▼ Choose · ◀▶ Change · OK Select · Back Close</p>}
  </div></Localized>;
}
