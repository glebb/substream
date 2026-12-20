/**
 * Substream TV helper: finds Samsung and LG TVs on this network, downloads
 * the latest signed Substream release from GitHub, verifies it and installs it.
 *
 *   npm run tv-helper                          open the helper in the browser
 *   npm run tv-helper -- --no-open             only print its address
 *   npm run tv-helper -- --port 8795           use a fixed local port
 *   npm run tv-helper -- --package <file>      also offer a locally built .wgt or .ipk (repeatable)
 *   npm run tv-helper -- --self-test           check that the helper works on this computer, then exit
 */
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { utils as sshUtils } from "ssh2";
import { runCommand } from "./install.ts";
import { localPackagePlatform, type TvPlatform } from "./release.ts";
import { ensureSdb } from "./sdb.ts";
import { createHelperServer } from "./server.ts";
import { openDeveloperKey } from "./webos-install.ts";

export function parseArguments(args: readonly string[]): { port: number; open: boolean; localPackages?: Partial<Record<TvPlatform, string>>; selfTest?: true } {
  let port = 0;
  let open = true;
  let selfTest = false;
  const localPackages: Partial<Record<TvPlatform, string>> = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--no-open") open = false;
    else if (argument === "--self-test") selfTest = true;
    else if (argument === "--port") {
      port = Number(args[++index]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port needs a number from 1 to 65535.");
    } else if (argument === "--package") {
      const file = args[++index];
      const platform = file ? localPackagePlatform(file) : undefined;
      if (!file || !platform || !existsSync(file)) throw new Error("--package needs an existing .wgt (Samsung) or .ipk (LG) file.");
      if (localPackages[platform]) throw new Error(`--package was given two ${path.extname(file)} files.`);
      localPackages[platform] = path.resolve(file);
    } else throw new Error(`Unknown option ${argument}. Options: --port <n>, --package <file.wgt|file.ipk>, --no-open, --self-test.`);
  }
  return { port, open, ...(Object.keys(localPackages).length ? { localPackages } : {}), ...(selfTest ? { selfTest: true as const } : {}) };
}

function openInBrowser(url: string) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
      : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

/**
 * Checks the parts that differ between computers: that the helper's page is
 * served, that Samsung's sdb is there (downloading it when it is not) and
 * starts, and that LG installs' key handling and SSH client work in this
 * build. It contacts no TV. Used after building the standalone executables.
 */
export async function selfTest(write: (line: string) => void = (line) => { process.stdout.write(`${line}\n`); }): Promise<boolean> {
  let passed = true;
  const check = (name: string, ok: boolean, detail: string) => {
    if (!ok) passed = false;
    write(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
  };
  const { server } = createHelperServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const page = await (await fetch(`http://127.0.0.1:${address && typeof address === "object" ? address.port : 0}/`)).text();
    check("page", page.includes("<title>Substream TV helper</title>"), `${page.length} characters served on 127.0.0.1`);
  } catch {
    check("page", false, "the helper's page could not be served");
  } finally {
    server.close();
    server.closeAllConnections();
  }
  try {
    const sdb = await ensureSdb();
    const version = await runCommand(sdb, ["version"]);
    const line = version.output.trim().split(/\r?\n/)[0] ?? "";
    check("sdb", version.status === 0 && /Smart Development Bridge/i.test(line), `${line || "no output"} (${sdb})`);
  } catch (error) {
    check("sdb", false, error instanceof Error ? error.message : "could not be started");
  }
  try {
    // An LG key server hands out a passphrase-protected RSA key: open one and read it as ssh2 would.
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const encrypted = privateKey.export({ type: "pkcs1", format: "pem", cipher: "aes-128-cbc", passphrase: "SELFTEST" }).toString();
    const parsed = sshUtils.parseKey(openDeveloperKey(encrypted, "SELFTEST"));
    check("ssh", !(parsed instanceof Error) && !Array.isArray(parsed) && parsed.type === "ssh-rsa", "LG Developer Mode keys can be opened and used");
  } catch {
    check("ssh", false, "LG Developer Mode keys could not be opened");
  }
  write(passed ? "The helper works on this computer." : "The helper does not work on this computer yet.");
  return passed;
}

export async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.selfTest) {
    process.exitCode = await selfTest() ? 0 : 1;
    return;
  }
  const { server, stopHandoff } = createHelperServer(options.localPackages ? { localPackages: options.localPackages } : {});
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  const address = server.address();
  const url = `http://127.0.0.1:${address && typeof address === "object" ? address.port : options.port}/`;
  process.stdout.write(`Substream TV helper is running at ${url}\nPress Ctrl+C to stop it.\n`);
  if (options.open) openInBrowser(url);
  const stop = () => {
    stopHandoff();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "The helper could not start."}\n`);
    process.exit(1);
  });
}
