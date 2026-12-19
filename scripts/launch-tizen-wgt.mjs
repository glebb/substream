import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { PACKAGE_NAME, createTizenCliEnvironment, packageDirectory, tizenStudioCandidates } from "./tizen.mjs";

const ipv4Pattern = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const usage =
  "Usage: node scripts/launch-tizen-wgt.mjs <TV_IP> [--personal] [--reinstall]. TV_IP must be a valid IPv4 address, for example 192.168.1.50.";
const flags = ["--personal", "--reinstall"];

export function parseLaunchArguments(arguments_) {
  const reinstall = arguments_.includes("--reinstall");
  const personal = arguments_.includes("--personal");
  const positional = arguments_.filter((argument) => !flags.includes(argument));
  const unknownOption = positional.find((argument) => argument.startsWith("-"));
  if (unknownOption) throw new Error(`Unknown option ${unknownOption}. ${usage}`);
  const [targetIp, ...rest] = positional;
  if (!targetIp || !ipv4Pattern.test(targetIp) || rest.length > 0) throw new Error(usage);
  return { targetIp, reinstall, personal };
}

/**
 * The sdb locations, in order: an explicit SDB, Tizen Studio (TIZEN_STUDIO or
 * its default folders), then the copy the VS Code Tizen extension provisions.
 */
export function sdbCandidates({ environment = process.env, home = homedir(), platform = process.platform } = {}) {
  if (environment.SDB) return [environment.SDB];
  const executable = platform === "win32" ? "sdb.exe" : "sdb";
  const candidates = tizenStudioCandidates({ environment, home, platform })
    .map((studioRoot) => join(studioRoot, "tools", executable));
  candidates.push(resolve(home, "tizentv-tools", "sdb", executable));
  return candidates;
}

/**
 * The TV's installer can exit with status 0 and still print a failure such as
 * `install failed[118]`, so the output decides as well as the exit status.
 */
export function installFailure({ status, output }) {
  const failureText = /install failed\s*\[?\s*(-?\d+)?|failed to install/i.exec(output);
  if (status === 0 && !failureText) return undefined;
  const code = failureText?.[1];
  return { code: code === undefined ? undefined : Number(code) };
}

export function installFailureAdvice(failure) {
  const lines = ["Installation failed; the TV's full output is above."];
  if (failure.code === 118) {
    lines.push(
      "Error 118 is generic: it covers certificate rejection, an author mismatch with the installed app and manifest problems.",
    );
  }
  lines.push(
    "If Substream is already installed with a different author certificate, the TV refuses the update.",
    "Re-sign with the original author certificate, or rerun with --reinstall to remove the installed app first.",
    "--reinstall deletes the app's saved data on the TV (playlist, settings, favourites, resume points).",
  );
  return lines.join("\n");
}

function appId(tizenProject) {
  const manifest = readFileSync(resolve(tizenProject, "config.xml"), "utf8");
  const match = manifest.match(/<tizen:application\b[^>]*\bid=["']([^"']+)["']/);
  const value = match?.[1];
  if (!value || !/^[A-Za-z0-9_.-]+$/.test(value)) {
    throw new Error("Could not read a safe Tizen application ID from tizen/config.xml.");
  }
  return value;
}

function main() {
  const { targetIp, reinstall, personal } = parseLaunchArguments(process.argv.slice(2));

  const repositoryRoot = resolve(import.meta.dirname, "..");
  const tizenProject = resolve(repositoryRoot, "tizen");
  const packagePath = join(packageDirectory(repositoryRoot, personal), PACKAGE_NAME);
  const serial = `${targetIp}:26101`;
  const remoteDirectory = "/home/owner/share/tmp/sdk_tools/tmp/";

  if (!existsSync(packagePath)) {
    throw new Error(`Missing ${packagePath}. Run npm run package:tizen${personal ? ":personal" : ""} first.`);
  }
  const sdbPath = sdbCandidates().find((candidate) => existsSync(candidate));
  if (!sdbPath) {
    throw new Error(
      "Samsung's sdb tool is missing. Install Tizen Studio with CLI into ~/tizen-studio (see tizen/README.md), or set TIZEN_STUDIO or SDB.",
    );
  }

  const sdbEnvironment = createTizenCliEnvironment();

  function run(arguments_, { allowFailure = false } = {}) {
    const result = spawnSync(sdbPath, arguments_, { cwd: repositoryRoot, env: sdbEnvironment, stdio: "inherit" });
    if (result.error) throw result.error;
    if (!allowFailure && result.status !== 0) process.exit(result.status ?? 1);
    return result;
  }

  const packageName = PACKAGE_NAME;
  const installedAppId = appId(tizenProject);

  // Reuse an existing connection instead of asking SDB to
  // connect to the same TV again. Some SDB builds report this as "already
  // connected" but then fail to open the sync channel for the package push.
  const devices = spawnSync(sdbPath, ["devices"], {
    cwd: repositoryRoot,
    env: sdbEnvironment,
    encoding: "utf8",
  });
  if (devices.error) throw devices.error;
  const alreadyConnected = devices.status === 0 && devices.stdout
    .split(/\r?\n/)
    .some((line) => {
      const [deviceSerial, state] = line.trim().split(/\s+/);
      return deviceSerial === serial && state === "device";
    });
  if (!alreadyConnected) run(["connect", serial]);
  else console.log(`Using existing SDB connection to ${serial}.`);
  run(["-s", serial, "push", packagePath, remoteDirectory]);

  // Installing over the existing app keeps its saved data when the author
  // certificate matches. Removing it first is opt-in because that data
  // (playlist, settings, favourites, resume points) is lost.
  if (reinstall) {
    console.log(`Removing the installed ${installedAppId} first (--reinstall); its saved data on the TV is deleted.`);
    run(["-s", serial, "shell", "0", "vd_appuninstall", installedAppId], { allowFailure: true });
  }
  const install = spawnSync(
    sdbPath,
    ["-s", serial, "shell", "0", "vd_appinstall", installedAppId, remoteDirectory + packageName],
    { cwd: repositoryRoot, env: sdbEnvironment, encoding: "utf8" },
  );
  if (install.error) throw install.error;
  const installOutput = `${install.stdout ?? ""}${install.stderr ?? ""}`;
  process.stdout.write(installOutput);
  const failure = installFailure({ status: install.status, output: installOutput });
  if (failure) {
    console.error(installFailureAdvice(failure));
    process.exit(1);
  }

  const execution = run(["-s", serial, "shell", "0", "execute", installedAppId], { allowFailure: true });
  if (execution.status === 0) console.log(`Installed and launched ${packageName} on ${serial}.`);
  else console.log(`Installed ${packageName} on ${serial}. This TV rejected remote launch; open Substream from the TV Apps screen.`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
