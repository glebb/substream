import { describe, expect, it, vi } from "vitest";
import { WebOsPlaybackPlayerFactory } from "./player-factory.ts";
import { WebOsHtmlVideoPlayer } from "./html-video-player.ts";

vi.mock("./html-video-player.ts", () => ({ WebOsHtmlVideoPlayer: vi.fn(function (this: unknown) { return this; }) }));

describe("WebOsPlaybackPlayerFactory", () => {
  it("creates the shared HTML player only when a video surface is supplied", () => {
    const factory = new WebOsPlaybackPlayerFactory();
    const videoElement = {} as HTMLVideoElement;
    const player = factory.createDirect({ streamUrl: "https://media.example.invalid/synthetic.m3u8", videoElement });

    expect(player).toBeInstanceOf(WebOsHtmlVideoPlayer);
    expect(vi.mocked(WebOsHtmlVideoPlayer)).toHaveBeenCalledOnce();
    expect(vi.mocked(WebOsHtmlVideoPlayer)).toHaveBeenCalledWith(videoElement);
    expect(factory.createDirect({ streamUrl: "https://media.example.invalid/synthetic.m3u8", videoElement: null })).toBeNull();
  });

  it("passes the app-buffer opt-in only to VOD players", () => {
    const factory = new WebOsPlaybackPlayerFactory();
    const videoElement = {} as HTMLVideoElement;
    vi.mocked(WebOsHtmlVideoPlayer).mockClear();
    factory.createDirect({ playbackKind: "vod", bufferedVodStreaming: true, streamUrl: "https://media.example.invalid/synthetic.mkv", videoElement });
    expect(vi.mocked(WebOsHtmlVideoPlayer)).toHaveBeenLastCalledWith(videoElement, undefined, { bufferedVodStreaming: true });
    factory.createDirect({ playbackKind: "live", bufferedVodStreaming: true, streamUrl: "https://media.example.invalid/synthetic.m3u8", videoElement });
    expect(vi.mocked(WebOsHtmlVideoPlayer)).toHaveBeenLastCalledWith(videoElement);
    factory.createDirect({ playbackKind: "vod", streamUrl: "https://media.example.invalid/synthetic.mkv", videoElement });
    expect(vi.mocked(WebOsHtmlVideoPlayer)).toHaveBeenLastCalledWith(videoElement);
  });

  it("does not expose relay playback", () => {
    expect(new WebOsPlaybackPlayerFactory()).not.toHaveProperty("createRelay");
  });
});
