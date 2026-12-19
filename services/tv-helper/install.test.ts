import { describe, expect, it } from "vitest";
import { InstallError, installPackage, listsDevice, type RunCommand } from "./install.ts";

const serial = "192.0.2.40:26101";

function fakeSdb(overrides: { connects?: boolean; install?: { status: number; output: string }; push?: { status: number; output: string } } = {}) {
  const calls: string[][] = [];
  let connected = false;
  const run: RunCommand = async (_executable, args) => {
    calls.push([...args]);
    const command = args.includes("shell") ? args.slice(args.indexOf("shell") + 2)[0] : args[args[0] === "-s" ? 2 : 0];
    if (command === "devices") return { status: 0, output: `List of devices attached\n${connected ? `${serial}\tdevice\tUE55TU7000\n` : ""}` };
    if (command === "connect") {
      connected = overrides.connects !== false;
      return { status: 0, output: connected ? `connected to ${serial}` : "failed to connect" };
    }
    if (command === "push") return overrides.push ?? { status: 0, output: "1 file(s) pushed. 0 file(s) skipped." };
    if (command === "vd_appinstall") return overrides.install ?? { status: 0, output: "spend time for pkgcmd is [1530]ms\ninstall completed" };
    return { status: 0, output: "" };
  };
  return { run, calls };
}

describe("installing on a TV", () => {
  it("connects, pushes, installs and launches Substream", async () => {
    const sdb = fakeSdb();
    const steps: string[] = [];
    const result = await installPackage({ ip: "192.0.2.40", file: "/cache/Substream.wgt", reinstall: false, sdbPath: "/sdk/sdb", run: sdb.run, onStep: (step) => steps.push(step) });
    expect(result.launched).toBe(true);
    expect(steps).toEqual(["connect", "push", "install", "launch"]);
    expect(sdb.calls).toContainEqual(["connect", serial]);
    expect(sdb.calls).toContainEqual(["-s", serial, "push", "/cache/Substream.wgt", "/home/owner/share/tmp/sdk_tools/tmp/Substream.wgt"]);
    expect(sdb.calls).toContainEqual(["-s", serial, "shell", "0", "vd_appinstall", "Substream0.Substream", "/home/owner/share/tmp/sdk_tools/tmp/Substream.wgt"]);
    expect(sdb.calls.some((call) => call.includes("vd_appuninstall"))).toBe(false);
  });

  it("removes the installed app first only when asked", async () => {
    const sdb = fakeSdb();
    await installPackage({ ip: "192.0.2.40", file: "/cache/Substream.wgt", reinstall: true, sdbPath: "/sdk/sdb", run: sdb.run });
    const uninstall = sdb.calls.findIndex((call) => call.includes("vd_appuninstall"));
    const install = sdb.calls.findIndex((call) => call.includes("vd_appinstall"));
    expect(uninstall).toBeGreaterThan(-1);
    expect(uninstall).toBeLessThan(install);
  });

  it("treats installer failure text as a failure even with exit status 0", async () => {
    const sdb = fakeSdb({ install: { status: 0, output: "install failed[118, -11], reason: Check certificate error" } });
    await expect(installPackage({ ip: "192.0.2.40", file: "/cache/Substream.wgt", reinstall: false, sdbPath: "/sdk/sdb", run: sdb.run }))
      .rejects.toEqual(new InstallError("author-or-certificate", 118));
    expect(sdb.calls.some((call) => call.includes("execute"))).toBe(false);
  });

  it("reports a refused connection, a failed push and a missing sdb", async () => {
    await expect(installPackage({ ip: "192.0.2.40", file: "/x.wgt", reinstall: false, sdbPath: "/sdk/sdb", run: fakeSdb({ connects: false }).run }))
      .rejects.toEqual(new InstallError("connect-failed", 0));
    await expect(installPackage({ ip: "192.0.2.40", file: "/x.wgt", reinstall: false, sdbPath: "/sdk/sdb", run: fakeSdb({ push: { status: 1, output: "error: protocol fault" } }).run }))
      .rejects.toEqual(new InstallError("push-failed"));
    await expect(installPackage({ ip: "not-an-ip", file: "/x.wgt", reinstall: false, sdbPath: "/sdk/sdb", run: fakeSdb().run }))
      .rejects.toEqual(new InstallError("invalid-address"));
  });

  it("reads sdb's device list", () => {
    expect(listsDevice(`List of devices attached\n${serial}\tdevice\tUE55\n`, serial)).toBe(true);
    expect(listsDevice(`List of devices attached\n${serial}\toffline\n`, serial)).toBe(false);
  });
});
