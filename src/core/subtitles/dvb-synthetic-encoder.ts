/**
 * Test-only encoder for synthetic DVB bitmap subtitles (ETSI EN 300 743).
 * It produces PES packets from an indexed bitmap so decoders can be checked
 * without any broadcast or provider material.
 */
export type DvbBitDepth = 2 | 4 | 8;

export interface SyntheticRegion {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  depth: DvbBitDepth;
  /** Row-major pixel codes, width × height, each below 2^depth. */
  pixels: Uint8Array;
  clutId?: number;
  /** Paints the whole region with this pixel code first. */
  fill?: number;
  /** Position of the object inside the region. */
  objectX?: number;
  objectY?: number;
  /** Size of the object bitmap when smaller than the region. */
  objectWidth?: number;
  objectHeight?: number;
  /** Pixel depth of the object when it differs from the region depth. */
  objectDepth?: DvbBitDepth;
}

export interface SyntheticClutEntry { index: number; y: number; cr: number; cb: number; t: number }

export interface SyntheticDisplaySet {
  pageId: number;
  ptsSeconds: number;
  timeoutSeconds: number;
  regions: SyntheticRegion[];
  clut?: SyntheticClutEntry[];
  display?: { width: number; height: number };
  /** 1 = acquisition point (default), 2 = mode change, 0 = normal case. */
  pageState?: 0 | 1 | 2;
}

class BitWriter {
  private readonly bytes: number[] = [];
  private current = 0;
  private used = 0;
  write(value: number, size: number): void {
    for (let bit = size - 1; bit >= 0; bit -= 1) {
      this.current = (this.current << 1) | ((value >> bit) & 1);
      if (++this.used === 8) { this.bytes.push(this.current); this.current = 0; this.used = 0; }
    }
  }
  finish(): number[] {
    if (this.used) { this.bytes.push(this.current << (8 - this.used)); this.current = 0; this.used = 0; }
    return this.bytes;
  }
}

function writeRun(writer: BitWriter, depth: DvbBitDepth, color: number, length: number): void {
  let left = length;
  const single = () => {
    if (depth === 2) { if (color) writer.write(color, 2); else writer.write(0b0001, 4); }
    else if (depth === 4) { if (color) writer.write(color, 4); else writer.write(0b00001100, 8); }
    else if (color) writer.write(color, 8); else { writer.write(0, 8); writer.write(1, 8); }
    left -= 1;
  };
  while (left > 0) {
    if (depth === 2) {
      if (left >= 29) { const n = Math.min(left, 284); writer.write(0b000011, 6); writer.write(n - 29, 8); writer.write(color, 2); left -= n; }
      else if (left >= 12 && left <= 27) { writer.write(0b000010, 6); writer.write(left - 12, 4); writer.write(color, 2); left = 0; }
      else if (left === 28) { writer.write(0b000010, 6); writer.write(15, 4); writer.write(color, 2); left = 1; }
      else if (left >= 3) { const n = Math.min(left, 10); writer.write(0b001, 3); writer.write(n - 3, 3); writer.write(color, 2); left -= n; }
      else single();
    } else if (depth === 4) {
      if (left >= 25) { const n = Math.min(left, 280); writer.write(0b00001111, 8); writer.write(n - 25, 8); writer.write(color, 4); left -= n; }
      else if (left >= 9) { writer.write(0b00001110, 8); writer.write(left - 9, 4); writer.write(color, 4); left = 0; }
      else if (color === 0 && left >= 3) { writer.write(0b00000, 5); writer.write(left - 2, 3); left = 0; }
      else if (color !== 0 && left >= 4) { const n = Math.min(left, 7); writer.write(0b000010, 6); writer.write(n - 4, 2); writer.write(color, 4); left -= n; }
      else single();
    } else if (color === 0) {
      const n = Math.min(left, 127); writer.write(0, 8); writer.write(n, 8); left -= n;
    } else if (left >= 3) {
      const n = Math.min(left, 127); writer.write(0, 8); writer.write(0x80 | n, 8); writer.write(color, 8); left -= n;
    } else single();
  }
}

function encodeField(pixels: Uint8Array, width: number, height: number, depth: DvbBitDepth, parity: 0 | 1): number[] {
  const out: number[] = [];
  for (let y = parity; y < height; y += 2) {
    const writer = new BitWriter();
    let x = 0;
    while (x < width) {
      const color = pixels[y * width + x]!;
      let length = 1;
      while (x + length < width && pixels[y * width + x + length] === color) length += 1;
      writeRun(writer, depth, color, length);
      x += length;
    }
    // End-of-string code, then byte alignment.
    if (depth === 2) writer.write(0, 6); else if (depth === 4) writer.write(0, 8); else writer.write(0, 16);
    out.push(depth === 2 ? 0x10 : depth === 4 ? 0x11 : 0x12, ...writer.finish(), 0xf0);
  }
  return out;
}

function segment(type: number, pageId: number, data: number[]): number[] {
  return [0x0f, type, pageId >> 8, pageId & 255, data.length >> 8, data.length & 255, ...data];
}

function pesPacket(body: number[], ptsSeconds: number): Uint8Array {
  const pts = Math.round(ptsSeconds * 90_000);
  const ptsBytes = [
    0x21 | ((Math.floor(pts / 0x20000000) % 16) & 0x0e),
    Math.floor(pts / 0x400000) % 256,
    ((Math.floor(pts / 0x4000) % 256) & 0xfe) | 1,
    Math.floor(pts / 128) % 256,
    ((pts % 128) * 2) | 1,
  ];
  const payload = [0x20, 0, ...body, 0xff];
  const length = 3 + ptsBytes.length + payload.length;
  return new Uint8Array([0, 0, 1, 0xbd, (length >> 8) & 255, length & 255, 0x80, 0x80, 5, ...ptsBytes, ...payload]);
}

export function encodeDvbDisplaySet(set: SyntheticDisplaySet): Uint8Array {
  const { pageId } = set;
  const body: number[] = [];
  if (set.display) {
    const { width, height } = set.display;
    body.push(...segment(0x14, pageId, [0, (width - 1) >> 8, (width - 1) & 255, (height - 1) >> 8, (height - 1) & 255]));
  }
  const page = [set.timeoutSeconds, (set.pageState ?? 1) << 2];
  for (const region of set.regions) page.push(region.id, 0, region.x >> 8, region.x & 255, region.y >> 8, region.y & 255);
  body.push(...segment(0x10, pageId, page));
  for (const region of set.regions) {
    const depthCode = region.depth === 2 ? 1 : region.depth === 4 ? 2 : 3;
    const fill = region.fill ?? 0;
    const objectX = region.objectX ?? 0, objectY = region.objectY ?? 0;
    body.push(...segment(0x11, pageId, [
      region.id, region.fill === undefined ? 0 : 8,
      region.width >> 8, region.width & 255, region.height >> 8, region.height & 255,
      (depthCode << 5) | (depthCode << 2), region.clutId ?? 0,
      region.depth === 8 ? fill : 0, region.depth === 4 ? fill << 4 : region.depth === 2 ? fill << 2 : 0,
      0, region.id, objectX >> 8, objectX & 255, objectY >> 8, objectY & 255,
    ]));
  }
  if (set.clut) {
    for (const clutId of new Set(set.regions.map((region) => region.clutId ?? 0))) {
      const data = [clutId, 0];
      // One depth flag per entry: some decoders store a multi-flagged entry
      // in only one of the tables.
      const depth = set.regions.find((region) => (region.clutId ?? 0) === clutId)!.depth;
      const flags = (depth === 2 ? 0x80 : depth === 4 ? 0x40 : 0x20) | 1;
      for (const entry of set.clut) data.push(entry.index, flags, entry.y, entry.cr, entry.cb, entry.t);
      body.push(...segment(0x12, pageId, data));
    }
  }
  for (const region of set.regions) {
    const width = region.objectWidth ?? region.width, height = region.objectHeight ?? region.height;
    const depth = region.objectDepth ?? region.depth;
    const top = encodeField(region.pixels, width, height, depth, 0), bottom = encodeField(region.pixels, width, height, depth, 1);
    body.push(...segment(0x13, pageId, [0, region.id, 0, top.length >> 8, top.length & 255, bottom.length >> 8, bottom.length & 255, ...top, ...bottom]));
  }
  body.push(...segment(0x80, pageId, []));
  return pesPacket(body, set.ptsSeconds);
}

/** A page with no regions: removes the subtitle from the screen. */
export function encodeDvbClear(pageId: number, ptsSeconds: number): Uint8Array {
  return pesPacket([...segment(0x10, pageId, [0, 0]), ...segment(0x80, pageId, [])], ptsSeconds);
}

/** Deterministic text-like bitmap: runs of varied lengths on a clear ground. */
export function syntheticSubtitleBitmap(width: number, height: number, depth: DvbBitDepth, seed = 1): Uint8Array {
  const pixels = new Uint8Array(width * height);
  let state = seed >>> 0 || 1;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; };
  const colors = (1 << depth) - 1;
  for (let y = 0; y < height; y += 1) {
    let x = Math.floor(next() * 12);
    while (x < width) {
      const length = 1 + Math.floor(next() * next() * 60);
      const color = next() < 0.45 ? 0 : 1 + Math.floor(next() * Math.min(colors, 15));
      for (let i = 0; i < length && x + i < width; i += 1) pixels[y * width + x + i] = color;
      x += length;
    }
  }
  return pixels;
}
