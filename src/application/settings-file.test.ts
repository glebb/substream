import { afterEach, describe, expect, it, vi } from "vitest";
import { applySettingsFile, parseSettingsFile } from "./settings-file.ts";
import type { SettingsFileReadResult } from "../contracts/runtime.ts";

const playlist = "http://provider.example/get.php?username=synthetic&password=synthetic&type=m3u_plus";

describe("settings file parsing", () => {
  it("reads a JSON settings file", () => {
    expect(parseSettingsFile(JSON.stringify({
      playlistUrl: playlist,
      openSubtitlesApiKey: " synthetic-os-key ",
      tmdbReadAccessToken: "synthetic.tmdb.token",
      tmdbApiKey: "synthetictmdbkey",
      note: "ignored",
    }))).toEqual({
      status: "ok",
      values: { playlistUrl: playlist, openSubtitlesApiKey: "synthetic-os-key", tmdbReadAccessToken: "synthetic.tmdb.token", tmdbApiKey: "synthetictmdbkey" },
      invalid: [],
    });
  });

  it("reads NAME=value lines, including the personal-build variable names", () => {
    const text = [
      "\uFEFF# Substream settings",
      "",
      `IPTV_M3U_URL=${playlist}`,
      'OPENSUBTITLES_API_KEY="synthetic-os-key"',
      "export TMDB_API_READ_ACCESS_TOKEN = synthetic.tmdb.token",
      "TMDB_API_KEY=",
      "not a setting line",
    ].join("\r\n");
    expect(parseSettingsFile(text)).toEqual({
      status: "ok",
      values: { playlistUrl: playlist, openSubtitlesApiKey: "synthetic-os-key", tmdbReadAccessToken: "synthetic.tmdb.token" },
      invalid: [],
    });
  });

  it("keeps the rest of the address after its first equals sign", () => {
    const result = parseSettingsFile(`playlist_url=${playlist}`);
    expect(result.status === "ok" && result.values.playlistUrl).toBe(playlist);
  });

  it("names invalid fields without carrying their values", () => {
    const result = parseSettingsFile(JSON.stringify({ playlistUrl: "ftp://provider.example/list", openSubtitlesApiKey: "two words", tmdbApiKey: "synthetictmdbkey" }));
    expect(result).toEqual({ status: "ok", values: { tmdbApiKey: "synthetictmdbkey" }, invalid: ["playlistUrl", "openSubtitlesApiKey"] });
    expect(JSON.stringify(result)).not.toContain("provider.example");
    expect(JSON.stringify(result)).not.toContain("two words");
  });

  it("treats a recognised but unfilled template as nothing to import", () => {
    expect(parseSettingsFile("IPTV_M3U_URL=\nOPENSUBTITLES_API_KEY=\n")).toEqual({ status: "ok", values: {}, invalid: [] });
  });

  it("reports empty, unreadable and unrecognised files", () => {
    expect(parseSettingsFile("  \n")).toEqual({ status: "empty" });
    expect(parseSettingsFile("{ not json")).toEqual({ status: "unreadable" });
    expect(parseSettingsFile("[]")).toEqual({ status: "nothing-recognised" });
    expect(parseSettingsFile('{"colour":"blue"}')).toEqual({ status: "nothing-recognised" });
    expect(parseSettingsFile("hello world")).toEqual({ status: "nothing-recognised" });
  });
});

describe("applying a settings file", () => {
  afterEach(() => vi.unstubAllGlobals());

  const secrets = ["fixture-user", "fixture-pass", "provider.example.test", "fixture-os-key", "fixture-tmdb-token", "fixture-tmdb-key", "two words"];
  const fixtureUrl = "http://provider.example.test/get.php?username=fixture-user&password=fixture-pass";
  const store = () => ({ savePlaylistUrl: vi.fn(), saveOpenSubtitlesApiKey: vi.fn(), saveTmdbCredentials: vi.fn() });
  const found = (text: string): SettingsFileReadResult => ({ status: "found", fileName: "substream.txt", text });
  const expectNoSecrets = (message: string) => { for (const secret of secrets) expect(message).not.toContain(secret); };

  it("saves values only through the device store, with no network request", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const target = store();
    const result = applySettingsFile(found(`PLAYLIST_URL=${fixtureUrl}\nOPENSUBTITLES_API_KEY=fixture-os-key\nTMDB_API_READ_ACCESS_TOKEN=fixture-tmdb-token\nTMDB_API_KEY=fixture-tmdb-key`), target);
    expect(target.savePlaylistUrl.mock.calls).toEqual([[fixtureUrl]]);
    expect(target.saveOpenSubtitlesApiKey.mock.calls).toEqual([["fixture-os-key"]]);
    expect(target.saveTmdbCredentials.mock.calls).toEqual([[{ readAccessToken: "fixture-tmdb-token", apiKey: "fixture-tmdb-key" }]]);
    expect(result.imported).toEqual(["playlistUrl", "openSubtitlesApiKey", "tmdbReadAccessToken", "tmdbApiKey"]);
    expect(result.message).toBe("Imported from USB: playlist address, OpenSubtitles API key, TMDb Read Access Token, TMDb API key.");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("leaves settings the file does not give untouched and names invalid ones without their values", () => {
    const target = store();
    const result = applySettingsFile(found("PLAYLIST_URL=ftp://provider.example.test/fixture-user\nOPENSUBTITLES_API_KEY=two words\nTMDB_API_KEY=fixture-tmdb-key"), target);
    expect(target.savePlaylistUrl).not.toHaveBeenCalled();
    expect(target.saveOpenSubtitlesApiKey).not.toHaveBeenCalled();
    expect(target.saveTmdbCredentials.mock.calls).toEqual([[{ apiKey: "fixture-tmdb-key" }]]);
    expect(result.message).toBe("Imported from USB: TMDb API key. Not imported because the value is not valid: playlist address, OpenSubtitles API key.");
    expectNoSecrets(result.message);
  });

  it("saves nothing and shows no file content for every failure", () => {
    const failures: SettingsFileReadResult[] = [
      { status: "no-drive" }, { status: "no-file" }, { status: "unavailable" },
      { status: "too-large", fileName: "substream.json" }, { status: "unreadable", fileName: "substream.txt" },
      found(""), found(`{ "playlistUrl": "${fixtureUrl}"`), found(`colour=${fixtureUrl}`), found("TMDB_API_KEY="),
    ];
    const messages = failures.map((read) => {
      const target = store();
      const result = applySettingsFile(read, target, (text) => `[${text}]`);
      expect(result.imported).toEqual([]);
      expect(target.savePlaylistUrl).not.toHaveBeenCalled();
      expect(target.saveOpenSubtitlesApiKey).not.toHaveBeenCalled();
      expect(target.saveTmdbCredentials).not.toHaveBeenCalled();
      expectNoSecrets(result.message);
      return result.message;
    });
    expect(new Set(messages).size).toBe(failures.length);
  });
});
