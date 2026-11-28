import { browserStorage, type KeyValueStorage } from "../web/preferences-storage.ts";

const BUFFERED_VOD_STREAMING_KEY = "substream.vod-app-buffering";

/** Opt-in: movies and episodes stream through the app's MSE buffer where the platform supports it. */
export function loadBufferedVodStreaming(storage: KeyValueStorage | null = browserStorage()): boolean {
  try {
    return storage?.getItem(BUFFERED_VOD_STREAMING_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveBufferedVodStreaming(enabled: boolean, storage: KeyValueStorage | null = browserStorage()): void {
  try {
    if (enabled) storage?.setItem(BUFFERED_VOD_STREAMING_KEY, "1");
    else storage?.removeItem(BUFFERED_VOD_STREAMING_KEY);
  } catch {
    // The choice still applies to this session's state when persistence is denied.
  }
}
