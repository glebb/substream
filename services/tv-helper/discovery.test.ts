import { describe, expect, it } from "vitest";
import { installReadiness, isIpv4, localIpv4Networks, parseTvDescription, sweepAddresses, type TvInfo } from "./discovery.ts";

describe("TV descriptions", () => {
  const description = {
    name: "[TV] Living room",
    device: {
      name: "[TV] Living room",
      modelName: "UE55TU7000",
      OS: "Tizen",
      type: "Samsung SmartTV",
      developerMode: "1",
      developerIP: "192.0.2.20",
      wifiMac: "00:00:5e:00:53:01",
      duid: "uuid:synthetic",
    },
  };

  it("keeps the display facts and Developer Mode state, nothing else", () => {
    expect(parseTvDescription("192.0.2.40", description)).toEqual({
      ip: "192.0.2.40",
      name: "[TV] Living room",
      model: "UE55TU7000",
      os: "Tizen",
      developerMode: true,
      developerIp: "192.0.2.20",
    });
  });

  it("reads Developer Mode off and an unset Host PC address", () => {
    const off = parseTvDescription("192.0.2.40", { device: { ...description.device, developerMode: "0", developerIP: "0.0.0.0" } });
    expect(off).toMatchObject({ developerMode: false });
    expect(off).not.toHaveProperty("developerIp");
  });

  it("ignores devices that are not Samsung Tizen TVs", () => {
    expect(parseTvDescription("192.0.2.41", { device: { name: "Speaker", OS: "Linux", type: "Speaker" } })).toBeUndefined();
    expect(parseTvDescription("192.0.2.41", { name: "no device" })).toBeUndefined();
    expect(parseTvDescription("192.0.2.41", "not json")).toBeUndefined();
  });
});

describe("network addresses", () => {
  it("lists this computer's LAN IPv4 networks", () => {
    const networks = localIpv4Networks({
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
      en0: [
        { address: "192.0.2.20", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:5e:00:53:02", internal: false, cidr: "192.0.2.20/24" },
        { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:5e:00:53:02", internal: false, cidr: "fe80::1/64", scopeid: 4 },
      ],
    });
    expect(networks).toEqual([{ address: "192.0.2.20", prefix: 24 }]);
  });

  it("sweeps only the /24 around each address, skipping this computer and odd prefixes", () => {
    const addresses = sweepAddresses([{ address: "192.0.2.20", prefix: 24 }, { address: "198.51.100.7", prefix: 8 }]);
    expect(addresses).toHaveLength(253);
    expect(addresses).toContain("192.0.2.1");
    expect(addresses).toContain("192.0.2.254");
    expect(addresses).not.toContain("192.0.2.20");
    expect(addresses.some((address) => address.startsWith("198.51."))).toBe(false);
  });

  it("validates IPv4 addresses", () => {
    expect(isIpv4("192.0.2.40")).toBe(true);
    expect(isIpv4("192.0.2.400")).toBe(false);
    expect(isIpv4("tv.example")).toBe(false);
  });
});

describe("install readiness", () => {
  const tv: TvInfo = { ip: "192.0.2.40", name: "TV", model: "", os: "Tizen", developerMode: true, developerIp: "192.0.2.20", sdbReachable: true };
  it("is ready when Developer Mode trusts this computer and sdb answers", () => {
    expect(installReadiness(tv, ["192.0.2.20"])).toEqual({ ready: true });
  });
  it("names the first thing to fix", () => {
    expect(installReadiness({ ...tv, developerMode: false }, ["192.0.2.20"])).toEqual({ ready: false, reason: "developer-mode-off" });
    expect(installReadiness(tv, ["192.0.2.21"])).toEqual({ ready: false, reason: "developer-mode-other-computer" });
    expect(installReadiness({ ...tv, sdbReachable: false }, ["192.0.2.20"])).toEqual({ ready: false, reason: "sdb-unreachable" });
  });
  it("relies on the sdb port when the TV does not report Developer Mode", () => {
    const { developerMode: _mode, developerIp: _ip, ...unreported } = tv;
    expect(installReadiness(unreported, [])).toEqual({ ready: true });
  });
});
