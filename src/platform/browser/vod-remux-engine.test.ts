import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BufferSource, BufferTarget, EncodedAudioPacketSource, EncodedVideoPacketSource, EncodedPacketSink, Input, MkvOutputFormat, Mp4OutputFormat, Output, MATROSKA, MP4 } from "mediabunny";
import { containsDolbyVisionConfiguration, installVodRemuxWorker, vodRemuxAacBitrate, type VodRemuxWorkerScope } from "./vod-remux-engine.ts";
import type { VodRemuxWorkerRequest, VodRemuxWorkerResponse } from "./vod-remux-protocol.ts";

const syntheticMkv = new Uint8Array(readFileSync(fileURLToPath(new URL("./__fixtures__/vod-remux-synthetic.mkv", import.meta.url))));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("VOD remux worker", () => {
  it.each([
    ["request", "cors-range"],
    ["status", "range-unsupported"],
    ["metadata", "range-metadata"],
    ["invalid", "range-invalid"],
  ] as const)("reports a safe distinct diagnostic for %s failures", async (failure, reason) => {
    vi.stubGlobal("fetch", async () => {
      if (failure === "request") throw new Error("https://provider.synthetic.invalid/media?token=synthetic-private");
      if (failure === "status") return new Response(new Uint8Array([1]), { status: 200 });
      return new Response(new Uint8Array([1]), {
        status: 206,
        headers: failure === "invalid" ? { "Content-Range": "invalid" } : {},
      });
    });
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", url: "https://provider.synthetic.invalid/media.mkv?token=synthetic-private", startSeconds: 0 });
    await worker.waitFor((message) => message.type === "error");
    expect(worker.messages).toEqual([{ type: "error", reason }]);
    expect(JSON.stringify(worker.messages)).not.toContain("synthetic-private");
    worker.send({ type: "dispose" });
  });

  it("reports fixed worker phases while blocked on credit and stops reporting after disposal", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      const match = new Headers(init?.headers).get("Range")!.match(/^bytes=(\d+)-(\d+)$/)!;
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]) + 1, syntheticMkv.length);
      return new Response(syntheticMkv.slice(start, end), { status: 206, headers: { "Content-Range": `bytes ${start}-${end - 1}/${syntheticMkv.length}` } });
    });
    const worker = new SyntheticWorkerScope(false);
    installVodRemuxWorker(worker);
    worker.send({ type: "start", url: "https://media.synthetic.invalid/movie.mkv?token=synthetic-secret", startSeconds: 0 });
    await worker.waitFor(message => message.type === "chunk");
    await vi.advanceTimersByTimeAsync(1000);
    expect(worker.messages.filter(message => message.type === "progress")).toEqual([{ type: "progress", phase: "waiting", downloadedBytes: expect.any(Number), requestBytes: expect.any(Number) }]);
    expect(JSON.stringify(worker.messages)).not.toContain("synthetic-secret");
    worker.send({ type: "dispose" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(worker.messages.filter(message => message.type === "progress")).toHaveLength(1);
  });

  it.each([
    ["default", {}],
    ["LG app buffer", { splitTracks: true, rangeRequestBytes: 4 * 1024 * 1024, supportedAudioCodecs: ["aac" as const] }],
  ])("downloads each byte about once across interleaved clusters (%s)", async (_label, options) => {
    const template = new Input({ formats: [MATROSKA], source: new BufferSource(syntheticMkv) });
    const videoTrack = (await template.getPrimaryVideoTrack())!;
    const audioTrack = (await template.getPrimaryAudioTrack())!;
    const videoConfig = (await videoTrack.getDecoderConfig())!;
    const audioConfig = (await audioTrack.getDecoderConfig())!;
    const videoPacket = (await new EncodedPacketSink(videoTrack).getFirstKeyPacket())!;
    const audioPacket = (await new EncodedPacketSink(audioTrack).getFirstPacket())!;
    // Expand a valid AVC sample with a length-prefixed filler NAL. The fixture
    // exercises byte-cache eviction without committing a large media file.
    const data = new Uint8Array(videoPacket.data.length + 4 + 16 * 1024);
    data.set(videoPacket.data);
    new DataView(data.buffer).setUint32(videoPacket.data.length, 16 * 1024);
    data[videoPacket.data.length + 4] = 12;
    data.fill(255, videoPacket.data.length + 5, data.length - 1);
    data[data.length - 1] = 128;
    const target = new BufferTarget();
    const output = new Output({ format: new MkvOutputFormat({ minimumClusterDuration: 2 }), target });
    const video = new EncodedVideoPacketSource("avc");
    const audio = new EncodedAudioPacketSource("aac");
    output.addVideoTrack(video, { decoderConfig: videoConfig });
    output.addAudioTrack(audio, { decoderConfig: audioConfig });
    await output.start();
    for (let i = 0; i < 1000; i++) {
      await video.add(videoPacket.clone({ data, timestamp: i / 24, duration: 1 / 24 }), { decoderConfig: videoConfig });
      await audio.add(audioPacket.clone({ timestamp: i / 24 }), { decoderConfig: audioConfig });
    }
    await output.finalize();
    template.dispose();
    const bytes = new Uint8Array(target.buffer!);
    let downloaded = 0;
    const provider = "https://provider.synthetic.invalid/cache-test.mkv?token=synthetic-private";
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(input).toBe(provider);
      expect(init).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
      expect(init?.body).toBeUndefined();
      const match = new Headers(init?.headers).get("Range")!.match(/^bytes=(\d+)-(\d+)$/)!;
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]) + 1, bytes.length);
      downloaded += end - start;
      return new Response(bytes.slice(start, end), { status: 206, headers: { "Content-Range": `bytes ${start}-${end - 1}/${bytes.length}` } });
    });
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", url: provider, startSeconds: 0, ...options });
    await worker.waitFor(message => message.type === "end" || message.type === "error");
    expect(worker.messages.at(-1)).toEqual({ type: "end" });
    // Budget for index/header reads. Parser prefetch beyond its bounded cache
    // used to download about twice the file on long titles.
    expect(downloaded).toBeLessThan(bytes.length * 1.1);
    expect(JSON.stringify(worker.messages.filter(message => message.type !== "chunk"))).not.toContain("synthetic-private");
  }, 15_000);

  it.each([0, 0.5])("packet-copies synthetic AVC/AAC Matroska into parseable fragmented MP4 with original timestamps (start: %s)", async (startSeconds) => {
    const videoDecoder = vi.fn(() => { throw new Error("decode path must not run"); });
    const videoEncoder = vi.fn(() => { throw new Error("encode path must not run"); });
    vi.stubGlobal("VideoDecoder", videoDecoder);
    vi.stubGlobal("VideoEncoder", videoEncoder);
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("Range");
      const match = range?.match(/^bytes=(\d+)-(\d+)$/);
      if (!match) return new Response(null, { status: 416 });
      const start = Number(match[1]);
      const endInclusive = Number(match[2]);
      if (start >= syntheticMkv.byteLength || endInclusive < start) return new Response(null, { status: 416 });
      const end = Math.min(endInclusive + 1, syntheticMkv.byteLength);
      return new Response(syntheticMkv.slice(start, end), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end - 1}/${syntheticMkv.byteLength}` },
      });
    });

    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    const responses = worker.messages;
    worker.send({ type: "start", url: "https://media.synthetic.invalid/movie.mkv", startSeconds });
    await worker.waitFor((message) => message.type === "end" || message.type === "error");

    const metadata = responses.find((message) => message.type === "metadata");
    expect(metadata?.type).toBe("metadata");
    if (metadata?.type !== "metadata") throw new Error("worker did not send metadata");
    expect(metadata.mimeType).toMatch(/^video\/mp4; codecs="avc1\.[0-9a-f]{6},mp4a\.40\./i);
    expect(metadata.audioTracks).toEqual([{ id: expect.any(Number), label: "Audio 1", language: "und" }]);
    expect(responses.at(-1)).toEqual({ type: "end" });

    const chunks = responses.filter((message): message is Extract<VodRemuxWorkerResponse, { type: "chunk" }> => message.type === "chunk");
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every(({ buffer }) => buffer.byteLength <= 8 * 1024 * 1024)).toBe(true);
    const mp4Bytes = concat(chunks.map(({ buffer }) => new Uint8Array(buffer)));

    const sourceInput = new Input({ formats: [MATROSKA], source: new BufferSource(syntheticMkv) });
    const sourceVideo = await sourceInput.getPrimaryVideoTrack();
    expect(sourceVideo).not.toBeNull();
    const originalFirstKey = await new EncodedPacketSink(sourceVideo!).getFirstKeyPacket();
    const outputInput = new Input({ formats: [MP4], source: new BufferSource(mp4Bytes) });
    expect(await outputInput.canRead()).toBe(true);
    expect(await outputInput.getMimeType()).toContain("avc1.");
    expect(await outputInput.getMimeType()).toContain("mp4a.40.");
    expect(await outputInput.getPrimaryAudioTrack()).not.toBeNull();
    const outputVideo = await outputInput.getPrimaryVideoTrack();
    expect(outputVideo).not.toBeNull();
    const outputFirstKey = await new EncodedPacketSink(outputVideo!).getFirstKeyPacket();
    expect(outputFirstKey).not.toBeNull();
    expect(outputFirstKey!.timestamp).toBeCloseTo(originalFirstKey!.timestamp, 3);

    // The remux path must not instantiate or call a WebCodecs decoder/encoder.
    expect(videoDecoder).not.toHaveBeenCalled();
    expect(videoEncoder).not.toHaveBeenCalled();
    worker.send({ type: "dispose" });
    sourceInput.dispose();
    outputInput.dispose();
  });
  it.each([false, true])("converts synthetic EAC3 to AAC without WebCodecs while copying video bytes (forced: %s)", async (forceDolbyAac) => {
    const bytes = new Uint8Array(readFileSync(fileURLToPath(new URL("./__fixtures__/vod-remux-eac3.mkv", import.meta.url))));
    vi.stubGlobal("AudioDecoder", undefined);
    vi.stubGlobal("AudioEncoder", undefined);
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      const match = new Headers(init?.headers).get("Range")!.match(/^bytes=(\d+)-(\d+)$/)!;
      const start = Number(match[1]); const end = Math.min(Number(match[2]) + 1, bytes.length);
      return new Response(bytes.slice(start, end), { status: 206, headers: { "Content-Range": `bytes ${start}-${end - 1}/${bytes.length}` } });
    });
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", url: "https://media.synthetic.invalid/eac3.mkv", startSeconds: 0, supportedAudioCodecs: forceDolbyAac ? ["aac", "eac3"] : ["aac"], forceDolbyAac });
    await worker.waitFor(m => m.type === "end" || m.type === "error");
    expect(worker.messages.at(-1)).toEqual({ type: "end" });
    expect(worker.messages.find(m => m.type === "metadata")).toMatchObject({ audioProcessing: "dolby-to-aac" });
    const mp4 = concat(worker.messages.flatMap(m => m.type === "chunk" ? [new Uint8Array(m.buffer)] : []));
    const output = new Input({ formats: [MP4], source: new BufferSource(mp4) });
    expect(await (await output.getPrimaryAudioTrack())!.getCodec()).toBe("aac");
    const original = new Input({ formats: [MATROSKA], source: new BufferSource(bytes) });
    const sourceVideo = await original.getPrimaryVideoTrack();
    const resultVideo = await output.getPrimaryVideoTrack();
    expect((await new EncodedPacketSink(resultVideo!).getFirstPacket())!.data)
      .toEqual((await new EncodedPacketSink(sourceVideo!).getFirstPacket())!.data);
    original.dispose(); output.dispose(); worker.send({ type: "dispose" });
  });

  it("converts a local EAC3 file to AAC in place without any network request", async () => {
    const bytes = new Uint8Array(readFileSync(fileURLToPath(new URL("./__fixtures__/vod-remux-eac3.mkv", import.meta.url))));
    const fetchSpy = vi.fn(async () => { throw new Error("local files must not be fetched"); });
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("AudioDecoder", undefined);
    vi.stubGlobal("AudioEncoder", undefined);
    const file = new File([bytes], "Synthetic.Local.S01E01.mkv", { type: "video/x-matroska" });
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", file, startSeconds: 0, supportedAudioCodecs: ["aac"] });
    await worker.waitFor(m => m.type === "end" || m.type === "error");
    expect(worker.messages.at(-1)).toEqual({ type: "end" });
    expect(worker.messages.find(m => m.type === "metadata")).toMatchObject({ audioProcessing: "dolby-to-aac" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(worker.messages.filter(m => m.type !== "chunk"))).not.toContain("Synthetic.Local");
    const mp4 = concat(worker.messages.flatMap(m => m.type === "chunk" ? [new Uint8Array(m.buffer)] : []));
    const output = new Input({ formats: [MP4], source: new BufferSource(mp4) });
    expect(await (await output.getPrimaryAudioTrack())!.getCodec()).toBe("aac");
    output.dispose();
    worker.send({ type: "dispose" });
  });

  it("packet-copies browser-supported audio from a local file at a seek position", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("local files must not be fetched"); }));
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", file: new Blob([syntheticMkv]), startSeconds: 0.5 });
    await worker.waitFor(m => m.type === "end" || m.type === "error");
    expect(worker.messages.at(-1)).toEqual({ type: "end" });
    expect(worker.messages.find(m => m.type === "metadata")).toMatchObject({ audioProcessing: "copy" });
    worker.send({ type: "dispose" });
  });

  it.each([
    [{ type: "start", startSeconds: 0 }],
    [{ type: "start", startSeconds: 0, file: new Blob([]) }],
    [{ type: "start", startSeconds: 0, url: "https://media.synthetic.invalid/a.mkv", file: new Blob([new Uint8Array([1])]) }],
  ])("rejects a start request without exactly one usable source (%#)", async (request) => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("must not fetch"); }));
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send(request as unknown as VodRemuxWorkerRequest);
    await worker.waitFor(m => m.type === "error");
    expect(worker.messages).toEqual([{ type: "error", reason: "invalid-media" }]);
  });

  it("re-fragments a progressive MP4 provider file for the app buffer", async () => {
    const mp4 = await syntheticProgressiveMp4();
    const requested = serveRanges(mp4);
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", url: "https://media.synthetic.invalid/movie.mp4?token=synthetic-secret", startSeconds: 0, supportedAudioCodecs: ["aac"], rejectDolbyVision: true, allowAudioConversion: false });
    await worker.waitFor((message) => message.type === "end" || message.type === "error");
    expect(worker.messages.find((message) => message.type === "error")).toBeUndefined();
    expect(worker.messages.find((message) => message.type === "metadata")).toMatchObject({ mimeType: expect.stringMatching(/^video\/mp4; codecs="avc1\.[0-9a-f]{6},mp4a\.40\.\d+"$/i), audioProcessing: "copy" });
    const chunks = worker.messages.flatMap((message) => message.type === "chunk" ? [new Uint8Array(message.buffer)] : []);
    const output = new Input({ formats: [MP4], source: new BufferSource(concat(chunks)) });
    expect(await (await output.getPrimaryVideoTrack())!.getCodec()).toBe("avc");
    output.dispose();
    expect(JSON.stringify(worker.messages)).not.toContain("synthetic-secret");
    expect(new Set(requested)).toEqual(new Set(["https://media.synthetic.invalid/movie.mp4?token=synthetic-secret"]));
    expect(worker.messages.find((message) => message.type === "metadata")).toMatchObject({ sourceBytes: mp4.length });
    worker.send({ type: "dispose" });
  });

  it("emits separate video-only and audio-only fragmented MP4 streams in split-track mode", async () => {
    const bytes = new Uint8Array(readFileSync(fileURLToPath(new URL("./__fixtures__/vod-remux-mixed-audio.mkv", import.meta.url))));
    serveRanges(bytes);
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", url: "https://media.synthetic.invalid/mixed.mkv", startSeconds: 0, supportedAudioCodecs: ["ac3", "eac3", "aac"], allowAudioConversion: false, splitTracks: true });
    await worker.waitFor((message) => message.type === "end" || message.type === "error");
    expect(worker.messages.find((message) => message.type === "error")).toBeUndefined();
    const metadata = worker.messages.find((message) => message.type === "metadata") as Extract<VodRemuxWorkerResponse, { type: "metadata" }>;
    expect(metadata.mimeType).toMatch(/^video\/mp4; codecs="avc1\.[0-9a-f]{6}"$/i);
    expect(metadata.audioMimeType).toBe('audio/mp4; codecs="ac-3"');
    const chunks = worker.messages.filter((message): message is Extract<VodRemuxWorkerResponse, { type: "chunk" }> => message.type === "chunk");
    const videoStream = new Input({ formats: [MP4], source: new BufferSource(concat(chunks.filter((chunk) => !chunk.track).map((chunk) => new Uint8Array(chunk.buffer)))) });
    const audioStream = new Input({ formats: [MP4], source: new BufferSource(concat(chunks.filter((chunk) => chunk.track === "audio").map((chunk) => new Uint8Array(chunk.buffer)))) });
    expect(await videoStream.getAudioTracks()).toHaveLength(0);
    expect(await (await videoStream.getPrimaryVideoTrack())!.getCodec()).toBe("avc");
    expect(await audioStream.getVideoTracks()).toHaveLength(0);
    expect(await (await audioStream.getPrimaryAudioTrack())!.getCodec()).toBe("ac3");
    videoStream.dispose();
    audioStream.dispose();
    worker.send({ type: "dispose" });
  });

  it("rejects a Matroska Dolby Vision header before parsing when asked, so the caller can play natively", async () => {
    // EBML magic, then a BlockAddIDType (0x41E7) carrying the dvcC FourCC.
    const header = new Uint8Array(4096);
    header.set([0x1a, 0x45, 0xdf, 0xa3, 0x41, 0xe7, 0x84, 0x64, 0x76, 0x63, 0x43]);
    const requested = serveRanges(header);
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    const url = "https://media.synthetic.invalid/dv.mkv?token=synthetic-secret";
    worker.send({ type: "start", url, startSeconds: 0, rejectDolbyVision: true });
    await worker.waitFor((message) => message.type === "error");
    expect(worker.messages).toEqual([{ type: "error", reason: "unsupported-video" }]);
    // The header probe is one direct request to the provider URL itself.
    expect(requested).toEqual([url]);
    worker.send({ type: "dispose" });
  });

  it("detects Dolby Vision configuration only in container headers", () => {
    const ebml = [0x1a, 0x45, 0xdf, 0xa3];
    const cluster = [0x1f, 0x43, 0xb6, 0x75];
    const fourCc = (value: string) => [...value].map((char) => char.charCodeAt(0));
    expect(containsDolbyVisionConfiguration(new Uint8Array([...ebml, 0, ...fourCc("dvcC"), ...cluster]))).toBe(true);
    expect(containsDolbyVisionConfiguration(new Uint8Array([...ebml, 0, ...fourCc("dvvC")]))).toBe(true);
    // Media bytes after the first cluster are not track configuration.
    expect(containsDolbyVisionConfiguration(new Uint8Array([...ebml, 0, ...cluster, ...fourCc("dvcC")]))).toBe(false);
    expect(containsDolbyVisionConfiguration(new Uint8Array([...ebml, 0, ...fourCc("dvh1"), ...cluster]))).toBe(false);
    expect(containsDolbyVisionConfiguration(new Uint8Array([0, 0, 0, 24, ...fourCc("ftyp"), ...fourCc("dvh1")]))).toBe(true);
    expect(containsDolbyVisionConfiguration(new Uint8Array([0, 0, 0, 24, ...fourCc("ftyp"), ...fourCc("isom")]))).toBe(false);
    expect(containsDolbyVisionConfiguration(syntheticMkv)).toBe(false);
  });

  it("keeps unsupported Dolby audio an error instead of converting it when conversion is disallowed", async () => {
    const bytes = new Uint8Array(readFileSync(fileURLToPath(new URL("./__fixtures__/vod-remux-mixed-audio.mkv", import.meta.url))));
    const original = new Input({ formats: [MATROSKA], source: new BufferSource(bytes) });
    const primary = (await original.getPrimaryAudioTrack())!;
    expect(await primary.getCodec()).toBe("ac3");
    serveRanges(bytes);
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", url: "https://media.synthetic.invalid/mixed.mkv", startSeconds: 0, supportedAudioCodecs: ["aac"], audioTrackId: primary.id, allowAudioConversion: false });
    await worker.waitFor((message) => message.type === "error" || message.type === "metadata");
    expect(worker.messages).toEqual([{ type: "error", reason: "unsupported-audio", audioCodec: "AC3" }]);
    original.dispose();
    worker.send({ type: "dispose" });
  });

  it("sizes the AAC bitrate for multichannel Dolby without lowering stereo", () => {
    expect(vodRemuxAacBitrate(1)).toBe(192_000);
    expect(vodRemuxAacBitrate(2)).toBe(192_000);
    expect(vodRemuxAacBitrate(6)).toBe(384_000);
    expect(vodRemuxAacBitrate(8)).toBe(512_000);
    expect(vodRemuxAacBitrate(Number.NaN)).toBe(192_000);
  });

  it.each([
    [undefined, "opus", undefined],
    [["ac3", "opus"], "ac3", undefined],
    [[], undefined, "AC3"],
    [["opus"], undefined, "AC3"],
  ] as const)("gates mixed audio by browser capability and preserves explicit selections (%j)", async (capabilities, expectedCodec, failureLabel) => {
    const bytes = new Uint8Array(readFileSync(fileURLToPath(new URL("./__fixtures__/vod-remux-mixed-audio.mkv", import.meta.url))));
    const original = new Input({ formats: [MATROSKA], source: new BufferSource(bytes) });
    const primary = await original.getPrimaryAudioTrack();
    expect(await primary!.getCodec()).toBe("ac3");
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      const match = new Headers(init?.headers).get("Range")!.match(/^bytes=(\d+)-(\d+)$/)!;
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]) + 1, bytes.length);
      return new Response(bytes.slice(start, end), { status: 206, headers: { "Content-Range": `bytes ${start}-${end - 1}/${bytes.length}` } });
    });
    const worker = new SyntheticWorkerScope();
    installVodRemuxWorker(worker);
    worker.send({ type: "start", url: "https://media.synthetic.invalid/mixed.mkv", startSeconds: 0,
      supportedAudioCodecs: capabilities ? [...capabilities] : ["opus"],
      ...(failureLabel && capabilities?.length ? { audioTrackId: primary!.id } : {}),
    });
    await worker.waitFor((message) => message.type === "end" || message.type === "error");
    if (failureLabel) {
      expect(worker.messages).toEqual([{ type: "error", reason: "unsupported-audio", audioCodec: failureLabel }]);
    } else {
      expect(worker.messages.at(-1)).toEqual({ type: "end" });
      const chunks = worker.messages.flatMap((message) => message.type === "chunk" ? [new Uint8Array(message.buffer)] : []);
      const output = new Input({ formats: [MP4], source: new BufferSource(concat(chunks)) });
      const track = await output.getPrimaryAudioTrack();
      expect(await track!.getCodec()).toBe(expectedCodec);
      const sourceTrack = (await original.getAudioTracks()).find(asyncTrack => asyncTrack.id === (worker.messages.find(m => m.type === "metadata") as Extract<VodRemuxWorkerResponse, { type: "metadata" }>).selectedAudioTrackId)!;
      const sourcePacket = await new EncodedPacketSink(sourceTrack).getFirstPacket();
      const outputPacket = await new EncodedPacketSink(track!).getFirstPacket();
      expect(outputPacket!.data).toEqual(sourcePacket!.data);
      output.dispose();
    }
    original.dispose();
    worker.send({ type: "dispose" });
  });

});

class SyntheticWorkerScope implements VodRemuxWorkerScope {
  readonly messages: VodRemuxWorkerResponse[] = [];
  constructor(private readonly autoAck = true) {}

  private listener?: (event: MessageEvent<VodRemuxWorkerRequest>) => void;
  private waiters: Array<{ predicate: (message: VodRemuxWorkerResponse) => boolean; resolve: () => void }> = [];

  addEventListener(_type: "message", listener: (event: MessageEvent<VodRemuxWorkerRequest>) => void): void {
    this.listener = listener;
  }

  postMessage(message: VodRemuxWorkerResponse): void {
    this.messages.push(message);
    for (const waiter of this.waiters) {
      if (waiter.predicate(message)) waiter.resolve();
    }
    this.waiters = this.waiters.filter((waiter) => !waiter.predicate(message));
    if (message.type === "chunk" && this.autoAck) queueMicrotask(() => this.send({ type: "ack" }));
  }

  send(message: VodRemuxWorkerRequest): void {
    this.listener?.({ data: message } as MessageEvent<VodRemuxWorkerRequest>);
  }

  waitFor(predicate: (message: VodRemuxWorkerResponse) => boolean): Promise<void> {
    const existing = this.messages.find(predicate);
    if (existing) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push({ predicate, resolve }));
  }
}

/** Serves byte ranges and returns every requested URL, so tests can assert destinations. */
function serveRanges(bytes: Uint8Array): string[] {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requested.push(String(input instanceof Request ? input.url : input));
    const match = new Headers(init?.headers).get("Range")!.match(/^bytes=(\d+)-(\d+)$/)!;
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]) + 1, bytes.length);
    return new Response(bytes.slice(start, end), { status: 206, headers: { "Content-Range": `bytes ${start}-${end - 1}/${bytes.length}` } });
  });
  return requested;
}

/** Copies the synthetic MKV's packets into a progressive (non-fragmented) MP4. */
async function syntheticProgressiveMp4(): Promise<Uint8Array> {
  const input = new Input({ formats: [MATROSKA], source: new BufferSource(syntheticMkv) });
  const videoTrack = (await input.getPrimaryVideoTrack())!;
  const audioTrack = (await input.getPrimaryAudioTrack())!;
  const videoConfig = (await videoTrack.getDecoderConfig())!;
  const audioConfig = (await audioTrack.getDecoderConfig())!;
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const video = new EncodedVideoPacketSource("avc");
  const audio = new EncodedAudioPacketSource("aac");
  output.addVideoTrack(video, { decoderConfig: videoConfig });
  output.addAudioTrack(audio, { decoderConfig: audioConfig });
  await output.start();
  for await (const packet of new EncodedPacketSink(videoTrack).packets()) await video.add(packet, { decoderConfig: videoConfig });
  for await (const packet of new EncodedPacketSink(audioTrack).packets()) await audio.add(packet, { decoderConfig: audioConfig });
  await output.finalize();
  input.dispose();
  return new Uint8Array(target.buffer!);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
