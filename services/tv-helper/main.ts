/**
 * Substream TV helper: finds Samsung TVs on this network, downloads the
 * latest signed Substream release from GitHub, verifies it and installs it.
 *
 *   npm run tv-helper                          open the helper in the browser
 *   npm run tv-helper -- --no-open             only print its address
 *   npm run tv-helper -- --port 8795           use a fixed local port
 *   npm run tv-helper -- --package <file.wgt>  also offer a locally built package
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createHelperServer } from "./server.ts";

export function parseArguments(args: readonly string[]): { port: number; open: boolean; localPackage?: string } {
  let port = 0;
  let open = true;
  let localPackage: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--no-open") open = false;
    else if (argument === "--port") {
      port = Number(args[++index]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port needs a number from 1 to 65535.");
    } else if (argument === "--package") {
      const file = args[++index];
      if (!file || !existsSync(file)) throw new Error("--package needs an existing .wgt file.");
      localPackage = path.resolve(file);
    } else throw new Error(`Unknown option ${argument}. Options: --port <n>, --package <file.wgt>, --no-open.`);
  }
  return localPackage ? { port, open, localPackage } : { port, open };
}

function openInBrowser(url: string) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
      : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const { server, stopHandoff } = createHelperServer(options.localPackage ? { localPackage: options.localPackage } : {});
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
