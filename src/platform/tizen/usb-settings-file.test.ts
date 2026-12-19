import { describe, expect, it } from "vitest";
import { readUsbSettingsFile, type TizenUsbFile, type TizenUsbFilesystem, type TizenUsbStorage } from "./usb-settings-file.ts";

const names = ["substream.json", "substream.txt"];

function file(name: string, text: string, options: { fileSize?: number; fail?: boolean; isDirectory?: boolean } = {}): TizenUsbFile {
  return {
    name,
    isDirectory: options.isDirectory ?? false,
    fileSize: options.fileSize ?? text.length,
    listFiles: (_ok, error) => error?.(new Error("not a directory")),
    readAsText: (ok, error) => (options.fail ? error?.(new Error("/opt/media/secret-path")) : ok(text)),
  };
}

function filesystem(storages: TizenUsbStorage[], roots: Record<string, TizenUsbFile[] | "fail">): TizenUsbFilesystem & { modes: string[] } {
  const modes: string[] = [];
  return {
    modes,
    listStorages: (ok) => ok(storages),
    resolve: (location, ok, error, mode) => {
      modes.push(mode ?? "");
      const files = roots[location];
      if (!files || files === "fail") { error?.(new Error("denied")); return; }
      ok({ name: location, isDirectory: true, listFiles: (listed) => listed(files), readAsText: (_ok, readError) => readError?.(new Error("directory")) });
    },
  };
}

const usb: TizenUsbStorage = { label: "removable_sda1", type: "EXTERNAL", state: "MOUNTED" };

describe("Tizen USB settings file", () => {
  it("reads the settings file from a mounted USB drive, read-only", async () => {
    const fs = filesystem(
      [{ label: "documents", type: "INTERNAL", state: "MOUNTED" }, { label: "removable_sdb1", type: "EXTERNAL", state: "REMOVED" }, usb],
      { documents: [file("substream.json", "internal")], removable_sda1: [file("movie.mkv", ""), file("Substream.TXT", "playlist_url=http://provider.example/list")] },
    );
    expect(await readUsbSettingsFile(fs, names, 1024)).toEqual({ status: "found", fileName: "substream.txt", text: "playlist_url=http://provider.example/list" });
    expect(fs.modes).toEqual(["r"]);
  });

  it("prefers the JSON file and ignores a folder with the same name", async () => {
    const fs = filesystem([usb], { removable_sda1: [file("substream.json", "", { isDirectory: true }), file("substream.txt", "a=1"), file("substream.json", "{}")] });
    expect(await readUsbSettingsFile(fs, names, 1024)).toEqual({ status: "found", fileName: "substream.json", text: "{}" });
  });

  it("reports a missing drive and a missing file", async () => {
    expect(await readUsbSettingsFile(filesystem([], {}), names, 1024)).toEqual({ status: "no-drive" });
    expect(await readUsbSettingsFile(filesystem([usb], { removable_sda1: [file("notes.txt", "x")] }), names, 1024)).toEqual({ status: "no-file" });
  });

  it("refuses an oversized file without reading it", async () => {
    const fs = filesystem([usb], { removable_sda1: [file("substream.json", "never read", { fileSize: 5000, fail: true })] });
    expect(await readUsbSettingsFile(fs, names, 1024)).toEqual({ status: "too-large", fileName: "substream.json" });
  });

  it("does not read a file whose size the TV does not report", async () => {
    const unsized = file("substream.txt", "never read", { fail: true });
    delete unsized.fileSize;
    expect(await readUsbSettingsFile(filesystem([usb], { removable_sda1: [unsized] }), names, 1024)).toEqual({ status: "unreadable", fileName: "substream.txt" });
  });

  it("reduces read failures to a status without error text", async () => {
    const unreadable = await readUsbSettingsFile(filesystem([usb], { removable_sda1: [file("substream.txt", "", { fail: true })] }), names, 1024);
    expect(unreadable).toEqual({ status: "unreadable", fileName: "substream.txt" });
    expect(await readUsbSettingsFile(filesystem([usb], { removable_sda1: "fail" }), names, 1024)).toEqual({ status: "unavailable" });
  });

  it("gives up when the platform never answers", async () => {
    const silent: TizenUsbFilesystem = { listStorages: () => undefined, resolve: () => undefined };
    expect(await readUsbSettingsFile(silent, names, 1024, 10)).toEqual({ status: "unavailable" });
  });
});
