import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SIGNATURE_FORMAT,
  createSignature,
  generateReleaseKey,
  keyId,
  privateKeyPath,
  signReleaseSums,
  signedMessage,
  verifyReleaseSignature,
} from "./release-signing.mjs";

const sums = Buffer.from("0f343b0931126a20f133d67c2b018a3b5e2d1c7a3f5b1d1e7c4b2a1908f7e6d5  Substream.wgt\n");
const temporaryDirs = [];
function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "substream-release-signing-test-"));
  temporaryDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("release signatures", () => {
  const maintainer = generateReleaseKey();
  const other = generateReleaseKey();
  const signed = createSignature(sums, "v0.2.0", maintainer.privateKeyPem);
  const check = (overrides) => verifyReleaseSignature({ sums, signatureText: signed, tag: "v0.2.0", publicKeys: [maintainer.publicKeyPem], ...overrides });

  it("accepts a signature by a pinned key for the same tag and sums", () => {
    expect(signed.startsWith(`${SIGNATURE_FORMAT}\nkey: ${keyId(maintainer.publicKeyPem)}\ntag: v0.2.0\nsignature: `)).toBe(true);
    expect(check()).toEqual({ ok: true, keyId: keyId(maintainer.publicKeyPem) });
    expect(check({ signatureText: signed.replace(/\n/g, "\r\n") }).ok).toBe(true);
  });

  it("rejects changed sums, another tag and a key that is not pinned", () => {
    expect(check({ sums: Buffer.from(sums.toString().replace("0f34", "0f35")) })).toEqual({ ok: false, reason: "bad-signature" });
    expect(check({ tag: "v0.3.0" })).toEqual({ ok: false, reason: "tag-mismatch" });
    expect(check({ publicKeys: [other.publicKeyPem] })).toEqual({ ok: false, reason: "unknown-key" });
  });

  it("does not let an old signed release pass as a newer tag by editing the tag line", () => {
    const relabelled = signed.replace("tag: v0.2.0", "tag: v0.3.0");
    expect(check({ signatureText: relabelled, tag: "v0.3.0" })).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects a signature made by another key that claims the pinned key id", () => {
    const forged = createSignature(sums, "v0.2.0", other.privateKeyPem).replace(keyId(other.publicKeyPem), keyId(maintainer.publicKeyPem));
    expect(check({ signatureText: forged })).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("reports malformed files and tags as reasons instead of throwing", () => {
    expect(check({ signatureText: "" })).toEqual({ ok: false, reason: "malformed-signature" });
    expect(check({ signatureText: signed.replace(SIGNATURE_FORMAT, "substream-release-signature v2") })).toEqual({ ok: false, reason: "malformed-signature" });
    expect(check({ signatureText: `${signed}extra: field\n` })).toEqual({ ok: false, reason: "malformed-signature" });
    expect(check({ signatureText: signed.replace(/signature: \S+/, "signature: AAAA") })).toEqual({ ok: false, reason: "malformed-signature" });
    expect(check({ tag: "latest" })).toEqual({ ok: false, reason: "invalid-tag" });
  });

  it("binds the tag into the signed bytes before the unchanged sums", () => {
    expect(signedMessage(sums, "v1.2.3").toString()).toBe(`substream-release v1\ntag: v1.2.3\n${sums.toString()}`);
    expect(() => signedMessage(sums, "1.2.3")).toThrow(/vMAJOR/);
  });
});

describe("signing a release's SHA256SUMS", () => {
  it("keeps the private key outside the repository by default", () => {
    expect(privateKeyPath({}, "/home/maintainer")).toBe("/home/maintainer/.config/substream/release-signing/ed25519-private.pem");
    expect(privateKeyPath({ SUBSTREAM_RELEASE_KEY: "/keys/release.pem" }, "/home/maintainer")).toBe("/keys/release.pem");
  });

  it("writes SHA256SUMS.sig that verifies against the pinned key", () => {
    const dir = tempDir();
    const { privateKeyPem, publicKeyPem } = generateReleaseKey();
    writeFileSync(path.join(dir, "key.pem"), privateKeyPem);
    writeFileSync(path.join(dir, "pinned.pub"), publicKeyPem);
    writeFileSync(path.join(dir, "SHA256SUMS"), sums);
    const environment = { SUBSTREAM_RELEASE_KEY: path.join(dir, "key.pem") };
    const file = signReleaseSums(path.join(dir, "SHA256SUMS"), "v0.2.0", { environment, publicKeyFile: path.join(dir, "pinned.pub") });
    expect(file).toBe(path.join(dir, "SHA256SUMS.sig"));
    expect(verifyReleaseSignature({ sums, signatureText: readFileSync(file, "utf8"), tag: "v0.2.0", publicKeys: [publicKeyPem] }).ok).toBe(true);
  });

  it("refuses to sign with a key the installers would not trust, or without a key", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "key.pem"), generateReleaseKey().privateKeyPem);
    writeFileSync(path.join(dir, "pinned.pub"), generateReleaseKey().publicKeyPem);
    writeFileSync(path.join(dir, "SHA256SUMS"), sums);
    const options = (key) => ({ environment: { SUBSTREAM_RELEASE_KEY: path.join(dir, key) }, publicKeyFile: path.join(dir, "pinned.pub") });
    expect(() => signReleaseSums(path.join(dir, "SHA256SUMS"), "v0.2.0", options("key.pem"))).toThrow(/does not match the pinned public key/);
    expect(() => signReleaseSums(path.join(dir, "SHA256SUMS"), "v0.2.0", options("missing.pem"))).toThrow(/No release signing key/);
  });
});
