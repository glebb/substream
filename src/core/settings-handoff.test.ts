import { describe, expect, it } from "vitest";
import {
  createHandoffKeyPair,
  fromBase64,
  commitmentMatches,
  createHandoffNonce,
  handoffCode,
  handoffCommitment,
  handoffNonceFrom,
  handoffScanAddresses,
  openSettings,
  parseHello,
  parseOfferStatus,
  publicKeyFrom,
  sealSettings,
  toBase64,
} from "./settings-handoff.ts";

const settings = JSON.stringify({ playlistUrl: "http://provider.example/get.php?username=synthetic&password=synthetic-pass", tmdbApiKey: "synthetic-tmdb-key", note: "ääkköset ✓ 𝄞" });

describe("settings handoff crypto", () => {
  it("opens on the TV only what the helper sealed for that TV", () => {
    const helper = createHandoffKeyPair();
    const tv = createHandoffKeyPair();
    const sealed = sealSettings(settings, tv.publicKey, helper);
    expect(sealed.box).not.toContain("synthetic");
    expect(openSettings(sealed, helper.publicKey, tv)).toBe(settings);
    expect(openSettings(sealed, createHandoffKeyPair().publicKey, tv)).toBeUndefined();
    expect(openSettings(sealed, helper.publicKey, createHandoffKeyPair())).toBeUndefined();
  });

  it("refuses altered or malformed sealed settings", () => {
    const helper = createHandoffKeyPair();
    const tv = createHandoffKeyPair();
    const sealed = sealSettings(settings, tv.publicKey, helper);
    const box = fromBase64(sealed.box) as Uint8Array;
    box[box.length - 1] = (box[box.length - 1] ?? 0) ^ 1;
    expect(openSettings({ ...sealed, box: toBase64(box) }, helper.publicKey, tv)).toBeUndefined();
    expect(openSettings({ nonce: "AAAA", box: sealed.box }, helper.publicKey, tv)).toBeUndefined();
    expect(openSettings({ nonce: sealed.nonce, box: "A".repeat(20_000) }, helper.publicKey, tv)).toBeUndefined();
    expect(openSettings("sealed", helper.publicKey, tv)).toBeUndefined();
  });

  it("gives both screens the same 6-digit code, and a different code for other keys", () => {
    const helper = createHandoffKeyPair();
    const tv = createHandoffKeyPair();
    const tvNonce = createHandoffNonce();
    const helperNonce = createHandoffNonce();
    const code = handoffCode(helper.publicKey, tv.publicKey, tvNonce, helperNonce);
    expect(code).toMatch(/^\d{6}$/);
    expect(handoffCode(helper.publicKey, tv.publicKey, tvNonce, helperNonce)).toBe(code);
    expect(handoffCode(helper.publicKey, createHandoffKeyPair().publicKey, tvNonce, helperNonce)).not.toBe(code);
    expect(handoffCode(tv.publicKey, helper.publicKey, tvNonce, helperNonce)).not.toBe(code);
    expect(handoffCode(helper.publicKey, tv.publicKey, helperNonce, tvNonce)).not.toBe(code);
    expect(handoffCode(helper.publicKey, tv.publicKey, createHandoffNonce(), helperNonce)).not.toBe(code);
  });

  it("binds the helper's nonce to its commitment, keys included", () => {
    const helper = createHandoffKeyPair();
    const tv = createHandoffKeyPair();
    const nonce = createHandoffNonce();
    const commitment = handoffCommitment(helper.publicKey, tv.publicKey, nonce);
    expect(commitment).toHaveLength(32);
    expect(commitmentMatches(commitment, helper.publicKey, tv.publicKey, nonce)).toBe(true);
    expect(commitmentMatches(commitment, helper.publicKey, tv.publicKey, createHandoffNonce())).toBe(false);
    expect(commitmentMatches(commitment, helper.publicKey, createHandoffKeyPair().publicKey, nonce)).toBe(false);
    expect(commitmentMatches(commitment.subarray(0, 16), helper.publicKey, tv.publicKey, nonce)).toBe(false);
    expect(handoffNonceFrom(toBase64(nonce))).toEqual(nonce);
    expect(handoffNonceFrom(toBase64(nonce.subarray(1)))).toBeUndefined();
  });

  it("round-trips base64 strictly", () => {
    for (const length of [0, 1, 2, 3, 31, 32, 33]) {
      const bytes = new Uint8Array(length).map((_, index) => (index * 37 + 11) & 255);
      const text = toBase64(bytes);
      expect(text).toBe(Buffer.from(bytes).toString("base64"));
      expect(fromBase64(text)).toEqual(bytes);
    }
    expect(fromBase64("abc")).toBeUndefined();
    expect(fromBase64("ab=c")).toBeUndefined();
    expect(fromBase64("QQ==QQ==")).toBeUndefined();
    expect(fromBase64(42)).toBeUndefined();
    expect(publicKeyFrom(toBase64(new Uint8Array(31)))).toBeUndefined();
  });
});

describe("settings handoff messages", () => {
  it("accepts a v1 hello and cleans the helper name", () => {
    const publicKey = toBase64(createHandoffKeyPair().publicKey);
    expect(parseHello({ protocol: 1, publicKey, name: "Antti's <b>MacBook</b>" })).toEqual({ protocol: 1, publicKey, name: "Antti's bMacBookb" });
    expect(parseHello({ protocol: 1, publicKey, name: "<<<>>>" })?.name).toBe("Computer");
    expect(parseHello({ protocol: 2, publicKey })).toBeUndefined();
    expect(parseHello({ protocol: 1, publicKey: "short" })).toBeUndefined();
  });

  it("reads offer states", () => {
    expect(parseOfferStatus({ status: "waiting" })).toEqual({ status: "waiting" });
    expect(parseOfferStatus({ status: "sealed", sealed: { nonce: "n", box: "b" } })).toEqual({ status: "sealed", sealed: { nonce: "n", box: "b" } });
    expect(parseOfferStatus({ status: "sealed" })).toBeUndefined();
    expect(parseOfferStatus({ status: "other" })).toBeUndefined();
  });

  it("scans the TV's /24 nearest first, skipping its own address", () => {
    const addresses = handoffScanAddresses("192.0.2.100");
    expect(addresses).toHaveLength(253);
    expect(addresses.slice(0, 3)).toEqual(["192.0.2.99", "192.0.2.101", "192.0.2.98"]);
    expect(addresses).not.toContain("192.0.2.100");
    expect(handoffScanAddresses("not an address")).toEqual([]);
    expect(handoffScanAddresses("192.0.2.300")).toEqual([]);
  });
});
