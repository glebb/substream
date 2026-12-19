/**
 * Finds Samsung TVs on the local network.
 *
 * - SSDP: a multicast search for Samsung's remote-control and DIAL services.
 * - Sweep: when multicast is blocked, each address of this computer's /24
 *   networks is tried on the TV's info port.
 * - Every address found, or typed by the user, is confirmed through the TV's
 *   own `http://<tv>:8001/api/v2/` description, which also reports whether
 *   Developer Mode is on and which computer it trusts.
 *
 * Only display facts are kept: name, model, OS and Developer Mode state.
 */
import { createSocket } from "node:dgram";
import { Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { FetchLike } from "./release.ts";

export const INFO_PORT = 8001;
export const SDB_PORT = 26101;
const SSDP_ADDRESS = "239.255.255.250";
const SSDP_PORT = 1900;
const SEARCH_TARGETS = ["urn:samsung.com:device:RemoteControlReceiver:1", "urn:dial-multiscreen-org:service:dial:1"];
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

export type TvInfo = {
  ip: string;
  name: string;
  model: string;
  os: string;
  /** Undefined when the TV does not report it. */
  developerMode?: boolean;
  /** The Host PC address Developer Mode trusts, when the TV reports it. */
  developerIp?: string;
  /** Whether sdb's port answers, which needs Developer Mode. */
  sdbReachable: boolean;
};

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

/** The addresses that answered an SSDP search for Samsung TV services. */
export function ssdpSearch(timeoutMs = 3000): Promise<string[]> {
  return new Promise((resolve) => {
    const found = new Set<string>();
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    const finish = () => {
      try {
        socket.close();
      } catch { /* already closed */ }
      resolve([...found]);
    };
    socket.on("error", finish);
    socket.on("message", (message, remote) => {
      const text = message.toString("latin1");
      if (/^HTTP\/1\.1 200/i.test(text) && /samsung|dial-multiscreen/i.test(text) && isIpv4(remote.address)) found.add(remote.address);
    });
    socket.bind(0, () => {
      for (const target of SEARCH_TARGETS) {
        const request = [
          "M-SEARCH * HTTP/1.1",
          `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
          'MAN: "ssdp:discover"',
          "MX: 2",
          `ST: ${target}`,
          "",
          "",
        ].join("\r\n");
        socket.send(request, SSDP_PORT, SSDP_ADDRESS);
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

export async function probeTv(ip: string, fetchImpl: FetchLike = fetch): Promise<TvInfo | undefined> {
  if (!isIpv4(ip)) return undefined;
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
  const addresses = new Set(await ssdpSearch());
  if (options.sweep) {
    const candidates = sweepAddresses(localIpv4Networks());
    const open = await mapLimited(candidates, 64, (ip) => portOpen(ip, INFO_PORT, 700));
    candidates.forEach((ip, index) => { if (open[index]) addresses.add(ip); });
  }
  const tvs = await mapLimited([...addresses], 16, (ip) => probeTv(ip, options.fetchImpl));
  return tvs.filter((tv): tv is TvInfo => Boolean(tv)).sort((a, b) => a.name.localeCompare(b.name) || a.ip.localeCompare(b.ip));
}

/**
 * What stands between this computer and installing on the TV, in the order
 * the user has to fix it.
 */
export function installReadiness(tv: TvInfo, localAddresses: readonly string[]):
  | { ready: true }
  | { ready: false; reason: "developer-mode-off" | "developer-mode-other-computer" | "sdb-unreachable" } {
  if (tv.developerMode === false) return { ready: false, reason: "developer-mode-off" };
  if (tv.developerIp && !localAddresses.includes(tv.developerIp)) return { ready: false, reason: "developer-mode-other-computer" };
  if (!tv.sdbReachable) return { ready: false, reason: "sdb-unreachable" };
  return { ready: true };
}
