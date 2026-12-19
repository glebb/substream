import { afterEach, describe, expect, it, vi } from "vitest";
import { HtmlVideoPlayer } from "./browser/html-video-player.ts";
import { BrowserTizenPlaybackPlayerFactory, ensurePlayReturnsPromise, supportsInAppHls } from "./player-factory.ts";

afterEach(() => vi.unstubAllGlobals());

function fakeVideo(play: () => unknown = () => undefined): HTMLVideoElement {
  return {
    play: vi.fn(play), pause: vi.fn(), load: vi.fn(), canPlayType: () => "", style: {},
    addEventListener: vi.fn(), removeEventListener: vi.fn(), removeAttribute: vi.fn(), querySelectorAll: () => [],
    textTracks: { addEventListener: vi.fn(), removeEventListener: vi.fn(), length: 0 },
  } as unknown as HTMLVideoElement;
}

function stubTizen(mediaSource: boolean): void {
  vi.stubGlobal("webapis", { avplay: {} });
  vi.stubGlobal("MediaSource", mediaSource ? { isTypeSupported: (type: string) => type.includes("avc1") } : undefined);
}

describe("in-app live subtitle player", () => {
  it("is offered only on a Samsung TV whose page can play H.264 through Media Source Extensions", () => {
    const factory = new BrowserTizenPlaybackPlayerFactory();
    const request = { playbackKind: "live" as const, streamUrl: "https://example.invalid/live.m3u8", inAppSubtitles: true };

    // An ordinary browser already decodes subtitles in its normal player.
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
    expect(factory.createDirect({ ...request, videoElement: fakeVideo() })).toBeNull();

    stubTizen(false);
    expect(supportsInAppHls()).toBe(false);
    expect(factory.createDirect({ ...request, videoElement: fakeVideo() })).toBeNull();

    stubTizen(true);
    expect(supportsInAppHls()).toBe(true);
    expect(factory.createDirect(request)).toBeNull();
    const player = factory.createDirect({ ...request, videoElement: fakeVideo() });
    expect(player).toBeInstanceOf(HtmlVideoPlayer);
    player?.destroy();
  });

  it("makes play() return a promise where the engine returns nothing", async () => {
    const legacy = fakeVideo(() => undefined);
    const nativePlay = legacy.play;
    ensurePlayReturnsPromise(legacy);
    ensurePlayReturnsPromise(legacy);
    await expect(legacy.play()).resolves.toBeUndefined();
    expect(nativePlay).toHaveBeenCalledOnce();

    const refusal = Promise.reject(new Error("synthetic refusal"));
    const modern = fakeVideo(() => refusal);
    ensurePlayReturnsPromise(modern);
    await expect(modern.play()).rejects.toThrow("synthetic refusal");
  });
});
