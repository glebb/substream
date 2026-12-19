export const SIGNATURE_FORMAT: string;
export const PUBLIC_KEY_FILE: string;
export type ReleaseSignatureResult =
  | { ok: true; keyId: string }
  | { ok: false; reason: "invalid-tag" | "malformed-signature" | "tag-mismatch" | "unknown-key" | "bad-signature" };
export function privateKeyPath(environment?: Record<string, string | undefined>, home?: string): string;
export function keyId(publicKey: string | import("node:crypto").KeyObject): string;
export function signedMessage(sums: Uint8Array | string, tag: string): Buffer;
export function generateReleaseKey(): { privateKeyPem: string; publicKeyPem: string };
export function createSignature(sums: Uint8Array | string, tag: string, privateKey: string): string;
export function verifyReleaseSignature(options: {
  sums: Uint8Array | string;
  signatureText: string;
  tag: string;
  publicKeys: readonly string[];
}): ReleaseSignatureResult;
export function readPinnedPublicKey(file?: string): string;
export function signReleaseSums(
  sumsFile: string,
  tag: string,
  options?: { environment?: Record<string, string | undefined>; publicKeyFile?: string },
): string;
