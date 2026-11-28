import type { PlaybackPlayerFactory } from "../media-player.ts";
import { WebOsHtmlVideoPlayer } from "./html-video-player.ts";

/** webOS uses the shared HTML media implementation and its browser-native HLS/MSE paths. */
export class WebOsPlaybackPlayerFactory implements PlaybackPlayerFactory {
  createDirect(request: Parameters<PlaybackPlayerFactory["createDirect"]>[0]) {
    if (!request.videoElement) return null;
    // The app buffer is an opt-in for VOD files; live TV keeps its HLS path.
    return request.playbackKind === "vod" && request.bufferedVodStreaming === true
      ? new WebOsHtmlVideoPlayer(request.videoElement, undefined, { bufferedVodStreaming: true })
      : new WebOsHtmlVideoPlayer(request.videoElement);
  }
}
