import type { SettingsFileReadResult } from "../../contracts/runtime.ts";

/** Minimal surface of the Tizen Filesystem API used to read one small text file from a USB drive. */
export interface TizenUsbStorage { label: string; type: string; state: string }

export interface TizenUsbFile {
  name: string;
  isDirectory?: boolean;
  fileSize?: number;
  listFiles(onSuccess: (files: TizenUsbFile[]) => void, onError?: (error: unknown) => void): void;
  readAsText(onSuccess: (text: string) => void, onError?: (error: unknown) => void, encoding?: string): void;
}

export interface TizenUsbFilesystem {
  listStorages(onSuccess: (storages: TizenUsbStorage[]) => void, onError?: (error: unknown) => void): void;
  resolve(location: string, onSuccess: (file: TizenUsbFile) => void, onError?: (error: unknown) => void, mode?: string): void;
}

export function tizenUsbFilesystem(): TizenUsbFilesystem | undefined {
  const filesystem = (globalThis as typeof globalThis & { tizen?: { filesystem?: Partial<TizenUsbFilesystem> } }).tizen?.filesystem;
  return filesystem && typeof filesystem.listStorages === "function" && typeof filesystem.resolve === "function"
    ? filesystem as TizenUsbFilesystem
    : undefined;
}

/** Tizen reports failures through callbacks or throws; a silent call must not hang the screen. */
function callback<T>(start: (resolve: (value: T) => void, reject: (error: unknown) => void) => void, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    const settle = <V>(finish: (value: V) => void) => (value: V) => { clearTimeout(timer); finish(value); };
    try {
      start(settle(resolve), settle(reject));
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

/**
 * Looks in the root folder of every mounted USB drive for the first of
 * `fileNames` and returns its text. Read-only; errors are reduced to a status
 * so file contents and device paths never reach a message.
 */
export async function readUsbSettingsFile(
  filesystem: TizenUsbFilesystem,
  fileNames: readonly string[],
  maxBytes: number,
  timeoutMs = 8_000,
): Promise<SettingsFileReadResult> {
  let storages: TizenUsbStorage[];
  try {
    storages = await callback<TizenUsbStorage[]>((resolve, reject) => filesystem.listStorages(resolve, reject), timeoutMs);
  } catch {
    return { status: "unavailable" };
  }
  const drives = storages.filter((storage) => storage.type === "EXTERNAL" && storage.state === "MOUNTED");
  if (!drives.length) return { status: "no-drive" };

  let failed = false;
  for (const drive of drives) {
    let files: TizenUsbFile[];
    try {
      const root = await callback<TizenUsbFile>((resolve, reject) => filesystem.resolve(drive.label, resolve, reject, "r"), timeoutMs);
      files = await callback<TizenUsbFile[]>((resolve, reject) => root.listFiles(resolve, reject), timeoutMs);
    } catch {
      failed = true;
      continue;
    }
    for (const fileName of fileNames) {
      const file = files.find((candidate) => !candidate.isDirectory && candidate.name.toLowerCase() === fileName);
      if (!file) continue;
      // Without a reported size the file cannot be bounded before reading it.
      if (typeof file.fileSize !== "number") return { status: "unreadable", fileName };
      if (file.fileSize > maxBytes) return { status: "too-large", fileName };
      try {
        const text = await callback<string>((resolve, reject) => file.readAsText(resolve, reject, "UTF-8"), timeoutMs);
        if (text.length > maxBytes) return { status: "too-large", fileName };
        return { status: "found", fileName, text };
      } catch {
        return { status: "unreadable", fileName };
      }
    }
  }
  return failed ? { status: "unavailable" } : { status: "no-file" };
}
