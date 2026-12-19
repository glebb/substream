import { describe, expect, it } from "vitest";
import { installFailure, installFailureAdvice, parseLaunchArguments, sdbCandidates } from "./launch-tizen-wgt.mjs";

describe("Tizen launcher arguments", () => {
  it("installs over the existing app unless --reinstall is given", () => {
    expect(parseLaunchArguments(["192.0.2.10"])).toEqual({ targetIp: "192.0.2.10", reinstall: false, personal: false });
    expect(parseLaunchArguments(["192.0.2.10", "--reinstall"])).toEqual({ targetIp: "192.0.2.10", reinstall: true, personal: false });
    expect(parseLaunchArguments(["--reinstall", "192.0.2.10"])).toEqual({ targetIp: "192.0.2.10", reinstall: true, personal: false });
  });

  it("selects the personal package with --personal", () => {
    expect(parseLaunchArguments(["192.0.2.10", "--personal"])).toEqual({ targetIp: "192.0.2.10", reinstall: false, personal: true });
  });

  it("rejects a missing or invalid address and unknown options", () => {
    expect(() => parseLaunchArguments([])).toThrow(/Usage/);
    expect(() => parseLaunchArguments(["tv.example"])).toThrow(/Usage/);
    expect(() => parseLaunchArguments(["192.0.2.10", "--force"])).toThrow(/Unknown option --force/);
    expect(() => parseLaunchArguments(["192.0.2.10", "192.0.2.11"])).toThrow(/Usage/);
  });
});

describe("sdb discovery", () => {
  it("uses an explicit SDB only", () => {
    expect(sdbCandidates({ environment: { SDB: "/opt/sdb" }, home: "/home/tester", platform: "linux" })).toEqual(["/opt/sdb"]);
  });

  it("tries Tizen Studio before the VS Code extension copy", () => {
    expect(sdbCandidates({ environment: {}, home: "/home/tester", platform: "darwin" })).toEqual([
      "/home/tester/tizen-studio/tools/sdb",
      "/home/tester/tizentv-tools/sdb/sdb",
    ]);
    expect(sdbCandidates({ environment: { TIZEN_STUDIO: "/opt/ts" }, home: "/home/tester", platform: "linux" })[0]).toBe("/opt/ts/tools/sdb");
  });
});

describe("install result", () => {
  it("accepts a zero exit without failure text", () => {
    expect(installFailure({ status: 0, output: "spend time for pkgcmd is [1520]ms\n" })).toBeUndefined();
  });

  it("treats failure text as a failure even when the command exits 0", () => {
    expect(installFailure({ status: 0, output: "cmd_ret:0\ninstall failed[118, -11]\n" })).toEqual({ code: 118 });
    expect(installFailure({ status: 0, output: "Failed to install the package\n" })).toEqual({ code: undefined });
  });

  it("treats a non-zero exit as a failure", () => {
    expect(installFailure({ status: 1, output: "" })).toEqual({ code: undefined });
    expect(installFailure({ status: null, output: "" })).toEqual({ code: undefined });
  });

  it("explains error 118 and warns that --reinstall deletes saved data", () => {
    const advice = installFailureAdvice({ code: 118 });
    expect(advice).toMatch(/118 is generic/);
    expect(advice).toMatch(/--reinstall deletes the app's saved data/);
    expect(installFailureAdvice({ code: undefined })).not.toMatch(/118/);
  });
});
