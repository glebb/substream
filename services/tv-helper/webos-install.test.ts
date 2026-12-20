import { createHash, generateKeyPairSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Server, utils, type ServerChannel } from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { substreamIpk } from "../../scripts/synthetic-ipk.ts";
import type { FetchLike } from "./release.ts";
import { hasStoredKey, installWebosPackage, readInstallProgress, storedKeyPath, WebosInstallError } from "./webos-install.ts";

const PASSPHRASE = "A1B2C3";
const temporary: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir() {
  const directory = mkdtempSync(path.join(tmpdir(), "substream-webos-install-test-"));
  temporary.push(directory);
  return directory;
}

function rsaKey() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return privateKey;
}
const hostKey = rsaKey().export({ type: "pkcs1", format: "pem" }).toString();
/** Developer Mode's key, as the TV's key server hands it out. */
const developerKey = rsaKey();
const encryptedKey = developerKey.export({ type: "pkcs1", format: "pem", cipher: "aes-128-cbc", passphrase: PASSPHRASE }).toString();
const developerPublic = utils.parseKey(developerKey.export({ type: "pkcs1", format: "pem" }).toString());

type Behaviour = { installLines?: string[]; /** luna-send that ignores the end of its input, and a last line without a line break. */ stubborn?: boolean };

/** A stand-in for an LG TV's Developer Mode SSH server: records commands and the uploaded file. */
async function fakeTv(behaviour: Behaviour = {}) {
  const commands: string[] = [];
  const uploads: Buffer[] = [];
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on("authentication", (context) => {
      if (context.method !== "publickey" || context.username !== "prisoner" || developerPublic instanceof Error || Array.isArray(developerPublic)) return context.reject();
      const known = developerPublic.getPublicSSH();
      if (context.key.algo !== developerPublic.type || context.key.data.length !== known.length || !timingSafeEqual(context.key.data, known)) return context.reject();
      if (!context.signature) return context.accept();
      return developerPublic.verify(context.blob as Buffer, context.signature, context.hashAlgo) === true ? context.accept() : context.reject();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        accept().on("exec", (acceptExec, _reject, info) => {
          const stream: ServerChannel = acceptExec();
          commands.push(info.command);
          const done = (output = "", code = 0) => {
            if (output) stream.write(output);
            stream.exit(code);
            stream.end();
          };
          if (info.command.includes("/bin/cat >")) {
            const chunks: Buffer[] = [];
            stream.on("data", (chunk: Buffer) => chunks.push(chunk));
            stream.on("end", () => {
              uploads.push(Buffer.concat(chunks));
              done();
            });
          } else if (info.command.startsWith("/usr/bin/md5sum")) {
            done(`${createHash("md5").update(uploads.at(-1) ?? Buffer.alloc(0)).digest("hex")}  /media/developer/temp/Substream.ipk\n`);
          } else if (info.command.includes("appInstallService/dev/install")) {
            const lines = behaviour.installLines ?? ['{"returnValue":true,"subscribed":true}', '{"details":{"state":"installing"}}', '{"details":{"state":"installed"}}'];
            stream.write(behaviour.stubborn ? lines.join("\n") : `${lines.join("\n")}\n`);
            // luna-send -i runs until its input ends.
            if (!behaviour.stubborn) stream.on("end", () => done());
            stream.resume();
          } else if (info.command.includes("applicationManager/launch")) {
            done('{"returnValue":true}\n');
          } else {
            done('{"returnValue":false}\n');
          }
        });
      });
    });
    client.on("error", () => undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, commands, uploads };
}

const keyServer = (body = encryptedKey, status = 200): FetchLike => async (url) => {
  expect(url).toBe("http://127.0.0.1:9991/webos_rsa");
  return new Response(body, { status });
};

function packageFile() {
  const file = path.join(tempDir(), "Substream.ipk");
  writeFileSync(file, substreamIpk());
  return file;
}

describe("installing on an LG TV", () => {
  it("gets the key with the passphrase, uploads, installs and launches, then reuses the key", async () => {
    const tv = await fakeTv();
    const cacheDirectory = tempDir();
    const file = packageFile();
    const steps: string[] = [];
    const result = await installWebosPackage({ ip: "127.0.0.1", file, passphrase: PASSPHRASE, cacheDirectory, fetchImpl: keyServer(), sshPort: tv.port, onStep: (step) => steps.push(step) });
    expect(result).toEqual({ launched: true });
    expect(steps).toEqual(["key", "connect", "push", "install", "launch"]);
    expect(tv.uploads).toEqual([readFileSync(file)]);
    expect(tv.commands.map((command) => command.split(" ")[0])).toEqual(["/bin/mkdir", "/usr/bin/md5sum", "/usr/bin/luna-send-pub", "/usr/bin/luna-send-pub", "/bin/rm", "/usr/bin/luna-send-pub"]);
    expect(tv.commands[3]).toContain('luna://com.webos.appInstallService/dev/install \'{"id":"com.ares.defaultName","ipkUrl":"/media/developer/temp/Substream.ipk","subscribe":true}\'');
    expect(tv.commands[5]).toContain('luna://com.webos.applicationManager/launch \'{"id":"org.substream.app"}\'');

    // The key is kept for this TV, readable by this user only, and unencrypted for ssh2.
    expect(hasStoredKey("127.0.0.1", cacheDirectory)).toBe(true);
    const kept = storedKeyPath("127.0.0.1", cacheDirectory);
    if (process.platform !== "win32") expect(statSync(kept).mode & 0o077).toBe(0);
    expect(readFileSync(kept, "utf8")).not.toContain(PASSPHRASE);

    const again = await installWebosPackage({ ip: "127.0.0.1", file, cacheDirectory, fetchImpl: async () => { throw new Error("not asked"); }, sshPort: tv.port });
    expect(again).toEqual({ launched: true });
  });

  it("refuses a wrong passphrase or a key server that is off, and keeps nothing", async () => {
    const cacheDirectory = tempDir();
    const file = packageFile();
    await expect(installWebosPackage({ ip: "127.0.0.1", file, passphrase: "WRONG1", cacheDirectory, fetchImpl: keyServer() }))
      .rejects.toEqual(new WebosInstallError("lg-passphrase-wrong"));
    await expect(installWebosPackage({ ip: "127.0.0.1", file, passphrase: "bad passphrase!", cacheDirectory, fetchImpl: keyServer() }))
      .rejects.toEqual(new WebosInstallError("lg-passphrase-wrong"));
    await expect(installWebosPackage({ ip: "127.0.0.1", file, passphrase: PASSPHRASE, cacheDirectory, fetchImpl: keyServer("", 404) }))
      .rejects.toEqual(new WebosInstallError("lg-key-server-off"));
    await expect(installWebosPackage({ ip: "127.0.0.1", file, cacheDirectory }))
      .rejects.toEqual(new WebosInstallError("lg-passphrase-required"));
    expect(hasStoredKey("127.0.0.1", cacheDirectory)).toBe(false);
  });

  it("forgets a kept key the TV no longer accepts", async () => {
    const tv = await fakeTv();
    const cacheDirectory = tempDir();
    await installWebosPackage({ ip: "127.0.0.1", file: packageFile(), passphrase: PASSPHRASE, cacheDirectory, fetchImpl: keyServer(), sshPort: tv.port });
    // Developer Mode turned off and on again: the TV has a new key.
    writeFileSync(storedKeyPath("127.0.0.1", cacheDirectory), rsaKey().export({ type: "pkcs1", format: "pem" }).toString());
    await expect(installWebosPackage({ ip: "127.0.0.1", file: packageFile(), cacheDirectory, sshPort: tv.port }))
      .rejects.toEqual(new WebosInstallError("lg-key-rejected"));
    expect(existsSync(storedKeyPath("127.0.0.1", cacheDirectory))).toBe(false);
  });

  it("reports the installer's failure code and removes the uploaded package", async () => {
    const tv = await fakeTv({ installLines: ['{"returnValue":true,"subscribed":true}', '{"details":{"state":"install failed","reason":"FAILED_IPKG_INSTALL"}}'] });
    const error = await installWebosPackage({ ip: "127.0.0.1", file: packageFile(), passphrase: PASSPHRASE, cacheDirectory: tempDir(), fetchImpl: keyServer(), sshPort: tv.port }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WebosInstallError);
    expect(error).toMatchObject({ reason: "lg-install-failed", detail: "FAILED_IPKG_INSTALL" });
    expect(tv.commands.some((command) => command.startsWith("/bin/rm -f /media/developer/temp/Substream.ipk"))).toBe(true);
    expect(tv.commands.some((command) => command.includes("applicationManager/launch"))).toBe(false);
  });
});

describe("an installer that does not exit", () => {
  it("finishes once the result line arrives, even without a line break", async () => {
    const tv = await fakeTv({ stubborn: true });
    const started = Date.now();
    const result = await installWebosPackage({ ip: "127.0.0.1", file: packageFile(), passphrase: PASSPHRASE, cacheDirectory: tempDir(), fetchImpl: keyServer(), sshPort: tv.port });
    expect(result).toEqual({ launched: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("installer progress", () => {
  it("reads success, failure and progress lines, keeping only short codes", () => {
    expect(readInstallProgress('{"details":{"state":"installed","packageId":"org.substream.app"}}')).toEqual({ done: true });
    expect(readInstallProgress('{"details":{"state":"installing"}}')).toBeUndefined();
    expect(readInstallProgress('{"returnValue":true,"subscribed":true}')).toBeUndefined();
    expect(readInstallProgress('{"returnValue":false,"errorText":"Unknown method"}')).toEqual({ failed: true, detail: "Unknown method" });
    expect(readInstallProgress('{"details":{"state":"install failed","reason":"see /home/someone/path?x=1"}}')).toEqual({ failed: true, detail: "install failed" });
    expect(readInstallProgress("not json")).toBeUndefined();
  });
});
