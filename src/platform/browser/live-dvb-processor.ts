import { LIVE_DVB_MAX_FRAME_BYTES, type LiveDvbWorkerRequest, type LiveDvbWorkerResponse } from "./live-dvb-worker-protocol.ts";
import { LiveDvbTsScanner } from "./live-dvb-ts-scanner.ts";

/** The part of a DVB bitmap decoder the subtitle path needs. */
export interface LiveDvbDecoder {
  readonly count: number;
  feed(pes: Uint8Array): unknown;
  reset(): void;
  dispose(): void;
  renderFrameDataAtTimestamp(seconds: number, options?: { crop: "bounds" }): LiveDvbDecodedFrame | null | undefined;
}

export interface LiveDvbDecodedFrame {
  imageData: { data: Uint8Array | Uint8ClampedArray; width: number; height: number };
  screenWidth: number;
  screenHeight: number;
  offsetX: number;
  offsetY: number;
}

const MAX_DECODER_CUES = 256;
// Bitmap cues are static between subtitle changes. Rendering/transferring them
// at every media timeupdate makes the main-thread canvas a bottleneck even
// though parsing is in a worker.
const MIN_FRAME_INTERVAL_MS = 200;

/**
 * Scans transport-stream windows for DVB subtitles, decodes them and answers
 * with frames for the current playback time. It runs in the subtitle worker,
 * or on the page itself where module workers or WebAssembly are missing.
 */
export class LiveDvbSubtitleProcessor {
  private readonly scanner = new LiveDvbTsScanner();
  private parser: LiveDvbDecoder | undefined;
  private firstPts: number | undefined;
  private firstPtsFragmentStart: number | undefined;
  private fragmentWork = Promise.resolve();
  private currentTime = 0;
  private disposed = false;
  private lastFrameRenderAt = -Infinity;
  /** A decoder that caches its frames returns the same object until the subtitle changes. */
  private lastPostedFrame: LiveDvbDecodedFrame | undefined;

  constructor(
    private readonly post: (message: LiveDvbWorkerResponse, transfer?: Transferable[]) => void,
    private readonly createDecoder: () => LiveDvbDecoder | Promise<LiveDvbDecoder>,
  ) {}

  handle(request: LiveDvbWorkerRequest | null | undefined): void {
    if (!request || this.disposed) return;
    if (request.type === "dispose") {
      this.disposed = true;
      this.parser?.dispose();
      this.parser = undefined;
      return;
    }
    if (request.type === "select") {
      if (this.scanner.getSelected()?.id === request.trackId || (!request.trackId && !this.scanner.getSelected() && !this.parser)) return;
      this.scanner.select(request.trackId);
      this.restart();
      return;
    }
    if (request.type === "time") {
      this.currentTime = request.seconds;
      this.renderAtCurrentTime();
      return;
    }
    if (request.type === "fragment") {
      // Decoder initialization can yield. Preserve TS/PES and decoder feed order.
      this.fragmentWork = this.fragmentWork.then(() => this.processFragment(request));
    }
  }

  private restart(): void {
    this.parser?.reset();
    this.firstPts = undefined;
    this.firstPtsFragmentStart = undefined;
    this.lastFrameRenderAt = -Infinity;
    this.lastPostedFrame = undefined;
    this.post({ type: "clear" });
  }

  private async processFragment(request: Extract<LiveDvbWorkerRequest, { type: "fragment" }>): Promise<void> {
    try {
      if (request.buffer.byteLength > 512 * 1024) return;
      const selectedBeforeScan = this.scanner.getSelected()?.id;
      const pesPackets = this.scanner.scan(new Uint8Array(request.buffer), request.startSeconds);
      const playableTracks = this.scanner.getActiveTracks().map(({ id, language }) => ({ id, language, label: `${language} · DVB` }));
      this.post({ type: "tracks", tracks: playableTracks });
      if (selectedBeforeScan && this.scanner.getSelected()?.id !== selectedBeforeScan) this.restart();
      if (pesPackets.length) {
        if (!this.parser) this.parser = await this.createDecoder();
        for (const pes of pesPackets) {
          const rebased = this.rebasePesPts(pes, request.startSeconds, this.scanner.getFragmentVideoPts());
          this.parser.feed(rebased);
          if (this.parser.count > MAX_DECODER_CUES) { this.restart(); break; }
        }
        this.renderAtCurrentTime();
      }
    } catch {
      // Decoder/parser errors are local to subtitles and never escape.
      this.fail();
    } finally {
      this.post({ type: "ack" });
    }
  }

  private renderAtCurrentTime(): void {
    if (!this.parser || this.parser.count === 0) return;
    try {
      const now = performance.now();
      if (now - this.lastFrameRenderAt < MIN_FRAME_INTERVAL_MS) return;
      this.lastFrameRenderAt = now;
      const frame = this.parser.renderFrameDataAtTimestamp(this.currentTime, { crop: "bounds" });
      if (!frame) { this.lastPostedFrame = undefined; this.post({ type: "clear" }); return; }
      if (frame === this.lastPostedFrame) return;
      const image = frame.imageData;
      const bytes = image.data;
      if (image.width < 1 || image.height < 1 || bytes.byteLength > LIVE_DVB_MAX_FRAME_BYTES) { this.lastPostedFrame = undefined; this.post({ type: "clear" }); return; }
      this.lastPostedFrame = frame;
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      this.post({ type: "frame", width: image.width, height: image.height, screenWidth: frame.screenWidth, screenHeight: frame.screenHeight, x: frame.offsetX, y: frame.offsetY, rgba: buffer }, [buffer]);
    } catch { this.fail(); }
  }

  private fail(): void {
    this.disposed = true;
    try { this.parser?.dispose(); } catch { /* Failure cleanup must stay inside the subtitle path. */ }
    this.parser = undefined;
    this.post({ type: "error" });
  }

  private rebasePesPts(pes: Uint8Array, fragmentStart: number, videoPts?: number): Uint8Array {
    if (pes.length < 14 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1) return pes;
    const flags = pes[7]! >> 6;
    if (flags !== 2 && flags !== 3) return pes;
    const pts = ((pes[9]! & 14) * 0x20000000) + (pes[10]! << 22) + ((pes[11]! & 254) << 14) + (pes[12]! << 7) + ((pes[13]! & 254) >> 1);
    if (this.firstPts === undefined) {
      // The first subtitle may occur seconds into a segment. Its PTS must be
      // measured against the video clock, not treated as the segment's start.
      this.firstPts = videoPts ?? pts;
      this.firstPtsFragmentStart = fragmentStart;
    }
    let delta = pts - this.firstPts;
    const wrap = 0x200000000;
    if (delta > wrap / 2) delta -= wrap;
    if (delta < -wrap / 2) delta += wrap;
    const value = Math.max(0, Math.round((this.firstPtsFragmentStart ?? fragmentStart) * 90_000 + delta));
    const copy = pes.slice();
    copy[9] = (copy[9]! & 0xf0) | ((value >>> 29) & 14) | 1;
    copy[10] = (value >>> 22) & 255;
    copy[11] = ((value >>> 14) & 254) | 1;
    copy[12] = (value >>> 7) & 255;
    copy[13] = ((value << 1) & 254) | 1;
    return copy;
  }
}
