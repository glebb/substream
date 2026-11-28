import { describe, expect, it } from "vitest";
import { loadBufferedVodStreaming, saveBufferedVodStreaming } from "./vod-buffering-config.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe("VOD app-buffering preference", () => {
  it("is off by default and persists only an explicit opt-in", () => {
    const storage = memoryStorage();
    expect(loadBufferedVodStreaming(storage)).toBe(false);
    saveBufferedVodStreaming(true, storage);
    expect(loadBufferedVodStreaming(storage)).toBe(true);
    saveBufferedVodStreaming(false, storage);
    expect(loadBufferedVodStreaming(storage)).toBe(false);
    expect(storage.values.size).toBe(0);
  });

  it("stays off when storage is unavailable or throws", () => {
    expect(loadBufferedVodStreaming(null)).toBe(false);
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
    expect(loadBufferedVodStreaming(throwing)).toBe(false);
    expect(() => saveBufferedVodStreaming(true, throwing)).not.toThrow();
  });
});
