import { describe, expect, it } from "vitest";
import { addressFromConnectionStatus, webosLocalIpv4 } from "./settings-handoff.ts";

describe("LG settings handoff transport", () => {
  it("takes the connected network's address, wired first", () => {
    expect(addressFromConnectionStatus({ wired: { state: "connected", ipAddress: "192.0.2.50" }, wifi: { state: "connected", ipAddress: "192.0.2.51" } })).toBe("192.0.2.50");
    expect(addressFromConnectionStatus({ wired: { state: "disconnected" }, wifi: { state: "connected", ipAddress: "192.0.2.51" } })).toBe("192.0.2.51");
    expect(addressFromConnectionStatus({ wifi: { state: "connected", ipAddress: "0.0.0.0" } })).toBeUndefined();
    expect(addressFromConnectionStatus("nonsense")).toBeUndefined();
  });

  it("asks webOS's connection manager through PalmServiceBridge", async () => {
    const calls: string[] = [];
    class Bridge {
      onservicecallback?: (message: string) => void;
      call(uri: string, parameters: string) {
        calls.push(`${uri} ${parameters}`);
        setTimeout(() => this.onservicecallback?.(JSON.stringify({ returnValue: true, wifi: { state: "connected", ipAddress: "192.0.2.51" } })), 0);
      }
    }
    expect(await webosLocalIpv4({ PalmServiceBridge: Bridge })).toBe("192.0.2.51");
    expect(calls).toEqual(["luna://com.palm.connectionmanager/getStatus {}"]);
  });

  it("gives up quietly without the bridge or an answer", async () => {
    expect(await webosLocalIpv4({})).toBeUndefined();
    class Silent { call() { /* never answers */ } }
    expect(await webosLocalIpv4({ PalmServiceBridge: Silent }, 10)).toBeUndefined();
  });
});
