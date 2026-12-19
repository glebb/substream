import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DvbSubtitleDecoder } from "./dvb-decoder.ts";
import { encodeDvbDisplaySet, syntheticSubtitleBitmap, type DvbBitDepth, type SyntheticClutEntry, type SyntheticDisplaySet } from "./dvb-synthetic-encoder.ts";
import { muxDvbSubtitleTs } from "./dvb-synthetic-ts.ts";

/**
 * Checks the JavaScript decoder against ffmpeg's DVB subtitle decoder on
 * generated subtitles: both are drawn over the same grey picture and compared
 * pixel by pixel. Skipped where ffmpeg is not installed.
 */
const PAGE = 0x2a;
const GREY = 128;
const ffmpegAvailable = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const directory = mkdtempSync(join(tmpdir(), "dvb-decoder-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function palette(count: number): SyntheticClutEntry[] {
  const entries: SyntheticClutEntry[] = [];
  for (let index = 1; index < count; index += 1) {
    entries.push({ index, y: 40 + ((index * 53) % 190), cr: 30 + ((index * 97) % 200), cb: 30 + ((index * 61) % 200), t: index % 5 === 0 ? 96 : 0 });
  }
  return entries;
}

function ffmpegPicture(name: string, set: SyntheticDisplaySet, width: number, height: number): Uint8Array {
  const input = join(directory, `${name}.ts`), output = join(directory, `${name}.rgb`);
  writeFileSync(input, muxDvbSubtitleTs([encodeDvbDisplaySet(set)], PAGE, set.ptsSeconds + 4));
  const at = set.ptsSeconds + 1;
  const result = spawnSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", `color=c=0x808080:s=${width}x${height}:r=10,format=gbrp`,
    // Use the built-in colour tables instead of ffmpeg's guessed ones.
    "-compute_clut", "0", "-canvas_size", `${width}x${height}`, "-i", input,
    "-filter_complex", `[0:v][1:s]overlay=format=gbrp,trim=start=${at}:end=${at + 0.05}`,
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", output,
  ], { stdio: "ignore", timeout: 50_000 });
  expect(result.status).toBe(0);
  return readFileSync(output);
}

function ownPicture(set: SyntheticDisplaySet, width: number, height: number): Uint8Array {
  const decoder = new DvbSubtitleDecoder({ compositionPageId: PAGE });
  decoder.feed(encodeDvbDisplaySet(set));
  const frame = decoder.renderFrameDataAtTimestamp(set.ptsSeconds + 1);
  const picture = new Uint8Array(width * height * 3).fill(GREY);
  if (!frame) return picture;
  expect([frame.screenWidth, frame.screenHeight]).toEqual([width, height]);
  const { data, width: frameWidth, height: frameHeight } = frame.imageData;
  for (let y = 0; y < frameHeight; y += 1) for (let x = 0; x < frameWidth; x += 1) {
    const from = (y * frameWidth + x) * 4, to = ((frame.offsetY + y) * width + frame.offsetX + x) * 3, alpha = data[from + 3]! / 255;
    for (let channel = 0; channel < 3; channel += 1) picture[to + channel] = Math.round(data[from + channel]! * alpha + GREY * (1 - alpha));
  }
  return picture;
}

function expectSamePicture(name: string, set: SyntheticDisplaySet, width = 720, height = 576): void {
  const expected = ffmpegPicture(name, set, width, height), actual = ownPicture(set, width, height);
  expect(actual.length).toBe(expected.length);
  let worst = 0, drawn = 0;
  for (let at = 0; at < expected.length; at += 1) {
    worst = Math.max(worst, Math.abs(actual[at]! - expected[at]!));
    if (expected[at] !== GREY) drawn += 1;
  }
  // Guards against comparing two empty pictures.
  expect(drawn).toBeGreaterThan(100);
  // Integer colour conversion and blending differ by at most one level.
  expect(worst).toBeLessThanOrEqual(2);
}

function subtitle(depth: DvbBitDepth, seed = 7): SyntheticDisplaySet {
  const width = 301, height = 46;
  return {
    pageId: PAGE, ptsSeconds: 2, timeoutSeconds: 8, clut: palette(Math.min(1 << depth, 16)),
    regions: [{ id: 3, x: 120, y: 470, width, height, depth, pixels: syntheticSubtitleBitmap(width, height, depth, seed) }],
  };
}

describe.skipIf(!ffmpegAvailable)("DVB decoder against ffmpeg", { timeout: 60_000 }, () => {
  it.each([2, 4, 8] as const)("draws the same %i-bit subtitle", (depth) => {
    expectSamePicture(`plain${depth}`, subtitle(depth));
  });

  it.each([2, 4, 8] as const)("uses the same built-in %i-bit colours", (depth) => {
    const { clut: _clut, ...set } = subtitle(depth);
    expectSamePicture(`default${depth}`, set);
  });

  it.each([2, 4, 8] as const)("cuts transparent %i-bit object pixels through a region fill", (depth) => {
    expectSamePicture(`fill${depth}`, {
      ...subtitle(depth),
      regions: [{ id: 5, x: 60, y: 400, width: 200, height: 30, depth, fill: 2, objectX: 20, objectY: 6, objectWidth: 150, objectHeight: 18, pixels: syntheticSubtitleBitmap(150, 18, depth, 5) }],
    });
  });

  it.each([2, 4, 8] as const)("decodes %i-bit run lengths at every coding boundary", (depth) => {
    const width = 700, height = 6;
    const pixels = new Uint8Array(width * height);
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
    expectSamePicture(`runs${depth}`, { ...subtitle(depth), regions: [{ id: 1, x: 8, y: 500, width, height, depth, pixels }] });
  });

  it("draws two regions on a 1920 × 1080 display", () => {
    expectSamePicture("hd", {
      ...subtitle(4),
      display: { width: 1920, height: 1080 },
      regions: [
        { id: 1, x: 400, y: 900, width: 640, height: 40, depth: 4, pixels: syntheticSubtitleBitmap(640, 40, 4, 11) },
        { id: 2, x: 520, y: 960, width: 480, height: 40, depth: 4, pixels: syntheticSubtitleBitmap(480, 40, 4, 12) },
      ],
    }, 1920, 1080);
  });
});
