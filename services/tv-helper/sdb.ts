/**
 * Gets Samsung's sdb tool without Tizen Studio.
 *
 * An sdb already on this computer is used first (SDB, Tizen Studio, the VS
 * Code extension's copy). Otherwise the helper downloads Samsung's own sdb
 * package for this platform from Tizen's download server, checks it against
 * the SHA-256 pinned here, and keeps the one executable in its cache.
 *
 * The package is fetched from Samsung rather than shipped inside the helper:
 * its files carry no licence text, so the helper does not redistribute them.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { unzipSync } from "fflate";
import { sdbCandidates } from "../../scripts/launch-tizen-wgt.mjs";
import { defaultCacheDirectory, type FetchLike } from "./release.ts";

export const SDB_VERSION = "4.2.36";
const SDB_DOWNLOAD_PREFIX = "https://download.tizen.org/sdk/tizenstudio/official/binary/";

export type SdbPackage = { file: string; sha256: string; size: number; member: string; executable: string };

/**
 * Samsung's sdb packages, as listed in Tizen Studio's official package index
 * (pkg_list_macos-64, pkg_list_ubuntu-64, pkg_list_windows-64) on 2026-12-19.
 */
export const SDB_PACKAGES: Record<"macos" | "linux" | "windows", SdbPackage> = {
  macos: {
    file: `sdb_${SDB_VERSION}_macos-64.zip`,
    sha256: "0bd307ac8382c857be5c2106dd5b8587b10c1c91ac1e504de8432c8276bc28c5",
    size: 694_235,
    member: "data/tools/sdb",
    executable: "sdb",
  },
  linux: {
    file: `sdb_${SDB_VERSION}_ubuntu-64.zip`,
    sha256: "addf825e1a886a9f220cb3d287e74438cae0ffafe5821b9baca9d4f6c7de5124",
    size: 2_787_646,
    member: "data/tools/sdb",
    executable: "sdb",
  },
  windows: {
    file: `sdb_${SDB_VERSION}_windows-64.zip`,
    sha256: "829c504db12ce3e9a598a457762a030d606836cec916c45438623618fc94333c",
    size: 1_899_533,
    member: "data/tools/sdb.exe",
    executable: "sdb.exe",
  },
};

/**
 * The sdb package for a platform. Samsung builds sdb for Intel processors
 * only: Apple Silicon Macs run it through Rosetta and Windows on ARM through
 * its own emulation, but there is none for Linux on ARM.
 */
export function sdbPackageFor(platform: NodeJS.Platform = process.platform, arch: string = process.arch): SdbPackage | undefined {
  if (platform === "darwin") return SDB_PACKAGES.macos;
  if (platform === "win32") return SDB_PACKAGES.windows;
  if (platform === "linux" && arch === "x64") return SDB_PACKAGES.linux;
  return undefined;
}

export type SdbErrorCode = "sdb-missing" | "sdb-download-failed" | "sdb-checksum-mismatch";

export class SdbError extends Error {
  readonly code: SdbErrorCode;
  constructor(code: SdbErrorCode) {
    super(code);
    this.code = code;
  }
}

export type SdbOptions = {
  cacheDirectory?: string;
  fetchImpl?: FetchLike;
  platform?: NodeJS.Platform;
  arch?: string;
  /** sdb locations to try before the helper's own copy. */
  candidates?: readonly string[];
};

function cachedSdbPath(sdbPackage: SdbPackage, cacheDirectory = defaultCacheDirectory()): string {
  return path.join(cacheDirectory, "sdb", SDB_VERSION, sdbPackage.executable);
}

/** An sdb that is already on this computer, the helper's downloaded copy included. */
export function findSdb(options: SdbOptions = {}): string | undefined {
  const existing = (options.candidates ?? sdbCandidates()).find((candidate) => existsSync(candidate));
  if (existing) return existing;
  const sdbPackage = sdbPackageFor(options.platform, options.arch);
  const cached = sdbPackage ? cachedSdbPath(sdbPackage, options.cacheDirectory) : undefined;
  return cached && existsSync(cached) ? cached : undefined;
}

/** Whether the helper can fetch sdb for this computer when none is installed. */
export function sdbDownloadable(options: Pick<SdbOptions, "platform" | "arch"> = {}): boolean {
  return Boolean(sdbPackageFor(options.platform, options.arch));
}

/**
 * The path of a usable sdb, downloading Samsung's package when this computer
 * has none. Nothing is kept unless the download matches the pinned checksum.
 */
export async function ensureSdb(options: SdbOptions = {}): Promise<string> {
  const found = findSdb(options);
  if (found) return found;
  const sdbPackage = sdbPackageFor(options.platform, options.arch);
  if (!sdbPackage) throw new SdbError("sdb-missing");

  let bytes: Uint8Array;
  try {
    const response = await (options.fetchImpl ?? fetch)(`${SDB_DOWNLOAD_PREFIX}${sdbPackage.file}`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error("status");
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    throw new SdbError("sdb-download-failed");
  }
  if (bytes.length !== sdbPackage.size || createHash("sha256").update(bytes).digest("hex") !== sdbPackage.sha256) {
    throw new SdbError("sdb-checksum-mismatch");
  }
  // Only the one executable is unpacked; the package's install scripts are never used.
  const executable = unzipSync(bytes, { filter: (file) => file.name === sdbPackage.member })[sdbPackage.member];
  if (!executable) throw new SdbError("sdb-checksum-mismatch");

  const destination = cachedSdbPath(sdbPackage, options.cacheDirectory);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(`${destination}.partial`, executable, { mode: 0o755 });
  chmodSync(`${destination}.partial`, 0o755);
  renameSync(`${destination}.partial`, destination);
  return destination;
}
