import type { PlaybackPlayerFactory } from "./media-player.ts";
import { HtmlVideoPlayer } from "./browser/html-video-player.ts";
import { TizenAvPlayPlayer, isTizenAvPlayAvailable } from "./tizen/avplay-player.ts";
import { TizenLiveRelayPlayer } from "./tizen/live-relay-player.ts";
import { createInThreadDvbWorkerPort } from "./browser/live-dvb-in-thread-port.ts";
import hlsWorkerUrl from "hls.js/dist/hls.worker.js?url";

/** Media Source Extensions with H.264 in MP4, which hls.js needs. */
export function supportsInAppHls(): boolean {
  const mediaSource = (globalThis as typeof globalThis & { MediaSource?: { isTypeSupported?(type: string): boolean } }).MediaSource;
  try { return typeof mediaSource?.isTypeSupported === "function" && mediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"'); } catch { return false; }
}

/** Default browser/Tizen player adapter. Other platforms can provide the same contract. */
export class BrowserTizenPlaybackPlayerFactory implements PlaybackPlayerFactory {
  createDirect(request: Parameters<PlaybackPlayerFactory["createDirect"]>[0]) {
    if (request.inAppSubtitles) {
      // AVPlay neither exposes DVB bitmap subtitles nor its stream bytes, so
      // the page's HLS player downloads the one stream and decodes both.
      if (!isTizenAvPlayAvailable() || !request.videoElement || !supportsInAppHls()) return null;
      ensurePlayReturnsPromise(request.videoElement);
      return new HtmlVideoPlayer(request.videoElement, createInThreadDvbWorkerPort, hlsWorkerUrl);
    }
    if (isTizenAvPlayAvailable() && request.container) {
      const player = new TizenAvPlayPlayer(request.container, request.onSubtitleCue ?? (() => {}));
      if (request.transportStreamMetadataUrl) player.setLiveAudioMetadataUrl(request.transportStreamMetadataUrl);
      return player;
    }
    return request.videoElement ? new HtmlVideoPlayer(request.videoElement) : null;
  }

  createRelay(request: Parameters<NonNullable<PlaybackPlayerFactory["createRelay"]>>[0]) {
    if (!isTizenAvPlayAvailable()) return null;
    return new TizenLiveRelayPlayer(request.container, request.config, request.channelId, {
      preferredLanguage: request.preferredLanguage === "en" ? "en" : "fi",
      ...(request.mediaToPlayheadOffsetMs !== undefined ? { mediaToPlayheadOffsetMs: request.mediaToPlayheadOffsetMs } : {}),
    });
  }
}

/**
 * Before Chromium 50, `play()` returns nothing. hls.js chains `.catch()` on its
 * result, and the exception that follows stops hls.js from loading media.
 */
export function ensurePlayReturnsPromise(video: HTMLVideoElement): void {
  const marked = video as HTMLVideoElement & { substreamPlayPromise?: boolean };
  if (marked.substreamPlayPromise) return;
  marked.substreamPlayPromise = true;
  const nativePlay = video.play;
  video.play = function play(this: HTMLVideoElement): Promise<void> {
    const result = nativePlay.call(video) as Promise<void> | undefined;
    return result && typeof result.then === "function" ? result : Promise.resolve();
  };
}
