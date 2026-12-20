// Publishes a Substream release on GitHub (`npm run release`):
//
// - Substream.wgt, the clean, ready-signed Samsung Tizen package (Tizen Studio's CLI),
// - Substream.ipk, the clean LG webOS package (LG's ares-package),
// - the standalone TV helper for macOS, Windows and Linux,
// - SHA256SUMS listing every file, and SHA256SUMS.sig, the maintainer's
//   signature over it and the tag, which the TV helper checks before it
//   installs anything.
//
// It is published as a prerelease. Run it only when a release is wanted.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyPath, signReleaseSums } from "./release-signing.mjs";
import { checksumLine, packageTizen } from "./tizen.mjs";
import { packageWebos } from "./webos.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function capture(command, args) {
  const result = spawnSync(command, args, { cwd: projectRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}

/** Lines of SHA256SUMS: every published file, by its file name. */
export function releaseSums(files, read = readFileSync) {
  const names = files.map((file) => path.basename(file));
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate) throw new Error(`Two release files are both called ${duplicate}.`);
  return files.map((file) => checksumLine(file, read(file))).join("");
}

export function releaseNotes({ helpers }) {
  return [
    "Substream for Samsung Tizen TVs (Tizen 3.0 and later) and LG webOS TVs, ready to install on a TV in Developer Mode.",
    "",
    "- Substream.wgt: Samsung. Signed with the public Substream community author and the Tizen SDK's public distributor, so no Samsung certificate is needed.",
    "- Substream.ipk: LG. Installed through LG's Developer Mode app, which removes developer-installed apps when its session runs out.",
    ...(helpers ? [
      "",
      "Easiest installation: download substream-tv-helper for your computer (macOS, Windows or Linux). It finds Samsung and LG TVs, downloads and checks the right package, installs it and sends your settings to the TV. It needs neither Node.js, Tizen Studio nor LG's CLI.",
      "The helper executables are not signed with an Apple or Microsoft certificate, so macOS and Windows ask before the first run: https://github.com/glebb/substream/blob/main/services/tv-helper/README.md",
    ] : []),
    "Manual installation: https://github.com/glebb/substream/blob/main/tizen/README.md (Samsung), https://github.com/glebb/substream/blob/main/webos/README.md (LG)",
    "",
    "Check the downloads with SHA256SUMS. SHA256SUMS.sig is the maintainer's Ed25519 signature over it and this tag; the public key is certificates/substream-release-signing.pub, and the TV helper refuses releases without a valid signature.",
    "These are clean builds: they contain no playlist, API keys or companion address.",
  ].join("\n");
}

export async function release({ buildHelper } = {}) {
  const status = capture("git", ["status", "--porcelain"]);
  if (status.status !== 0 || status.stdout.trim()) {
    throw new Error("Commit or stash every change first: a release must match a pushed commit.");
  }
  const head = capture("git", ["rev-parse", "HEAD"]).stdout.trim();
  const pushed = capture("git", ["branch", "-r", "--contains", head]).stdout.trim();
  if (!pushed) throw new Error("Push the current commit first: the release tag points at it.");
  // The helper refuses unsigned releases, so check for the key before building.
  if (!existsSync(privateKeyPath())) {
    throw new Error(`No release signing key at ${privateKeyPath()}. See certificates/README.md#release-signing.`);
  }
  // Before the builds, which take minutes.
  const tag = `v${JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8")).version}`;
  if (capture("gh", ["release", "view", tag]).status === 0) {
    throw new Error(`Release ${tag} already exists. Raise the version in package.json for a new release.`);
  }

  const tizen = packageTizen({ personal: false });
  const webos = packageWebos();
  if (tizen.version !== webos.version) throw new Error("The Samsung and LG packages have different versions.");
  const helpers = buildHelper ? await buildHelper() : [];

  const stage = mkdtempSync(path.join(tmpdir(), "substream-release-"));
  try {
    const files = [tizen.file, webos.file, ...helpers].map((file) => {
      const copy = path.join(stage, path.basename(file));
      cpSync(file, copy);
      return copy;
    });
    const sums = path.join(stage, "SHA256SUMS");
    writeFileSync(sums, releaseSums(files));
    const signature = signReleaseSums(sums, tag);
    const result = spawnSync("gh", [
      "release", "create", tag, ...files, sums, signature,
      "--target", head, "--title", `Substream ${tizen.version}`, "--notes", releaseNotes({ helpers: helpers.length > 0 }), "--prerelease",
    ], { cwd: projectRoot, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`gh release create failed with status ${result.status}.`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 2) {
    console.error("Usage: npm run release");
    process.exit(2);
  }
  // Loaded only here: the TV helper bundles the packaging scripts, and must not pull in its own build tools.
  import(new URL("./build-tv-helper.mjs", import.meta.url).href)
    .then(({ buildTvHelper }) => release({ buildHelper: buildTvHelper }))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
