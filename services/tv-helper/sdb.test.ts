import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureSdb, findSdb, SDB_PACKAGES, sdbDownloadable, sdbPackageFor, SdbError, SDB_VERSION } from "./sdb.ts";

const directories: string[] = [];
function cache() {
  const directory = mkdtempSync(path.join(tmpdir(), "substream-sdb-test-"));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A synthetic package shaped like Samsung's: the executable plus scripts that must never be unpacked. */
function syntheticPackage() {
  const executable = new TextEncoder().encode("#!/bin/sh\necho synthetic sdb\n");
  const zip = zipSync({ "install.sh": new TextEncoder().encode("exit 1\n"), "data/tools/sdb": executable });
  return { zip, executable, sha256: createHash("sha256").update(zip).digest("hex") };
}

describe("sdb packages", () => {
  it("pins Samsung's package for each platform it is built for, from Tizen's server", () => {
    expect(sdbPackageFor("darwin", "arm64")).toBe(SDB_PACKAGES.macos);
    expect(sdbPackageFor("darwin", "x64")).toBe(SDB_PACKAGES.macos);
    expect(sdbPackageFor("win32", "x64")).toBe(SDB_PACKAGES.windows);
    expect(sdbPackageFor("linux", "x64")).toBe(SDB_PACKAGES.linux);
    expect(sdbPackageFor("linux", "arm64")).toBeUndefined();
    expect(sdbDownloadable({ platform: "freebsd", arch: "x64" })).toBe(false);
    for (const sdbPackage of Object.values(SDB_PACKAGES)) {
      expect(sdbPackage.file).toMatch(new RegExp(`^sdb_${SDB_VERSION.replace(/\./g, "\\.")}_[a-z]+-64\\.zip$`));
      expect(sdbPackage.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("getting sdb", () => {
  it("prefers an sdb already on the computer and downloads nothing", async () => {
    const directory = cache();
    const installed = path.join(directory, "installed-sdb");
    writeFileSync(installed, "");
    const fetchImpl = vi.fn();
    await expect(ensureSdb({ candidates: [installed], cacheDirectory: directory, fetchImpl, platform: "linux", arch: "x64" })).resolves.toBe(installed);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("downloads only from Tizen's server, keeps only the executable, and reuses it", async () => {
    const directory = cache();
    const synthetic = syntheticPackage();
    const original = { ...SDB_PACKAGES.linux };
    Object.assign(SDB_PACKAGES.linux, { sha256: synthetic.sha256, size: synthetic.zip.length });
    try {
      const fetchImpl = vi.fn(async () => new Response(synthetic.zip));
      const options = { candidates: [], cacheDirectory: directory, fetchImpl, platform: "linux" as const, arch: "x64" };
      expect(findSdb(options)).toBeUndefined();
      const file = await ensureSdb(options);
      expect(fetchImpl.mock.calls.map((call) => (call as unknown as [string])[0])).toEqual([`https://download.tizen.org/sdk/tizenstudio/official/binary/${original.file}`]);
      expect(readFileSync(file)).toEqual(Buffer.from(synthetic.executable));
      // Windows has no executable bit.
      if (process.platform !== "win32") expect(statSync(file).mode & 0o111).not.toBe(0);
      expect(existsSync(path.join(path.dirname(file), "install.sh"))).toBe(false);
      expect(findSdb(options)).toBe(file);
      await expect(ensureSdb(options)).resolves.toBe(file);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      Object.assign(SDB_PACKAGES.linux, original);
    }
  });

  it("keeps nothing when the download does not match the pinned checksum, fails, or no package exists", async () => {
    const directory = cache();
    const options = { candidates: [], cacheDirectory: directory, platform: "linux" as const, arch: "x64" };
    const tampered = syntheticPackage().zip;
    await expect(ensureSdb({ ...options, fetchImpl: async () => new Response(tampered) })).rejects.toMatchObject({ code: "sdb-checksum-mismatch" });
    await expect(ensureSdb({ ...options, fetchImpl: async () => new Response("", { status: 404 }) })).rejects.toMatchObject({ code: "sdb-download-failed" });
    await expect(ensureSdb({ ...options, fetchImpl: async () => { throw new Error("offline"); } })).rejects.toBeInstanceOf(SdbError);
    await expect(ensureSdb({ ...options, arch: "arm64", fetchImpl: vi.fn() })).rejects.toMatchObject({ code: "sdb-missing" });
    expect(findSdb(options)).toBeUndefined();
    expect(existsSync(path.join(directory, "sdb"))).toBe(false);
  });
});
