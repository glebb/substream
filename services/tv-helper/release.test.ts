import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { createSignature, generateReleaseKey } from "../../scripts/release-signing.mjs";
import { substreamIpk } from "../../scripts/synthetic-ipk.ts";
import { AUTHOR_CERTIFICATE_SHA256, RELEASE_PUBLIC_KEYS, RELEASE_REPOSITORY, SUBSTREAM_APP_ID, WEBOS_APP_ID } from "./pins.ts";
import {
  checksumFor,
  chooseRelease,
  compareVersions,
  defaultCacheDirectory,
  inspectPackage,
  localPackagePlatform,
  obtainRelease,
  ReleaseError,
  verifyPackageContents,
  verifyReleaseFiles,
  type FetchLike,
  type ReleaseCandidate,
} from "./release.ts";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf8").trim();
const authorCertificate = fixture("community-author.cer.b64");
const otherCertificate = fixture("tizen-developers-ca.cer.b64");

function packageBytes({ appId = SUBSTREAM_APP_ID, version = "0.2.0", certificate = authorCertificate as string | null } = {}) {
  const files: Record<string, Uint8Array> = {
    "config.xml": strToU8(`<?xml version="1.0"?><widget xmlns="http://www.w3.org/ns/widgets" version="${version}" id="http://local.substream/Substream"><tizen:application id="${appId}" package="Substream0"/></widget>`),
    "dist/index.html": strToU8("<!doctype html>"),
    "signature1.xml": strToU8("<Signature/>"),
  };
  if (certificate) files["author-signature.xml"] = strToU8(`<Signature><KeyInfo><X509Data><X509Certificate>\n${certificate}\n</X509Certificate><X509Certificate>${otherCertificate}</X509Certificate></X509Data></KeyInfo></Signature>`);
  return zipSync(files);
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sumsFor = (wgt: Uint8Array) => strToU8(`${sha256(wgt)}  Substream.wgt\n`);

const temporaryDirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "substream-tv-helper-test-"));
  temporaryDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pinned values", () => {
  it("match the release public key and the documented author certificate", () => {
    expect(RELEASE_PUBLIC_KEYS).toContain(readFileSync(path.join(projectRoot, "certificates", "substream-release-signing.pub"), "utf8"));
    const readme = readFileSync(path.join(projectRoot, "certificates", "README.md"), "utf8");
    expect(readme).toMatch(new RegExp(`\\| Certificate SHA-256 \\| \`${AUTHOR_CERTIFICATE_SHA256}\` \\|`));
    expect(readFileSync(path.join(projectRoot, "tizen", "config.xml"), "utf8")).toContain(`id="${SUBSTREAM_APP_ID}"`);
    expect(JSON.parse(readFileSync(path.join(projectRoot, "webos", "appinfo.json"), "utf8")).id).toBe(WEBOS_APP_ID);
  });
});

function githubRelease(tag: string, options: { prerelease?: boolean; draft?: boolean; signed?: boolean; publishedAt?: string; assetBase?: string; lg?: boolean } = {}) {
  const base = options.assetBase ?? `https://github.com/${RELEASE_REPOSITORY}/releases/download/${tag}/`;
  const names = ["Substream.wgt", ...(options.lg ? ["Substream.ipk"] : []), "SHA256SUMS", ...(options.signed === false ? [] : ["SHA256SUMS.sig"])];
  return {
    tag_name: tag,
    name: `Substream ${tag.slice(1)}`,
    draft: options.draft ?? false,
    prerelease: options.prerelease ?? false,
    published_at: options.publishedAt ?? "2026-12-20T10:00:00Z",
    assets: names.map((name) => ({ name, size: 100, browser_download_url: `${base}${name}` })),
  };
}

describe("choosing a release", () => {
  it("picks the newest signed release for the channel", () => {
    const releases = [githubRelease("v0.2.0"), githubRelease("v0.10.0", { prerelease: true }), githubRelease("v0.3.0"), githubRelease("v0.1.0")];
    const stable = chooseRelease(releases, "stable");
    expect(stable.status === "found" && stable.release.tag).toBe("v0.3.0");
    const prerelease = chooseRelease(releases, "prerelease");
    expect(prerelease.status === "found" && prerelease.release).toMatchObject({ tag: "v0.10.0", version: "0.10.0", prerelease: true });
  });

  it("ignores drafts, odd tags and foreign download addresses, and counts unsigned releases", () => {
    const choice = chooseRelease([
      githubRelease("v0.4.0", { draft: true }),
      githubRelease("latest"),
      githubRelease("v0.5.0", { signed: false }),
      githubRelease("v0.6.0", { assetBase: "https://example.invalid/v0.6.0/" }),
      githubRelease("v0.1.0"),
    ], "stable");
    expect(choice).toMatchObject({ status: "found", skippedUnsigned: 1, release: { tag: "v0.1.0" } });
    expect(chooseRelease([], "stable")).toEqual({ status: "none", skippedUnsigned: 0 });
    expect(chooseRelease({ message: "Not Found" }, "stable")).toEqual({ status: "none", skippedUnsigned: 0 });
  });

  it("picks, per TV system, the newest release that carries its package", () => {
    const releases = [githubRelease("v0.3.0"), githubRelease("v0.2.0", { lg: true })];
    const samsung = chooseRelease(releases, "stable", "tizen");
    const lg = chooseRelease(releases, "stable", "webos");
    expect(samsung.status === "found" && samsung.release).toMatchObject({ platform: "tizen", tag: "v0.3.0" });
    expect(lg.status === "found" && lg.release).toMatchObject({ platform: "webos", tag: "v0.2.0", assets: { package: { name: "Substream.ipk" } } });
    expect(chooseRelease([githubRelease("v0.3.0")], "stable", "webos")).toEqual({ status: "none", skippedUnsigned: 0 });
  });

  it("compares versions numerically", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.2.3", "1.3.0")).toBe(-1);
  });
});

describe("verifying a release", () => {
  const key = generateReleaseKey();
  const publicKeys = [key.publicKeyPem];
  const wgt = packageBytes();
  const sums = sumsFor(wgt);
  const signatureText = createSignature(sums, "v0.2.0", key.privateKeyPem);

  it("reads the author certificate, app ID and version from the package", () => {
    expect(inspectPackage(wgt)).toEqual({ authorFingerprint: AUTHOR_CERTIFICATE_SHA256, appId: SUBSTREAM_APP_ID, version: "0.2.0" });
    expect(inspectPackage(strToU8("not a zip"))).toBeUndefined();
  });

  it("accepts a signed, intact package by the pinned author", () => {
    expect(verifyReleaseFiles({ tag: "v0.2.0", file: wgt, sums, signatureText, publicKeys })).toEqual({ ok: true, version: "0.2.0", appId: SUBSTREAM_APP_ID });
  });

  it("refuses what is not signed by a pinned key, for this tag, or intact", () => {
    expect(verifyReleaseFiles({ tag: "v0.2.0", file: wgt, sums, signatureText }).ok).toBe(false);
    expect(verifyReleaseFiles({ tag: "v0.3.0", file: wgt, sums, signatureText, publicKeys })).toEqual({ ok: false, reason: "signature-tag-mismatch" });
    const tampered = packageBytes({ version: "0.2.0", appId: "Evil0.Substream" });
    expect(verifyReleaseFiles({ tag: "v0.2.0", file: tampered, sums, signatureText, publicKeys })).toEqual({ ok: false, reason: "checksum-mismatch" });
    const otherSums = strToU8(`${sha256(wgt)}  Other.wgt\n`);
    expect(verifyReleaseFiles({ tag: "v0.2.0", file: wgt, sums: otherSums, signatureText: createSignature(otherSums, "v0.2.0", key.privateKeyPem), publicKeys }))
      .toEqual({ ok: false, reason: "sums-missing-entry" });
  });

  it("refuses a correctly signed package that the TV would not accept as Substream", () => {
    const check = (bytes: Uint8Array, tag = "v0.2.0") => {
      const bytesSums = sumsFor(bytes);
      return verifyReleaseFiles({ tag, file: bytes, sums: bytesSums, signatureText: createSignature(bytesSums, tag, key.privateKeyPem), publicKeys });
    };
    expect(check(packageBytes({ certificate: otherCertificate }))).toEqual({ ok: false, reason: "author-mismatch" });
    expect(check(packageBytes({ certificate: null }))).toEqual({ ok: false, reason: "author-missing" });
    expect(check(packageBytes({ appId: "Other0.App" }))).toEqual({ ok: false, reason: "app-id-mismatch" });
    expect(check(packageBytes({ version: "0.1.0" }))).toEqual({ ok: false, reason: "version-mismatch" });
  });

  it("checks a local package's author and app ID without a release signature", () => {
    expect(verifyPackageContents(wgt)).toEqual({ ok: true, version: "0.2.0", appId: SUBSTREAM_APP_ID });
    expect(verifyPackageContents(packageBytes({ certificate: otherCertificate }))).toEqual({ ok: false, reason: "author-mismatch" });
  });

  it("accepts a signed, intact LG package that installs Substream at the tag's version", () => {
    const ipk = substreamIpk({ version: "0.2.0" });
    const ipkSums = strToU8(`${sha256(wgt)}  Substream.wgt\n${sha256(ipk)}  Substream.ipk\n`);
    const check = (bytes: Uint8Array, bytesSums = ipkSums) => verifyReleaseFiles({
      tag: "v0.2.0", platform: "webos", file: bytes, sums: bytesSums, signatureText: createSignature(bytesSums, "v0.2.0", key.privateKeyPem), publicKeys,
    });
    expect(check(ipk)).toEqual({ ok: true, version: "0.2.0", appId: WEBOS_APP_ID });
    expect(check(substreamIpk({ version: "0.2.1" }))).toEqual({ ok: false, reason: "checksum-mismatch" });
    const other = substreamIpk({ appId: "org.other.app" });
    expect(check(other, strToU8(`${sha256(other)}  Substream.ipk\n`))).toEqual({ ok: false, reason: "app-id-mismatch" });
    const older = substreamIpk({ version: "0.1.0" });
    expect(check(older, strToU8(`${sha256(older)}  Substream.ipk\n`))).toEqual({ ok: false, reason: "version-mismatch" });
    expect(check(wgt, strToU8(`${sha256(wgt)}  Substream.ipk\n`))).toEqual({ ok: false, reason: "not-a-package" });
    expect(check(ipk, sums)).toEqual({ ok: false, reason: "sums-missing-entry" });
  });

  it("tells local packages apart by their file name", () => {
    expect(localPackagePlatform("/builds/Substream.wgt")).toBe("tizen");
    expect(localPackagePlatform("/builds/org.substream.app_0.2.0_all.IPK")).toBe("webos");
    expect(localPackagePlatform("/builds/Substream.zip")).toBeUndefined();
  });

  it("parses sha256sum lines", () => {
    expect(checksumFor(`${"A".repeat(64)} *Substream.wgt\r\n`, "Substream.wgt")).toBe("a".repeat(64));
    expect(checksumFor("abc  Substream.wgt\n", "Substream.wgt")).toBeUndefined();
  });
});

describe("obtaining a release", () => {
  const key = generateReleaseKey();
  const wgt = packageBytes();
  const sums = sumsFor(wgt);
  const signature = strToU8(createSignature(sums, "v0.2.0", key.privateKeyPem));
  const choice = chooseRelease([githubRelease("v0.2.0")], "stable");
  if (choice.status !== "found") throw new Error("fixture release not chosen");
  const release: ReleaseCandidate = choice.release;

  function fakeGitHub(files: Record<string, Uint8Array>) {
    const requested: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      requested.push(url);
      const name = url.split("/").pop() ?? "";
      const body = files[name];
      return body ? new Response(body as unknown as BodyInit) : new Response("missing", { status: 404 });
    };
    return { fetchImpl, requested };
  }

  it("downloads only GitHub release assets, verifies them and serves later requests from the cache", async () => {
    const cacheDirectory = tempDir();
    const github = fakeGitHub({ "Substream.wgt": wgt, SHA256SUMS: sums, "SHA256SUMS.sig": signature });
    const verified = await obtainRelease(release, { cacheDirectory, fetchImpl: github.fetchImpl, publicKeys: [key.publicKeyPem] });
    expect(verified).toEqual({ platform: "tizen", file: path.join(cacheDirectory, "releases", "v0.2.0", "Substream.wgt"), tag: "v0.2.0", version: "0.2.0", source: "release" });
    expect(github.requested.every((url) => url.startsWith(`https://github.com/${RELEASE_REPOSITORY}/releases/download/v0.2.0/`))).toBe(true);
    expect(github.requested).toHaveLength(3);
    const again = await obtainRelease(release, { cacheDirectory, fetchImpl: github.fetchImpl, publicKeys: [key.publicKeyPem] });
    expect(again.file).toBe(verified.file);
    expect(github.requested).toHaveLength(3);
  });

  it("downloads and caches the LG package of a release", async () => {
    const ipk = substreamIpk({ version: "0.2.0" });
    const bothSums = strToU8(`${sha256(wgt)}  Substream.wgt\n${sha256(ipk)}  Substream.ipk\n`);
    const lgChoice = chooseRelease([githubRelease("v0.2.0", { lg: true })], "stable", "webos");
    if (lgChoice.status !== "found") throw new Error("fixture release not chosen");
    const cacheDirectory = tempDir();
    const github = fakeGitHub({ "Substream.ipk": ipk, SHA256SUMS: bothSums, "SHA256SUMS.sig": strToU8(createSignature(bothSums, "v0.2.0", key.privateKeyPem)) });
    const verified = await obtainRelease(lgChoice.release, { cacheDirectory, fetchImpl: github.fetchImpl, publicKeys: [key.publicKeyPem] });
    expect(verified).toEqual({ platform: "webos", file: path.join(cacheDirectory, "releases", "v0.2.0", "Substream.ipk"), tag: "v0.2.0", version: "0.2.0", source: "release" });
    expect(github.requested.some((url) => url.endsWith("/Substream.wgt"))).toBe(false);
  });

  it("caches nothing when verification fails", async () => {
    const cacheDirectory = tempDir();
    const github = fakeGitHub({ "Substream.wgt": packageBytes({ appId: "Evil0.App" }), SHA256SUMS: sums, "SHA256SUMS.sig": signature });
    await expect(obtainRelease(release, { cacheDirectory, fetchImpl: github.fetchImpl, publicKeys: [key.publicKeyPem] }))
      .rejects.toEqual(new ReleaseError("checksum-mismatch"));
    expect(existsSync(path.join(cacheDirectory, "releases", "v0.2.0", "Substream.wgt"))).toBe(false);
  });

  it("refuses a release signed by a key the helper does not pin", async () => {
    const github = fakeGitHub({ "Substream.wgt": wgt, SHA256SUMS: sums, "SHA256SUMS.sig": signature });
    await expect(obtainRelease(release, { cacheDirectory: tempDir(), fetchImpl: github.fetchImpl }))
      .rejects.toEqual(new ReleaseError("signature-unknown-key"));
  });

  it("reports a failed or oversized download", async () => {
    const missing = fakeGitHub({});
    await expect(obtainRelease(release, { cacheDirectory: tempDir(), fetchImpl: missing.fetchImpl, publicKeys: [key.publicKeyPem] }))
      .rejects.toEqual(new ReleaseError("download-failed"));
    const huge = { ...release, assets: { ...release.assets, package: { ...release.assets.package, size: 200 * 1024 * 1024 } } };
    const github = fakeGitHub({ "Substream.wgt": wgt, SHA256SUMS: sums, "SHA256SUMS.sig": signature });
    await expect(obtainRelease(huge, { cacheDirectory: tempDir(), fetchImpl: github.fetchImpl, publicKeys: [key.publicKeyPem] }))
      .rejects.toEqual(new ReleaseError("download-too-large"));
  });

  it("keeps the cache in the platform's cache folder", () => {
    // The folders are joined with the separator of the computer running the test.
    const slashes = (file: string) => file.replaceAll("\\", "/");
    expect(slashes(defaultCacheDirectory("/Users/me", "darwin", {}))).toBe("/Users/me/Library/Caches/Substream/tv-helper");
    expect(slashes(defaultCacheDirectory("/home/me", "linux", {}))).toBe("/home/me/.cache/substream/tv-helper");
    expect(defaultCacheDirectory("C:\\Users\\me", "win32", { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" })).toContain("Substream");
  });
});
