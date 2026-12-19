import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildableTargets, bundleHelper, HELPER_TARGETS, hostTarget, nodeChecksum } from "./build-tv-helper.mjs";

const directory = mkdtempSync(path.join(tmpdir(), "substream-helper-bundle-test-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("standalone TV helper build", () => {
  it("builds for the platforms Samsung's sdb exists for, each with its own download name", () => {
    expect(HELPER_TARGETS.map((target) => target.name)).toEqual(["macos-arm64", "macos-x64", "linux-x64", "windows-x64"]);
    expect(new Set(HELPER_TARGETS.map((target) => target.asset)).size).toBe(HELPER_TARGETS.length);
    for (const target of HELPER_TARGETS) expect(target.asset).toMatch(/^substream-tv-helper-[a-z0-9-]+\.(zip|tar\.gz|exe)$/);
  });

  it("builds every target on macOS and only its own on Windows and Linux", () => {
    expect(buildableTargets("darwin", "arm64")).toEqual(HELPER_TARGETS.map((target) => target.name));
    expect(buildableTargets("win32", "x64")).toEqual(["windows-x64"]);
    expect(buildableTargets("linux", "x64")).toEqual(["linux-x64"]);
    expect(buildableTargets("linux", "arm64")).toEqual([]);
    expect(hostTarget("win32", "x64")?.asset).toBe("substream-tv-helper-windows-x64.exe");
  });

  it("reads a file's digest from Node.js's SHASUMS256.txt by exact name", () => {
    const sums = `${"a".repeat(64)}  node-v1.2.3-darwin-arm64.tar.gz\n${"b".repeat(64)}  win-x64/node.exe\n`;
    expect(nodeChecksum(sums, "win-x64/node.exe")).toBe("b".repeat(64));
    expect(nodeChecksum(sums, "node.exe")).toBeUndefined();
  });

  it("bundles the helper into one script that starts only the helper", async () => {
    const bundle = path.join(directory, "bundle.cjs");
    await bundleHelper(bundle);
    const text = readFileSync(bundle, "utf8");
    // Its own build tools and the packaging commands' entry points stay out or stay asleep.
    expect(text).not.toContain("esbuild");
    expect(() => execFileSync(process.execPath, [bundle, "--port", "not-a-port"], { encoding: "utf8", stdio: "pipe", timeout: 20_000 })).toThrow(/--port needs a number/);
    const child = spawn(process.execPath, [bundle, "--no-open"], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      const output = await new Promise((resolve, reject) => {
        let seen = "";
        const timer = setTimeout(() => reject(new Error(`no start line: ${seen}`)), 15_000);
        const read = (chunk) => {
          seen += chunk;
          if (seen.includes("Press Ctrl+C")) { clearTimeout(timer); resolve(seen); }
        };
        child.stdout.on("data", read);
        child.stderr.on("data", read);
      });
      expect(output).toMatch(/^Substream TV helper is running at http:\/\/127\.0\.0\.1:\d+\/\n/);
    } finally {
      child.kill("SIGKILL");
    }
  }, 60_000);
});
