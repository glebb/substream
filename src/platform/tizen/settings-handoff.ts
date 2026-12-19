import type { SettingsHandoffPort } from "../../contracts/runtime.ts";

type SystemInfoNetwork = { ipAddress?: string; networkType?: string };
type TizenSystemInfo = {
  getPropertyValue(property: string, onSuccess: (value: SystemInfoNetwork) => void, onError?: (error: unknown) => void): void;
};
type SamsungNetworkApi = { getIp?: () => string };

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

function usableAddress(value: unknown): string | undefined {
  return typeof value === "string" && IPV4.test(value) && value !== "0.0.0.0" && !value.startsWith("127.") ? value : undefined;
}

function systemInfoAddress(systemInfo: TizenSystemInfo, property: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 3000);
    const done = (value: string | undefined) => { clearTimeout(timer); resolve(value); };
    try {
      systemInfo.getPropertyValue(property, (value) => done(usableAddress(value?.ipAddress)), () => done(undefined));
    } catch {
      done(undefined);
    }
  });
}

/**
 * This TV's IPv4 address: Samsung's network API when the page has it, then
 * Tizen's system information for wired and Wi-Fi networks.
 */
export async function tizenLocalIpv4(globals: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): Promise<string | undefined> {
  const network = (globals.webapis as { network?: SamsungNetworkApi } | undefined)?.network;
  try {
    const address = usableAddress(network?.getIp?.());
    if (address) return address;
  } catch { /* not available to this app */ }
  const systemInfo = (globals.tizen as { systeminfo?: TizenSystemInfo } | undefined)?.systeminfo;
  if (!systemInfo || typeof systemInfo.getPropertyValue !== "function") return undefined;
  for (const property of ["ETHERNET_NETWORK", "WIFI_NETWORK", "NETWORK"]) {
    const address = await systemInfoAddress(systemInfo, property);
    if (address) return address;
  }
  return undefined;
}

/**
 * A JSON request with a hard timeout. XMLHttpRequest is used because the
 * Tizen 3 browser has no AbortController, and a fetch to an address with no
 * device behind it would otherwise wait for the system's connection timeout.
 */
export function xhrJsonRequest(
  url: string,
  init: { method: "GET" | "POST"; body?: string; timeoutMs: number },
  createRequest: () => XMLHttpRequest = () => new XMLHttpRequest(),
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const request = createRequest();
    request.open(init.method, url, true);
    request.timeout = init.timeoutMs;
    request.withCredentials = false;
    if (init.body !== undefined) request.setRequestHeader("Content-Type", "application/json");
    request.onload = () => {
      let body: unknown;
      try {
        body = request.responseText ? JSON.parse(request.responseText) : undefined;
      } catch {
        body = undefined;
      }
      resolve({ status: request.status, body });
    };
    request.onerror = () => reject(new Error("network"));
    request.ontimeout = () => reject(new Error("timeout"));
    request.send(init.body ?? null);
  });
}

export function tizenSettingsHandoff(): SettingsHandoffPort {
  return { localIpv4: () => tizenLocalIpv4(), request: (url, init) => xhrJsonRequest(url, init) };
}
