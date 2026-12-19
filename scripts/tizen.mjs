// Samsung Tizen packaging with Tizen Studio's `tizen` CLI.
//
//   node scripts/tizen.mjs package             clean, ready-signed tizen/packages/Substream.wgt
//   node scripts/tizen.mjs package --personal  private build with .env defaults, tizen/personal-packages/
//   node scripts/tizen.mjs release             clean package, then a GitHub prerelease with it
//
// Packages are signed with the deliberately public community author in
// certificates/ and the SDK's public distributor, so they install on Developer
// Mode TVs without a Samsung account or DUID. See certificates/README.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { privateKeyPath, signReleaseSums } from "./release-signing.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const PACKAGE_NAME = "Substream.wgt";
export const COMMUNITY_AUTHOR = Object.freeze({
  file: path.join("certificates", "substream-community-author.p12"),
  // Deliberately public, like the key itself. Not a secret.
  password: "substream-community",
});
// Published with the SDK: the password of its public distributor P12.
export const SDK_DISTRIBUTOR_PASSWORD = "tizenpkcs12passfordsigner";
const PROFILE_NAME = "SubstreamSigning";

// Files a clean package must not contain, wherever they sit in the archive.
const forbiddenEntry = /(^|\/)(\.env(\..*)?|\.local|\.tizen-devices\.local|[^/]*\.p12|[^/]*\.wgt|tizen_web_project\.yaml|Debug)(\/|$)/;
const requiredEntries = ["config.xml", "icon.png", "dist/index.html", "author-signature.xml", "signature1.xml"];
// .env keys whose values must never appear in a clean package.
const privateKeys = [
  "IPTV_M3U_URL",
  "OPENSUBTITLES_API_KEY",
  "OPENSUBTITLES_USERNAME",
  "OPENSUBTITLES_PASSWORD",
  "TMDB_API_READ_ACCESS_TOKEN",
  "TMDB_API_KEY",
  "COMPANION_SERVER_URL",
  "LIVE_SUBTITLE_RELAY_URL",
  "LIVE_SUBTITLE_RELAY_TOKEN",
];

/**
 * Tizen Studio's tools need runtime paths, not app settings: `npm run deploy`
 * loads .env into the environment, so only these names reach `tizen` and `sdb`.
 */
export function createTizenCliEnvironment(environment = process.env) {
  const names = [
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM",
    "TMPDIR", "TMP", "TEMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot",
    "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC", "HOMEDRIVE", "HOMEPATH",
  ];
  return Object.fromEntries(names.filter((name) => environment[name] !== undefined).map((name) => [name, environment[name]]));
}

export function tizenStudioCandidates({ environment = process.env, home = homedir(), platform = process.platform } = {}) {
  if (environment.TIZEN_STUDIO) return [environment.TIZEN_STUDIO];
  const candidates = [path.join(home, "tizen-studio")];
  if (platform === "win32") candidates.push("C:\\tizen-studio");
  return candidates;
}

export function tizenCliPath(studioRoot, platform = process.platform) {
  return path.join(studioRoot, "tools", "ide", "bin", platform === "win32" ? "tizen.bat" : "tizen");
}

export function findTizenStudio(options) {
  const root = tizenStudioCandidates(options).find((candidate) => existsSync(tizenCliPath(candidate, options?.platform)));
  if (!root) {
    throw new Error(
      "Tizen Studio's CLI is missing. Install Tizen Studio with CLI into ~/tizen-studio (see tizen/README.md), or set TIZEN_STUDIO to its folder.",
    );
  }
  return root;
}

export function packageDirectory(root, personal) {
  return path.join(root, "tizen", personal ? "personal-packages" : "packages");
}

/** Tizen versions are three numbers: 0-255, 0-255 and 0-65535. */
export function stampConfigVersion(xml, version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match || Number(match[1]) > 255 || Number(match[2]) > 255 || Number(match[3]) > 65535) {
    throw new Error(`package.json version ${version} is not a valid Tizen version (major.minor.patch, at most 255.255.65535).`);
  }
  const widget = /(<widget\b[^>]*?\bversion=")[^"]*(")/;
  if (!widget.test(xml)) throw new Error("tizen/config.xml has no widget version attribute.");
  return xml.replace(widget, `$1${version}$2`);
}

/**
 * The signing identity: the public community author and the SDK distributor,
 * unless an author or a distributor P12 (for example a Samsung distributor for
 * firmware that requires one) is given with its password.
 */
export function signingIdentity({ environment = process.env, root = projectRoot, studioRoot }) {
  const pair = (fileKey, passwordKey) => {
    const file = environment[fileKey];
    const password = environment[passwordKey];
    if (!file && !password) return undefined;
    if (!file || !password) throw new Error(`Set both ${fileKey} and ${passwordKey}, or neither.`);
    if (!existsSync(file)) throw new Error(`${fileKey} does not point to a file.`);
    return { file: path.resolve(file), password };
  };
  const author = pair("TIZEN_AUTHOR_P12", "TIZEN_AUTHOR_PASSWORD")
    ?? { file: path.join(root, COMMUNITY_AUTHOR.file), password: COMMUNITY_AUTHOR.password, community: true };
  const distributor = pair("TIZEN_DISTRIBUTOR_P12", "TIZEN_DISTRIBUTOR_PASSWORD")
    ?? {
      file: path.join(studioRoot, "tools", "certificate-generator", "certificates", "distributor", "tizen-distributor-signer.p12"),
      password: SDK_DISTRIBUTOR_PASSWORD,
      sdkPublic: true,
    };
  if (!existsSync(author.file)) throw new Error(`Missing author certificate ${author.file}.`);
  if (!existsSync(distributor.file)) throw new Error(`Missing distributor certificate ${distributor.file}. Reinstall Tizen Studio with CLI.`);
  return { author, distributor };
}

export function auditWgtEntries(entries) {
  const missing = requiredEntries.filter((entry) => !entries.includes(entry));
  if (missing.length) throw new Error(`Package is missing ${missing.join(", ")}.`);
  const forbidden = entries.filter((entry) => forbiddenEntry.test(entry));
  if (forbidden.length) throw new Error(`Package contains files that must not be shipped: ${forbidden.join(", ")}.`);
  return entries;
}

/** Values worth searching for: long enough not to match by chance. */
export function privateValues(environmentFiles) {
  const values = [];
  for (const variables of environmentFiles) {
    for (const key of privateKeys) {
      const value = variables[key]?.trim();
      if (!value) continue;
      values.push({ key, value });
      if (key === "COMPANION_SERVER_URL" || key.endsWith("_URL")) {
        try {
          const host = new URL(value).hostname;
          // Only addresses and names that are not generic placeholders.
          if (host && host !== "localhost" && !host.endsWith(".example")) values.push({ key: `${key} host`, value: host });
        } catch { /* not a URL: the full value is still checked */ }
      }
    }
  }
  return values.filter(({ value }) => value.length >= 6);
}

/** Names (never values) of private settings found in the package's files. */
export function findPrivateValues(files, values) {
  const found = new Set();
  for (const { content } of files) {
    for (const { key, value } of values) {
      if (content.includes(value)) found.add(key);
    }
  }
  return [...found];
}

export function checksumLine(file, content) {
  return `${createHash("sha256").update(content).digest("hex")}  ${path.basename(file)}\n`;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: projectRoot, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${args[0] ?? ""} failed with status ${result.status}.`);
  return result;
}

function capture(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: projectRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.error) throw result.error;
  return result;
}

function readEnvironmentFile(file) {
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
}

/**
 * The Vite environment for a package: exactly one of the clean (public) and
 * personal modes, and never a development-only preview switch.
 */
export function createTizenBuildEnvironment(environment, personal) {
  const build = { ...environment, TIZEN_BUILD: "1" };
  for (const name of ["PERSONAL_BUILD", "PUBLIC_BUILD", "CHROMIUM47_PREVIEW", "CSS47", "WEBOS_BUILD", "ANDROID_BUILD"]) delete build[name];
  // A clean build ignores every private default; a personal one embeds them.
  if (personal) build.PERSONAL_BUILD = "1";
  else build.PUBLIC_BUILD = "1";
  return build;
}

function buildWebAssets(outDir, personal) {
  const vite = path.join(projectRoot, "node_modules", "vite", "bin", "vite.js");
  run(process.execPath, [vite, "build", "--outDir", outDir, "--emptyOutDir"], { env: createTizenBuildEnvironment(process.env, personal) });
}

/**
 * Sign with a profile in a private temporary profiles.xml, so the CLI's own
 * profiles are left alone. The CLI configuration is restored afterwards.
 */
function signPackage({ cli, identity, stageDir, outputDir, workDir }) {
  const env = createTizenCliEnvironment();
  const listed = capture(cli, ["cli-config", "-l"], { env }).stdout ?? "";
  const previous = listed.split(/\r?\n/).find((line) => line.startsWith("profiles.path="))?.slice("profiles.path=".length);
  const profiles = path.join(workDir, "profiles.xml");
  const quiet = { env, stdio: ["ignore", "pipe", "pipe"] };
  try {
    run(cli, ["cli-config", `profiles.path=${profiles}`], quiet);
    const added = capture(cli, [
      "security-profiles", "add", "-f", "-n", PROFILE_NAME,
      "-a", identity.author.file, "-p", identity.author.password,
      "-d", identity.distributor.file, "-dp", identity.distributor.password,
    ], { env });
    // The CLI can exit 0 after failing, so check the profile it wrote.
    if (added.status !== 0 || !existsSync(profiles) || !readFileSync(profiles, "utf8").includes(`name="${PROFILE_NAME}"`)) {
      throw new Error("Tizen CLI could not create the signing profile. Check the certificate files and passwords.");
    }
    const packaged = capture(cli, ["package", "-t", "wgt", "-s", PROFILE_NAME, "-o", outputDir, "--", stageDir], { env });
    const output = `${packaged.stdout ?? ""}${packaged.stderr ?? ""}`;
    // The community and SDK passwords are public; a configured one is not.
    const secrets = [identity.author, identity.distributor]
      .filter((item) => !item.community && !item.sdkPublic)
      .map((item) => item.password);
    const redacted = secrets.reduce((text, secret) => text.split(secret).join("[redacted]"), output);
    process.stdout.write(redacted);
    if (packaged.status !== 0) throw new Error("Tizen CLI packaging failed; its output is above.");
  } finally {
    if (previous) capture(cli, ["cli-config", `profiles.path=${previous}`], { env });
    else capture(cli, ["cli-config", "-d", "profiles.path"], { env });
  }
}

function readArchive(file) {
  const listing = capture("unzip", ["-Z1", file]);
  if (listing.status !== 0) throw new Error(`Could not read ${file}.`);
  const entries = listing.stdout.split(/\r?\n/).filter(Boolean);
  return {
    entries,
    files: entries.filter((entry) => !entry.endsWith("/")).map((entry) => ({
      entry,
      content: capture("unzip", ["-p", file, entry], { encoding: "latin1" }).stdout ?? "",
    })),
  };
}

export function packageTizen({ personal = false } = {}) {
  const studioRoot = findTizenStudio();
  const cli = tizenCliPath(studioRoot);
  const identity = signingIdentity({ studioRoot });
  const version = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8")).version;
  const outputDir = packageDirectory(projectRoot, personal);
  const workDir = mkdtempSync(path.join(tmpdir(), "substream-tizen-"));
  try {
    const stageDir = path.join(workDir, "app");
    const signedDir = path.join(workDir, "signed");
    mkdirSync(signedDir, { recursive: true });
    buildWebAssets(path.join(stageDir, "dist"), personal);
    writeFileSync(path.join(stageDir, "config.xml"), stampConfigVersion(readFileSync(path.join(projectRoot, "tizen", "config.xml"), "utf8"), version));
    cpSync(path.join(projectRoot, "tizen", "icon.png"), path.join(stageDir, "icon.png"));

    signPackage({ cli, identity, stageDir, outputDir: signedDir, workDir });
    const signed = path.join(signedDir, PACKAGE_NAME);
    if (!existsSync(signed)) throw new Error(`Tizen CLI did not produce ${PACKAGE_NAME}.`);

    const { entries, files } = readArchive(signed);
    auditWgtEntries(entries);
    if (!personal) {
      const values = privateValues([
        readEnvironmentFile(path.join(projectRoot, ".env")),
        readEnvironmentFile(path.join(projectRoot, ".env.live-relay")),
      ]);
      const leaked = findPrivateValues(files, values);
      if (leaked.length) throw new Error(`Clean package contains private settings (${leaked.join(", ")}); it was not saved.`);
    }

    rmSync(outputDir, { recursive: true, force: true });
    mkdirSync(outputDir, { recursive: true });
    const destination = path.join(outputDir, PACKAGE_NAME);
    cpSync(signed, destination);
    const content = readFileSync(destination);
    writeFileSync(path.join(outputDir, "SHA256SUMS"), checksumLine(destination, content));
    const signer = identity.author.community ? "public community author" : "configured author";
    const distributor = identity.distributor.sdkPublic ? "SDK public distributor" : "configured distributor";
    console.log(`Created ${path.relative(projectRoot, destination)} (${version}, ${personal ? "personal" : "clean"}, ${signer}, ${distributor}).`);
    if (personal) console.log("This package embeds your .env defaults: keep it private.");
    return { file: destination, version };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Publishes the Tizen package and, when `buildHelper` is given, the standalone
 * TV helper executables it returns. SHA256SUMS lists every file, so the
 * maintainer's signature over it covers the helper downloads too.
 */
export async function releaseTizen({ buildHelper } = {}) {
  const status = capture("git", ["status", "--porcelain"]);
  if (status.status !== 0 || status.stdout.trim()) {
    throw new Error("Commit or stash every change first: a release must match a pushed commit.");
  }
  const head = capture("git", ["rev-parse", "HEAD"]).stdout.trim();
  const pushed = capture("git", ["branch", "-r", "--contains", head]).stdout.trim();
  if (!pushed) throw new Error("Push the current commit first: the release tag points at it.");
  // Installers refuse unsigned releases, so check for the key before building.
  if (!existsSync(privateKeyPath())) {
    throw new Error(`No release signing key at ${privateKeyPath()}. See certificates/README.md#release-signing.`);
  }

  // Before the builds, which take minutes.
  const tag = `v${JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8")).version}`;
  if (capture("gh", ["release", "view", tag]).status === 0) {
    throw new Error(`Release ${tag} already exists. Raise the version in package.json for a new release.`);
  }

  const { file, version } = packageTizen({ personal: false });
  const sums = path.join(path.dirname(file), "SHA256SUMS");
  const helpers = buildHelper ? await buildHelper() : [];
  for (const helper of helpers) appendFileSync(sums, checksumLine(helper, readFileSync(helper)));
  const signature = signReleaseSums(sums, tag);
  const notes = [
    "Ready-signed Substream package for Samsung Tizen TVs (Tizen 3.0 and later).",
    "",
    "Signed with the public Substream community author and the Tizen SDK's public distributor: no Samsung certificate is needed, but the TV must be in Developer Mode.",
    ...(helpers.length ? [
      "",
      "Easiest installation: download substream-tv-helper for your computer (macOS, Windows or Linux). It finds the TV, downloads and checks this package, installs it and sends your settings to the TV. It needs neither Node.js nor Tizen Studio.",
      "The helper executables are not signed with an Apple or Microsoft certificate, so macOS and Windows ask before the first run: https://github.com/glebb/substream/blob/main/services/tv-helper/README.md",
    ] : []),
    "Manual installation: https://github.com/glebb/substream/blob/main/tizen/README.md",
    "",
    "Check the download with SHA256SUMS. SHA256SUMS.sig is the maintainer's Ed25519 signature over it and this tag; the public key is certificates/substream-release-signing.pub, and the companion installer refuses releases without a valid signature.",
    "This is a clean build: it contains no playlist, API keys or companion address.",
  ].join("\n");
  run("gh", [
    "release", "create", tag, file, sums, signature, ...helpers,
    "--target", head, "--title", `Substream ${version}`, "--notes", notes, "--prerelease",
  ]);
}

async function main(args) {
  const [command, ...rest] = args;
  const personal = rest.includes("--personal");
  const unknown = rest.filter((argument) => argument !== "--personal");
  if (unknown.length || (command === "release" && personal)) throw new Error("Usage: node scripts/tizen.mjs <package [--personal]|release>");
  if (command === "package") packageTizen({ personal });
  else if (command === "release") {
    // Loaded only here: the TV helper bundles this file, and must not pull in its own build tools.
    const { buildTvHelper } = await import(new URL("./build-tv-helper.mjs", import.meta.url).href);
    await releaseTizen({ buildHelper: buildTvHelper });
  }
  else throw new Error("Usage: node scripts/tizen.mjs <package [--personal]|release>");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
