/**
 * Installs a verified package on a TV in Developer Mode with Samsung's sdb,
 * as scripts/launch-tizen-wgt.mjs does from the command line: connect, push,
 * install (reading the installer's text, since it can report a failure and
 * still exit 0), then launch.
 *
 * sdb receives only the runtime environment allowlist, never app settings.
 */
import { spawn } from "node:child_process";
import { installFailure } from "../../scripts/launch-tizen-wgt.mjs";
import { createTizenCliEnvironment } from "../../scripts/tizen.mjs";
import { isIpv4, SDB_PORT } from "./discovery.ts";
import { SUBSTREAM_APP_ID } from "./pins.ts";
import { findSdb } from "./sdb.ts";

const REMOTE_DIRECTORY = "/home/owner/share/tmp/sdk_tools/tmp/";
const REMOTE_PACKAGE = `${REMOTE_DIRECTORY}Substream.wgt`;

export type InstallStep = "connect" | "push" | "uninstall" | "install" | "launch";
export type InstallFailureReason = "sdb-missing" | "sdb-cannot-run" | "invalid-address" | "connect-failed" | "push-failed" | "author-or-certificate" | "install-failed";

export class InstallError extends Error {
  readonly reason: InstallFailureReason;
  readonly code: number | undefined;
  constructor(reason: InstallFailureReason, code?: number) {
    super(reason);
    this.reason = reason;
    this.code = code;
  }
}

export type CommandResult = { status: number | null; output: string };
export type RunCommand = (executable: string, args: readonly string[]) => Promise<CommandResult>;

export const runCommand: RunCommand = (executable, args) => new Promise((resolve, reject) => {
  const child = spawn(executable, args, { env: createTizenCliEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const append = (chunk: Buffer) => {
    // TV installer output is progress text; keep the tail only.
    output = (output + chunk.toString("utf8")).slice(-64 * 1024);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  const timer = setTimeout(() => child.kill("SIGKILL"), 5 * 60_000);
  child.once("error", (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once("close", (status) => {
    clearTimeout(timer);
    resolve({ status, output });
  });
});

/** Whether `sdb devices` lists the serial as a connected device. */
export function listsDevice(output: string, serial: string): boolean {
  return output.split(/\r?\n/).some((line) => {
    const [deviceSerial, state] = line.trim().split(/\s+/);
    return deviceSerial === serial && state === "device";
  });
}

// Installs share one sdb server: run them one at a time.
let queue: Promise<unknown> = Promise.resolve();

export function installPackage(options: {
  ip: string;
  file: string;
  reinstall: boolean;
  onStep?: (step: InstallStep, output?: string) => void;
  sdbPath?: string;
  run?: RunCommand;
}): Promise<{ launched: boolean; output: string }> {
  const task = queue.then(() => install(options));
  queue = task.catch(() => undefined);
  return task;
}

async function install({ ip, file, reinstall, onStep, sdbPath = findSdb(), run = runCommand }: Parameters<typeof installPackage>[0]) {
  if (!isIpv4(ip)) throw new InstallError("invalid-address");
  if (!sdbPath) throw new InstallError("sdb-missing");
  const serial = `${ip}:${SDB_PORT}`;
  // sdb is an Intel program: it cannot start on an Apple Silicon Mac without Rosetta.
  const sdb = (args: readonly string[]) => run(sdbPath, args).catch(() => { throw new InstallError("sdb-cannot-run"); });

  onStep?.("connect");
  // Reuse an existing connection: some sdb builds fail the later push after
  // reconnecting to a TV that is already connected.
  if (!listsDevice((await sdb(["devices"])).output, serial)) {
    const connected = await sdb(["connect", serial]);
    if (!listsDevice((await sdb(["devices"])).output, serial)) {
      throw new InstallError("connect-failed", connected.status ?? undefined);
    }
  }

  onStep?.("push");
  const pushed = await sdb(["-s", serial, "push", file, REMOTE_PACKAGE]);
  if (pushed.status !== 0 || /error|failed/i.test(pushed.output)) throw new InstallError("push-failed");

  if (reinstall) {
    // Deletes the app's saved data on the TV; the UI asks before choosing this.
    onStep?.("uninstall");
    await sdb(["-s", serial, "shell", "0", "vd_appuninstall", SUBSTREAM_APP_ID]);
  }

  onStep?.("install");
  const installed = await sdb(["-s", serial, "shell", "0", "vd_appinstall", SUBSTREAM_APP_ID, REMOTE_PACKAGE]);
  const failure = installFailure({ status: installed.status, output: installed.output });
  if (failure) {
    throw new InstallError(failure.code === 118 ? "author-or-certificate" : "install-failed", failure.code);
  }

  onStep?.("launch", installed.output);
  const launched = await sdb(["-s", serial, "shell", "0", "execute", SUBSTREAM_APP_ID]);
  return { launched: launched.status === 0 && !/fail|error/i.test(launched.output), output: installed.output };
}
