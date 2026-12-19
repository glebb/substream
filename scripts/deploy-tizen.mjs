import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const ipv4Pattern = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/**
 * tizen3 and tizen6 name the two configured TVs. Both receive the same
 * package; the name only selects which address to install to.
 */
export function readDeviceIp({ device, environment = process.env, configurationPath }) {
  const variable = device === "tizen3" ? "TIZEN3_TV_IP" : "TIZEN6_TV_IP";
  if (environment[variable]) return environment[variable].trim();
  if (!existsSync(configurationPath)) return undefined;

  const line = readFileSync(configurationPath, "utf8")
    .split(/\r?\n/)
    .find((candidate) => candidate.trimStart().startsWith(`${variable}=`));
  return line?.slice(line.indexOf("=") + 1).trim() || undefined;
}

export function validateDeviceIp(value) {
  return Boolean(value && ipv4Pattern.test(value));
}

export function runStep(command, arguments_, options = {}) {
  const result = spawnSync(command, arguments_, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main() {
  const arguments_ = process.argv.slice(2);
  const reinstall = arguments_.includes("--reinstall");
  const [device, explicitIp] = arguments_.filter((argument) => argument !== "--reinstall");
  if (device !== "tizen3" && device !== "tizen6") {
    throw new Error("Usage: node scripts/deploy-tizen.mjs <tizen3|tizen6> [TV_IP] [--reinstall]");
  }

  const repositoryRoot = resolve(import.meta.dirname, "..");
  const configurationPath = resolve(repositoryRoot, ".tizen-devices.local");
  const targetIp = explicitIp || readDeviceIp({ device, configurationPath });
  if (!validateDeviceIp(targetIp)) {
    throw new Error(
      `Set ${device.toUpperCase()}_TV_IP in .tizen-devices.local or pass a valid IPv4 address after --.`,
    );
  }

  // Build, sign with Tizen Studio's CLI and install the private personal package.
  runStep(process.execPath, [resolve(repositoryRoot, "scripts", "tizen.mjs"), "package", "--personal"], { cwd: repositoryRoot });
  runStep(
    process.execPath,
    [resolve(repositoryRoot, "scripts", "launch-tizen-wgt.mjs"), targetIp, "--personal", ...(reinstall ? ["--reinstall"] : [])],
    { cwd: repositoryRoot },
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
