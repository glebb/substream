/**
 * LG webOS side of the settings handoff transport: this TV's address, from
 * webOS's connection manager, and JSON requests to the viewer's TV helper.
 * The handoff itself (codes, sealing, saving) is shared with Samsung in
 * src/application/settings-handoff-receiver.ts.
 */
import type { SettingsHandoffPort } from "../../contracts/runtime.ts";
import { xhrJsonRequest } from "../xhr-json-request.ts";

type ConnectionStatus = { wired?: { state?: unknown; ipAddress?: unknown }; wifi?: { state?: unknown; ipAddress?: unknown } };
/** webOS's bridge to platform services, available to packaged web apps without webOSTV.js. */
type PalmServiceBridge = { onservicecallback?: (message: string) => void; call(uri: string, parameters: string): void; cancel?: () => void };
type BridgeConstructor = new () => PalmServiceBridge;

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

function usableAddress(value: unknown): string | undefined {
  return typeof value === "string" && IPV4.test(value) && value !== "0.0.0.0" && !value.startsWith("127.") ? value : undefined;
}

/** The connected network's address from a connection manager status: wired first, then Wi-Fi. */
export function addressFromConnectionStatus(status: unknown): string | undefined {
  const value = status && typeof status === "object" ? status as ConnectionStatus : undefined;
  for (const network of [value?.wired, value?.wifi]) {
    if (network && network.state === "connected") {
      const address = usableAddress(network.ipAddress);
      if (address) return address;
    }
  }
  return undefined;
}

/**
 * This TV's IPv4 address, asked of LG's connection manager
 * (`luna://com.palm.connectionmanager/getStatus`). Undefined when the
 * service does not answer: the viewer then types the computer's address.
 */
export function webosLocalIpv4(globals: Record<string, unknown> = globalThis as unknown as Record<string, unknown>, timeoutMs = 3000): Promise<string | undefined> {
  const Bridge = globals.PalmServiceBridge as BridgeConstructor | undefined;
  if (typeof Bridge !== "function") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let bridge: PalmServiceBridge | undefined;
    const timer = setTimeout(() => done(undefined), timeoutMs);
    function done(address: string | undefined) {
      clearTimeout(timer);
      try { bridge?.cancel?.(); } catch { /* already finished */ }
      resolve(address);
    }
    try {
      bridge = new Bridge();
      bridge.onservicecallback = (message) => {
        let status: unknown;
        try { status = JSON.parse(message); } catch { status = undefined; }
        done(addressFromConnectionStatus(status));
      };
      bridge.call("luna://com.palm.connectionmanager/getStatus", "{}");
    } catch {
      done(undefined);
    }
  });
}

export function webosSettingsHandoff(): SettingsHandoffPort {
  return { localIpv4: () => webosLocalIpv4(), request: (url, init) => xhrJsonRequest(url, init) };
}
