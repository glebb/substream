/**
 * Builds the standalone Substream TV helper: one executable per platform that
 * needs neither Node.js nor this repository (`npm run package:tv-helper`).
 *
 * The helper is bundled into one script with esbuild and joined to the
 * official Node.js binary of each platform as a single executable application
 * (`node --build-sea`). The Node.js binaries come from nodejs.org and are
 * checked against that release's SHASUMS256.txt; they must be the version of
 * the Node.js running this script, because the embedded data is tied to it.
 *
 * macOS builds every target, since only it can sign the macOS executables (ad
 * hoc: the maintainer has no Apple Developer ID, so Gatekeeper still asks on
 * first run). Windows and Linux build their own target only, which is how the
 * executables are tried out on those systems.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const HELPER_OUTPUT_DIRECTORY = path.join(projectRoot, "services", "tv-helper", "packages");

/**
 * The platforms Samsung's sdb exists for. `archive` is where Node.js publishes
 * the binary, `member` the binary inside it, `asset` the file users download.
 */
export const HELPER_TARGETS = [
  { name: "macos-arm64", archive: "node-{v}-darwin-arm64.tar.gz", member: "node-{v}-darwin-arm64/bin/node", asset: "substream-tv-helper-macos-arm64.zip" },
  { name: "macos-x64", archive: "node-{v}-darwin-x64.tar.gz", member: "node-{v}-darwin-x64/bin/node", asset: "substream-tv-helper-macos-x64.zip" },
  { name: "linux-x64", archive: "node-{v}-linux-x64.tar.xz", member: "node-{v}-linux-x64/bin/node", asset: "substream-tv-helper-linux-x64.tar.gz" },
  { name: "windows-x64", archive: "win-x64/node.exe", member: undefined, asset: "substream-tv-helper-windows-x64.exe" },
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"], ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${args[0] ?? ""} failed with status ${result.status}.`);
}

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`Could not download ${url} (HTTP ${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}

/** The digest SHASUMS256.txt lists for a file of the Node.js release. */
export function nodeChecksum(sums, file) {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
    if (match && match[2] === file) return match[1];
  }
  return undefined;
}

/** The official Node.js binary for a target, downloaded once and checked on every use. */
async function nodeBinary(target, version, sums, cacheDirectory) {
  const archiveName = target.archive.replaceAll("{v}", version);
  const expected = nodeChecksum(sums, archiveName);
  if (!expected) throw new Error(`Node.js ${version} publishes no ${archiveName}.`);
  const archive = path.join(cacheDirectory, archiveName.replaceAll("/", "_"));
  const matches = () => existsSync(archive) && createHash("sha256").update(readFileSync(archive)).digest("hex") === expected;
  if (!matches()) {
    console.log(`Downloading Node.js ${version} for ${target.name}…`);
    writeFileSync(`${archive}.partial`, await download(`https://nodejs.org/dist/${version}/${archiveName}`));
    renameSync(`${archive}.partial`, archive);
    if (!matches()) {
      rmSync(archive, { force: true });
      throw new Error(`${archiveName} does not match Node.js's SHASUMS256.txt; it was not used.`);
    }
  }
  if (!target.member) return archive;
  const member = target.member.replaceAll("{v}", version);
  const extracted = path.join(cacheDirectory, `extracted-${target.name}`);
  rmSync(extracted, { recursive: true, force: true });
  mkdirSync(extracted, { recursive: true });
  run("tar", ["-xf", archive, "-C", extracted, member]);
  return path.join(extracted, member);
}

/** The helper and everything it imports as one CommonJS script. */
export async function bundleHelper(outputFile) {
  await build({
    entryPoints: [path.join(projectRoot, "services", "tv-helper", "standalone.ts")],
    outfile: outputFile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    legalComments: "none",
    logLevel: "warning",
    // ssh2's optional native add-ons: it loads them in a try block and uses
    // its JavaScript code without them, which is what the helper ships.
    external: ["*.node", "cpu-features"],
    // The bundled scripts decide from these whether they were started directly;
    // inside the helper none of them was, so they get a place that is no real
    // file. Windows only accepts a file address with a drive letter.
    banner: {
      js: [
        'const __substreamRoot = process.platform === "win32" ? "C:/substream-tv-helper" : "/substream-tv-helper";',
        'const __substreamUrl = "file://" + (process.platform === "win32" ? "/" : "") + __substreamRoot + "/bundle.js";',
        'const __substreamFile = __substreamRoot + "/bundle.js";',
      ].join("\n"),
    },
    define: {
      "import.meta.url": "__substreamUrl",
      "import.meta.filename": "__substreamFile",
      "import.meta.dirname": "__substreamRoot",
    },
  });
}

/** The target that runs on the computer doing the build. */
export function hostTarget(platform = process.platform, arch = process.arch) {
  const system = platform === "darwin" ? "macos" : platform === "win32" ? "windows" : platform;
  return HELPER_TARGETS.find((target) => target.name === `${system}-${arch}`);
}

/** What a computer can build: everything on macOS, its own target elsewhere. */
export function buildableTargets(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") return HELPER_TARGETS.map((target) => target.name);
  const host = hostTarget(platform, arch);
  return host ? [host.name] : [];
}

export async function buildTvHelper({ targets = buildableTargets(), outputDirectory = HELPER_OUTPUT_DIRECTORY } = {}) {
  const host = hostTarget();
  if (!host) throw new Error(`The standalone helper cannot be built on ${process.platform} ${process.arch}.`);
  const notHere = targets.filter((name) => HELPER_TARGETS.some((target) => target.name === name) && !buildableTargets().includes(name));
  if (notHere.length) throw new Error(`${notHere.join(", ")} can only be built on macOS; this computer builds ${host.name}.`);
  const selected = HELPER_TARGETS.filter((target) => targets.includes(target.name));
  const unknown = targets.filter((name) => !HELPER_TARGETS.some((target) => target.name === name));
  if (unknown.length || !selected.length) throw new Error(`Unknown target ${unknown.join(", ")}. Targets: ${HELPER_TARGETS.map((target) => target.name).join(", ")}.`);

  const version = process.version;
  const cacheDirectory = process.platform === "darwin"
    ? path.join(homedir(), "Library", "Caches", "Substream", "tv-helper-build", version)
    : path.join(process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "substream-tv-helper-build", version);
  mkdirSync(cacheDirectory, { recursive: true });
  const sums = (await download(`https://nodejs.org/dist/${version}/SHASUMS256.txt`)).toString("utf8");
  const workDirectory = mkdtempSync(path.join(tmpdir(), "substream-tv-helper-"));
  const assets = [];
  try {
    // Package managers' Node.js builds (Homebrew's, for one) cannot build these
    // executables, so the official binary for this computer does the building.
    const builder = await nodeBinary({ ...host, name: `builder-${host.name}` }, version, sums, cacheDirectory);
    const bundle = path.join(workDirectory, "bundle.cjs");
    await bundleHelper(bundle);
    rmSync(outputDirectory, { recursive: true, force: true });
    mkdirSync(outputDirectory, { recursive: true });
    for (const target of selected) {
      const windows = target.name.startsWith("windows");
      const stage = path.join(workDirectory, target.name);
      mkdirSync(stage, { recursive: true });
      const executable = path.join(stage, windows ? "substream-tv-helper.exe" : "substream-tv-helper");
      const config = path.join(stage, "sea-config.json");
      writeFileSync(config, JSON.stringify({
        main: bundle,
        executable: await nodeBinary(target, version, sums, cacheDirectory),
        output: executable,
        disableExperimentalSEAWarning: true,
        // Code cache and snapshots only load on the platform that made them.
        useCodeCache: false,
        useSnapshot: false,
        assets: { "ui.html": path.join(projectRoot, "services", "tv-helper", "ui.html") },
      }));
      run(builder, ["--build-sea", config]);
      rmSync(config);
      const asset = path.join(outputDirectory, target.asset);
      if (target.name.startsWith("macos")) {
        // Changing the binary voids Node.js's signature, and macOS runs no unsigned code on Apple Silicon.
        run("codesign", ["--sign", "-", "--force", executable]);
        chmodSync(executable, 0o755);
        // A zip keeps the executable bit through a browser download.
        run("zip", ["-q", "-j", "-X", asset, executable]);
      } else if (windows) {
        cpSync(executable, asset);
      } else {
        chmodSync(executable, 0o755);
        run("tar", ["-czf", asset, "-C", stage, path.basename(executable)]);
      }
      assets.push(asset);
      console.log(`Created ${path.relative(projectRoot, asset)}.`);
    }
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
  return assets;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targets = process.argv.slice(2);
  buildTvHelper(targets.length ? { targets } : {}).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
