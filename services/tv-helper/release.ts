/**
 * Finds the newest signed Substream release on GitHub, downloads it and
 * verifies it before anything reaches a TV:
 *
 * 1. SHA256SUMS.sig is the maintainer's Ed25519 signature over the tag and
 *    SHA256SUMS, checked against the pinned key (who published it).
 * 2. Substream.wgt matches its line in SHA256SUMS (that it is intact).
 * 3. The package declares Substream's app ID and the tag's version, and its
 *    author certificate is the pinned community author (that the TV will
 *    accept it as an update).
 *
 * Only a package that passes all three is written to the cache.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { verifyReleaseSignature } from "../../scripts/release-signing.mjs";
import { AUTHOR_CERTIFICATE_SHA256, RELEASE_PUBLIC_KEYS, RELEASE_REPOSITORY, SUBSTREAM_APP_ID } from "./pins.ts";

export const PACKAGE_ASSET = "Substream.wgt";
export const SUMS_ASSET = "SHA256SUMS";
export const SIGNATURE_ASSET = "SHA256SUMS.sig";

const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_BYTES = 16 * 1024;
const TAG_PATTERN = /^v(\d+\.\d+\.\d+)$/;

export type ReleaseChannel = "stable" | "prerelease";
export type ReleaseAsset = { name: string; size: number; url: string };
export type ReleaseCandidate = {
  tag: string;
  version: string;
  name: string;
  publishedAt: string;
  prerelease: boolean;
  pageUrl: string;
  assets: { wgt: ReleaseAsset; sums: ReleaseAsset; signature: ReleaseAsset };
};
export type ReleaseChoice =
  | { status: "found"; release: ReleaseCandidate; skippedUnsigned: number }
  | { status: "none"; skippedUnsigned: number };

export type VerificationFailure =
  | "signature-invalid-tag" | "signature-malformed-signature" | "signature-tag-mismatch" | "signature-unknown-key" | "signature-bad-signature"
  | "sums-missing-entry" | "checksum-mismatch" | "not-a-package" | "author-missing" | "author-mismatch"
  | "app-id-mismatch" | "version-mismatch";
export type VerificationResult = { ok: true; version: string; appId: string } | { ok: false; reason: VerificationFailure };

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; redirect?: "follow"; signal?: AbortSignal }) => Promise<Response>;

const assetUrlPrefix = `https://github.com/${RELEASE_REPOSITORY}/releases/download/`;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readAsset(assets: unknown[], name: string, tag: string): ReleaseAsset | undefined {
  for (const raw of assets) {
    const asset = asRecord(raw);
    if (!asset || asset.name !== name) continue;
    const url = asset.browser_download_url;
    const size = asset.size;
    // Only GitHub's own download address for this repository and tag.
    if (typeof url !== "string" || url !== `${assetUrlPrefix}${encodeURIComponent(tag)}/${name}`) return undefined;
    if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) return undefined;
    return { name, size, url };
  }
  return undefined;
}

/**
 * Picks the newest release for a channel from the GitHub API's release list.
 * Drafts, tags that are not vMAJOR.MINOR.PATCH and releases without all three
 * assets are skipped; unsigned ones are counted so the UI can say why.
 */
export function chooseRelease(releases: unknown, channel: ReleaseChannel): ReleaseChoice {
  let skippedUnsigned = 0;
  const candidates: ReleaseCandidate[] = [];
  for (const raw of Array.isArray(releases) ? releases : []) {
    const release = asRecord(raw);
    if (!release || release.draft !== false) continue;
    const tag = release.tag_name;
    const match = typeof tag === "string" ? TAG_PATTERN.exec(tag) : null;
    if (!match || typeof tag !== "string") continue;
    const prerelease = release.prerelease === true;
    if (prerelease && channel === "stable") continue;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const wgt = readAsset(assets, PACKAGE_ASSET, tag);
    const sums = readAsset(assets, SUMS_ASSET, tag);
    if (!wgt || !sums) continue;
    const signature = readAsset(assets, SIGNATURE_ASSET, tag);
    if (!signature) {
      skippedUnsigned += 1;
      continue;
    }
    const publishedAt = typeof release.published_at === "string" ? release.published_at : "";
    candidates.push({
      tag,
      version: match[1] ?? "",
      name: typeof release.name === "string" && release.name ? release.name : tag,
      publishedAt,
      prerelease,
      pageUrl: `https://github.com/${RELEASE_REPOSITORY}/releases/tag/${encodeURIComponent(tag)}`,
      assets: { wgt, sums, signature },
    });
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version) || b.publishedAt.localeCompare(a.publishedAt));
  const release = candidates[0];
  return release ? { status: "found", release, skippedUnsigned } : { status: "none", skippedUnsigned };
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

const githubHeaders = { Accept: "application/vnd.github+json", "User-Agent": "substream-tv-helper", "X-GitHub-Api-Version": "2022-11-28" };

export type ReleaseErrorCode = "github-unavailable" | "github-rate-limited" | "download-failed" | "download-too-large" | VerificationFailure;

export class ReleaseError extends Error {
  readonly code: ReleaseErrorCode;
  constructor(code: ReleaseErrorCode) {
    super(code);
    this.code = code;
  }
}

export async function fetchLatestRelease(channel: ReleaseChannel, fetchImpl: FetchLike = fetch): Promise<ReleaseChoice> {
  let response: Response;
  try {
    response = await fetchImpl(`https://api.github.com/repos/${RELEASE_REPOSITORY}/releases?per_page=30`, {
      headers: githubHeaders,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new ReleaseError("github-unavailable");
  }
  if (response.status === 403 || response.status === 429) throw new ReleaseError("github-rate-limited");
  if (!response.ok) throw new ReleaseError("github-unavailable");
  return chooseRelease(await response.json(), channel);
}

async function download(asset: ReleaseAsset, limit: number, fetchImpl: FetchLike): Promise<Uint8Array> {
  if (asset.size > limit) throw new ReleaseError("download-too-large");
  let response: Response;
  try {
    response = await fetchImpl(asset.url, { headers: { "User-Agent": githubHeaders["User-Agent"] }, redirect: "follow", signal: AbortSignal.timeout(120_000) });
  } catch {
    throw new ReleaseError("download-failed");
  }
  if (!response.ok || !response.body) throw new ReleaseError("download-failed");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > limit) throw new ReleaseError("download-too-large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The hex digest SHA256SUMS lists for a file, in `sha256sum` format. */
export function checksumFor(sums: string, fileName: string): string | undefined {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim());
    if (match && match[2] === fileName) return match[1]?.toLowerCase();
  }
  return undefined;
}

function fingerprint(der: Uint8Array): string {
  return sha256(der).toUpperCase().match(/../g)?.join(":") ?? "";
}

/**
 * Reads what the helper checks inside a .wgt: the author certificate (the
 * first X509Certificate of author-signature.xml), the app ID and version.
 */
export function inspectPackage(wgt: Uint8Array): { authorFingerprint?: string; appId?: string; version?: string } | undefined {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(wgt, { filter: (file) => file.name === "author-signature.xml" || file.name === "config.xml" });
  } catch {
    return undefined;
  }
  const config = files["config.xml"];
  if (!config) return undefined;
  const configText = strFromU8(config);
  const authorText = files["author-signature.xml"] ? strFromU8(files["author-signature.xml"]) : "";
  const certificate = /<X509Certificate>([\s\S]*?)<\/X509Certificate>/.exec(authorText)?.[1]?.replace(/\s+/g, "");
  const result: { authorFingerprint?: string; appId?: string; version?: string } = {};
  if (certificate) result.authorFingerprint = fingerprint(Buffer.from(certificate, "base64"));
  const appId = /<tizen:application\b[^>]*\bid=["']([^"']+)["']/.exec(configText)?.[1];
  if (appId) result.appId = appId;
  const version = /<widget\b[^>]*?\bversion=["']([^"']+)["']/.exec(configText)?.[1];
  if (version) result.version = version;
  return result;
}

/** Checks the package itself: Substream's app ID and the pinned author. */
export function verifyPackageContents(wgt: Uint8Array, expectedVersion?: string): VerificationResult {
  const inspected = inspectPackage(wgt);
  if (!inspected) return { ok: false, reason: "not-a-package" };
  if (!inspected.authorFingerprint) return { ok: false, reason: "author-missing" };
  if (inspected.authorFingerprint !== AUTHOR_CERTIFICATE_SHA256) return { ok: false, reason: "author-mismatch" };
  if (inspected.appId !== SUBSTREAM_APP_ID) return { ok: false, reason: "app-id-mismatch" };
  if (!inspected.version || (expectedVersion !== undefined && inspected.version !== expectedVersion)) return { ok: false, reason: "version-mismatch" };
  return { ok: true, version: inspected.version, appId: inspected.appId };
}

export function verifyReleaseFiles(options: {
  tag: string;
  wgt: Uint8Array;
  sums: Uint8Array;
  signatureText: string;
  publicKeys?: readonly string[];
}): VerificationResult {
  const signature = verifyReleaseSignature({
    sums: options.sums,
    signatureText: options.signatureText,
    tag: options.tag,
    publicKeys: options.publicKeys ?? RELEASE_PUBLIC_KEYS,
  });
  if (!signature.ok) return { ok: false, reason: `signature-${signature.reason}` };
  const expected = checksumFor(strFromU8(options.sums), PACKAGE_ASSET);
  if (!expected) return { ok: false, reason: "sums-missing-entry" };
  if (sha256(options.wgt) !== expected) return { ok: false, reason: "checksum-mismatch" };
  return verifyPackageContents(options.wgt, TAG_PATTERN.exec(options.tag)?.[1]);
}

export function defaultCacheDirectory(home = homedir(), platform = process.platform, environment = process.env): string {
  if (platform === "win32" && environment.LOCALAPPDATA) return path.join(environment.LOCALAPPDATA, "Substream", "tv-helper");
  if (platform === "darwin") return path.join(home, "Library", "Caches", "Substream", "tv-helper");
  return path.join(environment.XDG_CACHE_HOME || path.join(home, ".cache"), "substream", "tv-helper");
}

export type VerifiedPackage = { file: string; tag: string; version: string; source: "release" | "local" };

/**
 * Returns the verified package for a release, downloading it only when the
 * cache does not already hold a copy that still verifies.
 */
export async function obtainRelease(
  release: ReleaseCandidate,
  options: { cacheDirectory?: string; fetchImpl?: FetchLike; publicKeys?: readonly string[] } = {},
): Promise<VerifiedPackage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const publicKeys = options.publicKeys ?? RELEASE_PUBLIC_KEYS;
  const directory = path.join(options.cacheDirectory ?? defaultCacheDirectory(), "releases", release.tag);
  const cached = { wgt: path.join(directory, PACKAGE_ASSET), sums: path.join(directory, SUMS_ASSET), signature: path.join(directory, SIGNATURE_ASSET) };
  if (existsSync(cached.wgt) && existsSync(cached.sums) && existsSync(cached.signature)) {
    const result = verifyReleaseFiles({
      tag: release.tag,
      wgt: readFileSync(cached.wgt),
      sums: readFileSync(cached.sums),
      signatureText: readFileSync(cached.signature, "utf8"),
      publicKeys,
    });
    if (result.ok) return { file: cached.wgt, tag: release.tag, version: result.version, source: "release" };
  }
  const [signature, sums] = await Promise.all([
    download(release.assets.signature, MAX_TEXT_BYTES, fetchImpl),
    download(release.assets.sums, MAX_TEXT_BYTES, fetchImpl),
  ]);
  const wgt = await download(release.assets.wgt, MAX_PACKAGE_BYTES, fetchImpl);
  const result = verifyReleaseFiles({ tag: release.tag, wgt, sums, signatureText: strFromU8(signature), publicKeys });
  if (!result.ok) throw new ReleaseError(result.reason);
  mkdirSync(directory, { recursive: true });
  for (const [file, bytes] of [[cached.signature, signature], [cached.sums, sums], [cached.wgt, wgt]] as const) {
    writeFileSync(`${file}.partial`, bytes);
    renameSync(`${file}.partial`, file);
  }
  return { file: cached.wgt, tag: release.tag, version: result.version, source: "release" };
}

/**
 * A package built on this computer (development): it has no release
 * signature, so only the author, app ID and version are checked.
 */
export function useLocalPackage(file: string): VerifiedPackage {
  const result = verifyPackageContents(readFileSync(file));
  if (!result.ok) throw new ReleaseError(result.reason);
  return { file, tag: `local-${result.version}`, version: result.version, source: "local" };
}
