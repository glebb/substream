import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TvInfo } from "./discovery.ts";
import { InstallError } from "./install.ts";
import type { ReleaseCandidate } from "./release.ts";
import { createHelperServer, type HelperDependencies } from "./server.ts";

const tv: TvInfo = { platform: "tizen", ip: "192.0.2.40", name: "Living room", model: "UE55", os: "Tizen", developerMode: true, developerIp: "192.0.2.20", sdbReachable: true };
const release = { platform: "tizen", tag: "v0.2.0", version: "0.2.0" } as ReleaseCandidate;
const lgRelease = { platform: "webos", tag: "v0.2.0", version: "0.2.0" } as ReleaseCandidate;
const lgTv: TvInfo = { platform: "webos", ip: "192.0.2.50", name: "Bedroom", model: "55UT91006LA", os: "webOS", developerMode: true, sdbReachable: false, sshReachable: true, keyServer: true };
const found = (candidate: ReleaseCandidate) => ({ status: "found" as const, release: candidate, skippedUnsigned: 0 });
const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function start(dependencies: Partial<HelperDependencies> = {}) {
  const installs: Array<{ ip: string; file: string; reinstall: boolean }> = [];
  const lgInstalls: Array<{ ip: string; file: string; passphrase?: string }> = [];
  const helper = createHelperServer({
    token: "test-token",
    dependencies: {
      discover: async () => [tv],
      probe: async (ip) => (ip === tv.ip ? tv : undefined),
      latestRelease: async () => ({ tizen: found(release), webos: found(lgRelease) }),
      obtain: async (candidate) => ({ platform: candidate.platform, file: `/cache/releases/v0.2.0/Substream.${candidate.platform === "webos" ? "ipk" : "wgt"}`, tag: "v0.2.0", version: "0.2.0", source: "release" }),
      install: async (options) => {
        installs.push({ ip: options.ip, file: options.file, reinstall: options.reinstall });
        options.onStep?.("install");
        return { launched: true, output: "" };
      },
      installWebos: async (options) => {
        lgInstalls.push({ ip: options.ip, file: options.file, ...(options.passphrase ? { passphrase: options.passphrase } : {}) });
        options.onStep?.("install");
        return { launched: true };
      },
      hasLgKey: () => false,
      sdbPath: () => "/sdk/sdb",
      sdbDownloadable: () => true,
      ensureSdb: async () => "/sdk/sdb",
      localAddresses: () => ["192.0.2.20"],
      ...dependencies,
    },
  });
  await new Promise<void>((resolve) => helper.server.listen(0, "127.0.0.1", resolve));
  servers.push(helper.server);
  const port = (helper.server.address() as AddressInfo).port;
  const call = (path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    new Promise<{ status: number; body: any; headers: Record<string, unknown> }>((resolve, reject) => {
      const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, "X-Helper-Token": "test-token", ...options.headers };
      if (options.body !== undefined) headers["Content-Type"] ??= "application/json";
      const req = httpRequest({ host: "127.0.0.1", port, path, method: options.method ?? (options.body === undefined ? "GET" : "POST"), headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => {
          let body: unknown = text;
          try { body = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
        });
      });
      req.on("error", reject);
      if (options.body !== undefined) req.write(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
      req.end();
    });
  return { call, installs, lgInstalls, jobs: helper.jobs, port };
}

async function settle(jobs: Map<string, { status: string }>) {
  for (let attempt = 0; attempt < 50 && [...jobs.values()].some((job) => job.status === "running"); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("helper server boundary", () => {
  it("refuses another Host, which stops DNS rebinding", async () => {
    const { call } = await start();
    expect((await call("/api/state", { headers: { Host: "attacker.example:80" } })).status).toBe(421);
    expect((await call("/", { headers: { Host: "attacker.example" } })).status).toBe(421);
  });

  it("requires the page token and JSON bodies, and sends no CORS headers", async () => {
    const { call } = await start();
    expect((await call("/api/state", { headers: { "X-Helper-Token": "wrong" } })).status).toBe(403);
    const form = await call("/api/scan", { body: "sweep=true", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(form.status).toBe(415);
    const state = await call("/api/state");
    expect(state.status).toBe(200);
    expect(state.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("serves the page with its token and a restrictive content policy", async () => {
    const { call } = await start();
    const page = await call("/");
    expect(page.status).toBe(200);
    expect(page.body).toContain('const TOKEN = "test-token"');
    expect(String(page.headers["content-security-policy"])).toContain("connect-src 'self'");
  });
});

describe("helper workflow", () => {
  it("finds TVs, checks the release and installs it", async () => {
    const { call, installs, jobs } = await start();
    const scanned = await call("/api/scan", { body: { sweep: false } });
    expect(scanned.body.tvs).toEqual([{ ...tv, readiness: { ready: true } }]);
    expect((await call("/api/release", { body: { channel: "stable" } })).body.releases.stable.tizen.status).toBe("found");
    const started = await call("/api/install", { body: { ip: tv.ip, channel: "stable", reinstall: false } });
    expect(started.status).toBe(202);
    await settle(jobs);
    expect(installs).toEqual([{ ip: tv.ip, file: "/cache/releases/v0.2.0/Substream.wgt", reinstall: false }]);
    expect((await call("/api/state")).body.jobs[0]).toMatchObject({ status: "done", version: "0.2.0", source: "release", launched: true });
  });

  it("installs only on a TV it has found, and adds one by address", async () => {
    const { call } = await start();
    expect((await call("/api/install", { body: { ip: tv.ip } })).status).toBe(400);
    expect((await call("/api/tv", { body: { ip: "192.0.2.99" } })).body).toEqual({ error: "no-tv" });
    expect((await call("/api/tv", { body: { ip: "http://192.0.2.40" } })).body).toEqual({ error: "invalid-address" });
    expect((await call("/api/tv", { body: { ip: tv.ip } })).body.tvs).toHaveLength(1);
  });

  it("reports failures by code, never by underlying message", async () => {
    const { call, jobs } = await start({
      install: async () => { throw new InstallError("author-or-certificate", 118); },
    });
    await call("/api/scan", { body: {} });
    await call("/api/install", { body: { ip: tv.ip } });
    await settle(jobs);
    expect((await call("/api/state")).body.jobs[0]).toMatchObject({ status: "failed", error: "author-or-certificate", errorCode: 118 });

    const unexpected = await start({ obtain: async () => { throw new Error("/Users/someone/secret/path failed"); } });
    await unexpected.call("/api/scan", { body: {} });
    await unexpected.call("/api/install", { body: { ip: tv.ip } });
    await settle(unexpected.jobs);
    const job = (await unexpected.call("/api/state")).body.jobs[0];
    expect(job).toMatchObject({ status: "failed", error: "unexpected-error" });
    expect(JSON.stringify(job)).not.toContain("secret");
  });

  it("says when no signed release exists", async () => {
    const { call, jobs } = await start({ latestRelease: async () => ({ tizen: { status: "none", skippedUnsigned: 1 }, webos: { status: "none", skippedUnsigned: 1 } }) });
    await call("/api/scan", { body: {} });
    await call("/api/install", { body: { ip: tv.ip } });
    await settle(jobs);
    expect((await call("/api/state")).body.jobs[0]).toMatchObject({ status: "failed", error: "no-signed-release" });
  });

  it("installs the LG package on an LG TV with the Developer Mode passphrase, never echoing it", async () => {
    const { call, installs, lgInstalls, jobs } = await start({ discover: async () => [tv, lgTv] });
    const scanned = await call("/api/scan", { body: {} });
    expect(scanned.body.tvs.find((item: TvInfo) => item.ip === lgTv.ip)).toMatchObject({ platform: "webos", hasKey: false, readiness: { ready: true } });
    await call("/api/install", { body: { ip: lgTv.ip, channel: "stable", passphrase: " A1B2C3 ", reinstall: true } });
    await settle(jobs);
    expect(lgInstalls).toEqual([{ ip: lgTv.ip, file: "/cache/releases/v0.2.0/Substream.ipk", passphrase: "A1B2C3" }]);
    expect(installs).toEqual([]);
    const state = await call("/api/state");
    expect(state.body.jobs[0]).toMatchObject({ ip: lgTv.ip, status: "done", launched: true });
    expect(JSON.stringify(state.body)).not.toContain("A1B2C3");
  });

  it("says when no release carries an LG package, and asks for the key server when it is off", async () => {
    const { call, jobs } = await start({
      discover: async () => [{ ...lgTv, keyServer: false }],
      latestRelease: async () => ({ tizen: found(release), webos: { status: "none", skippedUnsigned: 0 } }),
    });
    const scanned = await call("/api/scan", { body: {} });
    expect(scanned.body.tvs[0].readiness).toEqual({ ready: false, reason: "lg-key-server-off" });
    await call("/api/install", { body: { ip: lgTv.ip } });
    await settle(jobs);
    expect((await call("/api/state")).body.jobs[0]).toMatchObject({ status: "failed", error: "no-signed-release-lg" });
  });

  it("reports LG installer failures by code", async () => {
    const { WebosInstallError } = await import("./webos-install.ts");
    const { call, jobs } = await start({ discover: async () => [lgTv], installWebos: async () => { throw new WebosInstallError("lg-install-failed", "FAILED_IPKG_INSTALL"); } });
    await call("/api/scan", { body: {} });
    await call("/api/install", { body: { ip: lgTv.ip, passphrase: "A1B2C3" } });
    await settle(jobs);
    expect((await call("/api/state")).body.jobs[0]).toMatchObject({ status: "failed", error: "lg-install-failed", detail: "FAILED_IPKG_INSTALL" });
  });

  it("offers a local package only when one was given", async () => {
    const { call } = await start();
    await call("/api/scan", { body: {} });
    expect((await call("/api/install", { body: { ip: tv.ip, source: "local" } })).body).toEqual({ error: "no-local-package" });
  });
});

describe("settings handoff routes", () => {
  const synthetic = { playlistUrl: "http://provider.example/get.php?username=synthetic-user&password=synthetic-pass", tmdbApiKey: "synthetic-tmdb-key" };

  it("starts, reports only setting names, and stops a handoff", async () => {
    const { HandoffService } = await import("./handoff.ts");
    const handoff = new HandoffService({ port: 0, host: "127.0.0.1" });
    const { call } = await start({ handoff });
    const started = await call("/api/handoff/start", { body: { settings: synthetic } });
    expect(started.status).toBe(200);
    expect(started.body.handoff).toMatchObject({ active: true, fields: ["playlistUrl", "tmdbApiKey"], offers: [] });
    const state = await call("/api/state");
    expect(JSON.stringify(state.body)).not.toContain("synthetic");
    const stopped = await call("/api/handoff/stop", { body: {} });
    expect(stopped.body.handoff).toEqual({ active: false, fields: [], offers: [] });
    expect(handoff.listeningPort()).toBeUndefined();
  });

  it("names invalid settings without echoing them, and needs the token", async () => {
    const { call } = await start();
    const invalid = await call("/api/handoff/start", { body: { settings: { playlistUrl: "ftp://synthetic-invalid" } } });
    expect(invalid).toMatchObject({ status: 400, body: { error: "invalid-settings", invalid: ["playlistUrl"] } });
    expect(JSON.stringify(invalid.body)).not.toContain("synthetic");
    expect((await call("/api/handoff/start", { body: { settings: synthetic }, headers: { "X-Helper-Token": "wrong" } })).status).toBe(403);
    expect((await call("/api/handoff/approve", { body: { id: "0000000000000000" } })).status).toBe(404);
  });

  it("parses a picked settings file with the TV's rules", async () => {
    const { call } = await start();
    const parsed = await call("/api/settings/parse", { body: { text: "playlistUrl=http://provider.example/list.m3u\nopensubtitles_api_key=synthetic-os-key\n" } });
    expect(parsed.body).toEqual({ values: { playlistUrl: "http://provider.example/list.m3u", openSubtitlesApiKey: "synthetic-os-key" }, invalid: [] });
    expect((await call("/api/settings/parse", { body: { text: "" } })).body).toEqual({ error: "empty" });
  });
});
