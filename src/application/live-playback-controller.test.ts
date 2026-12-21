import { describe, expect, it, vi } from "vitest";
import { LivePlaybackController, PlaybackCleanupError } from "./live-playback-controller.ts";
import { disposeMediaPlayer, PlaybackSessionGuard } from "./playback-lifecycle.ts";
import type { MediaPlayer, MediaPlayerEventHandlers } from "../platform/media-player.ts";

function player() {
  let handlers: MediaPlayerEventHandlers | null = null;
  const value = {
    setEventHandlers: vi.fn((next: MediaPlayerEventHandlers | null) => { handlers = next; }),
    load: vi.fn(), play: vi.fn(), pause: vi.fn(), restart: vi.fn(), skip: vi.fn(), setDisplayMode: vi.fn(), resize: vi.fn(), destroy: vi.fn(),
    setSubtitle: vi.fn(async () => ({ enabled: false })), setSubtitleEnabled: vi.fn(),
    emit(state: "playing" | "error") { handlers?.onStateChange(state); },
    emitProgress() { handlers?.onProgress?.({ currentTimeSeconds: 1, durationSeconds: 2 }); },
    emitTracks() { handlers?.onAudioTracksChange?.([]); handlers?.onEmbeddedSubtitleTracksChange?.([]); handlers?.onLiveBufferWindowChange?.(null); },
  } as unknown as MediaPlayer & { emit(state: "playing" | "error"): void; emitProgress(): void; emitTracks(): void; load: ReturnType<typeof vi.fn> };
  return value;
}

describe("LivePlaybackController", () => {
  it("starts the preferred player and leaves direct playback unopened while it plays", async () => {
    const preferred = player(), direct = player();
    const states: string[] = [];
    const controller = new LivePlaybackController({ directStreamUrl: "fixture://live", createDirect: () => direct, onPlayer: () => {},
      preferredStreamUrl: "fixture://live.m3u8", createPreferred: () => preferred, onPreferredState: (state) => states.push(state) });
    await controller.start();
    preferred.emit("playing");
    expect(preferred.load).toHaveBeenCalledWith("fixture://live.m3u8");
    expect(controller.currentPlayer).toBe(preferred);
    expect(direct.load).not.toHaveBeenCalled();
    expect(states).toEqual(["active"]);
    await controller.close();
    expect(preferred.destroy).toHaveBeenCalled();
  });

  it("releases a preferred player that fails before playing, then opens direct playback", async () => {
    const preferred = player(), direct = player();
    const states: string[] = [], reported: string[] = [];
    const order: string[] = [];
    (preferred.destroy as ReturnType<typeof vi.fn>).mockImplementation(() => { order.push("preferred released"); });
    direct.load.mockImplementation(() => { order.push("direct opened"); });
    const controller = new LivePlaybackController({ directStreamUrl: "fixture://live", createDirect: () => direct, onPlayer: () => {},
      onState: (state) => reported.push(state),
      preferredStreamUrl: "fixture://live.m3u8", createPreferred: () => preferred, onPreferredState: (state) => states.push(state) });
    await controller.start();
    preferred.emit("error");
    preferred.emit("error");
    await vi.waitFor(() => expect(direct.load).toHaveBeenCalledWith("fixture://live"));
    // One provider connection: the first player is gone before the next opens.
    expect(order).toEqual(["preferred released", "direct opened"]);
    expect(states).toEqual(["active", "failed"]);
    expect(reported).not.toContain("error");
    expect(controller.currentPlayer).toBe(direct);
    await controller.close();
  });

  it("reports an error from a preferred player that had already played", async () => {
    const preferred = player(), direct = player();
    const reported: string[] = [];
    const controller = new LivePlaybackController({ directStreamUrl: "fixture://live", createDirect: () => direct, onPlayer: () => {},
      onState: (state) => reported.push(state), preferredStreamUrl: "fixture://live.m3u8", createPreferred: () => preferred });
    await controller.start();
    preferred.emit("playing");
    preferred.emit("error");
    expect(reported).toEqual(["playing", "error"]);
    expect(direct.load).not.toHaveBeenCalled();
    await controller.close();
  });

  it("goes straight to direct playback when no preferred player is available", async () => {
    const direct = player();
    const controller = new LivePlaybackController({ directStreamUrl: "fixture://live", createDirect: () => direct, onPlayer: () => {},
      preferredStreamUrl: "fixture://live.m3u8", createPreferred: () => null });
    await controller.start();
    expect(direct.load).toHaveBeenCalledWith("fixture://live");
    await controller.close();
  });

  it("opens direct live channels on Chromium 47 without AbortController", async () => {
    vi.stubGlobal("AbortController", undefined);
    try {
      const direct = player();
      const controller = new LivePlaybackController({ directStreamUrl: "fixture://live", createDirect: () => direct, onPlayer: () => {} });
      await controller.start();
      expect(direct.load).toHaveBeenCalledWith("fixture://live");
      await controller.close();
    } finally { vi.unstubAllGlobals(); }
  });

  it("ignores late player events after the session closes", async () => {
    const direct = player();
    const states: string[] = [];
    const delivered: string[] = [];
    const controller = new LivePlaybackController({ directStreamUrl: "fixture://stream", createDirect: () => direct, onPlayer: () => {}, onState: (state) => states.push(state), onPlayerEvents: () => ({ onProgress: () => delivered.push("progress"), onAudioTracksChange: () => delivered.push("audio"), onEmbeddedSubtitleTracksChange: () => delivered.push("subtitles"), onLiveBufferWindowChange: () => delivered.push("buffer") }) });
    await controller.start();
    await controller.close();
    direct.emit("playing");
    direct.emitProgress();
    direct.emitTracks();
    expect(states).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it("rejects failed cleanup and allows an explicit cleanup retry", async () => {
    const direct = player();
    direct.dispose = vi.fn().mockRejectedValueOnce(new Error("synthetic release failure")).mockResolvedValue(undefined);
    const controller = new LivePlaybackController({ directStreamUrl: "fixture://stream", createDirect: () => direct, onPlayer: () => {} });
    await controller.start();
    await expect(controller.close()).rejects.toBeInstanceOf(PlaybackCleanupError);
    await controller.retryCleanup();
    expect(direct.dispose).toHaveBeenCalledTimes(2);
  });

  it("guards VOD callbacks and makes player disposal idempotent", async () => {
    const guard = new PlaybackSessionGuard();
    const first = guard.next();
    const second = guard.next();
    expect(guard.isCurrent(first)).toBe(false);
    expect(guard.isCurrent(second)).toBe(true);
    guard.close();
    expect(guard.isCurrent(second)).toBe(false);

    const direct = player();
    const firstDisposal = disposeMediaPlayer(direct);
    const secondDisposal = disposeMediaPlayer(direct);
    expect(secondDisposal).toBe(firstDisposal);
    await Promise.all([firstDisposal, secondDisposal]);
    expect(direct.destroy).toHaveBeenCalledTimes(1);
  });

  it("clears the direct native disposal timeout after release resolves", async () => {
    vi.useFakeTimers();
    const direct = player();
    direct.dispose = vi.fn(async () => {});
    const controller = new LivePlaybackController({ directStreamUrl: "fixture://stream", createDirect: () => direct, onPlayer: () => {} });
    await controller.start();
    await controller.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
