/**
 * The helper's local UI and JSON API. It listens on 127.0.0.1 only.
 *
 * Every API request must carry the per-run token from the page and an exact
 * 127.0.0.1/localhost Host header, so another website (including one that
 * rebinds its DNS name to 127.0.0.1) cannot start scans or installs. No CORS
 * headers are sent, and request bodies must be JSON, which forces a browser
 * preflight for any cross-origin attempt.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { getAsset, isSea } from "node:sea";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverTvs, installReadiness, isIpv4, localIpv4Networks, probeTv, type TvInfo } from "./discovery.ts";
import { HandoffError, HandoffService } from "./handoff.ts";
import { parseSettingsFile, SETTINGS_FILE_MAX_BYTES } from "../../src/application/settings-file.ts";
import { InstallError, installPackage, type InstallStep } from "./install.ts";
import { ensureSdb, findSdb, sdbDownloadable, SdbError } from "./sdb.ts";
import {
  fetchLatestRelease,
  obtainRelease,
  ReleaseError,
  useLocalPackage,
  type ReleaseChannel,
  type ReleaseChoices,
  type TvPlatform,
  type VerifiedPackage,
} from "./release.ts";
import { hasStoredKey, installWebosPackage, WebosInstallError, type WebosInstallStep } from "./webos-install.ts";

/** The page: an asset inside the standalone helper, a file beside this one otherwise. */
function readUi(): string {
  if (isSea()) return getAsset("ui.html", "utf8");
  return readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "ui.html"), "utf8");
}
const MAX_BODY_BYTES = 80 * 1024;

export type JobState = {
  id: string;
  ip: string;
  status: "running" | "done" | "failed";
  step?: InstallStep | WebosInstallStep | "download" | "sdb";
  version?: string;
  source?: VerifiedPackage["source"];
  launched?: boolean;
  error?: string;
  errorCode?: number;
  /** An LG installer's own short status code, when it gave one. */
  detail?: string;
};

export type HelperDependencies = {
  discover: typeof discoverTvs;
  probe: typeof probeTv;
  latestRelease: typeof fetchLatestRelease;
  obtain: typeof obtainRelease;
  install: typeof installPackage;
  installWebos: typeof installWebosPackage;
  /** Whether the helper holds LG Developer Mode's key for the TV at this address. */
  hasLgKey: (ip: string) => boolean;
  sdbPath: () => string | undefined;
  /** Whether the helper can download sdb itself when this computer has none. */
  sdbDownloadable: () => boolean;
  /** The path of a usable sdb, downloaded first when needed. */
  ensureSdb: () => Promise<string>;
  localAddresses: () => string[];
  handoff: Pick<HandoffService, "view" | "start" | "stop" | "approve" | "decline">;
};

const defaults: Omit<HelperDependencies, "handoff"> = {
  discover: discoverTvs,
  probe: probeTv,
  latestRelease: fetchLatestRelease,
  obtain: obtainRelease,
  install: installPackage,
  installWebos: installWebosPackage,
  hasLgKey: (ip) => hasStoredKey(ip),
  sdbPath: () => findSdb(),
  sdbDownloadable: () => sdbDownloadable(),
  ensureSdb: () => ensureSdb(),
  localAddresses: () => localIpv4Networks().map((network) => network.address),
};

export type HelperOptions = {
  token?: string;
  /** Development packages from this computer, by TV system; offered beside releases. */
  localPackages?: Partial<Record<TvPlatform, string>>;
  dependencies?: Partial<HelperDependencies>;
};

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) throw new HttpError(415, "json-required");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "body-too-large");
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* reported below */ }
  throw new HttpError(400, "invalid-json");
}

function sameToken(expected: string, given: unknown): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function channelOf(value: unknown): ReleaseChannel {
  return value === "prerelease" ? "prerelease" : "stable";
}

export function createHelperServer(options: HelperOptions = {}): { server: Server; token: string; jobs: Map<string, JobState>; stopHandoff: () => void } {
  const token = options.token ?? randomBytes(24).toString("base64url");
  const deps: HelperDependencies = { ...defaults, handoff: options.dependencies?.handoff ?? new HandoffService(), ...options.dependencies };
  const tvs = new Map<string, TvInfo>();
  const jobs = new Map<string, JobState>();
  const releases: Partial<Record<ReleaseChannel, ReleaseChoices>> = {};
  const localPackages = options.localPackages ?? {};
  let allowedHosts: string[] = [];

  function tvView(tv: TvInfo) {
    const hasKey = tv.platform === "webos" ? deps.hasLgKey(tv.ip) : undefined;
    return { ...tv, ...(hasKey === undefined ? {} : { hasKey }), readiness: installReadiness(tv, deps.localAddresses(), hasKey === undefined ? {} : { hasKey }) };
  }

  function state() {
    return {
      sdb: Boolean(deps.sdbPath()),
      sdbDownloadable: deps.sdbDownloadable(),
      localAddresses: deps.localAddresses(),
      localPackages: { tizen: Boolean(localPackages.tizen), webos: Boolean(localPackages.webos) },
      tvs: [...tvs.values()].map(tvView),
      releases,
      jobs: [...jobs.values()],
      // Names and states only: the settings themselves never leave the helper's memory this way.
      handoff: deps.handoff.view(),
    };
  }

  async function runJob(job: JobState, tv: TvInfo, source: { channel: ReleaseChannel } | { local: true }, options: { reinstall: boolean; passphrase?: string }) {
    try {
      job.step = "download";
      let verified: VerifiedPackage;
      if ("local" in source) {
        verified = useLocalPackage(localPackages[tv.platform] as string);
      } else {
        const choices = releases[source.channel] ?? await deps.latestRelease(source.channel);
        releases[source.channel] = choices;
        const choice = choices[tv.platform];
        if (choice.status !== "found") throw new HttpError(404, tv.platform === "webos" ? "no-signed-release-lg" : "no-signed-release");
        verified = await deps.obtain(choice.release);
      }
      if (verified.platform !== tv.platform) throw new HttpError(400, "wrong-package");
      job.version = verified.version;
      job.source = verified.source;
      if (tv.platform === "webos") {
        const result = await deps.installWebos({
          ip: job.ip,
          file: verified.file,
          ...(options.passphrase ? { passphrase: options.passphrase } : {}),
          onStep: (step) => { job.step = step; },
        });
        job.launched = result.launched;
      } else {
        job.step = "sdb";
        const sdbPath = await deps.ensureSdb();
        const result = await deps.install({ ip: job.ip, file: verified.file, reinstall: options.reinstall, sdbPath, onStep: (step) => { job.step = step; } });
        job.launched = result.launched;
      }
      job.status = "done";
    } catch (error) {
      job.status = "failed";
      if (error instanceof InstallError) {
        job.error = error.reason;
        if (error.code !== undefined) job.errorCode = error.code;
      } else if (error instanceof WebosInstallError) {
        job.error = error.reason;
        if (error.detail) job.detail = error.detail;
      } else if (error instanceof ReleaseError || error instanceof HttpError || error instanceof SdbError) {
        job.error = error.code;
      } else {
        // Never echo arbitrary error text: it could carry paths or addresses.
        job.error = "unexpected-error";
      }
    }
  }

  async function api(request: IncomingMessage, response: ServerResponse, pathname: string) {
    if (!sameToken(token, request.headers["x-helper-token"])) throw new HttpError(403, "token-required");
    if (request.method === "GET" && pathname === "/api/state") return send(response, 200, state());
    if (request.method !== "POST") throw new HttpError(405, "method-not-allowed");
    const body = await readJson(request);

    if (pathname === "/api/scan") {
      for (const tv of await deps.discover({ sweep: body.sweep === true })) tvs.set(tv.ip, tv);
      return send(response, 200, state());
    }
    if (pathname === "/api/tv") {
      if (!isIpv4(body.ip)) throw new HttpError(400, "invalid-address");
      const tv = await deps.probe(body.ip);
      if (!tv) throw new HttpError(404, "no-tv");
      tvs.set(tv.ip, tv);
      return send(response, 200, state());
    }
    if (pathname === "/api/release") {
      const channel = channelOf(body.channel);
      try {
        releases[channel] = await deps.latestRelease(channel);
      } catch (error) {
        throw new HttpError(502, error instanceof ReleaseError ? error.code : "github-unavailable");
      }
      return send(response, 200, state());
    }
    if (pathname === "/api/settings/parse") {
      // A settings file the viewer picked in the page, parsed with the TV's own rules.
      const parsed = parseSettingsFile(typeof body.text === "string" ? body.text.slice(0, SETTINGS_FILE_MAX_BYTES) : "");
      return send(response, 200, parsed.status === "ok" ? { values: parsed.values, invalid: parsed.invalid } : { error: parsed.status });
    }
    if (pathname === "/api/handoff/start") {
      try {
        await deps.handoff.start(body.settings);
      } catch (error) {
        if (error instanceof HandoffError) return send(response, 400, { error: error.code, invalid: error.invalid });
        throw error;
      }
      return send(response, 200, state());
    }
    if (pathname === "/api/handoff/stop") {
      deps.handoff.stop();
      return send(response, 200, state());
    }
    if (pathname === "/api/handoff/approve" || pathname === "/api/handoff/decline") {
      try {
        if (pathname.endsWith("approve")) deps.handoff.approve(body.id);
        else deps.handoff.decline(body.id);
      } catch (error) {
        if (error instanceof HandoffError) throw new HttpError(error.code === "unknown-offer" ? 404 : 409, error.code);
        throw error;
      }
      return send(response, 200, state());
    }
    if (pathname === "/api/install") {
      const tv = isIpv4(body.ip) ? tvs.get(body.ip) : undefined;
      if (!tv) throw new HttpError(400, "unknown-tv");
      if ([...jobs.values()].some((job) => job.ip === tv.ip && job.status === "running")) throw new HttpError(409, "install-running");
      const local = body.source === "local";
      if (local && !localPackages[tv.platform]) throw new HttpError(400, "no-local-package");
      // LG Developer Mode's key passphrase: used for this install only, never stored or shown.
      const passphrase = tv.platform === "webos" && typeof body.passphrase === "string" ? body.passphrase.trim().slice(0, 64) : undefined;
      const job: JobState = { id: randomBytes(8).toString("hex"), ip: tv.ip, status: "running" };
      jobs.set(job.id, job);
      void runJob(job, tv, local ? { local: true } : { channel: channelOf(body.channel) }, {
        reinstall: tv.platform === "tizen" && body.reinstall === true,
        ...(passphrase ? { passphrase } : {}),
      });
      return send(response, 202, { job });
    }
    throw new HttpError(404, "not-found");
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!allowedHosts.includes(request.headers.host ?? "")) {
      response.writeHead(421).end();
      return;
    }
    if (request.method === "GET" && url.pathname === "/") {
      const html = readUi().replace("__HELPER_TOKEN__", token);
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(html);
      return;
    }
    if (!url.pathname.startsWith("/api/")) {
      response.writeHead(404).end();
      return;
    }
    api(request, response, url.pathname).catch((error: unknown) => {
      if (error instanceof HttpError) send(response, error.status, { error: error.code });
      else send(response, 500, { error: "unexpected-error" });
    });
  });
  server.on("listening", () => {
    const address = server.address();
    const port = address && typeof address === "object" ? address.port : 0;
    allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  });
  server.on("close", () => deps.handoff.stop());
  return { server, token, jobs, stopHandoff: () => deps.handoff.stop() };
}
