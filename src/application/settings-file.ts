/**
 * Parses a settings file the viewer prepared on their own computer so the
 * playlist address and API keys need not be typed with a TV remote.
 *
 * The file is read by the device and its values stay on the device: nothing
 * here performs or prepares a network request. Problems are reported by field
 * name only, so a value can never reach a status message or a log.
 */
import type { SettingsFileReadResult } from "../contracts/runtime.ts";

export type SettingsFileField = "playlistUrl" | "openSubtitlesApiKey" | "tmdbReadAccessToken" | "tmdbApiKey";

export type SettingsFileValues = Partial<Record<SettingsFileField, string>>;

export type SettingsFileParseResult =
  | { status: "ok"; values: SettingsFileValues; invalid: SettingsFileField[] }
  | { status: "empty" | "unreadable" | "nothing-recognised" };

/** File names looked for in the root folder of a USB drive, in this order. */
export const SETTINGS_FILE_NAMES: readonly string[] = ["substream.json", "substream.txt"];

/** A settings file holds four short values; anything larger is not one. */
export const SETTINGS_FILE_MAX_BYTES = 64 * 1024;

const FIELD_ALIASES: Record<string, SettingsFileField> = {
  playlisturl: "playlistUrl",
  playlist: "playlistUrl",
  m3uurl: "playlistUrl",
  iptvm3uurl: "playlistUrl",
  opensubtitlesapikey: "openSubtitlesApiKey",
  opensubtitleskey: "openSubtitlesApiKey",
  tmdbreadaccesstoken: "tmdbReadAccessToken",
  tmdbapireadaccesstoken: "tmdbReadAccessToken",
  tmdbtoken: "tmdbReadAccessToken",
  tmdbapikey: "tmdbApiKey",
  tmdbkey: "tmdbApiKey",
};

const PLAYLIST_URL_PATTERN = /^https?:\/\/[^\s/]+\S*$/i;
const MAX_VALUE_LENGTH = 4096;

function fieldFor(name: string): SettingsFileField | undefined {
  return FIELD_ALIASES[name.toLowerCase().replace(/[^a-z0-9]/g, "")];
}

function unquoted(value: string): string {
  const trimmed = value.trim();
  const first = trimmed.charAt(0);
  if (trimmed.length >= 2 && (first === '"' || first === "'") && trimmed.charAt(trimmed.length - 1) === first) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isValid(field: SettingsFileField, value: string): boolean {
  if (value.length > MAX_VALUE_LENGTH || /\s/.test(value)) return false;
  return field === "playlistUrl" ? PLAYLIST_URL_PATTERN.test(value) : true;
}

function jsonEntries(text: string): Array<[string, string]> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const entries: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string") entries.push([name, value.trim()]);
  }
  return entries;
}

/** `NAME=value` lines; blank lines and lines starting with # are ignored. */
function lineEntries(text: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line || line.charAt(0) === "#") continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    entries.push([line.slice(0, separator).trim().replace(/^export\s+/, ""), unquoted(line.slice(separator + 1))]);
  }
  return entries;
}

export function parseSettingsFile(text: string): SettingsFileParseResult {
  const content = text.replace(/^\uFEFF/, "").trim();
  if (!content) return { status: "empty" };
  const entries = content.charAt(0) === "{" ? jsonEntries(content) : lineEntries(content);
  if (!entries) return { status: "unreadable" };

  const values: SettingsFileValues = {};
  const invalid: SettingsFileField[] = [];
  let recognised = false;
  for (const [name, value] of entries) {
    const field = fieldFor(name);
    if (!field) continue;
    recognised = true;
    // An empty value means "leave this setting as it is", so a template with
    // unfilled lines is not an error.
    if (!value) continue;
    if (isValid(field, value)) {
      values[field] = value;
      const stale = invalid.indexOf(field);
      if (stale >= 0) invalid.splice(stale, 1);
    } else if (values[field] === undefined && invalid.indexOf(field) < 0) {
      invalid.push(field);
    }
  }
  if (!recognised) return { status: "nothing-recognised" };
  return { status: "ok", values, invalid };
}

export const SETTINGS_FILE_FIELD_LABELS: Record<SettingsFileField, string> = {
  playlistUrl: "playlist address",
  openSubtitlesApiKey: "OpenSubtitles API key",
  tmdbReadAccessToken: "TMDb Read Access Token",
  tmdbApiKey: "TMDb API key",
};

/** The device-owned writers typed entry uses; the import has no other destination. */
export interface SettingsFileStore {
  savePlaylistUrl(url: string): void;
  saveOpenSubtitlesApiKey(apiKey: string): void;
  saveTmdbCredentials(credentials: { readAccessToken?: string; apiKey?: string }): void;
}

/**
 * Saves recognised values through the device-owned writers and returns the
 * names of the settings saved. Used by the USB import and the computer
 * handoff alike, so both store exactly what typed entry would.
 */
export function saveSettingsValues(values: SettingsFileValues, store: SettingsFileStore): SettingsFileField[] {
  if (values.playlistUrl) store.savePlaylistUrl(values.playlistUrl);
  if (values.openSubtitlesApiKey) store.saveOpenSubtitlesApiKey(values.openSubtitlesApiKey);
  if (values.tmdbReadAccessToken || values.tmdbApiKey) {
    store.saveTmdbCredentials({
      ...(values.tmdbReadAccessToken ? { readAccessToken: values.tmdbReadAccessToken } : {}),
      ...(values.tmdbApiKey ? { apiKey: values.tmdbApiKey } : {}),
    });
  }
  return (Object.keys(SETTINGS_FILE_FIELD_LABELS) as SettingsFileField[]).filter((field) => values[field]);
}

/** Setting names for a status message, never their values. */
export function settingNames(fields: readonly SettingsFileField[], translate: (text: string) => string = (text) => text): string {
  return fields.map((field) => translate(SETTINGS_FILE_FIELD_LABELS[field])).join(", ");
}

/**
 * Saves what a settings file holds and describes the outcome. The message is
 * built from fixed text and setting names only, never from file contents.
 */
export function applySettingsFile(
  read: SettingsFileReadResult,
  store: SettingsFileStore,
  translate: (text: string) => string = (text) => text,
): { message: string; imported: SettingsFileField[] } {
  if (read.status !== "found") {
    return { imported: [], message: translate(read.status === "no-drive" ? "No USB drive found. Connect a drive that has substream.txt or substream.json in its top folder, then try again."
      : read.status === "no-file" ? "No settings file found. Put substream.txt or substream.json in the top folder of the USB drive."
        : read.status === "too-large" ? "The settings file is too large to be a Substream settings file."
          : read.status === "unreadable" ? "The settings file could not be read. Check the drive and try again."
            : "The USB drive could not be opened on this TV.") };
  }
  const parsed = parseSettingsFile(read.text);
  if (parsed.status !== "ok") {
    return { imported: [], message: translate(parsed.status === "unreadable" ? "The settings file is not valid JSON."
      : parsed.status === "empty" ? "The settings file is empty."
        : "The settings file has no settings Substream recognises.") };
  }
  const { values, invalid } = parsed;
  const imported = saveSettingsValues(values, store);
  const names = (fields: readonly SettingsFileField[]) => settingNames(fields, translate);
  const message = [
    imported.length ? `${translate("Imported from USB:")} ${names(imported)}.` : translate("The settings file has no values to import."),
    invalid.length ? `${translate("Not imported because the value is not valid:")} ${names(invalid)}.` : "",
  ].filter(Boolean).join(" ");
  return { message, imported };
}
