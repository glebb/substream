// Ed25519 signatures for published releases.
//
//   node scripts/release-signing.mjs keygen                      create the maintainer key (once)
//   node scripts/release-signing.mjs sign <SHA256SUMS> --tag vX   write <SHA256SUMS>.sig
//   node scripts/release-signing.mjs verify <SHA256SUMS> --tag vX check it against the pinned key
//
// The package author key is deliberately public (certificates/README.md), and
// SHA256SUMS sits in the same release as the package, so neither says who
// published a download. This signature does: only the maintainer holds the
// private key, which lives outside the repository. Installers (the companion
// helper) pin the public key in certificates/ and refuse unsigned releases.
//
// The signed message binds the release tag, so a validly signed older release
// cannot be presented under a newer tag.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const SIGNATURE_FORMAT = "substream-release-signature v1";
const MESSAGE_PREFIX = "substream-release v1\n";
export const PUBLIC_KEY_FILE = path.join(projectRoot, "certificates", "substream-release-signing.pub");
const TAG_PATTERN = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Where the maintainer's private key is kept: outside the repository. */
export function privateKeyPath(environment = process.env, home = homedir()) {
  return environment.SUBSTREAM_RELEASE_KEY || path.join(home, ".config", "substream", "release-signing", "ed25519-private.pem");
}

/** Short identifier of a public key: the first 16 hex digits of the SHA-256 of its DER encoding. */
export function keyId(publicKey) {
  const key = typeof publicKey === "object" && publicKey?.type === "public" ? publicKey : createPublicKey(publicKey);
  const der = key.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

function assertTag(tag) {
  if (typeof tag !== "string" || !TAG_PATTERN.test(tag)) throw new Error(`Release tag ${JSON.stringify(tag)} is not of the form vMAJOR.MINOR.PATCH.`);
}

/** The exact bytes that are signed: a fixed prefix, the tag, then SHA256SUMS unchanged. */
export function signedMessage(sums, tag) {
  assertTag(tag);
  return Buffer.concat([Buffer.from(`${MESSAGE_PREFIX}tag: ${tag}\n`, "utf8"), Buffer.from(sums)]);
}

export function generateReleaseKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

export function createSignature(sums, tag, privateKey) {
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("The release signing key must be an Ed25519 key.");
  const signature = sign(null, signedMessage(sums, tag), key).toString("base64");
  return `${SIGNATURE_FORMAT}\nkey: ${keyId(createPublicKey(key))}\ntag: ${tag}\nsignature: ${signature}\n`;
}

function parseSignature(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n").filter((line) => line !== "");
  if (lines[0] !== SIGNATURE_FORMAT) return null;
  const fields = {};
  for (const line of lines.slice(1)) {
    const separator = line.indexOf(": ");
    if (separator <= 0) return null;
    const name = line.slice(0, separator);
    if (fields[name] !== undefined) return null;
    fields[name] = line.slice(separator + 2);
  }
  if (!fields.key || !fields.tag || !fields.signature || Object.keys(fields).length !== 3) return null;
  return fields;
}

/**
 * Checks a release's SHA256SUMS against its signature file and the pinned
 * public keys. Every failure is reported as a reason, never thrown, so an
 * installer can refuse the release and say why.
 */
export function verifyReleaseSignature({ sums, signatureText, tag, publicKeys }) {
  try {
    assertTag(tag);
  } catch {
    return { ok: false, reason: "invalid-tag" };
  }
  const fields = parseSignature(signatureText);
  if (!fields) return { ok: false, reason: "malformed-signature" };
  if (fields.tag !== tag) return { ok: false, reason: "tag-mismatch" };
  const key = publicKeys.find((candidate) => keyId(candidate) === fields.key);
  if (!key) return { ok: false, reason: "unknown-key" };
  const signature = Buffer.from(fields.signature, "base64");
  if (signature.length !== 64 || signature.toString("base64") !== fields.signature) return { ok: false, reason: "malformed-signature" };
  return verify(null, signedMessage(sums, tag), createPublicKey(key), signature)
    ? { ok: true, keyId: fields.key }
    : { ok: false, reason: "bad-signature" };
}

export function readPinnedPublicKey(file = PUBLIC_KEY_FILE) {
  if (!existsSync(file)) throw new Error(`The pinned release public key ${path.relative(projectRoot, file)} is missing.`);
  return readFileSync(file, "utf8");
}

/** Signs SHA256SUMS for a tag, writes SHA256SUMS.sig next to it and checks it against the pinned key. */
export function signReleaseSums(sumsFile, tag, { environment = process.env, publicKeyFile = PUBLIC_KEY_FILE } = {}) {
  const keyFile = privateKeyPath(environment);
  if (!existsSync(keyFile)) {
    throw new Error(`No release signing key at ${keyFile}. Create one with "node scripts/release-signing.mjs keygen" or set SUBSTREAM_RELEASE_KEY.`);
  }
  const sums = readFileSync(sumsFile);
  const signatureText = createSignature(sums, tag, readFileSync(keyFile, "utf8"));
  const result = verifyReleaseSignature({ sums, signatureText, tag, publicKeys: [readPinnedPublicKey(publicKeyFile)] });
  if (!result.ok) {
    throw new Error(`The release signing key does not match the pinned public key (${result.reason}); nothing was signed.`);
  }
  const signatureFile = `${sumsFile}.sig`;
  writeFileSync(signatureFile, signatureText);
  return signatureFile;
}

function keygen(environment) {
  const keyFile = privateKeyPath(environment);
  if (existsSync(keyFile)) throw new Error(`${keyFile} already exists; refusing to replace the release signing key.`);
  const { privateKeyPem, publicKeyPem } = generateReleaseKey();
  mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, privateKeyPem, { mode: 0o600, flag: "wx" });
  if (!existsSync(PUBLIC_KEY_FILE)) writeFileSync(PUBLIC_KEY_FILE, publicKeyPem, { flag: "wx" });
  console.log(`Created the private release key at ${keyFile}. Back it up offline; it is not in the repository.`);
  console.log(existsSync(PUBLIC_KEY_FILE) && readFileSync(PUBLIC_KEY_FILE, "utf8") === publicKeyPem
    ? `Pinned its public key in ${path.relative(projectRoot, PUBLIC_KEY_FILE)} (key ${keyId(publicKeyPem)}).`
    : `${path.relative(projectRoot, PUBLIC_KEY_FILE)} already pins another key; add key ${keyId(publicKeyPem)} there deliberately if it should be trusted.`);
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function main(args, environment = process.env) {
  const [command, file] = args;
  const tag = option(args, "--tag");
  if (command === "keygen") return keygen(environment);
  if (command === "sign" && file && tag) {
    console.log(`Signed ${path.basename(file)} for ${tag}: ${path.relative(process.cwd(), signReleaseSums(file, tag, { environment }))}`);
    return;
  }
  if (command === "verify" && file && tag) {
    const result = verifyReleaseSignature({
      sums: readFileSync(file),
      signatureText: readFileSync(`${file}.sig`, "utf8"),
      tag,
      publicKeys: [readPinnedPublicKey()],
    });
    if (!result.ok) throw new Error(`Release signature check failed: ${result.reason}.`);
    console.log(`Signature valid for ${tag} (key ${result.keyId}).`);
    return;
  }
  throw new Error("Usage: node scripts/release-signing.mjs <keygen | sign <SHA256SUMS> --tag vX.Y.Z | verify <SHA256SUMS> --tag vX.Y.Z>");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
