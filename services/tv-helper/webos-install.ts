/**
 * Installs a verified package on an LG TV in Developer Mode, as LG's own
 * `ares-install` does, without LG's CLI:
 *
 * 1. Developer Mode's private key comes once from the TV's key server
 *    (`http://<tv>:9991/webos_rsa`, on while the Developer Mode app's Key
 *    Server switch is on). It is encrypted with the passphrase the app
 *    shows; the helper opens it with the passphrase the viewer typed and
 *    keeps it, decrypted and readable only by this user, in its cache folder
 *    for later installs, as LG's CLI keeps it in ~/.ssh.
 * 2. SSH as `prisoner` on port 9922: the package is copied to
 *    /media/developer/temp, checked, installed through
 *    `com.webos.appInstallService/dev/install`, removed, and Substream started.
 *
 * The passphrase is used for this one install and never stored or logged.
 * The TV's own output is reduced to fixed codes, never echoed.
 */
import { createHash, createPrivateKey } from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client, type ConnectConfig } from "ssh2";
import { isIpv4, LG_KEY_SERVER_PORT, LG_SSH_PORT } from "./discovery.ts";
import { WEBOS_APP_ID } from "./pins.ts";
import { defaultCacheDirectory, type FetchLike } from "./release.ts";

const USER = "prisoner";
const REMOTE_DIRECTORY = "/media/developer/temp";
const REMOTE_PACKAGE = `${REMOTE_DIRECTORY}/Substream.ipk`;
const LUNA_SEND = "/usr/bin/luna-send-pub";
const MAX_KEY_BYTES = 16 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
/** What the Developer Mode app shows as the key passphrase. */
const PASSPHRASE = /^[A-Za-z0-9]{4,32}$/;
/**
 * Key exchange methods LG's CLI offers; older TVs' SSH servers know only the
 * SHA-1 ones.
 */
const KEX = [
  "diffie-hellman-group1-sha1",
  "ecdh-sha2-nistp256",
  "ecdh-sha2-nistp384",
  "ecdh-sha2-nistp521",
  "diffie-hellman-group-exchange-sha256",
  "diffie-hellman-group14-sha1",
] as NonNullable<NonNullable<ConnectConfig["algorithms"]>["kex"]>;

export type WebosInstallStep = "key" | "connect" | "push" | "install" | "launch";
export type WebosFailureReason =
  | "invalid-address"
  | "lg-key-server-off"
  | "lg-passphrase-required"
  | "lg-passphrase-wrong"
  | "lg-key-rejected"
  | "lg-connect-failed"
  | "lg-push-failed"
  | "lg-install-failed";

export class WebosInstallError extends Error {
  readonly reason: WebosFailureReason;
  /** The installer's own short status code (for example FAILED_IPKG_INSTALL), when it gave one. */
  readonly detail: string | undefined;
  constructor(reason: WebosFailureReason, detail?: string) {
    super(reason);
    this.reason = reason;
    this.detail = detail;
  }
}

export function storedKeyPath(ip: string, cacheDirectory = defaultCacheDirectory()): string {
  return path.join(cacheDirectory, "webos-keys", `${ip}.pem`);
}

/** Whether the helper holds Developer Mode's key for the TV at this address. */
export function hasStoredKey(ip: string, cacheDirectory?: string): boolean {
  return isIpv4(ip) && existsSync(storedKeyPath(ip, cacheDirectory));
}

function storeKey(ip: string, key: string, cacheDirectory?: string) {
  const file = storedKeyPath(ip, cacheDirectory);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.partial`, key, { mode: 0o600 });
  chmodSync(`${file}.partial`, 0o600);
  renameSync(`${file}.partial`, file);
}

function forgetKey(ip: string, cacheDirectory?: string) {
  rmSync(storedKeyPath(ip, cacheDirectory), { force: true });
}

/**
 * Opens the key the TV's key server hands out with the passphrase shown in
 * the Developer Mode app, as an unencrypted PEM that ssh2 reads.
 */
export function openDeveloperKey(encryptedPem: string, passphrase: string): string {
  let key;
  try {
    key = createPrivateKey({ key: encryptedPem, format: "pem", passphrase });
  } catch {
    throw new WebosInstallError("lg-passphrase-wrong");
  }
  const type = key.asymmetricKeyType === "rsa" ? "pkcs1" : key.asymmetricKeyType === "ec" ? "sec1" : undefined;
  if (!type) throw new WebosInstallError("lg-passphrase-wrong");
  return key.export({ type, format: "pem" }).toString().trim();
}

export async function fetchDeveloperKey(ip: string, passphrase: string, fetchImpl: FetchLike = fetch): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(`http://${ip}:${LG_KEY_SERVER_PORT}/webos_rsa`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new WebosInstallError("lg-key-server-off");
  }
  if (response.status !== 200) throw new WebosInstallError("lg-key-server-off");
  const text = await response.text();
  if (text.length > MAX_KEY_BYTES || !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) throw new WebosInstallError("lg-key-server-off");
  return openDeveloperKey(text, passphrase);
}

export type SshConnector = (config: ConnectConfig) => Promise<Client>;

const connectSsh: SshConnector = (config) => new Promise((resolve, reject) => {
  const client = new Client();
  client.once("ready", () => resolve(client));
  // Every error, also one after the first, is handled: an unhandled one would stop the helper.
  client.on("error", (error: Error & { level?: string }) => {
    client.end();
    reject(new WebosInstallError(error.level === "client-authentication" ? "lg-key-rejected" : "lg-connect-failed"));
  });
  client.connect(config);
});

type ExecResult = { code: number | null; output: string };

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Runs a command on the TV, optionally feeding a file to its input; keeps the output's tail only. */
function exec(client: Client, command: string, options: { input?: string; onLine?: (line: string) => boolean | void; timeoutMs?: number } = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) return reject(error);
      let output = "";
      let pending = "";
      let settled = false;
      const timer = setTimeout(() => finish(null), options.timeoutMs ?? 60_000);
      function finish(code: number | null) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, output });
      }
      stream.on("data", (chunk: Buffer) => {
        const textChunk = chunk.toString("utf8");
        output = (output + textChunk).slice(-MAX_OUTPUT_BYTES);
        if (!options.onLine) return;
        pending += textChunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        // luna-send may end its last answer without a line break and keep running:
        // a tail that is already a whole JSON object is read now.
        if (pending.trim().startsWith("{") && isJson(pending)) {
          lines.push(pending);
          pending = "";
        }
        if (lines.some((line) => options.onLine?.(line) === true)) answered();
      });
      // A handler that returns true has its answer: end luna-send's input and
      // close the channel, rather than wait for luna-send to notice.
      function answered() {
        stream.end();
        stream.close();
      }
      stream.stderr.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT_BYTES); });
      let exitCode: number | null = null;
      stream.on("exit", (code: number | null) => { if (typeof code === "number") exitCode = code; });
      stream.on("close", () => {
        // A last line without a line break is still read.
        if (pending && options.onLine) options.onLine(pending);
        finish(exitCode);
      });
      stream.on("error", () => finish(exitCode));
      if (options.input) {
        const file = createReadStream(options.input);
        file.on("error", () => stream.end());
        file.pipe(stream);
      } else if (!options.onLine) {
        stream.end();
      }
    });
  });
}

/** An installer status worth showing: a short code, never free text from the TV. */
function statusCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_ .:-]{1,64}$/.test(value) ? value : undefined;
}

/**
 * Reads one line of `luna-send -i …/dev/install` output: whether the install
 * finished, failed (with the installer's code) or is still running.
 */
export function readInstallProgress(line: string): { done: true } | { failed: true; detail?: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (value.returnValue === false) {
    const detail = statusCode(value.errorText) ?? statusCode(value.errorCode === undefined ? undefined : String(value.errorCode));
    return detail ? { failed: true, detail } : { failed: true };
  }
  const details = value.details && typeof value.details === "object" ? value.details as Record<string, unknown> : undefined;
  const state = typeof details?.state === "string" ? details.state : "";
  if (/fail/i.test(state)) {
    const detail = statusCode(details?.reason) ?? statusCode(state);
    return detail ? { failed: true, detail } : { failed: true };
  }
  if (/^installed$|^SUCCESS/i.test(state)) return { done: true };
  return undefined;
}

function lunaCall(uri: string, parameters: Record<string, unknown>, mode: "-i" | "-n 1"): string {
  // The parameters are fixed IDs and paths: no single quotes can occur in them.
  return `${LUNA_SEND} ${mode} ${uri} '${JSON.stringify(parameters)}'`;
}

function md5(file: string): string {
  return createHash("md5").update(readFileSync(file)).digest("hex");
}

export type WebosInstallOptions = {
  ip: string;
  file: string;
  /** Developer Mode's key passphrase; needed only while the helper holds no key for this TV. */
  passphrase?: string;
  onStep?: (step: WebosInstallStep) => void;
  cacheDirectory?: string;
  fetchImpl?: FetchLike;
  connect?: SshConnector;
  /** Port of the TV's SSH server; tests use their own. */
  sshPort?: number;
};

export async function installWebosPackage(options: WebosInstallOptions): Promise<{ launched: boolean }> {
  const { ip, file, onStep, cacheDirectory } = options;
  if (!isIpv4(ip)) throw new WebosInstallError("invalid-address");
  const connect = options.connect ?? connectSsh;

  onStep?.("key");
  let key: string;
  let fresh = false;
  if (options.passphrase !== undefined && options.passphrase !== "") {
    if (!PASSPHRASE.test(options.passphrase)) throw new WebosInstallError("lg-passphrase-wrong");
    key = await fetchDeveloperKey(ip, options.passphrase, options.fetchImpl);
    fresh = true;
  } else if (hasStoredKey(ip, cacheDirectory)) {
    key = readFileSync(storedKeyPath(ip, cacheDirectory), "utf8");
  } else {
    throw new WebosInstallError("lg-passphrase-required");
  }

  onStep?.("connect");
  let client: Client;
  try {
    client = await connect({
      host: ip,
      port: options.sshPort ?? LG_SSH_PORT,
      username: USER,
      privateKey: key,
      readyTimeout: 30_000,
      algorithms: { kex: KEX },
    });
  } catch (error) {
    // A kept key stops working when Developer Mode is turned off and on again.
    if (!fresh && error instanceof WebosInstallError && error.reason === "lg-key-rejected") forgetKey(ip, cacheDirectory);
    throw error instanceof WebosInstallError ? error : new WebosInstallError("lg-connect-failed");
  }
  if (fresh) storeKey(ip, key, cacheDirectory);

  try {
    onStep?.("push");
    const pushed = await exec(client, `/bin/mkdir -p ${REMOTE_DIRECTORY} && /bin/cat > ${REMOTE_PACKAGE}`, { input: file, timeoutMs: INSTALL_TIMEOUT_MS }).catch(() => undefined);
    if (!pushed || pushed.code !== 0) throw new WebosInstallError("lg-push-failed");
    const sum = await exec(client, `/usr/bin/md5sum ${REMOTE_PACKAGE}`).catch(() => undefined);
    const remote = /\b([0-9a-f]{32})\b/.exec(sum?.output ?? "")?.[1];
    // A TV without md5sum is not refused: its installer still checks the package.
    if (remote && remote !== md5(file)) throw new WebosInstallError("lg-push-failed");

    onStep?.("install");
    // A running Substream is closed first, as `npm run deploy` does; it is not there on a first install.
    await exec(client, lunaCall("luna://com.webos.applicationManager/dev/closeByAppId", { id: WEBOS_APP_ID }, "-n 1")).catch(() => undefined);
    let outcome: ReturnType<typeof readInstallProgress>;
    await exec(client, lunaCall("luna://com.webos.appInstallService/dev/install", { id: "com.ares.defaultName", ipkUrl: REMOTE_PACKAGE, subscribe: true }, "-i"), {
      timeoutMs: INSTALL_TIMEOUT_MS,
      onLine: (line) => {
        outcome ??= readInstallProgress(line);
        return outcome !== undefined;
      },
    }).catch(() => undefined);
    await exec(client, `/bin/rm -f ${REMOTE_PACKAGE}`).catch(() => undefined);
    if (!outcome || !("done" in outcome)) throw new WebosInstallError("lg-install-failed", outcome && "detail" in outcome ? outcome.detail : undefined);

    onStep?.("launch");
    const launched = await exec(client, lunaCall("luna://com.webos.applicationManager/launch", { id: WEBOS_APP_ID }, "-n 1")).catch(() => undefined);
    return { launched: Boolean(launched && /"returnValue"\s*:\s*true/.test(launched.output)) };
  } finally {
    client.end();
  }
}
