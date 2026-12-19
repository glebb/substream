import { afterEach, describe, expect, it, vi } from "vitest";
import { HtmlVideoPlayer } from "./html-video-player.ts";
import { LIVE_DVB_MAX_FRAGMENT_BYTES, type LiveDvbWorkerRequest, type LiveDvbWorkerResponse, type WorkerPort } from "./live-dvb-worker-protocol.ts";

const hlsHarness = vi.hoisted(() => ({ instance: null as any, complete: null as null | ((...values: unknown[]) => void) }));
vi.mock("hls.js", () => {
  class MockHls {
    static Events = { ERROR: "error", FRAG_LOADED: "frag-loaded", FRAG_DECRYPTED: "frag-decrypted", SUBTITLE_TRACKS_UPDATED: "subtitle-tracks-updated", SUBTITLE_TRACK_SWITCH: "subtitle-track-switch" };
    static isSupported = () => true;
    // Stands in for hls.js's request loader: the test completes the request itself.
    static DefaultConfig = { loader: class { load(_context: unknown, _config: unknown, callbacks: { onSuccess: (...values: unknown[]) => void }): void { hlsHarness.complete = callbacks.onSuccess; } } };
    readonly handlers = new Map<string, Array<(event: string, data: Record<string, unknown>) => void>>();
    readonly off = vi.fn((event: string, callback: (event: string, data: Record<string, unknown>) => void) => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((fn) => fn !== callback)));
    readonly on = vi.fn((event: string, callback: (event: string, data: Record<string, unknown>) => void) => this.handlers.set(event, [...(this.handlers.get(event) ?? []), callback]));
    readonly destroy = vi.fn();
    constructor(readonly config: Record<string, unknown>) { hlsHarness.instance = this; }
    readonly loadSource = vi.fn();
    attachMedia(): void {}
    emit(event: string, data: Record<string, unknown>): void { for (const callback of this.handlers.get(event) ?? []) callback(event, data); }
  }
  return { default: MockHls };
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); hlsHarness.instance = null; hlsHarness.complete = null; });

describe("HtmlVideoPlayer isolated DVB path", () => {
  it("disposes a worker that does not acknowledge fragment work before the watchdog", async () => {
    const video = {
      src: "", currentTime: 0, duration: Infinity, paused: false, readyState: 4,
      play: vi.fn(async () => undefined), pause: vi.fn(), load: vi.fn(), canPlayType: () => "",
      addEventListener: vi.fn(), removeEventListener: vi.fn(), removeAttribute: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 180 }), querySelectorAll: () => [],
      textTracks: { addEventListener: vi.fn(), removeEventListener: vi.fn(), length: 0 },
    } as unknown as HTMLVideoElement;
    const canvas = { style: {}, width: 0, height: 0, setAttribute: vi.fn(), getContext: vi.fn(() => ({ clearRect: vi.fn(), putImageData: vi.fn() })), remove: vi.fn() };
    vi.stubGlobal("document", { createElement: vi.fn(() => canvas), body: { appendChild: vi.fn() } });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const workerListeners = new Map<string, EventListener>();
    const worker: WorkerPort = {
      postMessage: vi.fn(), addEventListener: (type, listener) => { workerListeners.set(type, listener); },
      removeEventListener: (type) => { workerListeners.delete(type); }, terminate: vi.fn(),
    };
    const player = new HtmlVideoPlayer(video, () => worker);
    player.setLiveSubtitleMode(true);
    player.load("https://example.invalid/live.m3u8");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const hls = hlsHarness.instance;
    expect(hls).toBeTruthy();
    vi.useFakeTimers();
    (video as { currentTime: number }).currentTime = 1;
    hls.emit("frag-loaded", { payload: new ArrayBuffer(2048), frag: { type: "main", start: 3 } });
    await vi.advanceTimersByTimeAsync(8_000);

    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(canvas.remove).toHaveBeenCalledOnce();
    expect(player.getEmbeddedSubtitleTracks()).toEqual([]);
    expect(video.pause).not.toHaveBeenCalled();
    player.destroy();
    vi.useRealTimers();
  });

  it("discovers/selects worker tracks and disposes subtitle resources without failing playback", async () => {
    const videoListeners = new Map<string, EventListener>();
    const context = { clearRect: vi.fn(), putImageData: vi.fn() };
    const canvas = { style: {}, width: 0, height: 0, setAttribute: vi.fn(), getContext: vi.fn(() => context), remove: vi.fn() };
    const video = {
      src: "", currentTime: 0, duration: Infinity, paused: false, readyState: 4,
      play: vi.fn(async () => undefined), pause: vi.fn(), load: vi.fn(), canPlayType: () => "",
      addEventListener: vi.fn((type: string, listener: EventListener) => videoListeners.set(type, listener)),
      removeEventListener: vi.fn((type: string) => videoListeners.delete(type)),
      removeAttribute: vi.fn(), getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 180 }),
      querySelectorAll: () => [],
      textTracks: { addEventListener: vi.fn(), removeEventListener: vi.fn(), length: 0 },
    } as unknown as HTMLVideoElement;
    const windowListeners = new Map<string, EventListener>();
    vi.stubGlobal("document", { createElement: vi.fn(() => canvas), body: { appendChild: vi.fn() } });
    vi.stubGlobal("window", { addEventListener: (type: string, listener: EventListener) => windowListeners.set(type, listener), removeEventListener: (type: string) => windowListeners.delete(type) });
    vi.stubGlobal("ImageData", class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });

    const workerListeners = new Map<string, EventListener>();
    const posted: LiveDvbWorkerRequest[] = [];
    const worker: WorkerPort = {
      postMessage: (message) => { posted.push(message); },
      addEventListener: (type, listener) => { workerListeners.set(type, listener); },
      removeEventListener: (type) => { workerListeners.delete(type); },
      terminate: vi.fn(),
    };
    const states: string[] = [];
    const player = new HtmlVideoPlayer(video, () => worker);
    player.setEventHandlers({ onStateChange: (state) => states.push(state) });
    player.setLiveSubtitleMode(true);
    player.load("https://example.invalid/live.m3u8");
    await new Promise((resolve) => setTimeout(resolve, 20));

    const hls = hlsHarness.instance;
    expect(hls).toBeTruthy();
    expect(hls.config).toMatchObject({ enableWebVTT: false, enableIMSC1: false, enableCEA708Captions: false, enableWorker: true });
    hls.emit("frag-loaded", { payload: new ArrayBuffer(2048), frag: { type: "main", start: 3 } });
    expect(posted.find((message) => message.type === "fragment")).toBeTruthy();
    workerListeners.get("message")?.(new MessageEvent("message", { data: { type: "tracks", tracks: [] } satisfies LiveDvbWorkerResponse }));
    expect(player.selectEmbeddedSubtitleTrack("off")).toBe(true);
    expect(player.selectEmbeddedSubtitleTrack("off")).toBe(true);
    expect(posted.filter((message) => message.type === "select")).toHaveLength(0);
    workerListeners.get("message")?.(new MessageEvent("message", { data: { type: "ack" } satisfies LiveDvbWorkerResponse }));
    const windowBytes = Math.floor(LIVE_DVB_MAX_FRAGMENT_BYTES / 188) * 188;
    const segment = new ArrayBuffer(1024 * 1024);
    const segmentBytes = new Uint8Array(segment);
    segmentBytes[0] = 0x11;
    segmentBytes[windowBytes] = 0x22;
    segmentBytes[windowBytes * 2] = 0x33;
    const fragment = { type: "main", start: 6 };
    hls.emit("frag-loaded", { payload: segment, frag: fragment });
    hls.emit("frag-decrypted", { payload: new ArrayBuffer(segment.byteLength), frag: fragment });
    // A new live segment arriving while the first is being scanned must wait,
    // otherwise every DVB cue in that segment is lost.
    const nextSegment = new Uint8Array(188);
    nextSegment[0] = 0x47;
    hls.emit("frag-loaded", { payload: nextSegment.buffer, frag: { type: "main", start: 10 } });
    expect(posted.filter((message) => message.type === "fragment")).toHaveLength(2);
    workerListeners.get("message")?.(new MessageEvent("message", { data: { type: "ack" } satisfies LiveDvbWorkerResponse }));
    workerListeners.get("message")?.(new MessageEvent("message", { data: { type: "ack" } satisfies LiveDvbWorkerResponse }));
    const windows = posted.filter((message) => message.type === "fragment") as Extract<LiveDvbWorkerRequest, { type: "fragment" }>[];
    expect(windows).toHaveLength(4);
    expect(windows.slice(1).map(({ buffer }) => buffer.byteLength)).toEqual([windowBytes, windowBytes, 1024 * 1024 - windowBytes * 2]);
    expect(windows.slice(1).map(({ buffer }) => new Uint8Array(buffer)[0])).toEqual([0x11, 0x22, 0x33]);
    workerListeners.get("message")?.(new MessageEvent("message", { data: { type: "ack" } satisfies LiveDvbWorkerResponse }));
    const queuedWindow = posted.filter((message) => message.type === "fragment").at(-1) as Extract<LiveDvbWorkerRequest, { type: "fragment" }>;
    expect(queuedWindow.startSeconds).toBe(10);
    expect(new Uint8Array(queuedWindow.buffer)[0]).toBe(0x47);
    workerListeners.get("message")?.(new MessageEvent("message", { data: { type: "ack" } satisfies LiveDvbWorkerResponse }));
    // Premiere's FHD media segments are about 12.8 MB. The old 10 MiB cap
    // silently discarded most of them, including every subtitle packet.
    const fhdSegmentBytes = 13 * 1024 * 1024;
    const beforeFhd = posted.filter((message) => message.type === "fragment").length;
    hls.emit("frag-loaded", { payload: new ArrayBuffer(fhdSegmentBytes), frag: { type: "main", start: 14 } });
    const fhdWindows = Math.ceil(fhdSegmentBytes / windowBytes);
    for (let index = 0; index < fhdWindows; index += 1) {
      workerListeners.get("message")?.(new MessageEvent("message", { data: { type: "ack" } satisfies LiveDvbWorkerResponse }));
    }
    expect(posted.filter((message) => message.type === "fragment")).toHaveLength(beforeFhd + fhdWindows);
    const overCap = new ArrayBuffer(20 * 1024 * 1024 + 188);
    hls.emit("frag-loaded", { payload: overCap, frag: { type: "main", start: 8 } });
    expect(posted.filter((message) => message.type === "fragment")).toHaveLength(beforeFhd + fhdWindows);
    const tracks: LiveDvbWorkerResponse = { type: "tracks", tracks: [{ id: "288:1", language: "fin", label: "fin · DVB" }] };
    workerListeners.get("message")?.(new MessageEvent("message", { data: tracks }));
    expect(player.getEmbeddedSubtitleTracks()).toContainEqual({ id: "dvb:288:1", language: "fin", label: "fin · DVB", selected: false });
    expect(player.selectEmbeddedSubtitleTrack("dvb:288:1")).toBe(true);
    expect(posted.some((message) => message.type === "select" && message.trackId === "288:1")).toBe(true);
    expect(player.selectEmbeddedSubtitleTrack("dvb:288:1")).toBe(true);
    expect(posted.filter((message) => message.type === "select" && message.trackId === "288:1")).toHaveLength(1);
    workerListeners.get("message")?.(new MessageEvent("message", { data: {
      type: "frame", width: 2, height: 1, screenWidth: 4, screenHeight: 2, x: 1, y: 1, rgba: new ArrayBuffer(8),
    } satisfies LiveDvbWorkerResponse }));
    expect(context.putImageData).toHaveBeenCalledOnce();
    expect(player.selectEmbeddedSubtitleTrack("off")).toBe(true);
    expect(player.selectEmbeddedSubtitleTrack("off")).toBe(true);
    expect(posted.filter((message) => message.type === "select" && message.trackId === "")).toHaveLength(1);

    workerListeners.get("message")?.(new MessageEvent("message", { data: { type: "error" } satisfies LiveDvbWorkerResponse }));
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(canvas.remove).toHaveBeenCalledOnce();
    expect(player.getEmbeddedSubtitleTracks()).toEqual([]);
    expect(states).not.toContain("error");
    expect(video.pause).not.toHaveBeenCalled();
    expect(windowListeners.size).toBe(0);
    player.destroy();
  });

  it.each([
    { name: "scans the segment copy kept before hls.js hands the bytes to its own worker", workerPath: "assets/hls.worker.js", scanned: 1 },
    { name: "keeps no copy when hls.js demuxes on the page", workerPath: undefined, scanned: 0 },
  ])("$name", async ({ workerPath, scanned }) => {
    const video = {
      src: "", currentTime: 0, duration: Infinity, paused: false, readyState: 4,
      play: vi.fn(async () => undefined), pause: vi.fn(), load: vi.fn(), canPlayType: () => "",
      addEventListener: vi.fn(), removeEventListener: vi.fn(), removeAttribute: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 180 }), querySelectorAll: () => [],
      textTracks: { addEventListener: vi.fn(), removeEventListener: vi.fn(), length: 0 },
    } as unknown as HTMLVideoElement;
    const canvas = { style: {}, width: 0, height: 0, setAttribute: vi.fn(), getContext: vi.fn(() => ({ clearRect: vi.fn(), putImageData: vi.fn() })), remove: vi.fn() };
    vi.stubGlobal("document", { createElement: vi.fn(() => canvas), body: { appendChild: vi.fn() } });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const posted: LiveDvbWorkerRequest[] = [];
    const worker: WorkerPort = { postMessage: (message) => { posted.push(message); }, addEventListener: vi.fn(), removeEventListener: vi.fn(), terminate: vi.fn() };
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const player = new HtmlVideoPlayer(video, () => worker, workerPath);
    player.setLiveSubtitleMode(true);
    player.load("https://example.invalid/live.m3u8");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const hls = hlsHarness.instance;
    // The provider address goes to hls.js on this device and nowhere else.
    expect(hls.loadSource.mock.calls).toEqual([["https://example.invalid/live.m3u8"]]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(posted)).not.toContain("example.invalid");
    expect(hls.config.workerPath).toBe(workerPath);
    expect(hls.config.enableInterstitialPlayback).toBe(false);

    const fragment = { type: "main", start: 8 };
    const bytes = new Uint8Array(188 * 4).fill(0xff);
    for (let offset = 0; offset < bytes.length; offset += 188) bytes[offset] = 0x47;
    const delivered = vi.fn();
    const Loader = hls.config.fLoader as new (config: unknown) => { load(context: unknown, config: unknown, callbacks: unknown): void };
    new Loader({}).load({ frag: fragment }, {}, { onSuccess: delivered });
    hlsHarness.complete!({ data: bytes.buffer }, {}, { frag: fragment }, null);
    expect(delivered).toHaveBeenCalledOnce();
    // A transferred buffer reads as empty on the page.
    hls.emit("frag-loaded", { payload: new ArrayBuffer(0), frag: fragment });

    const fragments = posted.filter((message) => message.type === "fragment") as Array<Extract<LiveDvbWorkerRequest, { type: "fragment" }>>;
    expect(fragments).toHaveLength(scanned);
    if (scanned) expect(fragments[0]).toMatchObject({ startSeconds: 8, buffer: { byteLength: bytes.length } });
    expect(JSON.stringify(posted.map((message) => message.type === "fragment" ? { ...message, buffer: undefined } : message))).not.toContain("example.invalid");
    expect(fetchSpy).not.toHaveBeenCalled();
    player.destroy();
  });
});
