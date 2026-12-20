/**
 * Finds Samsung and LG TVs on the local network.
 *
 * - SSDP: a multicast search for Samsung's remote-control service, LG's
 *   webOS second-screen service and DIAL.
 * - Sweep: when multicast is blocked, each address of this computer's /24
 *   networks is tried on Samsung's info port and LG's second-screen port.
 * - A Samsung TV is confirmed through its own `http://<tv>:8001/api/v2/`
 *   description, which also reports whether Developer Mode is on and which
 *   computer it trusts. An LG TV is confirmed through the UPnP description
 *   its SSDP answer points to (asked for directly when the address was typed
 *   or swept); its Developer Mode state is read from whether the Developer
 *   Mode app's SSH port (9922) and key server (9991) answer.
 *
 * Only display facts are kept: name, model, OS and Developer Mode state.
 */
import { createSocket } from "node:dgram";
import { Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { FetchLike, TvPlatform } from "./release.ts";

export const INFO_PORT = 8001;
export const SDB_PORT = 26101;
/** LG webOS: the second-screen (SSAP) port every LG TV answers on while it is on. */
export const LG_SECOND_SCREEN_PORT = 3000;
/** LG webOS Developer Mode: SSH for installs, and the key server that hands out its key. */
export const LG_SSH_PORT = 9922;
export const LG_KEY_SERVER_PORT = 9991;
const SSDP_ADDRESS = "239.255.255.250";
const SSDP_PORT = 1900;
const LG_SEARCH_TARGET = "urn:lge-com:service:webos-second-screen:1";
const SEARCH_TARGETS = ["urn:samsung.com:device:RemoteControlReceiver:1", LG_SEARCH_TARGET, "urn:dial-multiscreen-org:service:dial:1"];
const MAX_DESCRIPTION_BYTES = 64 * 1024;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

export type TvInfo = {
  platform: TvPlatform;
  ip: string;
  name: string;
  model: string;
  os: string;
  /** Undefined when the TV does not report it. */
  developerMode?: boolean;
  /** The Host PC address Developer Mode trusts, when the TV reports it. */
  developerIp?: string;
  /** Samsung: whether sdb's port answers, which needs Developer Mode. */
  sdbReachable: boolean;
  /** LG: whether the Developer Mode app's SSH port answers. */
  sshReachable?: boolean;
  /** LG: whether the Developer Mode app's key server is on. */
  keyServer?: boolean;
};

/** What an SSDP answer said about a device. */
export type SsdpAnswer = { ip: string; lg: boolean; location?: string };

export function isIpv4(value: unknown): value is string {
  return typeof value === "string" && IPV4.test(value);
}

/** This computer's LAN IPv4 addresses with their prefix length. */
export function localIpv4Networks(interfaces = networkInterfaces()): Array<{ address: string; prefix: number }> {
  const networks: Array<{ address: string; prefix: number }> = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal || !isIpv4(entry.address)) continue;
      const prefix = Number(entry.cidr?.split("/")[1] ?? 24);
      networks.push({ address: entry.address, prefix });
    }
  }
  return networks;
}

/**
 * The addresses of each network's /24 around this computer's address. A
 * larger network is still swept only within its /24, so a sweep stays at
 * most a few hundred quick connection attempts.
 */
export function sweepAddresses(networks: ReadonlyArray<{ address: string; prefix: number }>): string[] {
  const addresses = new Set<string>();
  for (const { address, prefix } of networks) {
    if (prefix < 16 || prefix > 30) continue;
    const base = address.split(".").slice(0, 3).join(".");
    for (let host = 1; host < 255; host += 1) {
      const candidate = `${base}.${host}`;
      if (candidate !== address) addresses.add(candidate);
    }
  }
  return [...addresses];
}

/** Whether a TCP port accepts a connection within the timeout. */
export function portOpen(ip: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.connect(port, ip);
  });
}

/**
 * Reads one SSDP answer: whether it came from an LG webOS TV, and the address
 * of its description. Only a description on the answering device itself is
 * kept, so an answer cannot send the helper to another host.
 */
export function parseSsdpAnswer(message: string, ip: string): SsdpAnswer | undefined {
  if (!/^HTTP\/1\.1 200/i.test(message) || !isIpv4(ip)) return undefined;
  const lg = /lge-com|webos|LG Electronics/i.test(message);
  if (!lg && !/samsung|dial-multiscreen/i.test(message)) return undefined;
  const answer: SsdpAnswer = { ip, lg };
  const location = /^location:\s*(\S+)\s*$/im.exec(message)?.[1];
  if (lg && location) {
    try {
      const url = new URL(location);
      if (url.protocol === "http:" && url.hostname === ip && !url.username && !url.password) answer.location = url.href;
    } catch { /* no usable description address */ }
  }
  return answer;
}

export function isSecondScreenAnswer(message: string): boolean {
  return /^(?:ST|NT|USN):.*lge-com:service:webos-second-screen/im.test(message);
}

/**
 * One device's answers combined. An LG TV answers both for its second-screen
 * service and for DIAL, each with its own description: the second-screen one
 * names the maker and model in the usual fields, so it wins over a DIAL one,
 * whichever arrives first.
 */
export function mergeSsdpAnswer(known: SsdpAnswer | undefined, answer: SsdpAnswer, secondScreen: boolean): SsdpAnswer {
  const location = secondScreen ? answer.location ?? known?.location : known?.location ?? answer.location;
  return { ip: answer.ip, lg: answer.lg || Boolean(known?.lg), ...(location ? { location } : {}) };
}

function ssdpRequest(target: string): string {
  return ["M-SEARCH * HTTP/1.1", `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`, 'MAN: "ssdp:discover"', "MX: 2", `ST: ${target}`, "", ""].join("\r\n");
}

/**
 * The devices that answered an SSDP search for Samsung and LG TV services: by
 * multicast, or sent to one address when `to` is given (a typed or swept
 * address, whose LG description is not known yet).
 */
export function ssdpSearch(timeoutMs = 3000, to?: string): Promise<SsdpAnswer[]> {
  return new Promise((resolve) => {
    const found = new Map<string, SsdpAnswer>();
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    const finish = () => {
      try {
        socket.close();
      } catch { /* already closed */ }
      resolve([...found.values()]);
    };
    socket.on("error", finish);
    socket.on("message", (message, remote) => {
      const text = message.toString("latin1");
      const answer = parseSsdpAnswer(text, remote.address);
      if (!answer || (to && answer.ip !== to)) return;
      found.set(answer.ip, mergeSsdpAnswer(found.get(answer.ip), answer, isSecondScreenAnswer(text)));
    });
    socket.bind(0, () => {
      for (const target of to ? [LG_SEARCH_TARGET] : SEARCH_TARGETS) {
        socket.send(ssdpRequest(target), SSDP_PORT, to ?? SSDP_ADDRESS);
      }
    });
    setTimeout(finish, timeoutMs).unref();
  });
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : undefined;
}

/** Reads the facts the helper shows from a TV's /api/v2/ description. */
export function parseTvDescription(ip: string, body: unknown): Omit<TvInfo, "sdbReachable"> | undefined {
  const root = body && typeof body === "object" ? body as Record<string, unknown> : undefined;
  const device = root?.device && typeof root.device === "object" ? root.device as Record<string, unknown> : undefined;
  if (!device) return undefined;
  const os = text(device.OS) ?? "";
  const type = text(device.type) ?? "";
  if (!/tizen/i.test(os) && !/samsung/i.test(type)) return undefined;
  const info: Omit<TvInfo, "sdbReachable"> = {
    platform: "tizen",
    ip,
    name: text(device.name) ?? text(root?.name) ?? ip,
    model: text(device.modelName) ?? text(device.model) ?? "",
    os,
  };
  const mode = device.developerMode;
  if (mode === "1" || mode === 1 || mode === true) info.developerMode = true;
  else if (mode === "0" || mode === 0 || mode === false) info.developerMode = false;
  if (isIpv4(device.developerIP) && device.developerIP !== "0.0.0.0") info.developerIp = device.developerIP;
  return info;
}

function xmlText(xml: string, tag: string): string | undefined {
  const raw = new RegExp(`<${tag}>([^<]*)</${tag}>`, "i").exec(xml)?.[1];
  if (raw === undefined) return undefined;
  const decoded = raw.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, entity: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" })[entity] ?? "");
  return text(decoded);
}

/** Reads the facts the helper shows from an LG TV's UPnP device description. */
export function parseLgDescription(ip: string, xml: string): Omit<TvInfo, "sdbReachable"> | undefined {
  // The second-screen description says "LG Electronics", the DIAL one just "LG".
  if (!/^LG\b/i.test(xmlText(xml, "manufacturer") ?? "")) return undefined;
  const modelNumber = xmlText(xml, "modelNumber");
  const modelName = xmlText(xml, "modelName");
  return {
    platform: "webos",
    ip,
    name: xmlText(xml, "friendlyName") ?? "LG TV",
    // The second-screen description has the model as modelNumber and a product
    // line as modelName; the DIAL one has "WEBOS" as modelNumber and the model
    // as modelName.
    model: modelNumber && /\d/.test(modelNumber) ? modelNumber : modelName ?? "",
    os: "webOS",
  };
}

async function probeSamsung(ip: string, fetchImpl: FetchLike): Promise<TvInfo | undefined> {
  let description: Omit<TvInfo, "sdbReachable"> | undefined;
  try {
    const response = await fetchImpl(`http://${ip}:${INFO_PORT}/api/v2/`, { signal: AbortSignal.timeout(2500) });
    if (response.ok) description = parseTvDescription(ip, await response.json());
  } catch {
    return undefined;
  }
  if (!description) return undefined;
  return { ...description, sdbReachable: await portOpen(ip, SDB_PORT) };
}

async function readDescription(location: string, fetchImpl: FetchLike): Promise<string | undefined> {
  try {
    // No redirects: the description must come from the TV that answered, not wherever it points.
    const response = await fetchImpl(location, { redirect: "manual", signal: AbortSignal.timeout(2500) });
    if (response.status !== 200) return undefined;
    const body = await response.text();
    return body.length <= MAX_DESCRIPTION_BYTES ? body : undefined;
  } catch {
    return undefined;
  }
}

export type LgProbe = {
  /** The description address from an earlier SSDP answer, if any. */
  location?: string;
  ssdp?: (ip: string) => Promise<SsdpAnswer[]>;
  portOpen?: (ip: string, port: number) => Promise<boolean>;
};

async function probeLg(ip: string, fetchImpl: FetchLike, options: LgProbe = {}): Promise<TvInfo | undefined> {
  const open = options.portOpen ?? ((address: string, port: number) => portOpen(address, port));
  let location = options.location;
  if (!location) {
    const answers = await (options.ssdp ?? ((address: string) => ssdpSearch(2000, address)))(ip);
    location = answers.find((answer) => answer.ip === ip && answer.location)?.location;
  }
  let description = location ? parseLgDescription(ip, await readDescription(location, fetchImpl) ?? "") : undefined;
  const [sshReachable, keyServer] = await Promise.all([open(ip, LG_SSH_PORT), open(ip, LG_KEY_SERVER_PORT)]);
  if (!description) {
    // No description (multicast and unicast SSDP can both be blocked): an
    // address with LG's second-screen port and Developer Mode's SSH port open
    // is taken to be an LG TV in Developer Mode.
    if (!sshReachable || !await open(ip, LG_SECOND_SCREEN_PORT)) return undefined;
    description = { platform: "webos", ip, name: "LG TV", model: "", os: "webOS" };
  }
  return { ...description, developerMode: sshReachable, sdbReachable: false, sshReachable, keyServer };
}

/** A Samsung or LG TV at this address, or undefined. */
export async function probeTv(ip: string, fetchImpl: FetchLike = fetch, lg: LgProbe = {}): Promise<TvInfo | undefined> {
  if (!isIpv4(ip)) return undefined;
  if (!lg.location) {
    const samsung = await probeSamsung(ip, fetchImpl);
    if (samsung) return samsung;
  }
  return probeLg(ip, fetchImpl, lg);
}

async function mapLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index] as T);
    }
  }));
  return results;
}

export async function discoverTvs(options: { sweep?: boolean; fetchImpl?: FetchLike } = {}): Promise<TvInfo[]> {
  const locations = new Map<string, string | undefined>();
  for (const answer of await ssdpSearch()) locations.set(answer.ip, answer.location);
  if (options.sweep) {
    const candidates = sweepAddresses(localIpv4Networks());
    const open = await mapLimited(candidates, 64, async (ip) => await portOpen(ip, INFO_PORT, 700) || await portOpen(ip, LG_SECOND_SCREEN_PORT, 700));
    candidates.forEach((ip, index) => { if (open[index] && !locations.has(ip)) locations.set(ip, undefined); });
  }
  const tvs = await mapLimited([...locations], 16, ([ip, location]) => probeTv(ip, options.fetchImpl, location ? { location } : {}));
  return tvs.filter((tv): tv is TvInfo => Boolean(tv)).sort((a, b) => a.name.localeCompare(b.name) || a.ip.localeCompare(b.ip));
}

export type InstallReadiness =
  | { ready: true }
  | { ready: false; reason: "developer-mode-off" | "developer-mode-other-computer" | "sdb-unreachable" | "lg-developer-mode-off" | "lg-key-server-off" };

/**
 * What stands between this computer and installing on the TV, in the order
 * the user has to fix it. An LG TV needs Developer Mode's key once, from its
 * key server; `hasKey` says the helper already holds a key for it.
 */
export function installReadiness(tv: TvInfo, localAddresses: readonly string[], options: { hasKey?: boolean } = {}): InstallReadiness {
  if (tv.platform === "webos") {
    if (!tv.sshReachable) return { ready: false, reason: "lg-developer-mode-off" };
    if (!options.hasKey && !tv.keyServer) return { ready: false, reason: "lg-key-server-off" };
    return { ready: true };
  }
  if (tv.developerMode === false) return { ready: false, reason: "developer-mode-off" };
  if (tv.developerIp && !localAddresses.includes(tv.developerIp)) return { ready: false, reason: "developer-mode-other-computer" };
  if (!tv.sdbReachable) return { ready: false, reason: "sdb-unreachable" };
  return { ready: true };
}
