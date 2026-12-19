import { VOD_REMUX_AUDIO_MIME_CODECS, VOD_REMUX_AUDIO_LABELS, type VodRemuxAudioCodec, type VodRemuxAudioLabel, VOD_REMUX_MAX_CHUNK_BYTES, type VodRemuxWorkerRequest, type VodRemuxWorkerResponse } from "./vod-remux-protocol.ts";
import type { AudioTrack } from "../media-player.ts";

const FORWARD_BUFFER_SECONDS = 30;
const BACK_BUFFER_SECONDS = 30;
// A browser quota hit with at least this much media ahead means "buffer full",
// not a failure: playback continues and appending resumes as the playhead moves.
const MIN_QUOTA_AHEAD_SECONDS = 8;
const QUOTA_RESUME_DRAIN_SECONDS = 10;
const STARTUP_BUFFER_SECONDS = 3;
// WebKit initially budgets a buffer as audio-only until it parses the video
// initialization segment. A worker chunk may include that segment plus a large
// fragment, so feed the parser in smaller pieces even before metadata arrives.
const APPEND_CHUNK_BYTES = 512 * 1024;
const MIN_APPEND_CHUNK_BYTES = 16 * 1024;

type MediaSourceConstructor = typeof MediaSource;
type ManagedSource = MediaSource & { streaming?: boolean };
interface RemuxWorker {
  postMessage(message: VodRemuxWorkerRequest): void;
  addEventListener(type: "message" | "error", listener: EventListener): void;
  removeEventListener(type: "message" | "error", listener: EventListener): void;
  terminate(): void;
}
export type BrowserVodRemuxFailure = "cors-range" | "provider-redirect" | "provider-timeout" | "range-unsupported" | "range-metadata" | "range-invalid" | "unsupported-video" | "unsupported-audio" | "invalid-media" | "processing-failed" | "browser-unsupported" | "buffer-failed";
/** A provider URL, or a device-local file that the worker reads in place without any upload. */
export type BrowserVodRemuxSource = string | { kind: "file"; file: Blob };

export interface BrowserVodRemuxOptions {
  onReady(): void;
  /** `playheadSeconds` is the position at failure, so a caller can resume elsewhere. */
  onError(reason: BrowserVodRemuxFailure, audioCodec?: VodRemuxAudioLabel, playheadSeconds?: number): void;
  onAudioTracksChange?(tracks: AudioTrack[]): void;
  /** Target media buffered ahead of the playhead (default 30 seconds). */
  forwardBufferSeconds?: number;
  /** Played media kept behind the playhead before removal (default 30 seconds). */
  backBufferSeconds?: number;
  /** False reports Dolby audio the browser cannot buffer instead of converting it to AAC. */
  allowAudioConversion?: boolean;
  /** True rejects Dolby Vision video, which MSE would show with wrong colours. */
  rejectDolbyVision?: boolean;
  /**
   * Separate video and audio SourceBuffers. LG webOS accepts AC3/EAC3 only as
   * `audio/mp4` and rejects the same codec muxed with video in one buffer.
   */
  splitTracks?: boolean;
  /** Media buffered before playback starts or resumes after a seek (default 3 seconds). */
  startupBufferSeconds?: number;
  /** Provider range request size with read-ahead; omitted keeps the 2 MiB default without read-ahead. */
  rangeRequestBytes?: number;
  /** Upper bound for speed-adaptive read-ahead. */
  maxRangeRequestBytes?: number;
  mediaSourceConstructor?: MediaSourceConstructor;
  workerFactory?: () => RemuxWorker;
}

function sourceConstructor(): MediaSourceConstructor | undefined {
  const scope = globalThis as typeof globalThis & { ManagedMediaSource?: MediaSourceConstructor };
  return scope.ManagedMediaSource ?? scope.MediaSource;
}

export function canRemuxBrowserVod(): boolean {
  return typeof Worker === "function" && !!sourceConstructor() && typeof URL.createObjectURL === "function";
}

/** Device-local worker output only; this class never sends a provider URL to a server. */
export class BrowserVodRemuxSession {
  private worker: RemuxWorker | undefined;
  private source: ManagedSource | undefined;
  private buffer: SourceBuffer | undefined;
  /** Audio-only buffer in split-track mode; `buffer` then holds video only. */
  private audioBuffer: SourceBuffer | undefined;
  private pendingTrack: "video" | "audio" = "video";
  private queuedTrack: "video" | "audio" = "video";
  private objectUrl: string | undefined;
  private pendingChunk: ArrayBuffer | undefined;
  private queuedChunk: ArrayBuffer | undefined;
  private pendingChunkCredited = false;
  private workerPhase = "starting";
  private pendingOffset = 0;
  private appendChunkBytes = APPEND_CHUNK_BYTES;
  private awaitingAck = false;
  private removing = false;
  private ended = false;
  private failed = false;
  private wantsData = true;
  private readyReported = false;
  private audioProcessing = "pending";
  private generation = 0;
  private startSeconds = 0;
  private seekApplied = false;
  private callbacks: Array<() => void> = [];
  private previousRemotePlayback: boolean | undefined;
  private sourceRef: BrowserVodRemuxSource | undefined;
  private audioTrackId: number | undefined;
  private audioTracks: AudioTrack[] = [];
  private playbackCodecs: { videoCodec?: string; audioCodec?: string } = {};
  private bufferOperation = "buffer setup";
  private appendCount = 0;
  private failureDiagnostics = "";
  private readonly backBufferSeconds: number;
  private readonly targetForwardSeconds: number;
  private forwardBufferSeconds: number;
  /** After a quota hit, appending waits until buffered-ahead falls to this level. */
  private quotaResumeAheadSeconds: number | undefined;
  private quotaHits = 0;
  private readonly startupBufferSeconds: number;
  private sourceBytes: number | undefined;
  private durationSeconds: number | undefined;
  /** Recent worker byte counts for a rolling download-speed estimate. */
  private downloadSamples: Array<{ at: number; bytes: number }> = [];
  private requestBytes: number | undefined;

  constructor(private readonly video: HTMLVideoElement, private readonly options: BrowserVodRemuxOptions) {
    const seconds = (value: number | undefined, fallback: number, max: number) =>
      value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(max, value) : fallback;
    this.targetForwardSeconds = seconds(options.forwardBufferSeconds, FORWARD_BUFFER_SECONDS, 600);
    this.forwardBufferSeconds = this.targetForwardSeconds;
    this.backBufferSeconds = seconds(options.backBufferSeconds, BACK_BUFFER_SECONDS, 120);
    this.startupBufferSeconds = seconds(options.startupBufferSeconds, STARTUP_BUFFER_SECONDS, 60);
  }

  start(mediaSource: BrowserVodRemuxSource, seconds = 0): void {
    this.release();
    this.sourceRef = mediaSource;
    this.startSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    this.seekApplied = this.startSeconds === 0;
    this.failed = false;
    this.ended = false;
    this.wantsData = true;
    this.readyReported = false;
    this.audioProcessing = "pending";
    this.bufferOperation = "buffer setup";
    this.appendCount = 0;
    this.appendChunkBytes = APPEND_CHUNK_BYTES;
    this.failureDiagnostics = "";
    this.forwardBufferSeconds = this.targetForwardSeconds;
    this.quotaResumeAheadSeconds = undefined;
    this.downloadSamples = [];
    this.workerPhase = "starting";
    const generation = ++this.generation;
    const Constructor = this.options.mediaSourceConstructor ?? sourceConstructor();
    if (!Constructor) { this.fail("browser-unsupported"); return; }
    try {
      this.previousRemotePlayback = this.video.disableRemotePlayback;
      // WebKit only opens ManagedMediaSource with an AirPlay alternative or
      // remote playback disabled. Keep this choice scoped to the remux session.
      this.video.disableRemotePlayback = true;
      const source = new Constructor();
      this.source = source;
      const listen = (target: EventTarget, type: string, handler: EventListener) => {
        target.addEventListener(type, handler);
        this.callbacks.push(() => target.removeEventListener(type, handler));
      };
      listen(source, "sourceopen", () => {
        if (generation !== this.generation || this.worker || this.failed) return;
        try {
          const worker = this.options.workerFactory?.() ?? new Worker(new URL("./vod-remux.worker.ts", import.meta.url), { type: "module" });
          this.worker = worker;
          const onMessage: EventListener = (event) => {
            if (generation !== this.generation || this.failed) return;
            this.receive((event as MessageEvent<VodRemuxWorkerResponse>).data, Constructor);
          };
          const onError: EventListener = () => { if (generation === this.generation) this.fail("processing-failed"); };
          worker.addEventListener("message", onMessage);
          worker.addEventListener("error", onError);
          this.callbacks.push(() => { worker.removeEventListener("message", onMessage); worker.removeEventListener("error", onError); });
          const supportedAudioCodecs = (Object.keys(VOD_REMUX_AUDIO_MIME_CODECS) as VodRemuxAudioCodec[]).filter((codec) => {
            try { return Constructor.isTypeSupported(`audio/mp4; codecs="${VOD_REMUX_AUDIO_MIME_CODECS[codec]}"`); } catch { return false; }
          });
          const location = typeof mediaSource === "string" ? { url: mediaSource } : { file: mediaSource.file };
          worker.postMessage({
            type: "start", ...location, startSeconds: this.startSeconds, supportedAudioCodecs,
            ...(this.audioTrackId !== undefined ? { audioTrackId: this.audioTrackId } : {}),
            ...(this.options.allowAudioConversion === false ? { allowAudioConversion: false } : {}),
            ...(this.options.rejectDolbyVision === true ? { rejectDolbyVision: true } : {}),
            ...(this.options.splitTracks === true ? { splitTracks: true } : {}),
            ...(this.options.rangeRequestBytes !== undefined ? { rangeRequestBytes: this.options.rangeRequestBytes } : {}),
            ...(this.options.maxRangeRequestBytes !== undefined ? { maxRangeRequestBytes: this.options.maxRangeRequestBytes } : {}),
          });
        } catch { this.fail("processing-failed"); }
      });
      listen(source, "startstreaming", () => { this.wantsData = true; this.pump(); });
      listen(source, "endstreaming", () => {
        this.wantsData = false;
        // ManagedMediaSource may choose a smaller startup buffer than ours.
        // Begin playback with what it retained rather than wait for another refill.
        this.reportReady(true);
        this.pump();
      });
      listen(this.video, "timeupdate", () => this.pump());
      listen(this.video, "playing", () => this.pump());
      listen(this.video, "waiting", () => this.pump());
      listen(this.video, "loadedmetadata", () => this.applySeek());
      this.objectUrl = URL.createObjectURL(source);
      this.video.src = this.objectUrl;
      this.video.load();
    } catch { this.fail("browser-unsupported"); }
  }

  seek(seconds: number): void {
    if (this.sourceRef) this.start(this.sourceRef, seconds);
  }

  getPlaybackCodecs() { return { ...this.playbackCodecs }; }

  /**
   * Rolling provider download speed and the file's average bitrate, both in
   * bits per second. Download speed below the average bitrate cannot keep up.
   */
  getDownloadStats(): { downloadBitsPerSecond?: number; averageBitsPerSecond?: number; requestBytes?: number } {
    const first = this.downloadSamples[0];
    const last = this.downloadSamples.at(-1);
    const elapsed = first && last ? (last.at - first.at) / 1000 : 0;
    return {
      ...(first && last && elapsed >= 2 && last.bytes >= first.bytes ? { downloadBitsPerSecond: (last.bytes - first.bytes) * 8 / elapsed } : {}),
      ...(this.sourceBytes && this.durationSeconds ? { averageBitsPerSecond: this.sourceBytes * 8 / this.durationSeconds } : {}),
      ...(this.requestBytes ? { requestBytes: this.requestBytes } : {}),
    };
  }

  getAudioTracks(): AudioTrack[] { return this.audioTracks.map((track) => ({ ...track })); }

  selectAudioTrack(id: string): boolean {
    if (!this.sourceRef || !this.audioTracks.some((track) => track.id === id)) return false;
    this.audioTrackId = Number(id.replace(/^remux:/, ""));
    this.seek(this.video.currentTime);
    return true;
  }

  private receive(message: VodRemuxWorkerResponse, Constructor: MediaSourceConstructor): void {
    if (!message || typeof message !== "object") { this.fail("processing-failed"); return; }
    if (message.type === "error") {
      const safeReasons = ["cors-range", "provider-redirect", "provider-timeout", "range-unsupported", "range-metadata", "range-invalid", "unsupported-video", "unsupported-audio", "invalid-media", "processing-failed"] as const;
      this.fail(safeReasons.includes(message.reason) ? message.reason : "processing-failed", message.reason === "unsupported-audio" && VOD_REMUX_AUDIO_LABELS.includes(message.audioCodec!) ? message.audioCodec : undefined);
    } else if (message.type === "metadata") {
      this.workerPhase = "remuxing";
      const split = this.options.splitTracks === true;
      const audioMimeType = message.audioMimeType;
      if (this.buffer || !this.source || this.source.readyState !== "open"
        || typeof message.mimeType !== "string" || message.mimeType.length > 200
        || !/^video\/mp4; codecs="[a-zA-Z0-9., -]+"$/.test(message.mimeType)
        // Split mode needs exactly one audio-only type; muxed mode must not get one.
        || (split ? typeof audioMimeType !== "string" || audioMimeType.length > 100
          || !/^audio\/mp4; codecs="[a-zA-Z0-9.-]+"$/.test(audioMimeType) : audioMimeType !== undefined)) { this.fail("browser-unsupported"); return; }
      const codecs = message.mimeType.match(/codecs="([^"]+)"/)?.[1]?.split(",").map((value) => value.trim()) ?? [];
      const audioCodec = split ? audioMimeType!.match(/codecs="([^"]+)"/)?.[1] : codecs[1];
      // Keep the validated codec strings for diagnostics even when MSE rejects them.
      this.playbackCodecs = { ...(codecs[0] ? { videoCodec: codecs[0] } : {}), ...(audioCodec ? { audioCodec } : {}) };
      if (!Constructor.isTypeSupported(message.mimeType) || (split && !Constructor.isTypeSupported(audioMimeType!))) { this.fail("browser-unsupported"); return; }
      try {
        this.buffer = this.source.addSourceBuffer(message.mimeType);
        if (split) this.audioBuffer = this.source.addSourceBuffer(audioMimeType!);
        const onUpdate: EventListener = () => {
          if (this.failed) return;
          this.removing = false;
          this.applySeek();
          this.reportReady(!this.wantsData || this.ended);
          this.pump();
        };
        const onError: EventListener = () => this.failBuffer("asynchronous parser error");
        for (const buffer of this.buffers()) {
          buffer.addEventListener("updateend", onUpdate);
          buffer.addEventListener("error", onError);
          buffer.addEventListener("bufferedchange", onUpdate);
          this.callbacks.push(() => { buffer.removeEventListener("updateend", onUpdate); buffer.removeEventListener("error", onError); buffer.removeEventListener("bufferedchange", onUpdate); });
        }
        this.bufferOperation = "duration setup";
        if (message.durationSeconds !== null && Number.isFinite(message.durationSeconds) && message.durationSeconds > 0) {
          this.source.duration = message.durationSeconds;
          this.durationSeconds = message.durationSeconds;
        }
        if (Number.isSafeInteger(message.sourceBytes) && message.sourceBytes! > 0) this.sourceBytes = message.sourceBytes;
        if (Array.isArray(message.audioTracks) && message.audioTracks.length <= 12) {
          this.audioTracks = message.audioTracks.filter((track) => Number.isSafeInteger(track.id)).map((track, index) => ({
            id: `remux:${track.id}`, label: `Audio ${index + 1}`,
            language: /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(track.language) ? track.language : "und",
            selected: track.id === message.selectedAudioTrackId,
          }));
          this.options.onAudioTracksChange?.(this.getAudioTracks());
        }
        this.audioProcessing = message.audioProcessing === "dolby-to-aac" ? "Dolby → AAC" : "copy";
        // Start only after a small playable cushion has been appended.
      } catch (error) { this.failBuffer("operation rejected", error); }
    } else if (message.type === "progress") {
      if (["downloading", "remuxing", "waiting"].includes(message.phase)) this.workerPhase = message.phase;
      if (Number.isSafeInteger(message.downloadedBytes) && message.downloadedBytes! >= 0) {
        this.downloadSamples.push({ at: Date.now(), bytes: message.downloadedBytes! });
        // The worker reports once a second; keep about ten seconds.
        if (this.downloadSamples.length > 11) this.downloadSamples.shift();
      }
      if (Number.isSafeInteger(message.requestBytes) && message.requestBytes! > 0) this.requestBytes = message.requestBytes;
    } else if (message.type === "chunk") {
      if (!(message.buffer instanceof ArrayBuffer) || message.buffer.byteLength === 0
        || message.buffer.byteLength > VOD_REMUX_MAX_CHUNK_BYTES || (this.pendingChunk && (!this.pendingChunkCredited || this.queuedChunk)) || this.awaitingAck || !this.buffer
        || (message.track !== undefined && (message.track !== "audio" || !this.audioBuffer))) {
        this.bufferOperation = "worker chunk validation";
        this.failBuffer("invalid chunk"); return;
      }
      const track = message.track === "audio" ? "audio" : "video";
      if (this.pendingChunk) { this.queuedChunk = message.buffer; this.queuedTrack = track; }
      else { this.pendingChunk = message.buffer; this.pendingTrack = track; }
      this.pump();
    } else if (message.type === "end") {
      this.workerPhase = "finished";
      this.ended = true;
      this.reportReady(true);
      this.pump();
    }
  }

  private buffers(): SourceBuffer[] {
    return [this.buffer, this.audioBuffer].filter((buffer): buffer is SourceBuffer => buffer !== undefined);
  }

  /** Playable media ahead: in split mode, the shorter of the video and audio buffers. */
  private bufferedAhead(): number {
    const buffers = this.buffers();
    if (!buffers.length) return 0;
    return Math.min(...buffers.map((buffer) => this.bufferedAheadIn(buffer)));
  }

  private bufferedAheadIn(buffer: SourceBuffer): number {
    const playhead = this.seekApplied ? this.video.currentTime : this.startSeconds;
    const ranges = buffer.buffered;
    if (!ranges) return 0;
    for (let index = 0; index < ranges.length; index++) {
      if (playhead >= ranges.start(index) - 0.05 && playhead <= ranges.end(index)) {
        return Math.max(0, ranges.end(index) - playhead);
      }
    }
    return 0;
  }

  private reportReady(allowShortBuffer = false): void {
    if (this.readyReported || this.failed || !this.buffer) return;
    const ahead = this.bufferedAhead();
    const remaining = this.source && Number.isFinite(this.source.duration)
      ? Math.max(0, this.source.duration - this.startSeconds) : this.startupBufferSeconds;
    if (ahead > 0 && (allowShortBuffer || ahead >= Math.min(this.startupBufferSeconds, remaining))) {
      this.readyReported = true;
      this.options.onReady();
    }
  }

  getBufferDiagnostics(): string {
    if (this.failureDiagnostics) return this.failureDiagnostics;
    const target = this.targetForwardSeconds !== FORWARD_BUFFER_SECONDS || this.quotaHits
      ? ` / ${Math.round(this.forwardBufferSeconds)}s target${this.quotaHits ? " (memory limited)" : ""}` : "";
    return `Buffer: ${this.bufferedAhead().toFixed(1)}s${target} · Refill: ${this.wantsData ? "active" : "managed pause"} · Audio: ${this.audioProcessing} · Pending: ${this.pendingChunk ? `${Math.ceil((this.pendingChunk.byteLength - this.pendingOffset + (this.queuedChunk?.byteLength ?? 0)) / 1024)} KiB` : "none"} · Appends: ${this.appendCount} · Worker: ${this.workerPhase}`;
  }

  private applySeek(): void {
    if (this.seekApplied || this.video.readyState < 1 || !this.buffer?.buffered.length) return;
    try {
      const ranges = this.buffer.buffered;
      for (let index = 0; index < ranges.length; index++) {
        if (this.startSeconds >= ranges.start(index) && this.startSeconds <= ranges.end(index)) {
          this.video.currentTime = this.startSeconds;
          this.seekApplied = true;
          break;
        }
      }
    } catch { /* Wait for more buffered data. */ }
  }

  private pump(): void {
    const buffer = this.buffer;
    const source = this.source;
    // One operation at a time across both buffers keeps a single chunk in flight.
    if (this.failed || !buffer || !source || source.readyState !== "open" || this.buffers().some((entry) => entry.updating)) return;
    try {
      const playhead = this.seekApplied ? this.video.currentTime : this.startSeconds;
      if (!this.removing) {
        for (const entry of this.buffers()) {
          const ranges = entry.buffered;
          if (ranges.length && ranges.start(0) < playhead - this.backBufferSeconds - 1) {
            this.removing = true;
            this.bufferOperation = "back buffer removal";
            entry.remove(0, Math.max(0, playhead - this.backBufferSeconds));
            return;
          }
        }
      }
      // A managed pause can last most of a GOP. Let the worker prepare one
      // additional chunk while the first is held, instead of waiting until
      // refill resumes to start fetching it. At most two 8 MiB chunks are held;
      // partially appended chunks retain their original credit until complete.
      if (!this.wantsData && this.readyReported && this.pendingChunk
        && this.pendingOffset === 0 && !this.pendingChunkCredited && !this.awaitingAck
        && !this.queuedChunk && this.bufferedAhead() < this.forwardBufferSeconds) {
        this.pendingChunkCredited = true;
        this.worker?.postMessage({ type: "ack" });
      }
      if (this.quotaResumeAheadSeconds !== undefined) {
        // Wait for playback to consume media (and the back buffer to be
        // removed) before offering the browser more bytes.
        if (this.bufferedAhead() > this.quotaResumeAheadSeconds) return;
        this.quotaResumeAheadSeconds = undefined;
        this.appendChunkBytes = APPEND_CHUNK_BYTES;
      }
      if (this.pendingChunk && (this.wantsData || !this.readyReported)) {
        const chunk = this.pendingChunk;
        // Commit the byte offset only when appendBuffer accepts the piece.
        // Quota rejection is synchronous; retry exactly those unconsumed bytes
        // with a smaller piece, never abort/reset the partially fed MP4 parser.
        for (;;) {
          const end = Math.min(chunk.byteLength, this.pendingOffset + this.appendChunkBytes);
          const piece = chunk.slice(this.pendingOffset, end);
          this.bufferOperation = this.appendCount === 0 ? "initial append" : "media append";
          this.appendCount++;
          const target = this.pendingTrack === "audio" && this.audioBuffer ? this.audioBuffer : buffer;
          try { target.appendBuffer(piece); }
          catch (error) {
            const quota = !!error && typeof error === "object" && "name" in error && error.name === "QuotaExceededError";
            if (quota && piece.byteLength > MIN_APPEND_CHUNK_BYTES) {
              this.appendChunkBytes = Math.max(MIN_APPEND_CHUNK_BYTES, Math.floor(piece.byteLength / 2));
              continue;
            }
            const ahead = quota ? this.bufferedAhead() : 0;
            if (quota && ahead >= MIN_QUOTA_AHEAD_SECONDS) {
              // The browser's memory budget is smaller than the requested
              // buffer. Keep these unconsumed bytes, shrink the target to
              // what fits and retry once some of it has played.
              this.quotaHits++;
              this.forwardBufferSeconds = Math.max(MIN_QUOTA_AHEAD_SECONDS, Math.min(this.forwardBufferSeconds, ahead - 2));
              this.quotaResumeAheadSeconds = Math.max(MIN_QUOTA_AHEAD_SECONDS / 2, ahead - QUOTA_RESUME_DRAIN_SECONDS);
              this.reportReady(true);
              return;
            }
            throw error;
          }
          this.pendingOffset = end;
          this.awaitingAck = !this.pendingChunkCredited;
          if (end === chunk.byteLength) {
            this.pendingChunk = this.queuedChunk;
            this.pendingTrack = this.queuedTrack;
            this.queuedChunk = undefined;
            this.pendingChunkCredited = false;
            this.pendingOffset = 0;
          }
          break;
        }
        return;
      }
      const ahead = this.bufferedAhead();
      // Release one credit after append even when managed streaming is paused.
      // The next bounded chunk is prepared in advance and held until the browser
      // requests data; no further credit is issued while that chunk is pending.
      if (this.awaitingAck && !this.pendingChunk && ahead < this.forwardBufferSeconds) {
        this.awaitingAck = false;
        this.worker?.postMessage({ type: "ack" });
      }
      if (this.ended && !this.awaitingAck && !this.pendingChunk) {
        this.bufferOperation = "end of stream";
        source.endOfStream();
      }
    } catch (error) { this.failBuffer("operation rejected", error); }
  }

  private failBuffer(detail: string, error?: unknown): void {
    if (this.failed) return;
    // Never expose exception messages: browser errors can contain media URLs.
    const name = error && typeof error === "object" && "name" in error ? error.name : undefined;
    const safeName = typeof name === "string" && ["QuotaExceededError", "InvalidStateError", "NotSupportedError", "TypeError", "RangeError"].includes(name) ? name : undefined;
    const mediaError = ["none", "aborted", "network", "decode", "unsupported source"][this.video.error?.code ?? 0] ?? "unknown";
    let ahead = "unavailable";
    try { ahead = `${this.bufferedAhead().toFixed(1)}s`; } catch { /* A detached buffer may reject inspection too. */ }
    this.failureDiagnostics = `Buffer: ${ahead} · Refill: stopped · Audio: ${this.audioProcessing} · Failed: ${this.bufferOperation} (${detail}${safeName ? `; ${safeName}` : ""}; media ${mediaError}) · Appends: ${this.appendCount} · Codecs: ${this.playbackCodecs.videoCodec ?? "unknown"}, ${this.playbackCodecs.audioCodec ?? "unknown"}`;
    this.fail("buffer-failed");
  }

  private fail(reason: BrowserVodRemuxFailure, audioCodec?: VodRemuxAudioLabel): void {
    if (this.failed) return;
    this.failed = true;
    const codecs = this.playbackCodecs;
    let playhead = this.startSeconds;
    try { if (this.seekApplied && Number.isFinite(this.video.currentTime)) playhead = Math.max(0, this.video.currentTime); } catch { /* Keep the requested start. */ }
    this.release();
    this.playbackCodecs = codecs;
    this.options.onError(reason, audioCodec, playhead);
  }

  private release(): void {
    this.playbackCodecs = {};
    this.generation++;
    for (const remove of this.callbacks.splice(0)) remove();
    this.worker?.terminate();
    this.worker = undefined;
    this.buffer = undefined;
    this.audioBuffer = undefined;
    this.pendingTrack = "video";
    this.queuedTrack = "video";
    this.source = undefined;
    this.pendingChunk = undefined;
    this.queuedChunk = undefined;
    this.pendingChunkCredited = false;
    this.pendingOffset = 0;
    this.awaitingAck = false;
    this.removing = false;
    if (this.objectUrl) {
      if (this.video.src === this.objectUrl) {
        this.video.pause();
        this.video.removeAttribute("src");
        this.video.load();
      }
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = undefined;
    }
    if (this.previousRemotePlayback !== undefined) this.video.disableRemotePlayback = this.previousRemotePlayback;
    this.previousRemotePlayback = undefined;
  }

  stop(): void { this.release(); }
  dispose(): void { this.release(); this.sourceRef = undefined; this.audioTracks = []; }
}
