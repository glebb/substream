import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readDeviceIp, validateDeviceIp } from "./deploy-tizen.mjs";

describe("Tizen deploy configuration", () => {
  it("reads the matching device IP and ignores comments", () => {
    const directory = mkdtempSync(join(tmpdir(), "substream-tizen-devices-"));
    const configurationPath = join(directory, ".tizen-devices.local");
    writeFileSync(configurationPath, "# TVs\nTIZEN3_TV_IP=192.0.2.39\nTIZEN6_TV_IP=192.0.2.108\n");

    expect(readDeviceIp({ device: "tizen3", environment: {}, configurationPath })).toBe("192.0.2.39");
    expect(readDeviceIp({ device: "tizen6", environment: {}, configurationPath })).toBe("192.0.2.108");
  });

  it("lets an environment value override the local file", () => {
    expect(readDeviceIp({
      device: "tizen6",
      environment: { TIZEN6_TV_IP: "10.0.0.8" },
      configurationPath: "/missing",
    })).toBe("10.0.0.8");
  });

  it("accepts valid IPv4 addresses and rejects unsafe values", () => {
    expect(validateDeviceIp("192.0.2.108")).toBe(true);
    expect(validateDeviceIp("192.168.1.999")).toBe(false);
    expect(validateDeviceIp("192.0.2.108; echo nope")).toBe(false);
  });
});
