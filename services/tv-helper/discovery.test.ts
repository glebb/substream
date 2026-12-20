import { describe, expect, it } from "vitest";
import { installReadiness, isIpv4, isSecondScreenAnswer, mergeSsdpAnswer, localIpv4Networks, parseLgDescription, parseSsdpAnswer, parseTvDescription, probeTv, sweepAddresses, type TvInfo } from "./discovery.ts";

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
      platform: "tizen",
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
  const tv: TvInfo = { platform: "tizen", ip: "192.0.2.40", name: "TV", model: "", os: "Tizen", developerMode: true, developerIp: "192.0.2.20", sdbReachable: true };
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

describe("LG TVs", () => {
  const description = `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device>
    <deviceType>urn:schemas-upnp-org:device:Basic:1</deviceType>
    <friendlyName>[LG] webOS TV &amp; more</friendlyName>
    <manufacturer>LG Electronics</manufacturer>
    <modelName>LG Smart TV</modelName>
    <modelNumber>55UT91006LA</modelNumber>
    <UDN>uuid:00000000-0000-0000-0000-000000000000</UDN>
  </device></root>`;
  const answer = (location: string) => [
    "HTTP/1.1 200 OK",
    "CACHE-CONTROL: max-age=1800",
    `LOCATION: ${location}`,
    "SERVER: WebOS/4.1.0 UPnP/1.0",
    "ST: urn:lge-com:service:webos-second-screen:1",
    "",
    "",
  ].join("\r\n");

  it("reads an LG SSDP answer, keeping only a description on the answering device", () => {
    expect(parseSsdpAnswer(answer("http://192.0.2.50:1734/"), "192.0.2.50")).toEqual({ ip: "192.0.2.50", lg: true, location: "http://192.0.2.50:1734/" });
    expect(parseSsdpAnswer(answer("http://198.51.100.9/desc.xml"), "192.0.2.50")).toEqual({ ip: "192.0.2.50", lg: true });
    expect(parseSsdpAnswer(answer("http://user:pass@192.0.2.50/"), "192.0.2.50")).toEqual({ ip: "192.0.2.50", lg: true });
    expect(parseSsdpAnswer("HTTP/1.1 200 OK\r\nSERVER: MiniUPnPd\r\n\r\n", "192.0.2.1")).toBeUndefined();
  });

  it("prefers the second-screen description over the DIAL one, whichever answers last", () => {
    const dial = answer("http://192.0.2.50:1331/").replace("ST: urn:lge-com:service:webos-second-screen:1", "ST: urn:dial-multiscreen-org:service:dial:1");
    expect(isSecondScreenAnswer(answer("http://192.0.2.50:1206/"))).toBe(true);
    expect(isSecondScreenAnswer(dial)).toBe(false);
    const screen = { ip: "192.0.2.50", lg: true, location: "http://192.0.2.50:1206/" };
    const dialAnswer = { ip: "192.0.2.50", lg: true, location: "http://192.0.2.50:1331/" };
    expect(mergeSsdpAnswer(mergeSsdpAnswer(undefined, screen, true), dialAnswer, false).location).toBe(screen.location);
    expect(mergeSsdpAnswer(mergeSsdpAnswer(undefined, dialAnswer, false), screen, true).location).toBe(screen.location);
    expect(mergeSsdpAnswer(undefined, dialAnswer, false).location).toBe(dialAnswer.location);
    expect(mergeSsdpAnswer(screen, { ip: "192.0.2.50", lg: false }, false)).toEqual(screen);
  });

  it("reads an LG TV's DIAL description, which names the maker just LG", () => {
    const dial = description.replace("LG Electronics", "LG").replace("<modelName>LG Smart TV</modelName>", "<modelName>55UT91006LA.BEUSLJP</modelName>").replace("<modelNumber>55UT91006LA</modelNumber>", "<modelNumber>WEBOS</modelNumber>");
    expect(parseLgDescription("192.0.2.50", dial)).toEqual({ platform: "webos", ip: "192.0.2.50", name: "[LG] webOS TV & more", model: "55UT91006LA.BEUSLJP", os: "webOS" });
    expect(parseLgDescription("192.0.2.50", description.replace("LG Electronics", "LGX Corp"))).toBeUndefined();
  });

  it("keeps the display facts of an LG description and ignores other makers", () => {
    expect(parseLgDescription("192.0.2.50", description)).toEqual({ platform: "webos", ip: "192.0.2.50", name: "[LG] webOS TV & more", model: "55UT91006LA", os: "webOS" });
    expect(parseLgDescription("192.0.2.50", description.replace("LG Electronics", "Other"))).toBeUndefined();
  });

  it("probes a typed LG address through unicast SSDP and the Developer Mode ports", async () => {
    const open = new Set([3000, 9922]);
    const tv = await probeTv("192.0.2.50", async (url) => {
      if (url.includes(":8001/")) throw new Error("no Samsung");
      if (url === "http://192.0.2.50:1734/") return new Response(description);
      return new Response("", { status: 404 });
    }, {
      ssdp: async (ip) => [{ ip, lg: true, location: "http://192.0.2.50:1734/" }],
      portOpen: async (_ip, port) => open.has(port),
    });
    expect(tv).toEqual({ platform: "webos", ip: "192.0.2.50", name: "[LG] webOS TV & more", model: "55UT91006LA", os: "webOS", developerMode: true, sdbReachable: false, sshReachable: true, keyServer: false });
  });

  it("does not follow a description that redirects elsewhere", async () => {
    const requests: Array<{ url: string; redirect?: string }> = [];
    const tv = await probeTv("192.0.2.50", async (url, init) => {
      requests.push({ url, ...(init?.redirect ? { redirect: init.redirect } : {}) });
      if (url.includes(":8001/")) throw new Error("no Samsung");
      return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:8080/admin" } });
    }, { location: "http://192.0.2.50:1734/", portOpen: async () => false });
    expect(tv).toBeUndefined();
    expect(requests).toEqual([{ url: "http://192.0.2.50:1734/", redirect: "manual" }]);
  });

  it("recognises an LG TV in Developer Mode without a description, and nothing else", async () => {
    const noFetch = async () => { throw new Error("offline"); };
    const lg = await probeTv("192.0.2.50", noFetch, { ssdp: async () => [], portOpen: async (_ip, port) => port === 3000 || port === 9922 });
    expect(lg).toMatchObject({ platform: "webos", name: "LG TV", sshReachable: true });
    expect(await probeTv("192.0.2.51", noFetch, { ssdp: async () => [], portOpen: async (_ip, port) => port === 9922 })).toBeUndefined();
  });

  it("needs Developer Mode, and the key server until the helper holds a key", () => {
    const lgTv: TvInfo = { platform: "webos", ip: "192.0.2.50", name: "LG", model: "", os: "webOS", sdbReachable: false, sshReachable: true, keyServer: false };
    expect(installReadiness({ ...lgTv, sshReachable: false }, [], { hasKey: true })).toEqual({ ready: false, reason: "lg-developer-mode-off" });
    expect(installReadiness(lgTv, [])).toEqual({ ready: false, reason: "lg-key-server-off" });
    expect(installReadiness(lgTv, [], { hasKey: true })).toEqual({ ready: true });
    expect(installReadiness({ ...lgTv, keyServer: true }, [])).toEqual({ ready: true });
  });
});
