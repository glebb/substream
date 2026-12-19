import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMMUNITY_AUTHOR,
  SDK_DISTRIBUTOR_PASSWORD,
  auditWgtEntries,
  checksumLine,
  createTizenBuildEnvironment,
  createTizenCliEnvironment,
  findPrivateValues,
  packageDirectory,
  privateValues,
  signingIdentity,
  stampConfigVersion,
  tizenCliPath,
  tizenStudioCandidates,
} from "./tizen.mjs";

const projectRoot = path.resolve(import.meta.dirname, "..");
const temporaryDirs = [];
function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "substream-tizen-test-"));
  temporaryDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeStudio() {
  const root = tempDir();
  const distributorDir = path.join(root, "tools", "certificate-generator", "certificates", "distributor");
  mkdirSync(distributorDir, { recursive: true });
  writeFileSync(path.join(distributorDir, "tizen-distributor-signer.p12"), "synthetic");
  return root;
}

describe("Tizen build environment", () => {
  const shell = { PATH: "/usr/bin", PERSONAL_BUILD: "1", PUBLIC_BUILD: "1", CHROMIUM47_PREVIEW: "1", CSS47: "1", WEBOS_BUILD: "1" };

  it("builds the clean package in public mode without preview switches", () => {
    expect(createTizenBuildEnvironment(shell, false)).toEqual({ PATH: "/usr/bin", TIZEN_BUILD: "1", PUBLIC_BUILD: "1" });
  });

  it("builds the personal package in personal mode only", () => {
    expect(createTizenBuildEnvironment(shell, true)).toEqual({ PATH: "/usr/bin", TIZEN_BUILD: "1", PERSONAL_BUILD: "1" });
  });
});

describe("Tizen tool environment", () => {
  it("passes runtime paths but no app settings to tizen and sdb", () => {
    const environment = createTizenCliEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      IPTV_M3U_URL: "http://provider.example/get.php?username=synthetic",
      OPENSUBTITLES_API_KEY: "synthetic-key",
      TIZEN_AUTHOR_PASSWORD: "synthetic-password",
    });
    expect(environment).toEqual({ PATH: "/usr/bin", HOME: "/home/tester" });
  });
});

describe("Tizen Studio location", () => {
  it("prefers TIZEN_STUDIO, then the default install folders", () => {
    expect(tizenStudioCandidates({ environment: { TIZEN_STUDIO: "/opt/ts" }, home: "/home/tester", platform: "linux" })).toEqual(["/opt/ts"]);
    expect(tizenStudioCandidates({ environment: {}, home: "/home/tester", platform: "darwin" })).toEqual(["/home/tester/tizen-studio"]);
    expect(tizenStudioCandidates({ environment: {}, home: "C:\\Users\\tester", platform: "win32" })).toContain("C:\\tizen-studio");
  });

  it("uses tizen.bat on Windows", () => {
    expect(tizenCliPath("/home/tester/tizen-studio", "darwin")).toBe("/home/tester/tizen-studio/tools/ide/bin/tizen");
    expect(tizenCliPath("/ts", "win32").endsWith("tizen.bat")).toBe(true);
  });

  it("keeps clean and personal packages in separate folders", () => {
    expect(packageDirectory("/repo", false)).toBe(path.join("/repo", "tizen", "packages"));
    expect(packageDirectory("/repo", true)).toBe(path.join("/repo", "tizen", "personal-packages"));
  });
});

describe("config version", () => {
  const xml = '<widget xmlns="http://www.w3.org/ns/widgets" version="0.1.0" viewmodes="fullscreen" id="http://local.substream/Substream">';

  it("stamps the package.json version into the widget element only", () => {
    expect(stampConfigVersion(xml, "1.2.3")).toContain('version="1.2.3" viewmodes');
  });

  it("rejects versions Tizen cannot install", () => {
    expect(() => stampConfigVersion(xml, "1.2")).toThrow(/not a valid Tizen version/);
    expect(() => stampConfigVersion(xml, "256.0.0")).toThrow(/not a valid Tizen version/);
    expect(() => stampConfigVersion(xml, "1.2.3-beta")).toThrow(/not a valid Tizen version/);
  });
});

describe("community author", () => {
  it("is the documented certificate: replacing it breaks updates for every install", () => {
    const file = readFileSync(path.join(projectRoot, COMMUNITY_AUTHOR.file));
    expect(createHash("sha256").update(file).digest("hex"))
      .toBe("27c4d2f813ba594f63d2a71c22c470123b8e49fc181c5b173fed85bace209b40");
  });
});

describe("signing identity", () => {
  it("defaults to the committed community author and the SDK public distributor", () => {
    const studioRoot = fakeStudio();
    const identity = signingIdentity({ environment: {}, root: projectRoot, studioRoot });
    expect(identity.author).toMatchObject({ community: true, password: COMMUNITY_AUTHOR.password });
    expect(existsSync(identity.author.file)).toBe(true);
    expect(identity.distributor).toMatchObject({ sdkPublic: true, password: SDK_DISTRIBUTOR_PASSWORD });
  });

  it("accepts a configured author or distributor only with its password", () => {
    const studioRoot = fakeStudio();
    const p12 = path.join(tempDir(), "distributor.p12");
    writeFileSync(p12, "synthetic");
    const identity = signingIdentity({
      environment: { TIZEN_DISTRIBUTOR_P12: p12, TIZEN_DISTRIBUTOR_PASSWORD: "synthetic-password" },
      root: projectRoot,
      studioRoot,
    });
    expect(identity.distributor).toEqual({ file: p12, password: "synthetic-password" });
    expect(() => signingIdentity({ environment: { TIZEN_AUTHOR_P12: p12 }, root: projectRoot, studioRoot })).toThrow(/Set both/);
    expect(() => signingIdentity({ environment: { TIZEN_AUTHOR_PASSWORD: "x" }, root: projectRoot, studioRoot })).toThrow(/Set both/);
  });
});

describe("package audit", () => {
  const signed = ["author-signature.xml", "config.xml", "dist/assets/index-legacy.js", "dist/index.html", "icon.png", "signature1.xml"];

  it("accepts a signed package with the app files", () => {
    expect(auditWgtEntries(signed)).toBe(signed);
  });

  it("requires both signatures", () => {
    expect(() => auditWgtEntries(signed.filter((entry) => entry !== "signature1.xml"))).toThrow(/missing signature1.xml/);
  });

  it("rejects private and build files", () => {
    for (const entry of [".env", "dist/.env.live-relay", ".local/deployment/notes.md", "certificates/author.p12", "Debug/tizen.wgt", "tizen_web_project.yaml"]) {
      expect(() => auditWgtEntries([...signed, entry]), entry).toThrow(/must not be shipped/);
    }
  });
});

describe("private value scan", () => {
  const environment = {
    IPTV_M3U_URL: "http://provider.example/get.php?username=synthetic-user&password=synthetic-pass",
    OPENSUBTITLES_API_KEY: "synthetic-opensubtitles-key",
    COMPANION_SERVER_URL: "http://192.0.2.44:8787",
    TMDB_API_KEY: "",
    UNRELATED: "not-checked-value",
  };

  it("checks private keys and the companion host, not unrelated settings", () => {
    const keys = privateValues([environment]).map(({ key }) => key);
    expect(keys).toEqual(["IPTV_M3U_URL", "OPENSUBTITLES_API_KEY", "COMPANION_SERVER_URL", "COMPANION_SERVER_URL host"]);
  });

  it("names the settings found, never their values", () => {
    const values = privateValues([environment]);
    const found = findPrivateValues([
      { entry: "dist/index.html", content: "<html></html>" },
      { entry: "dist/assets/app.js", content: 'const host="192.0.2.44";const key="synthetic-opensubtitles-key";' },
    ], values);
    expect(found).toEqual(["OPENSUBTITLES_API_KEY", "COMPANION_SERVER_URL host"]);
    expect(findPrivateValues([{ entry: "dist/index.html", content: "clean" }], values)).toEqual([]);
  });
});

describe("checksums", () => {
  it("writes a sha256sum-compatible line", () => {
    expect(checksumLine("/out/Substream.wgt", Buffer.from("abc")))
      .toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  Substream.wgt\n");
  });
});
