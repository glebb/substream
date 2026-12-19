import { describe, expect, it, vi } from "vitest";
import type { SettingsHandoffPort } from "../contracts/runtime.ts";
import { createHandoffKeyPair, createHandoffNonce, handoffCode, handoffCommitment, handoffNonceFrom, HANDOFF_PATH, openSettings, publicKeyFrom, sealSettings, toBase64 } from "../core/settings-handoff.ts";
import { receiveSettings, type HandoffProgress } from "./settings-handoff-receiver.ts";

const synthetic = {
  playlistUrl: "http://provider.example/get.php?username=synthetic-user&password=synthetic-pass&type=m3u_plus",
  openSubtitlesApiKey: "synthetic-opensubtitles-key",
  tmdbReadAccessToken: "synthetic-tmdb-token",
};
const HELPER = "192.0.2.20";

/** A helper at 192.0.2.20 that seals the synthetic settings once `approve()` is called. */
function fakeHelper(options: { decline?: boolean; sealFor?: "tv" | "stranger"; settings?: object; badReveal?: boolean } = {}) {
  const keys = createHandoffKeyPair();
  const helperNonce = createHandoffNonce();
  let tvKey: Uint8Array | undefined;
  let code: string | undefined;
  let approved = false;
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const done: unknown[] = [];
  const port: SettingsHandoffPort = {
    localIpv4: async () => "192.0.2.40",
    request: async (url, init) => {
      requests.push({ url, method: init.method, ...(init.body !== undefined ? { body: init.body } : {}) });
      const match = /^http:\/\/([\d.]+):8797(\/.*)$/.exec(url);
      if (!match || match[1] !== HELPER) throw new Error("unreachable");
      const path = match[2];
      if (path === `${HANDOFF_PATH}/hello`) return { status: 200, body: { protocol: 1, publicKey: toBase64(keys.publicKey), name: "Desk computer" } };
      if (path === `${HANDOFF_PATH}/offers` && init.method === "POST") {
        tvKey = publicKeyFrom(JSON.parse(init.body ?? "{}").publicKey);
        return { status: 201, body: { id: "a1b2c3d4e5f60718", commitment: toBase64(handoffCommitment(keys.publicKey, tvKey as Uint8Array, helperNonce)) } };
      }
      if (path === `${HANDOFF_PATH}/offers/a1b2c3d4e5f60718/nonce`) {
        const tvNonce = handoffNonceFrom(JSON.parse(init.body ?? "{}").nonce) as Uint8Array;
        code = handoffCode(keys.publicKey, tvKey as Uint8Array, tvNonce, helperNonce);
        // A helper that changes its nonce after seeing the TV's must be caught.
        return { status: 200, body: { nonce: toBase64(options.badReveal ? createHandoffNonce() : helperNonce) } };
      }
      if (path === `${HANDOFF_PATH}/offers/a1b2c3d4e5f60718`) {
        if (!approved) return { status: 200, body: { status: "waiting" } };
        if (options.decline) return { status: 200, body: { status: "declined" } };
        const target = options.sealFor === "stranger" ? createHandoffKeyPair().publicKey : tvKey as Uint8Array;
        return { status: 200, body: { status: "sealed", sealed: sealSettings(JSON.stringify(options.settings ?? synthetic), target, keys) } };
      }
      if (path === `${HANDOFF_PATH}/offers/a1b2c3d4e5f60718/done`) {
        const opened = openSettings(JSON.parse(init.body ?? "{}").sealed, tvKey as Uint8Array, keys);
        done.push(opened === undefined ? "unsealed" : JSON.parse(opened));
        return { status: 204, body: undefined };
      }
      return { status: 404, body: undefined };
    },
  };
  return { port, keys, requests, done, approve: () => { approved = true; }, code: () => code };
}

const yes = async () => true;

function store() {
  return { savePlaylistUrl: vi.fn(), saveOpenSubtitlesApiKey: vi.fn(), saveTmdbCredentials: vi.fn() };
}

describe("receiving settings from the TV helper", () => {
  it("finds the helper, shows the shared code, and saves the settings after the viewer approves", async () => {
    vi.useFakeTimers();
    try {
      const helper = fakeHelper();
      const saved = store();
      const progress: HandoffProgress[] = [];
      const result = receiveSettings({ port: helper.port, store: saved, cancel: { cancelled: false }, onProgress: (step) => progress.push(step), confirm: yes });
      await vi.advanceTimersByTimeAsync(3000);
      const shown = progress.find((step) => step.phase === "code");
      expect(shown).toEqual({ phase: "code", code: helper.code(), helperName: "Desk computer" });
      expect(saved.savePlaylistUrl).not.toHaveBeenCalled();
      helper.approve();
      await vi.advanceTimersByTimeAsync(1500);
      await expect(result).resolves.toEqual({ status: "saved", saved: ["playlistUrl", "openSubtitlesApiKey", "tmdbReadAccessToken"], invalid: [], helperName: "Desk computer" });
      expect(saved.savePlaylistUrl).toHaveBeenCalledWith(synthetic.playlistUrl);
      expect(saved.saveOpenSubtitlesApiKey).toHaveBeenCalledWith(synthetic.openSubtitlesApiKey);
      expect(saved.saveTmdbCredentials).toHaveBeenCalledWith({ readAccessToken: synthetic.tmdbReadAccessToken });
      expect(helper.done).toEqual([{ saved: ["playlistUrl", "openSubtitlesApiKey", "tmdbReadAccessToken"], invalid: [] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing credential-bearing anywhere: requests go only to the helper and carry names and a public key", async () => {
    vi.useFakeTimers();
    try {
      const helper = fakeHelper();
      const result = receiveSettings({ port: helper.port, store: store(), cancel: { cancelled: false }, onProgress: () => undefined, confirm: yes });
      await vi.advanceTimersByTimeAsync(3000);
      helper.approve();
      await vi.advanceTimersByTimeAsync(1500);
      await result;
      const bodies = helper.requests.map((request) => `${request.url} ${request.body ?? ""}`).join("\n");
      for (const value of Object.values(synthetic)) expect(bodies).not.toContain(value);
      expect(bodies).not.toContain("synthetic");
      const answered = helper.requests.filter((request) => request.method === "POST" || !request.url.endsWith("/hello"));
      expect(answered.every((request) => request.url.startsWith(`http://${HELPER}:8797${HANDOFF_PATH}/`))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves nothing when the viewer declines or the settings were sealed for another key", async () => {
    vi.useFakeTimers();
    try {
      const declined: unknown[] = [];
      const refused = [{ saved: [], invalid: [] }];
      for (const [options, status, receipts] of [[{ decline: true }, "declined", declined], [{ sealFor: "stranger" as const }, "failed", refused]] as const) {
        const helper = fakeHelper(options);
        const saved = store();
        const result = receiveSettings({ port: helper.port, store: saved, cancel: { cancelled: false }, onProgress: () => undefined, confirm: yes });
        await vi.advanceTimersByTimeAsync(3000);
        helper.approve();
        await vi.advanceTimersByTimeAsync(1500);
        await expect(result).resolves.toEqual({ status });
        expect(saved.savePlaylistUrl).not.toHaveBeenCalled();
        expect(helper.done).toEqual(receipts);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves nothing and confirms nothing when the viewer declines on the TV", async () => {
    vi.useFakeTimers();
    try {
      const helper = fakeHelper();
      const saved = store();
      const asked: unknown[] = [];
      const result = receiveSettings({ port: helper.port, store: saved, cancel: { cancelled: false }, onProgress: () => undefined, confirm: async (details) => { asked.push(details); return false; } });
      await vi.advanceTimersByTimeAsync(3000);
      helper.approve();
      await vi.advanceTimersByTimeAsync(1500);
      await expect(result).resolves.toEqual({ status: "cancelled" });
      expect(asked).toEqual([{ code: helper.code(), helperName: "Desk computer", fields: ["playlistUrl", "openSubtitlesApiKey", "tmdbReadAccessToken"], invalid: [] }]);
      expect(JSON.stringify(asked)).not.toContain("synthetic");
      expect(saved.savePlaylistUrl).not.toHaveBeenCalled();
      expect(saved.saveTmdbCredentials).not.toHaveBeenCalled();
      // The helper hears, sealed, that nothing was saved.
      expect(helper.done).toEqual([{ saved: [], invalid: [] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails without showing a code when the helper's nonce does not match its commitment", async () => {
    const helper = fakeHelper({ badReveal: true });
    const progress: HandoffProgress[] = [];
    await expect(receiveSettings({ port: helper.port, store: store(), cancel: { cancelled: false }, onProgress: (step) => progress.push(step), confirm: yes, address: HELPER }))
      .resolves.toEqual({ status: "failed" });
    expect(progress).toEqual([{ phase: "searching" }]);
    // The abandoned offer is given back, so it does not hold a place on the helper.
    expect(helper.done).toEqual([{ saved: [], invalid: [] }]);
  });

  it("says the helper is busy when it refuses the offer, instead of a generic failure", async () => {
    for (const status of [409, 429]) {
      const helper = fakeHelper();
      const port: SettingsHandoffPort = {
        localIpv4: helper.port.localIpv4,
        request: async (url, init) => url.endsWith("/offers") ? { status, body: { error: "busy" } } : helper.port.request(url, init),
      };
      await expect(receiveSettings({ port, store: store(), cancel: { cancelled: false }, onProgress: () => undefined, confirm: yes, address: HELPER }))
        .resolves.toEqual({ status: "busy" });
    }
  });

  it("reports that the helper stopped when it no longer answers, and tells the viewer apart from its own time limit", async () => {
    vi.useFakeTimers();
    try {
      // The helper is stopped while the TV shows its code: every later request fails.
      const helper = fakeHelper();
      let stopped = false;
      const port: SettingsHandoffPort = {
        localIpv4: helper.port.localIpv4,
        request: async (url, init) => {
          if (stopped) throw new Error("network");
          return helper.port.request(url, init);
        },
      };
      const store_ = store();
      const lost = receiveSettings({ port, store: store_, cancel: { cancelled: false }, onProgress: (step) => { if (step.phase === "code") stopped = true; }, confirm: yes, address: HELPER });
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(lost).resolves.toEqual({ status: "expired" });
      expect(store_.savePlaylistUrl).not.toHaveBeenCalled();

      // The helper keeps waiting, but nobody chooses Send: the TV gives up by itself and frees its offer.
      const waiting = fakeHelper();
      const slow = receiveSettings({ port: waiting.port, store: store(), cancel: { cancelled: false }, onProgress: () => undefined, confirm: yes, address: HELPER });
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      await expect(slow).resolves.toEqual({ status: "timed-out" });
      expect(waiting.done).toEqual([{ saved: [], invalid: [] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects values that typed entry would reject, and reports them by name", async () => {
    vi.useFakeTimers();
    try {
      const helper = fakeHelper({ settings: { playlistUrl: "ftp://not-a-playlist", tmdbApiKey: "synthetic-tmdb-key" } });
      const saved = store();
      const result = receiveSettings({ port: helper.port, store: saved, cancel: { cancelled: false }, onProgress: () => undefined, confirm: yes });
      await vi.advanceTimersByTimeAsync(3000);
      helper.approve();
      await vi.advanceTimersByTimeAsync(1500);
      await expect(result).resolves.toMatchObject({ status: "saved", saved: ["tmdbApiKey"], invalid: ["playlistUrl"] });
      expect(saved.savePlaylistUrl).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for the address when the TV cannot scan or nothing answers, and uses only the typed address", async () => {
    const helper = fakeHelper();
    const noAddress = { ...helper.port, localIpv4: async () => undefined };
    await expect(receiveSettings({ port: noAddress, store: store(), cancel: { cancelled: false }, onProgress: () => undefined, confirm: yes })).resolves.toEqual({ status: "no-address" });
    const silent: SettingsHandoffPort = { localIpv4: async () => "198.51.100.9", request: async () => { throw new Error("timeout"); } };
    await expect(receiveSettings({ port: silent, store: store(), cancel: { cancelled: false }, onProgress: () => undefined, confirm: yes })).resolves.toEqual({ status: "not-found" });
    await expect(receiveSettings({ port: helper.port, store: store(), cancel: { cancelled: false }, onProgress: () => undefined, confirm: yes, address: "not an address" })).resolves.toEqual({ status: "not-found" });
    helper.requests.length = 0;
    const cancel = { cancelled: false };
    const typed = receiveSettings({ port: helper.port, store: store(), cancel, onProgress: () => undefined, confirm: yes, address: HELPER });
    await new Promise((resolve) => setTimeout(resolve, 10));
    cancel.cancelled = true;
    await expect(typed).resolves.toEqual({ status: "cancelled" });
    expect(helper.requests[0]?.url).toBe(`http://${HELPER}:8797${HANDOFF_PATH}/hello`);
  });
});
