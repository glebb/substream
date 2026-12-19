import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import initReference, { DvbParser as ReferenceParser } from "libbitsub/pkg";
import { DvbSubtitleDecoder, type DvbSubtitleFrame } from "./dvb-decoder.ts";
import { encodeDvbClear, encodeDvbDisplaySet, syntheticSubtitleBitmap, type DvbBitDepth, type SyntheticClutEntry, type SyntheticDisplaySet } from "./dvb-synthetic-encoder.ts";

/**
 * Checks the JavaScript decoder against the WebAssembly decoder the browser
 * uses, on generated subtitles. Shape, position, transparency and timing must
 * match exactly. Colours are compared loosely because the two use different
 * YCbCr conversions; exact colours are checked against ffmpeg in
 * dvb-decoder.ffmpeg.test.ts. 8-bit subtitles are left out here: for the
 * generated 8-bit streams the WebAssembly decoder returns only the first
 * lines, while ffmpeg and this decoder agree on the whole picture.
 */
const PAGE = 0x2a;
const COLOR_TOLERANCE = 20;

beforeAll(async () => {
  await initReference({ module_or_path: readFileSync(resolve(import.meta.dirname, "../../../node_modules/libbitsub/pkg/libbitsub_bg.wasm")) });
});

function palette(count: number): SyntheticClutEntry[] {
  const entries: SyntheticClutEntry[] = [];
  for (let index = 1; index < count; index += 1) {
    entries.push({ index, y: 40 + ((index * 53) % 190), cr: 30 + ((index * 97) % 200), cb: 30 + ((index * 61) % 200), t: index % 5 === 0 ? 96 : 0 });
  }
  return entries;
}

interface Plain { width: number; height: number; x: number; y: number; screenWidth: number; screenHeight: number; rgba: Uint8Array | Uint8ClampedArray }

/** Flattens the reference's compositions into one trimmed image, like the app's worker does. */
function referenceFrame(parser: ReferenceParser, seconds: number): Plain | null {
  const index = parser.findIndexAtTimestamp(seconds * 1000);
  if (index < 0) return null;
  const frame = parser.renderAtIndex(index);
  if (!frame) return null;
  const screenWidth = frame.width, screenHeight = frame.height;
  const canvas = new Uint8Array(screenWidth * screenHeight * 4);
  for (let i = 0; i < frame.compositionCount; i += 1) {
    const part = frame.getComposition(i);
    if (!part) continue;
    const rgba = part.getRgba();
    for (let y = 0; y < part.height; y += 1) for (let x = 0; x < part.width; x += 1) {
      const from = (y * part.width + x) * 4, to = ((part.y + y) * screenWidth + part.x + x) * 4;
      if (rgba[from + 3]) canvas.set(rgba.subarray(from, from + 4), to);
    }
    part.free();
  }
  frame.free();
  return trimmed(canvas, screenWidth, screenHeight);
}

function trimmed(canvas: Uint8Array, screenWidth: number, screenHeight: number): Plain | null {
  let left = screenWidth, top = screenHeight, right = -1, bottom = -1;
  for (let y = 0; y < screenHeight; y += 1) for (let x = 0; x < screenWidth; x += 1) {
    if (canvas[(y * screenWidth + x) * 4 + 3]) { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
  }
  if (right < 0) return null;
  const width = right - left + 1, height = bottom - top + 1;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) rgba.set(canvas.subarray(((top + y) * screenWidth + left) * 4, ((top + y) * screenWidth + right + 1) * 4), y * width * 4);
  return { width, height, x: left, y: top, screenWidth, screenHeight, rgba };
}

function plain(frame: DvbSubtitleFrame | null): Plain | null {
  return frame && { width: frame.imageData.width, height: frame.imageData.height, x: frame.offsetX, y: frame.offsetY, screenWidth: frame.screenWidth, screenHeight: frame.screenHeight, rgba: frame.imageData.data };
}

function expectSameImage(actual: Plain | null, expected: Plain | null): void {
  if (!expected || !actual) { expect(actual).toEqual(expected); return; }
  expect({ ...actual, rgba: undefined }).toEqual({ ...expected, rgba: undefined });
  let worst = 0, alphaMismatches = 0;
  for (let at = 0; at < expected.rgba.length; at += 4) {
    if (actual.rgba[at + 3] !== expected.rgba[at + 3]) alphaMismatches += 1;
    if (!expected.rgba[at + 3]) continue;
    for (let channel = 0; channel < 3; channel += 1) worst = Math.max(worst, Math.abs(actual.rgba[at + channel]! - expected.rgba[at + channel]!));
  }
  expect(alphaMismatches).toBe(0);
  expect(worst).toBeLessThanOrEqual(COLOR_TOLERANCE);
}

function decodeBoth(packets: Uint8Array[], seconds: number): { actual: Plain | null; expected: Plain | null } {
  const decoder = new DvbSubtitleDecoder({ compositionPageId: PAGE });
  const reference = new ReferenceParser();
  for (const packet of packets) { decoder.feed(packet); reference.feed(packet); }
  reference.finishFeed();
  const result = { actual: plain(decoder.renderFrameDataAtTimestamp(seconds)), expected: referenceFrame(reference, seconds) };
  reference.free();
  return result;
}

function subtitle(depth: DvbBitDepth, overrides: Partial<SyntheticDisplaySet> = {}, seed = 7): SyntheticDisplaySet {
  const width = 301, height = 46;
  return {
    pageId: PAGE, ptsSeconds: 2, timeoutSeconds: 8, clut: palette(Math.min(1 << depth, 16)),
    regions: [{ id: 3, x: 120, y: 470, width, height, depth, pixels: syntheticSubtitleBitmap(width, height, depth, seed) }],
    ...overrides,
  };
}

function withoutClut(set: SyntheticDisplaySet): SyntheticDisplaySet {
  const { clut: _clut, ...rest } = set;
  return rest;
}

describe("DVB decoder against the WebAssembly reference", () => {
  it.each([2, 4] as const)("matches a %i-bit subtitle", (depth) => {
    const { actual, expected } = decodeBoth([encodeDvbDisplaySet(subtitle(depth))], 3);
    expect(expected).not.toBeNull();
    expectSameImage(actual, expected);
  });

  it("matches long runs in every depth", () => {
    for (const depth of [2, 4] as const) {
      const width = 700, height = 6;
      const pixels = new Uint8Array(width * height);
      // Run lengths around every boundary of the three run-length codings.
      const lengths = [1, 2, 3, 4, 7, 8, 9, 10, 11, 12, 24, 25, 27, 28, 29, 127, 128, 280, 281, 284, 285];
      for (let y = 0; y < height; y += 1) {
        let x = 0, turn = y;
        while (x < width) {
          const length = lengths[turn % lengths.length]!;
          const color = turn % 3 === 0 ? 0 : 1 + (turn % 3);
          for (let i = 0; i < length && x + i < width; i += 1) pixels[y * width + x + i] = color;
          x += length; turn += 1;
        }
      }
      const set = subtitle(depth, { regions: [{ id: 1, x: 8, y: 500, width, height, depth, pixels }] });
      const { actual, expected } = decodeBoth([encodeDvbDisplaySet(set)], 3);
      expect(expected).not.toBeNull();
      expectSameImage(actual, expected);
    }
  });

  it("matches two regions on a 1920 × 1080 display", () => {
    const set = subtitle(4, {
      display: { width: 1920, height: 1080 },
      regions: [
        { id: 1, x: 400, y: 900, width: 640, height: 40, depth: 4, pixels: syntheticSubtitleBitmap(640, 40, 4, 11) },
        { id: 2, x: 520, y: 960, width: 480, height: 40, depth: 4, pixels: syntheticSubtitleBitmap(480, 40, 4, 12) },
      ],
    });
    const { actual, expected } = decodeBoth([encodeDvbDisplaySet(set)], 3);
    expect(expected?.screenWidth).toBe(1920);
    expectSameImage(actual, expected);
  });

  it("matches a filled region with an object placed inside it", () => {
    for (const depth of [2, 4] as const) {
      const set = subtitle(depth, {
        regions: [{ id: 5, x: 60, y: 400, width: 200, height: 30, depth, fill: 2, objectX: 20, objectY: 6, objectWidth: 150, objectHeight: 18, pixels: syntheticSubtitleBitmap(150, 18, depth, 5) }],
      });
      const { actual, expected } = decodeBoth([encodeDvbDisplaySet(set)], 3);
      expect(expected).not.toBeNull();
      expectSameImage(actual, expected);
    }
  });

  it("matches the built-in colours when no colour table is sent", () => {
    for (const depth of [2, 4] as const) {
      const { actual, expected } = decodeBoth([encodeDvbDisplaySet(withoutClut(subtitle(depth)))], 3);
      expect(expected).not.toBeNull();
      expectSameImage(actual, expected);
    }
  });

  it("matches what is shown before, during and after a subtitle and its successor", () => {
    const packets = [
      encodeDvbDisplaySet(subtitle(4, { ptsSeconds: 2 }, 21)),
      encodeDvbClear(PAGE, 4),
      encodeDvbDisplaySet(subtitle(4, { ptsSeconds: 6, timeoutSeconds: 3 }, 22)),
      encodeDvbDisplaySet(subtitle(2, { ptsSeconds: 7.5, timeoutSeconds: 3 }, 23)),
    ];
    for (const seconds of [1, 2, 3.9, 4.5, 6, 7.4, 7.5, 9]) {
      const { actual, expected } = decodeBoth(packets, seconds);
      expectSameImage(actual, expected);
    }
  });
});

describe("DVB decoder behaviour the reference does not define", () => {
  it("maps 2-bit pixels through the 4-bit table of a deeper region", () => {
    const pixels = new Uint8Array([1, 2, 3, 0, 1, 2, 3, 0]);
    const set: SyntheticDisplaySet = {
      pageId: PAGE, ptsSeconds: 0, timeoutSeconds: 5,
      clut: [{ index: 7, y: 235, cr: 128, cb: 128, t: 0 }, { index: 8, y: 16, cr: 128, cb: 128, t: 0 }, { index: 15, y: 126, cr: 128, cb: 128, t: 0 }],
      regions: [{ id: 1, x: 0, y: 0, width: 4, height: 2, depth: 4, objectDepth: 2, pixels }],
    };
    const decoder = new DvbSubtitleDecoder({ compositionPageId: PAGE });
    decoder.feed(encodeDvbDisplaySet(set));
    const frame = decoder.renderFrameDataAtTimestamp(1)!;
    // Default 2-to-4 map: 1 → 7, 2 → 8, 3 → 15. Entry 8 is black but opaque.
    expect(frame.imageData.width).toBe(3);
    expect([...frame.imageData.data.slice(0, 12)]).toEqual([255, 255, 255, 255, 0, 0, 0, 255, 128, 128, 128, 255]);
  });

  it("keeps subtitles that arrive long before they are due", () => {
    const decoder = new DvbSubtitleDecoder({ compositionPageId: PAGE });
    for (let i = 0; i < 20; i += 1) {
      decoder.feed(encodeDvbDisplaySet(subtitle(4, { ptsSeconds: 10 + i * 3, timeoutSeconds: 2 }, 30 + i)));
      decoder.feed(encodeDvbClear(PAGE, 12 + i * 3));
    }
    expect(decoder.renderFrameDataAtTimestamp(10.5)).not.toBeNull();
    expect(decoder.renderFrameDataAtTimestamp(12.5)).toBeNull();
    expect(decoder.renderFrameDataAtTimestamp(67.5)).not.toBeNull();
  });

  it("returns the same rendered frame for repeated time updates", () => {
    const decoder = new DvbSubtitleDecoder({ compositionPageId: PAGE });
    decoder.feed(encodeDvbDisplaySet(subtitle(4)));
    expect(decoder.renderFrameDataAtTimestamp(2.1)).toBe(decoder.renderFrameDataAtTimestamp(2.3));
  });
});
