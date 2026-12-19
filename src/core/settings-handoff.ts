/**
 * Settings handoff, protocol v1: the viewer's own computer (the TV helper)
 * gives the TV its playlist address and API keys over the local network.
 *
 * The TV cannot accept connections, so it connects to the helper:
 *
 *   GET  /substream-handoff/v1/hello             helper's one-time public key
 *   POST /substream-handoff/v1/offers            TV's one-time public key
 *                                                -> offer id, helper's commitment
 *   POST /substream-handoff/v1/offers/<id>/nonce TV's nonce -> helper's nonce
 *   GET  /substream-handoff/v1/offers/<id>       waiting | sealed settings | declined
 *   POST /substream-handoff/v1/offers/<id>/done  sealed names of the settings saved
 *
 * Both screens show a six-digit code derived from both public keys and both
 * nonces, and the viewer approves on each side only when the codes match.
 * The helper commits to its nonce before it sees the TV's, and reveals it
 * only after, so a device posing as either side cannot pick keys or nonces
 * that make the two codes agree: each attempt matches by chance at most one
 * time in a million, and every attempt shows on the helper's screen. (Without
 * the commitment, an attacker could search keys offline for a colliding code.)
 * The settings travel sealed (X25519 + XSalsa20-Poly1305) to the TV's
 * one-time key, and the TV's receipt travels sealed to the helper's.
 *
 * Nothing here touches the network, storage or platform globals.
 */
import nacl from "tweetnacl";

export const HANDOFF_PROTOCOL = 1;
export const HANDOFF_PORT = 8797;
export const HANDOFF_PATH = "/substream-handoff/v1";
/** Sealed settings are a few short values; anything larger is refused. */
export const HANDOFF_MAX_SEALED_BYTES = 16 * 1024;

export type HandoffKeyPair = { publicKey: Uint8Array; secretKey: Uint8Array };
export type SealedSettings = { nonce: string; box: string };
export type HandoffHello = { protocol: 1; publicKey: string; name: string };
/** Length of each side's nonce and of the helper's commitment. */
export const HANDOFF_NONCE_BYTES = 32;
export type HandoffOfferStatus =
  | { status: "waiting" }
  | { status: "sealed"; sealed: SealedSettings }
  | { status: "declined" | "expired" };

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toBase64(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    const triple = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    output += BASE64.charAt((triple >> 18) & 63) + BASE64.charAt((triple >> 12) & 63)
      + (b === undefined ? "=" : BASE64.charAt((triple >> 6) & 63))
      + (c === undefined ? "=" : BASE64.charAt(triple & 63));
  }
  return output;
}

/** Strict standard base64; returns undefined for anything else. */
export function fromBase64(text: unknown): Uint8Array | undefined {
  if (typeof text !== "string" || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return undefined;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((text.length / 4) * 3 - padding);
  let position = 0;
  for (let index = 0; index < text.length; index += 4) {
    const values = [0, 1, 2, 3].map((offset) => {
      const character = text.charAt(index + offset);
      return character === "=" ? 0 : BASE64.indexOf(character);
    });
    const triple = ((values[0] ?? 0) << 18) | ((values[1] ?? 0) << 12) | ((values[2] ?? 0) << 6) | (values[3] ?? 0);
    for (const shift of [16, 8, 0]) {
      if (position < bytes.length) bytes[position++] = (triple >> shift) & 255;
    }
  }
  return toBase64(bytes) === text ? bytes : undefined;
}

function utf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index);
    const next = text.charCodeAt(index + 1);
    if (code >= 0xd800 && code < 0xdc00 && next >= 0xdc00 && next < 0xe000) {
      code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      index += 1;
    } else if (code >= 0xd800 && code < 0xe000) code = 0xfffd;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(bytes);
}

/** Strict UTF-8 decoding; undefined for malformed input. */
function fromUtf8(bytes: Uint8Array): string | undefined {
  let output = "";
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index] ?? 0;
    const length = first < 0x80 ? 1 : first >= 0xc2 && first < 0xe0 ? 2 : first >= 0xe0 && first < 0xf0 ? 3 : first >= 0xf0 && first < 0xf5 ? 4 : 0;
    if (!length || index + length > bytes.length) return undefined;
    let code = length === 1 ? first : first & (0xff >> (length + 1));
    for (let offset = 1; offset < length; offset += 1) {
      const byte = bytes[index + offset] ?? 0;
      if ((byte & 0xc0) !== 0x80) return undefined;
      code = (code << 6) | (byte & 63);
    }
    if ((length === 3 && (code < 0x800 || (code >= 0xd800 && code < 0xe000))) || (length === 4 && (code < 0x10000 || code > 0x10ffff))) return undefined;
    output += code < 0x10000 ? String.fromCharCode(code) : String.fromCharCode(0xd800 + ((code - 0x10000) >> 10), 0xdc00 + ((code - 0x10000) & 1023));
    index += length;
  }
  return output;
}

export function createHandoffKeyPair(): HandoffKeyPair {
  return nacl.box.keyPair();
}

export function publicKeyFrom(value: unknown): Uint8Array | undefined {
  const key = fromBase64(value);
  return key && key.length === nacl.box.publicKeyLength ? key : undefined;
}

export function createHandoffNonce(): Uint8Array {
  return nacl.randomBytes(HANDOFF_NONCE_BYTES);
}

export function handoffNonceFrom(value: unknown): Uint8Array | undefined {
  const nonce = fromBase64(value);
  return nonce && nonce.length === HANDOFF_NONCE_BYTES ? nonce : undefined;
}

function labelledHash(label: string, parts: readonly Uint8Array[]): Uint8Array {
  const prefix = utf8(`substream-handoff v1 ${label}\n`);
  const input = new Uint8Array(parts.reduce((total, part) => total + part.length, prefix.length));
  input.set(prefix, 0);
  let offset = prefix.length;
  for (const part of parts) {
    input.set(part, offset);
    offset += part.length;
  }
  return nacl.hash(input);
}

/** The helper's commitment to its nonce, sent before it learns the TV's nonce. */
export function handoffCommitment(helperPublicKey: Uint8Array, tvPublicKey: Uint8Array, helperNonce: Uint8Array): Uint8Array {
  return labelledHash("commit", [helperPublicKey, tvPublicKey, helperNonce]).subarray(0, HANDOFF_NONCE_BYTES);
}

/** TV side: whether the revealed helper nonce is the one the helper committed to. */
export function commitmentMatches(commitment: Uint8Array, helperPublicKey: Uint8Array, tvPublicKey: Uint8Array, helperNonce: Uint8Array): boolean {
  return commitment.length === HANDOFF_NONCE_BYTES && nacl.verify(commitment, handoffCommitment(helperPublicKey, tvPublicKey, helperNonce));
}

/**
 * The six-digit code both screens show, from both one-time public keys and
 * both nonces. Any difference on either side gives an unrelated code.
 */
export function handoffCode(helperPublicKey: Uint8Array, tvPublicKey: Uint8Array, tvNonce: Uint8Array, helperNonce: Uint8Array): string {
  const digest = labelledHash("code", [helperPublicKey, tvPublicKey, tvNonce, helperNonce]);
  // 40 bits reduced to six digits; the modulo bias is negligible.
  const value = ((digest[0] ?? 0) * 2 ** 32 + (((digest[1] ?? 0) << 24) >>> 0) + ((digest[2] ?? 0) << 16) + ((digest[3] ?? 0) << 8) + (digest[4] ?? 0)) % 1_000_000;
  return String(value).padStart(6, "0");
}

/**
 * Seals text from one side to the other: the settings JSON from the helper
 * to the TV's one-time key, or the TV's receipt to the helper's.
 */
export function sealSettings(text: string, recipientPublicKey: Uint8Array, senderKeys: HandoffKeyPair): SealedSettings {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  return { nonce: toBase64(nonce), box: toBase64(nacl.box(utf8(text), nonce, recipientPublicKey, senderKeys.secretKey)) };
}

/** Opens sealed text; undefined unless it was sealed by that sender key for these keys. */
export function openSettings(sealed: unknown, senderPublicKey: Uint8Array, recipientKeys: HandoffKeyPair): string | undefined {
  if (!sealed || typeof sealed !== "object") return undefined;
  const { nonce: nonceText, box: boxText } = sealed as Record<string, unknown>;
  if (typeof boxText !== "string" || boxText.length > HANDOFF_MAX_SEALED_BYTES) return undefined;
  const nonce = fromBase64(nonceText);
  const box = fromBase64(boxText);
  if (!nonce || nonce.length !== nacl.box.nonceLength || !box) return undefined;
  const opened = nacl.box.open(box, nonce, senderPublicKey, recipientKeys.secretKey);
  return opened ? fromUtf8(opened) : undefined;
}

export function parseHello(body: unknown): HandoffHello | undefined {
  if (!body || typeof body !== "object") return undefined;
  const { protocol, publicKey, name } = body as Record<string, unknown>;
  if (protocol !== HANDOFF_PROTOCOL || !publicKeyFrom(publicKey)) return undefined;
  const label = typeof name === "string" ? name.replace(/[^\w .()'-]/g, "").trim().slice(0, 40) : "";
  return { protocol: 1, publicKey: publicKey as string, name: label || "Computer" };
}

export function parseOfferStatus(body: unknown): HandoffOfferStatus | undefined {
  if (!body || typeof body !== "object") return undefined;
  const { status, sealed } = body as Record<string, unknown>;
  if (status === "waiting" || status === "declined" || status === "expired") return { status };
  if (status === "sealed" && sealed && typeof sealed === "object") {
    const { nonce, box } = sealed as Record<string, unknown>;
    if (typeof nonce === "string" && typeof box === "string") return { status, sealed: { nonce, box } };
  }
  return undefined;
}

/** The addresses of an IPv4 /24 except the device's own, nearest first. */
export function handoffScanAddresses(ownAddress: string): string[] {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ownAddress);
  if (!match || match.slice(1).some((part) => Number(part) > 255)) return [];
  const own = Number(match[4]);
  const base = `${match[1]}.${match[2]}.${match[3]}.`;
  const hosts: number[] = [];
  for (let host = 1; host < 255; host += 1) if (host !== own) hosts.push(host);
  hosts.sort((a, b) => Math.abs(a - own) - Math.abs(b - own) || a - b);
  return hosts.map((host) => base + host);
}
