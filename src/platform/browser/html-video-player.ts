import { positiveMetadataNumber, technicalToken } from "../stream-information.ts";
import type { AudioTrack, EmbeddedSubtitleTrack, LiveBufferWindow, LocalMediaFile, MediaPlayer, MediaPlayerEventHandlers, PlaybackState, StreamInformation, SubtitleAttachment, VideoDisplayMode } from "../media-player.ts";
import { srtToWebVtt } from "../../core/subtitles/srt-to-vtt.ts";
import { shiftWebVttCues } from "../../core/subtitles/webvtt-timing.ts";
import { normalizeSubtitleOffsetSeconds } from "../../core/subtitles/timing.ts";
import { createLiveDvbWorkerClient, LIVE_DVB_MAX_FRAGMENT_BYTES, type LiveDvbWorkerClient, type LiveDvbWorkerResponse, type LiveDvbWorkerTrack, type WorkerPort } from "./live-dvb-worker-protocol.ts";
import { LiveDvbOverlay } from "./live-dvb-overlay.ts";
import { LiveAudioTsProcessor, processLiveAudioFragment } from "./live-audio-ts.ts";
import { BrowserVodRemuxSession, canRemuxBrowserVod } from "./browser-vod-remux.ts";

const PLAYBACK_START_TIMEOUT_MS = 8_000;
// VOD files can need additional metadata/range requests before the first frame,
// especially on mobile networks. Keep the shorter deadline for live tuning.
const VOD_PLAYBACK_START_TIMEOUT_MS = 45_000;
const BUFFERING_GRACE_MS = 750;
// Three automatic attempts per loaded title/channel; new loads reset the budget.
const NETWORK_RECOVERY_DELAYS_MS = [1_000, 2_000, 4_000];
const DVB_WORKER_WATCHDOG_MS = 8_000;
const TS_PACKET_BYTES = 188;
const DVB_MAX_CAPTURED_FRAGMENT_BYTES = 20 * 1024 * 1024;
const DVB_MAX_PENDING_FRAGMENTS = 2;
const DVB_CAPTURE_WINDOW_BYTES = Math.floor(LIVE_DVB_MAX_FRAGMENT_BYTES / TS_PACKET_BYTES) * TS_PACKET_BYTES;

/** Short fixed code for why the app buffer gave up: the reason, the audio label, and for MSE rejections the codec families. */
function fallbackCode(reason: string, audioCodec: string | undefined, codecs: { videoCodec?: string; audioCodec?: string }): string {
  const family = (codec: string | undefined) => codec?.match(/^[a-z0-9-]{2,8}/i)?.[0];
  const rejected = reason === "browser-unsupported" ? [family(codecs.videoCodec), family(codecs.audioCodec)].filter(Boolean).join(" ") : "";
  return [reason, audioCodec, rejected].filter(Boolean).join(" ");
}

/** Buffer depth for opt-in app-owned VOD streaming. */
export interface BufferedVodStreamingProfile {
  forwardBufferSeconds: number;
  backBufferSeconds: number;
  /** Feed video and audio through separate SourceBuffers (required for Dolby audio on LG). */
  splitTracks?: boolean;
  /** Seconds buffered before playback starts or resumes after a seek. */
  startupBufferSeconds?: number;
  /** Provider range request size with read-ahead. */
  rangeRequestBytes?: number;
  /** Upper bound when read-ahead grows with measured speed. */
  maxRangeRequestBytes?: number;
}

export interface HtmlVideoBackgroundSnapshot {
  streamUrl: string;
  currentTimeSeconds: number;
  restorePosition: boolean;
  wasPlaying: boolean;
}

function logCompatibilityHlsEvent(event: string, value: unknown): void {
  const data = value && typeof value === "object" ? value as {
    type?: unknown; details?: unknown; fatal?: unknown; response?: { code?: unknown };
    frag?: { sn?: unknown; type?: unknown; stats?: { loaded?: unknown } };
    networkDetails?: { status?: unknown; readyState?: unknown; name?: unknown };
    mimeType?: unknown;
    sourceBufferName?: unknown; error?: { name?: unknown };
  } : {};
  const safeName = (item: unknown) => typeof item === "string" && /^[a-zA-Z0-9_]{1,64}$/.test(item) ? item : undefined;
  const status = Number(data.response?.code);
  const segmentNumber = Number(data.frag?.sn);
  const loadedBytes = Number(data.frag?.stats?.loaded);
  const safe = {
    event: safeName(event), type: safeName(data.type), detail: safeName(data.details),
    fatal: typeof data.fatal === "boolean" ? data.fatal : undefined,
    status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
    segment: Number.isSafeInteger(segmentNumber) && segmentNumber >= 0 ? segmentNumber : undefined,
    segmentType: safeName(data.frag?.type),
    sourceBuffer: safeName(data.sourceBufferName), errorName: safeName(data.error?.name),
    mimeType: typeof data.mimeType === "string" && /^[a-zA-Z0-9_./;=," -]{1,120}$/.test(data.mimeType) ? data.mimeType : undefined,
    networkStatus: Number.isInteger(Number(data.networkDetails?.status)) && Number(data.networkDetails?.status) >= 100 && Number(data.networkDetails?.status) <= 599 ? Number(data.networkDetails?.status) : undefined,
    networkReadyState: Number.isInteger(Number(data.networkDetails?.readyState)) ? Number(data.networkDetails?.readyState) : undefined,
    networkErrorName: safeName(data.networkDetails?.name),
    loadedBytes: Number.isSafeInteger(loadedBytes) && loadedBytes >= 0 ? loadedBytes : undefined,
  };
  console.warn(`[media-compat:hls] ${JSON.stringify(safe)}`);
}

function logCompatibilityHlsDiagnostic(event: string, value: unknown): void {
  if (!import.meta.env.DEV || typeof window === "undefined" || !new URLSearchParams(window.location.search).has("mediaDebug")) return;
  const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const safeName = (item: unknown) => typeof item === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(item) ? item : undefined;
  const tracksValue = data.tracks && typeof data.tracks === "object"
    ? data.tracks as Record<string, unknown>
    : Object.fromEntries(["audio", "video", "audiovideo"].flatMap((name) => data[name] && typeof data[name] === "object" ? [[name, data[name]]] : []));
  const tracks = Object.fromEntries(Object.entries(tracksValue).map(([name, item]) => {
    const track = item && typeof item === "object" ? item as Record<string, unknown> : {};
    return [name, { codec: safeName(track.codec), levelCodec: safeName(track.levelCodec), container: safeName(track.container), id: safeName(track.id) }];
  }));
  const output = {
    event: safeName(event), trackNames: Object.keys(tracksValue).filter((name) => /^[a-zA-Z]{1,20}$/.test(name)), tracks,
    segment: typeof data.frag === "object" && data.frag ? Number((data.frag as { sn?: unknown }).sn) : undefined,
    bytes: typeof data.frag === "object" && data.frag ? Number(((data.frag as { stats?: { loaded?: unknown } }).stats?.loaded)) : undefined,
    codec: safeName(data.codec), mimeType: safeName(data.mimeType),
    levelCount: Array.isArray(data.levels) ? data.levels.length : undefined,
    firstLevel: Number.isSafeInteger(data.firstLevel) ? data.firstLevel : undefined,
    audioTrackCount: Array.isArray(data.audioTracks) ? data.audioTracks.length : undefined,
  };
  console.info(`[media-compat:hls-debug] ${JSON.stringify(output)}`);
}

function browserSupportsAudioCodec(video: HTMLVideoElement, codec: string): boolean {
  try { return typeof video.canPlayType === "function" && !!video.canPlayType(codec); } catch { return false; }
}

function createAudioFragmentLoader(
  Hls: typeof import("hls.js").default,
  processor: LiveAudioTsProcessor,
  onTracksChanged: () => void,
  onFragmentData?: (fragment: object, data: ArrayBuffer) => void,
): import("hls.js").FragmentLoaderConstructor {
  const BaseLoader = Hls.DefaultConfig.loader;
  class AudioFragmentLoader extends BaseLoader {
    override load(context: import("hls.js").LoaderContext, config: import("hls.js").LoaderConfiguration, callbacks: import("hls.js").LoaderCallbacks<import("hls.js").LoaderContext>): void {
      const success = callbacks.onSuccess;
      super.load(context, config, {
        ...callbacks,
        onSuccess: (response, stats, loadedContext, networkDetails) => {
          if (response.data instanceof ArrayBuffer) {
            response.data = processLiveAudioFragment(response.data, processor);
            onTracksChanged();
            const fragment = (loadedContext as { frag?: object }).frag;
            if (fragment && onFragmentData) { try { onFragmentData(fragment, response.data as ArrayBuffer); } catch { /* Subtitles never block playback. */ } }
          }
          success(response, stats, loadedContext, networkDetails);
        },
      });
    }
  }
  return AudioFragmentLoader as unknown as import("hls.js").FragmentLoaderConstructor;
}

export class HtmlVideoPlayer implements MediaPlayer {
  private hls: HlsSubtitleController | undefined;
  private liveAudioTs = new LiveAudioTsProcessor();
  private preferredAudioTrackId: string | undefined;
  private sourceUrl: string | undefined;
  private backgroundSuspended = false;
  private lastAudioTracksSignature: string | undefined;
  private liveSubtitleMode = false;
  private vodSubtitleMode = false;
  private vodSubtitleDiscoveryComplete = false;
  private liveDvbSubtitleTracks: LiveDvbWorkerTrack[] = [];
  private selectedDvbSubtitleId: string | undefined;
  private subtitlesDisabled = false;
  private dvbWorker: LiveDvbWorkerClient | undefined;
  private dvbOverlay: LiveDvbOverlay | undefined;
  private dvbHlsListeners: Array<[string, (event: string, data: Record<string, unknown>) => void]> = [];
  private dvbWatchdog: ReturnType<typeof setTimeout> | undefined;
  private dvbCaptureFragment: { payload: ArrayBuffer; startSeconds: number; nextOffset: number; byteLength: number } | undefined;
  private dvbPendingFragments: Array<{ payload: ArrayBuffer; startSeconds: number; nextOffset: number; byteLength: number }> = [];
  private dvbSeenFragments = new WeakSet<object>();
  private dvbFragmentCopies = new WeakMap<object, ArrayBuffer>();
  private selectedNativeSubtitleTrack: TextTrack | undefined;
  private loadGeneration = 0;
  private subtitleObjectUrl: string | undefined;
  private subtitleText: string | undefined;
  private subtitleLabel = "";
  private subtitleLanguage = "";
  private subtitleTimingOffsetSeconds = 0;
  private subtitleEnabled = true;
  private subtitleTrack: HTMLTrackElement | undefined;
  private compatibilityPath: string | undefined;
  private compatibilitySourceUrl: string | undefined;
  private compatibilityDurationSeconds: number | null = null;
  private compatibilityOffsetSeconds = 0;
  private eventHandlers: MediaPlayerEventHandlers | null = null;
  private pendingSeekSeconds: number | null = null;
  private playbackStartTimer: ReturnType<typeof setTimeout> | undefined;
  private startupTimedOut = false;
  private playbackFailed = false;
  private playFailure = "none";
  private playAttempt = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryAttempts = 0;
  private recoveryActive = false;
  private recoveryStartSeconds = 0;
  private userPaused = false;
  private remuxSession: BrowserVodRemuxSession | undefined;
  private remuxStatus = "none";
  /** The viewer's local file for the current object URL; `remux` turns off after a native fallback. */
  private localMedia: (LocalMediaFile & { remux: boolean }) | undefined;
  private bufferingTimer: ReturnType<typeof setTimeout> | undefined;
  private bufferingStartTime: number | undefined;
  private readonly eventListeners: Array<[string, EventListener]>;

  /** Platform adapters can use a native Matroska pipeline instead of MP4 MSE. */
  protected shouldRemuxMatroska(): boolean { return true; }

  /**
   * Opt-in app-owned buffering for a provider VOD URL: bounded range requests,
   * an on-device MP4 re-fragment and a deep MSE buffer instead of the
   * browser's native progressive player. Null keeps native playback.
   */
  protected bufferedVodStreamingProfile(_streamUrl: string): BufferedVodStreamingProfile | null { return null; }

  /** A URL whose app-buffered attempt failed stays on native playback until another URL loads. */
  private nativeVodFallbackUrl: string | undefined;
  /** Fixed failure code (never a URL or message) for the Stream information row. */
  private nativeVodFallbackCode = "";
  private bufferedVodActive = false;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly workerFactory?: () => WorkerPort,
    /** URL of hls.js's worker script; without it hls.js demuxes on the page. */
    private readonly hlsWorkerPath?: string,
  ) {
    this.eventListeners = [
      ["loadstart", () => this.emit("loading")],
      ["playing", () => { this.clearBufferingTimer(); this.emit("playing"); }],
      ["canplay", () => { this.clearBufferingTimer(); this.emitPlayingIfMediaIsAdvancing(); }],
      // hls.js can issue a short waiting event while it appends the next live
      // segment even though frames keep arriving. Do not flash "Connecting"
      // for that harmless transition.
      ["waiting", () => this.armBufferingTimer()],
      ["pause", () => { this.clearBufferingTimer(); if (!this.video.ended) this.emit("paused"); }],
      ["ended", () => { this.clearBufferingTimer(); this.emit("ended"); }],
      ["error", () => this.handleMediaError()],
      ["loadedmetadata", () => this.applyPendingSeek()],
      ["loadedmetadata", () => this.refreshEmbeddedSubtitleTracks()],
      ["playing", () => this.refreshEmbeddedSubtitleTracks()],
      ["loadedmetadata", () => this.emitAudioTracksChanged()],
      ["playing", () => this.emitAudioTracksChanged()],
      ["timeupdate", () => {
        // A timeupdate is conclusive evidence that media is advancing, even
        // when Chromium briefly reports an older readyState during an HLS
        // append. It wins over a preceding transient waiting event.
        this.clearBufferingTimer();
        if (this.recoveryActive && !this.video.error && !this.video.paused
          && this.pendingSeekSeconds === null
          && (this.liveSubtitleMode ? this.video.currentTime !== this.recoveryStartSeconds : this.video.currentTime > this.recoveryStartSeconds)) {
          this.recoveryActive = false;
          this.clearPlaybackStartTimer();
        }
        this.emit("playing");
        this.emitProgress(); this.emitLiveBufferWindow(); this.dvbWorker?.setTime(this.video.currentTime);
      }],
      ["durationchange", () => { this.applyPendingSeek(); this.emitProgress(); this.emitLiveBufferWindow(); }],
      ["progress", () => this.emitLiveBufferWindow()],
      ["loadedmetadata", () => this.emitLiveBufferWindow()],
    ];
    for (const [type, listener] of this.eventListeners) this.video.addEventListener(type, listener);
    const textTracks = this.video.textTracks;
    textTracks?.addEventListener?.("addtrack", this.onNativeSubtitleTracksChanged);
    textTracks?.addEventListener?.("removetrack", this.onNativeSubtitleTracksChanged);
    const audioTracks = audioTrackList(this.video);
    audioTracks?.addEventListener?.("addtrack", this.onAudioTracksChanged);
    audioTracks?.addEventListener?.("removetrack", this.onAudioTracksChanged);
    audioTracks?.addEventListener?.("change", this.onAudioTracksChanged);
  }

  setEventHandlers(handlers: MediaPlayerEventHandlers | null): void {
    this.eventHandlers = handlers;
  }

  setLiveSubtitleMode(enabled: boolean): void {
    this.liveSubtitleMode = enabled;
    this.subtitlesDisabled = false;
    if (enabled) this.suppressNativeSubtitleDefaults();
    else {
      this.disposeDvbSubtitlePath();
    }
    this.refreshEmbeddedSubtitleTracks();
  }

  setVodSubtitleMode(enabled: boolean): void {
    this.vodSubtitleMode = enabled;
    this.vodSubtitleDiscoveryComplete = false;
    if (enabled) this.suppressNativeSubtitleDefaults();
    this.refreshEmbeddedSubtitleTracks();
  }

  isVodSubtitleDiscoveryComplete(): boolean { return this.vodSubtitleDiscoveryComplete; }

  /**
   * Local Matroska goes through the same on-device remux as provider MKV, so
   * Dolby audio that the browser cannot decode is converted to AAC instead of
   * playing silently. Other containers keep native object-URL playback.
   */
  loadLocalFile(media: LocalMediaFile): void {
    this.localMedia = { file: media.file, url: media.url, container: media.container, remux: media.container === "matroska" };
    this.load(media.url);
  }

  load(streamUrl: string): void {
    this.backgroundSuspended = false;
    this.pendingSeekSeconds = null;
    this.cancelRecovery();
    this.recoveryAttempts = 0;
    this.userPaused = false;
    this.remuxSession?.dispose();
    this.remuxSession = undefined;
    this.remuxStatus = "none";
    this.startupTimedOut = false;
    this.playbackFailed = false;
    this.playFailure = "none";
    this.playAttempt += 1;
    this.sourceUrl = streamUrl;
    // A background resume reloads the same object URL and keeps its file.
    if (this.localMedia && this.localMedia.url !== streamUrl) this.localMedia = undefined;
    const localMedia = this.localMedia;
    const generation = ++this.loadGeneration;
    this.stopCompatibilityPlayback();
    this.compatibilitySourceUrl = undefined;
    this.compatibilityDurationSeconds = null;
    this.compatibilityOffsetSeconds = 0;
    this.disposeDvbSubtitlePath();
    this.subtitlesDisabled = false;
    this.selectedNativeSubtitleTrack = undefined;
    this.vodSubtitleDiscoveryComplete = false;
    this.hls?.destroy();
    this.hls = undefined;
    this.liveAudioTs = new LiveAudioTsProcessor();
    this.lastAudioTracksSignature = undefined;
    if (this.preferredAudioTrackId) this.liveAudioTs.requestSelection(this.preferredAudioTrackId);
    this.clearPlaybackStartTimer();
    this.emit("loading");
    const supportsEac3 = browserSupportsAudioCodec(this.video, 'audio/mp4; codecs="ec-3"');
    const supportsAc3 = browserSupportsAudioCodec(this.video, 'audio/mp4; codecs="ac-3"');
    const supportsH264 = browserSupportsAudioCodec(this.video, 'video/mp4; codecs="avc1.640028"');
    if (this.shouldRemuxMatroska() && import.meta.env.DEV && /\.mkv(?:[?#]|$)/i.test(streamUrl) && supportsH264 && (!supportsEac3 || !supportsAc3)) {
      this.compatibilitySourceUrl = streamUrl;
      this.video.pause();
      this.video.removeAttribute("src");
      this.video.load();
      void this.loadCompatibilityStream(streamUrl, generation);
      return;
    }
    this.armPlaybackStartTimer(generation);
    if (this.nativeVodFallbackUrl !== streamUrl) this.nativeVodFallbackUrl = undefined;
    const requestedProfile = !localMedia && this.vodSubtitleMode && !this.liveSubtitleMode
      && this.nativeVodFallbackUrl === undefined && !/\.m3u8(?:[?#]|$)/i.test(streamUrl)
      ? this.bufferedVodStreamingProfile(streamUrl) : null;
    // Without MSE and workers the opt-in has nothing to use; play natively.
    const bufferedProfile = requestedProfile && canRemuxBrowserVod() ? requestedProfile : null;
    this.bufferedVodActive = bufferedProfile !== null;
    const wantsRemux = bufferedProfile !== null || (this.shouldRemuxMatroska() && this.vodSubtitleMode
      && (localMedia ? localMedia.remux : /\.mkv(?:[?#]|$)/i.test(streamUrl)));
    if (wantsRemux && localMedia && !canRemuxBrowserVod()) {
      // Without MSE/workers the browser may still decode the file natively.
      localMedia.remux = false;
      this.remuxStatus = "MP4 streaming unavailable; playing file directly";
    } else if (wantsRemux) {
      if (!canRemuxBrowserVod()) {
        this.remuxStatus = "browser streaming unavailable";
        this.video.pause();
        this.video.removeAttribute("src");
        this.video.load();
        this.clearPlaybackStartTimer();
        this.emit("error");
        return;
      }
      this.remuxStatus = "preparing";
      let sessionReady = false;
      const session = new BrowserVodRemuxSession(this.video, {
        onReady: () => {
          if (generation !== this.loadGeneration || this.remuxSession !== session) return;
          sessionReady = true;
          this.remuxStatus = "copying tracks to MP4";
          void this.requestPlay();
        },
        onAudioTracksChange: (tracks) => {
          if (generation === this.loadGeneration && this.remuxSession === session) this.eventHandlers?.onAudioTracksChange?.(tracks);
        },
        ...(bufferedProfile ? {
          forwardBufferSeconds: bufferedProfile.forwardBufferSeconds,
          backBufferSeconds: bufferedProfile.backBufferSeconds,
          // The native player decodes Dolby audio and Dolby Vision itself; a
          // software AAC conversion or wrong-colour HEVC would be worse.
          allowAudioConversion: false,
          rejectDolbyVision: true,
          ...(bufferedProfile.splitTracks ? { splitTracks: true } : {}),
          ...(bufferedProfile.startupBufferSeconds !== undefined ? { startupBufferSeconds: bufferedProfile.startupBufferSeconds } : {}),
          ...(bufferedProfile.rangeRequestBytes !== undefined ? { rangeRequestBytes: bufferedProfile.rangeRequestBytes } : {}),
          ...(bufferedProfile.maxRangeRequestBytes !== undefined ? { maxRangeRequestBytes: bufferedProfile.maxRangeRequestBytes } : {}),
        } : {}),
        onError: (reason, audioCodec, playheadSeconds) => {
          if (generation !== this.loadGeneration || this.remuxSession !== session) return;
          const reasons = {
            "cors-range": "provider request rejected: CORS or network",
            "provider-redirect": "provider redirects media; redirect not followed",
            "provider-timeout": "provider range request timed out after 15 seconds",
            "range-unsupported": "provider did not return HTTP 206 partial content",
            "range-metadata": "Content-Range missing or hidden by provider CORS",
            "range-invalid": "provider returned an invalid byte range",
            "unsupported-video": "video requires conversion",
            "unsupported-audio": "audio requires conversion",
            "invalid-media": "invalid media container",
            "processing-failed": "remux processing failed",
            "browser-unsupported": "MP4 streaming unsupported on this browser",
            "buffer-failed": "browser media buffer failed",
          };
          this.remuxStatus = reasons[reason] + (audioCodec ? ` (${audioCodec})` : "");
          // A local file the remux cannot represent (for example VP9/AV1 video
          // in MKV) may still play natively. Unsupported audio stays an error
          // instead of silently playing video without sound.
          if (localMedia && !sessionReady && localMedia.remux
            && (reason === "unsupported-video" || reason === "invalid-media" || reason === "browser-unsupported")) {
            const fallbackStatus = `${reasons[reason]}; playing file directly`;
            localMedia.remux = false;
            this.load(streamUrl);
            this.remuxStatus = fallbackStatus;
            return;
          }
          const resumeSeconds = playheadSeconds !== undefined && Number.isFinite(playheadSeconds) ? Math.max(0, playheadSeconds) : undefined;
          if (bufferedProfile) {
            // A provider that already streamed may have dropped one request;
            // retry the app buffer first. Anything else, including a first
            // attempt the browser or provider cannot serve, plays natively.
            if (sessionReady && (reason === "provider-timeout" || reason === "cors-range")
              && this.scheduleRecovery(() => session.seek(this.recoveryStartSeconds), resumeSeconds)) return;
            this.fallBackToNativeVod(streamUrl, resumeSeconds ?? 0, reasons[reason] + (audioCodec ? ` (${audioCodec})` : ""), fallbackCode(reason, audioCodec, session.getPlaybackCodecs()));
            return;
          }
          if ((reason === "provider-timeout" || reason === "cors-range")
            && this.scheduleRecovery(() => session.seek(this.recoveryStartSeconds), resumeSeconds)) return;
          this.clearPlaybackStartTimer();
          this.emit("error");
        },
      });
      this.remuxSession = session;
      session.start(localMedia ? { kind: "file", file: localMedia.file } : streamUrl);
      return;
    }
    const isHlsStream = /\.m3u8(?:[?#]|$)/i.test(streamUrl);
    const supportsNativeHls = isHlsStream && !!this.video.canPlayType("application/vnd.apple.mpegurl");
    if (isHlsStream && (this.liveSubtitleMode || !supportsNativeHls)) {
      const loadNativeHls = () => {
        try {
          this.video.src = streamUrl;
          this.video.load();
          void this.requestPlay();
        } catch {
          this.emit("error");
        }
      };
      void import("hls.js").then(({ default: Hls }) => {
        if (generation !== this.loadGeneration) return;
        // Safari can play HLS itself even when hls.js cannot. Keep native
        // playback available; fragment-based DVB discovery requires hls.js.
        if (!Hls.isSupported()) {
          if (supportsNativeHls) loadNativeHls();
          else this.emit("error");
          return;
        }
        // Keep MPEG-TS demuxing off the UI thread so malformed or unusually
        // busy transport streams cannot make the controls unresponsive.
        const hls = new Hls({
          enableWorker: true,
          ...(this.hlsWorkerPath ? { workerPath: this.hlsWorkerPath } : {}),
          // Some provider streams advertise malformed subtitle renditions that
          // make hls.js's parser block browser playback. Browser embedded-track
          // support stays conservative; Tizen discovers its native tracks.
          lowLatencyMode: false,
          // Live channels carry no interstitials, and that controller assumes
          // play() returns a promise, which Chromium 47 does not.
          enableInterstitialPlayback: false,
          enableWebVTT: false,
          enableIMSC1: false,
          enableCEA708Captions: false,
          // Keep a modest live cushion so a short worker/UI task cannot turn a
          // transient append delay into a visible rebuffer.
          // Buffer capacity alone does not move playback away from the edge.
          // Four complete segments leave time for network and append jitter.
          ...(this.liveSubtitleMode ? { liveSyncDurationCount: 4, liveSyncOnStallIncrease: 2 } : {}),
          maxBufferLength: 60,
          maxMaxBufferLength: 120,
          backBufferLength: 30,
          ...(Hls.DefaultConfig?.loader ? { fLoader: createAudioFragmentLoader(Hls, this.liveAudioTs, () => this.emitAudioTracksChanged(),
            // With its own worker script hls.js hands each segment's bytes to
            // that worker, leaving an empty buffer here. Keep the part the
            // subtitle scanner reads before that happens.
            this.hlsWorkerPath ? (fragment, data) => this.keepDvbFragmentCopy(fragment, data) : undefined) } : {}),
        });
        this.hls = hls;
        if (this.liveSubtitleMode) {
          const events = Hls.Events as unknown as Record<string, string>;
          this.initializeDvbSubtitlePath(hls, events);
        }
        const events = Hls.Events as unknown as Record<string, string>;
        const audioController = hls as unknown as HlsSubtitleController;
        for (const event of [events.AUDIO_TRACKS_UPDATED, events.AUDIO_TRACK_SWITCHED]) {
          if (typeof event === "string") audioController.on?.(event, () => this.emitAudioTracksChanged());
        }
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (generation !== this.loadGeneration || this.hls !== hls) return;
          if (data.fatal) this.handleHlsError(data.type);
        });
        hls.loadSource(streamUrl);
        hls.attachMedia(this.video);
        void this.requestPlay();
      }).catch(() => {
        if (generation !== this.loadGeneration) return;
        if (supportsNativeHls) loadNativeHls();
        else this.emit("error");
      });
      return;
    }
    try {
      this.video.src = streamUrl;
      this.video.load();
      void this.requestPlay();
    } catch {
      this.emit("error");
    }
  }

  seekTo(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    if (this.remuxSession) {
      this.playbackFailed = false;
      this.startupTimedOut = false;
      this.playFailure = "none";
      this.remuxStatus = "preparing";
      this.pendingSeekSeconds = null;
      this.emit("loading");
      this.armPlaybackStartTimer(this.loadGeneration);
      this.remuxSession.seek(seconds);
      return;
    }
    this.pendingSeekSeconds = seconds;
    this.applyPendingSeek();
  }

  getLiveBufferWindow(): LiveBufferWindow | null {
    const ranges = this.video.seekable;
    if (!ranges || ranges.length === 0) return null;
    try {
      // A live playlist can have discontinuities. The final range is the one
      // that contains the live edge and is therefore safe for a "Go live" UI.
      const index = ranges.length - 1;
      const startSeconds = ranges.start(index);
      const endSeconds = ranges.end(index);
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || endSeconds - startSeconds < 2) return null;
      return {
        startSeconds,
        endSeconds,
        currentSeconds: Math.max(startSeconds, Math.min(endSeconds, this.video.currentTime)),
      };
    } catch {
      return null;
    }
  }

  seekLiveBuffer(seconds: number): void {
    const window = this.getLiveBufferWindow();
    if (!window || !Number.isFinite(seconds)) return;
    // Keep a tiny distance from the moving edge: some engines reject an exact
    // end-of-range seek while the manifest is refreshing.
    this.video.currentTime = Math.max(window.startSeconds, Math.min(window.endSeconds - 0.25, seconds));
    void this.requestPlay();
    this.emitLiveBufferWindow();
  }

  goLive(): void {
    const window = this.getLiveBufferWindow();
    if (!window) return;
    // Use the engine's safety delay rather than seeking into the final fraction
    // of a segment, which immediately drains the playable buffer.
    const sync = this.hls?.liveSyncPosition;
    const target = typeof sync === "number" && Number.isFinite(sync)
      ? sync : window.endSeconds - 10;
    this.seekLiveBuffer(Math.max(window.startSeconds, Math.min(window.endSeconds - 0.25, target)));
  }

  getVideoResolution(): string | null {
    return this.video.videoWidth > 0 && this.video.videoHeight > 0
      ? `${this.video.videoWidth} × ${this.video.videoHeight}`
      : null;
  }

  getStreamInformation(): StreamInformation {
    const audioTracks = this.getAudioTracks();
    const subtitles = this.getEmbeddedSubtitleTracks();
    const audio = audioTracks.find((track) => track.selected);
    const subtitle = subtitles.find((track) => track.selected);
    const level = this.hls?.levels?.[this.hls.currentLevel ?? -1];
    const remuxCodecs = this.remuxSession?.getPlaybackCodecs();
    const hlsAudio = this.hls?.audioTracks?.[this.hls.audioTrack ?? -1];
    const hlsSubtitle = this.hls?.subtitleTracks?.[this.hls.subtitleTrack ?? -1];
    const info: StreamInformation = {
      videoCodec: technicalToken(remuxCodecs?.videoCodec ?? level?.videoCodec),
      audioCodec: technicalToken(remuxCodecs?.audioCodec ?? audio?.codec ?? hlsAudio?.audioCodec ?? level?.audioCodec),
      frameRate: positiveMetadataNumber(level?.frameRate),
      streamBitrate: positiveMetadataNumber(level?.bitrate),
      audioLanguage: technicalToken(audio?.language ?? hlsAudio?.lang),
      subtitleLanguage: technicalToken(subtitle?.language ?? hlsSubtitle?.lang),
      subtitleCodec: technicalToken(subtitle?.codec),
      audioTrackCount: audioTracks.length || (audioTrackList(this.video) || this.remuxSession ? 0 : undefined),
      subtitleTrackCount: Math.max(subtitles.length, this.hls?.subtitleTracks?.length ?? 0) || (this.isVodSubtitleDiscoveryComplete() ? 0 : undefined),
    };
    if (this.bufferedVodActive && this.remuxSession) {
      info.playbackEngine = "App buffer (MSE)";
      const stats = this.remuxSession.getDownloadStats?.();
      if (stats?.downloadBitsPerSecond !== undefined) info.appDownloadBitrate = stats.downloadBitsPerSecond;
      if (stats?.averageBitsPerSecond !== undefined) info.sourceAverageBitrate = stats.averageBitsPerSecond;
      if (stats?.requestBytes !== undefined) info.appRequestBytes = stats.requestBytes;
    }
    else if (this.nativeVodFallbackUrl !== undefined && this.nativeVodFallbackUrl === this.sourceUrl) {
      info.playbackEngine = "TV player (fallback)";
      // A separate row keeps the engine label and the reason each within the
      // 48-character limit for technical values.
      if (this.nativeVodFallbackCode) info.appBufferFallbackReason = this.nativeVodFallbackCode;
    }
    const ranges = this.video.buffered;
    if (ranges) for (let index = 0; index < ranges.length; index += 1) {
      if (ranges.start(index) <= this.video.currentTime && ranges.end(index) >= this.video.currentTime) {
        info.bufferedSeconds = ranges.end(index) - this.video.currentTime;
        break;
      }
    }
    const quality = this.video.getVideoPlaybackQuality?.();
    if (quality) {
      info.decodedFrames = quality.totalVideoFrames;
      info.droppedFrames = quality.droppedVideoFrames;
    }
    return info;
  }

  getPlaybackDiagnostics(): string {
    // Only fixed labels and native numeric states: never expose currentSrc,
    // redirect URLs or browser error messages, which may contain credentials.
    let container = "unknown";
    try {
      const extension = new URL(this.sourceUrl ?? "").pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
      if (extension && ["mp4", "m4v", "mov", "mkv", "webm", "m3u8", "ts", "avi"].includes(extension)) container = extension.toUpperCase();
    } catch { /* No usable URL; keep the fixed unknown label. */ }
    const readiness = ["no metadata", "metadata received", "current frame available", "future frames available", "enough data"][this.video.readyState] ?? "unknown";
    const network = ["empty", "idle", "loading", "no source"][this.video.networkState] ?? "unknown";
    const mediaError = ["none", "aborted", "network error", "decode error", "source unsupported"][this.video.error?.code ?? 0] ?? "unknown";
    return `Source: ${container} · Media: ${readiness} · Network: ${network} · Error: ${mediaError} · Play: ${this.playFailure}${this.recoveryAttempts ? ` · Recovery: ${this.recoveryAttempts}/${NETWORK_RECOVERY_DELAYS_MS.length}${this.recoveryActive ? " retrying" : ""}` : ""}${this.remuxStatus !== "none" ? ` · Remux: ${this.remuxStatus}` : ""}${this.remuxSession ? ` · ${this.remuxSession.getBufferDiagnostics()}` : ""}${this.startupTimedOut ? " · Startup timed out" : ""}`;
  }

  getAudioTracks(): AudioTrack[] {
    if (this.remuxSession) return this.remuxSession.getAudioTracks();
    const hlsTracks = this.hls?.audioTracks;
    const hlsResult = hlsTracks?.map((track, index) => {
      const language = cleanTrackText(track.lang);
      const name = cleanTrackText(track.name);
      return { id: `hls:${index}`, label: name || language || `Audio ${index + 1}`, ...(language ? { language } : {}), selected: index === (this.hls?.audioTrack ?? -1) };
    });
    if (hlsResult && hlsResult.length > 1) return hlsResult;
    const tsTracks = this.liveAudioTs.getTracks();
    if (tsTracks.length) {
      const selectedId = this.liveAudioTs.getSelectedId();
      return tsTracks.map((track) => ({ id: track.id, label: track.language || track.codec, ...(track.language ? { language: track.language } : {}), codec: track.codec, selected: track.id === selectedId }));
    }
    if (hlsResult?.length) return hlsResult;
    // audioTracks is deliberately non-standard. Chromium currently does not expose
    // it for ordinary <video> playback, but some browser engines do.
    const tracks = audioTrackList(this.video);
    if (!tracks) return [];
    const result: AudioTrack[] = [];
    for (let index = 0; index < tracks.length; index += 1) {
      const track = tracks[index];
      if (!track) continue;
      const language = cleanTrackText(track.language);
      const label = cleanTrackText(track.label) || language || `Audio ${index + 1}`;
      result.push({ id: String(index), label, ...(language ? { language } : {}), selected: track.enabled });
    }
    return result;
  }

  selectAudioTrack(id: string): boolean {
    if (this.remuxSession) {
      if (!this.remuxSession.getAudioTracks().some((track) => track.id === id)) return false;
      this.playbackFailed = false;
      this.startupTimedOut = false;
      this.playFailure = "none";
      this.remuxStatus = "preparing";
      this.emit("loading");
      this.armPlaybackStartTimer(this.loadGeneration);
      return this.remuxSession.selectAudioTrack(id);
    }
    if (id.startsWith("hls:")) {
      const index = Number(id.slice(4));
      const tracks = this.hls?.audioTracks;
      if (!tracks || !Number.isInteger(index) || index < 0 || index >= tracks.length || !this.hls) return false;
      try {
        this.hls.audioTrack = index;
        this.emitAudioTracksChanged();
        return this.hls.audioTrack === index;
      } catch { return false; }
    }
    if (id.startsWith("ts:")) {
      const selected = this.liveAudioTs.select(id);
      if (selected) {
        this.preferredAudioTrackId = id;
        this.emitAudioTracksChanged();
        // Previously buffered TS segments already contain the old audio PID.
        // Restart live HLS so the chosen PID is demuxed on the first fragment.
        if (this.hls && this.sourceUrl) this.load(this.sourceUrl);
      }
      return selected;
    }
    const tracks = audioTrackList(this.video);
    const index = Number(id);
    if (!tracks || !Number.isInteger(index) || index < 0 || index >= tracks.length) return false;
    try {
      for (let candidate = 0; candidate < tracks.length; candidate += 1) {
        const track = tracks[candidate];
        if (track) track.enabled = candidate === index;
      }
      const selected = tracks[index]?.enabled === true;
      if (selected) this.emitAudioTracksChanged();
      return selected;
    } catch {
      return false;
    }
  }

  getEmbeddedSubtitleTracks(): EmbeddedSubtitleTrack[] {
    if (!this.liveSubtitleMode && !this.vodSubtitleMode) return [];
    const native = nativeSubtitleTracks(this.video, this.subtitleTrack?.track);
    return [...this.liveDvbSubtitleTracks.map((track) => ({ id: `dvb:${track.id}`, label: track.label, language: track.language, selected: this.selectedDvbSubtitleId === track.id })),
      ...native,
    ];
  }

  selectEmbeddedSubtitleTrack(id: string): boolean {
    if (!this.liveSubtitleMode && !this.vodSubtitleMode) return false;
    if (id === "off") {
      if (this.subtitlesDisabled) return true;
      if (this.selectedDvbSubtitleId !== undefined) {
        this.selectedDvbSubtitleId = undefined;
        this.dvbWorker?.select("");
        this.dvbOverlay?.clear();
      }
      this.disableNativeSubtitleTracks();
      this.subtitleEnabled = false;
      this.applySubtitleEnabled();
      const hls = this.hls as HlsSubtitleController | undefined;
      if (hls && "subtitleTrack" in hls) {
        try { hls.subtitleDisplay = false; } catch { /* Older HLS builds may not expose these controls. */ }
      }
      this.subtitlesDisabled = true;
      return true;
    }
    if (id.startsWith("dvb:")) {
      const trackId = id.slice(4);
      if (!this.dvbWorker || !this.liveDvbSubtitleTracks.some((track) => track.id === trackId)) return false;
      // The live UI reconciles tracks on every timeupdate. Re-selecting the
      // current track resets the worker parser and discards every pending cue.
      if (this.selectedDvbSubtitleId === trackId) return true;
      this.selectedDvbSubtitleId = trackId;
      this.subtitlesDisabled = false;
      this.dvbWorker.select(trackId);
      this.dvbOverlay?.clear();
      this.disableNativeSubtitleTracks();
      const hls = this.hls as HlsSubtitleController | undefined;
      if (hls && "subtitleTrack" in hls) { try { hls.subtitleTrack = -1; hls.subtitleDisplay = false; } catch { /* Built-in HLS rendering stays disabled. */ } }
      this.refreshEmbeddedSubtitleTracks();
      return true;
    }
    if (id.startsWith("hls:")) {
      const trackId = Number(id.slice(4));
      const hls = this.hls as HlsSubtitleController | undefined;
      if (!Number.isInteger(trackId) || !hls || !("subtitleTrack" in hls)) return false;
      try {
        hls.subtitleTrack = trackId;
        hls.subtitleDisplay = true;
        this.disableNativeSubtitleTracks();
        const selected = hls.subtitleTrack === trackId;
        if (selected) this.subtitlesDisabled = false;
        return selected;
      } catch { return false; }
    }
    if (id.startsWith("text:")) {
      const tracks = this.video.textTracks;
      const index = Number(id.slice(5));
      if (!tracks || !Number.isInteger(index) || index < 0 || index >= tracks.length) return false;
      try {
        this.removeSubtitleTrack();
        this.subtitleText = undefined;
        this.subtitleEnabled = true;
        this.selectedNativeSubtitleTrack = tracks[index];
        const hls = this.hls as HlsSubtitleController | undefined;
        if (hls && "subtitleTrack" in hls) { hls.subtitleTrack = -1; hls.subtitleDisplay = false; }
        for (let candidate = 0; candidate < tracks.length; candidate += 1) {
          const track = tracks[candidate];
          if (track && isSubtitleKind(track.kind)) track.mode = candidate === index ? "showing" : "disabled";
        }
      const selected = tracks[index]?.mode === "showing";
        if (selected) this.subtitlesDisabled = false;
        return selected;
      } catch { return false; }
    }
    return false;
  }

  play(): void {
    this.userPaused = false;
    if (this.recoveryActive) return;
    if (this.playbackFailed && this.video.error?.code === 2 && !this.hls && !this.remuxSession) {
      this.recoveryAttempts = 0;
      this.playbackFailed = false;
      this.handleMediaError();
      return;
    }
    if (this.remuxSession && this.playbackFailed) {
      this.seekTo(this.video.currentTime);
      return;
    }
    this.startupTimedOut = false;
    this.playbackFailed = false;
    this.playFailure = "none";
    this.armPlaybackStartTimer(this.loadGeneration);
    void this.requestPlay();
  }

  pause(): void {
    this.userPaused = true;
    // An intentional pause can outlast the startup/resume deadline even when
    // no network recovery is active. Resume arms a fresh deadline in play().
    this.clearPlaybackStartTimer();
    this.clearBufferingTimer();
    this.cancelRecovery();
    this.video.pause();
  }

  restart(): void {
    if (this.remuxSession) { this.seekTo(0); return; }
    if (this.compatibilitySourceUrl && this.compatibilityOffsetSeconds > 0) {
      // A resumed HLS job's local timeline starts at the saved source position.
      // Re-prepare from source zero so Restart retains its usual meaning.
      this.load(this.compatibilitySourceUrl);
      return;
    }
    try {
      this.video.currentTime = 0;
      this.play();
    } catch {
      this.emit("error");
    }
  }

  skip(seconds: number): void {
    if (!Number.isFinite(seconds) || !Number.isFinite(this.video.duration)) return;
    if (this.remuxSession) {
      this.seekTo(Math.max(0, Math.min(this.video.duration, this.video.currentTime + seconds)));
      return;
    }
    if (this.compatibilityPath) {
      const sourceTime = this.video.currentTime + this.compatibilityOffsetSeconds;
      this.seekTo(Math.max(this.compatibilityOffsetSeconds, sourceTime + seconds));
      return;
    }
    this.video.currentTime = Math.max(0, Math.min(this.video.duration, this.video.currentTime + seconds));
  }

  setDisplayMode(mode: VideoDisplayMode): void {
    this.video.style.objectFit = mode === "fill" ? "cover" : "contain";
  }

  resize(): void {
    // HTML video follows its CSS layout automatically.
  }

  destroy(): void {
    this.cancelRecovery();
    this.backgroundSuspended = false;
    this.sourceUrl = undefined;
    this.localMedia = undefined;
    this.loadGeneration += 1;
    this.remuxSession?.dispose();
    this.remuxSession = undefined;
    this.stopCompatibilityPlayback();
    this.compatibilitySourceUrl = undefined;
    this.disposeDvbSubtitlePath();
    this.clearPlaybackStartTimer();
    this.clearBufferingTimer();
    this.hls?.destroy();
    this.hls = undefined;
    const textTracks = this.video.textTracks;
    textTracks?.removeEventListener?.("addtrack", this.onNativeSubtitleTracksChanged);
    textTracks?.removeEventListener?.("removetrack", this.onNativeSubtitleTracksChanged);
    const audioTracks = audioTrackList(this.video);
    audioTracks?.removeEventListener?.("addtrack", this.onAudioTracksChanged);
    audioTracks?.removeEventListener?.("removetrack", this.onAudioTracksChanged);
    audioTracks?.removeEventListener?.("change", this.onAudioTracksChanged);
    this.selectedNativeSubtitleTrack = undefined;
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    for (const [type, listener] of this.eventListeners) this.video.removeEventListener(type, listener);
    this.removeSubtitleTrack();
  }

  /** Releases active engine/source resources while preserving only local resume data. */
  protected suspendForBackground(): HtmlVideoBackgroundSnapshot | null {
    if (!this.sourceUrl || this.backgroundSuspended) return null;
    this.backgroundSuspended = true;
    this.emitProgress();
    const snapshot: HtmlVideoBackgroundSnapshot = {
      streamUrl: this.sourceUrl,
      // Remuxed MKV playback has a source offset while the native media
      // element runs on a local timeline. Persist the same logical position
      // reported through onProgress.
      currentTimeSeconds: this.pendingSeekSeconds !== null
        ? this.pendingSeekSeconds
        : Number.isFinite(this.video.currentTime)
          ? Math.max(0, this.video.currentTime + (this.compatibilityPath ? this.compatibilityOffsetSeconds : 0))
          : 0,
      // Infinity/unknown duration is common for live streams; replaying their
      // old absolute playhead after backgrounding can seek outside the window.
      restorePosition: this.pendingSeekSeconds !== null || (Number.isFinite(this.video.duration) && this.video.duration > 0),
      wasPlaying: !this.video.paused && !this.video.ended,
    };
    this.cancelRecovery();
    this.playAttempt += 1;
    this.loadGeneration += 1;
    this.clearPlaybackStartTimer();
    this.clearBufferingTimer();
    this.remuxSession?.dispose();
    this.remuxSession = undefined;
    this.stopCompatibilityPlayback();
    this.compatibilitySourceUrl = undefined;
    this.disposeDvbSubtitlePath();
    this.hls?.destroy();
    this.hls = undefined;
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    return snapshot;
  }

  /** Restores one background-suspended source. The caller decides whether to invoke it. */
  protected resumeFromBackground(snapshot: HtmlVideoBackgroundSnapshot): void {
    this.load(snapshot.streamUrl);
    if (snapshot.restorePosition) this.seekTo(snapshot.currentTimeSeconds);
  }

  private async loadCompatibilityStream(streamUrl: string, generation: number): Promise<void> {
    try {
      // App startup calls load() and then seekTo(savedPosition) synchronously.
      // Give that seek one microtask to populate pendingSeekSeconds before
      // building the preparation request.
      await Promise.resolve();
      if (generation !== this.loadGeneration) return;
      const response = await fetch("/api/media/prepare", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          streamUrl,
          supportsEac3: browserSupportsAudioCodec(this.video, 'audio/mp4; codecs="ec-3"'),
          supportsAc3: browserSupportsAudioCodec(this.video, 'audio/mp4; codecs="ac-3"'),
          supportsH264: browserSupportsAudioCodec(this.video, 'video/mp4; codecs="avc1.640028"'),
          startSeconds: this.pendingSeekSeconds || 0,
        }),
      });
      if (!response.ok) throw new Error("Media preparation failed.");
      const value = await response.json() as { url?: string; direct?: boolean; durationSeconds?: number | null; startSeconds?: number };
      if (value.direct) {
        if (generation !== this.loadGeneration) return;
        this.video.src = streamUrl;
        this.video.load();
        this.armPlaybackStartTimer(generation);
        void this.requestPlay();
        return;
      }
      if (!value.url) throw new Error("Media preparation response was invalid.");
      if (generation !== this.loadGeneration) {
        void fetch(value.url.replace(/\/index\.m3u8$/, ""), { method: "DELETE" }).catch(() => undefined);
        return;
      }
      this.compatibilityPath = value.url;
      this.compatibilityDurationSeconds = typeof value.durationSeconds === "number"
        && Number.isFinite(value.durationSeconds) && value.durationSeconds > 0 ? value.durationSeconds : null;
      this.compatibilityOffsetSeconds = typeof value.startSeconds === "number"
        && Number.isFinite(value.startSeconds) && value.startSeconds > 0 ? value.startSeconds : 0;
      if (this.subtitleText !== undefined) this.replaceSubtitleTrack();
      const { default: Hls } = await import("hls.js");
      if (generation !== this.loadGeneration) return;
      if (!Hls.isSupported()) throw new Error("HLS playback is unavailable.");
      const hls = new Hls({ enableWorker: true, lowLatencyMode: false, maxBufferLength: 60, backBufferLength: 30 });
      this.hls = hls;
      hls.on(Hls.Events.ERROR, (_event: string, data: { fatal?: boolean; type?: string; details?: string; response?: { code?: number }; sourceBufferName?: string; error?: { name?: string }; networkDetails?: { status?: number; readyState?: number; name?: string }; frag?: { sn?: number | "initSegment"; type?: string; stats?: { loaded?: number } } }) => {
        if (generation !== this.loadGeneration || this.hls !== hls) return;
        const debug = import.meta.env.DEV && typeof window !== "undefined" && new URLSearchParams(window.location.search).has("mediaDebug");
        if (!data.fatal && !debug) return;
        if (import.meta.env.DEV) logCompatibilityHlsEvent(Hls.Events.ERROR, data);
        if (data.fatal) this.handleHlsError(data.type);
      });
      if (import.meta.env.DEV && typeof window !== "undefined" && new URLSearchParams(window.location.search).has("mediaDebug")) {
        for (const event of [Hls.Events.MANIFEST_PARSED, Hls.Events.BUFFER_CODECS, Hls.Events.BUFFER_CREATED, Hls.Events.BUFFER_APPENDED, Hls.Events.FRAG_LOADED]) {
          hls.on(event, (_event: string, data: unknown) => logCompatibilityHlsDiagnostic(event, data));
        }
      }
      hls.loadSource(value.url);
      hls.attachMedia(this.video);
      this.armPlaybackStartTimer(generation);
      void this.requestPlay();
    } catch {
      if (generation !== this.loadGeneration) return;
      // Do not silently return to an unsupported MKV audio codec. A failed
      // local adapter must surface as a playback error instead of fake success.
      this.stopCompatibilityPlayback();
      this.hls?.destroy();
      this.hls = undefined;
      this.clearPlaybackStartTimer();
      this.video.pause();
      this.video.removeAttribute("src");
      this.video.load();
      this.emit("error");
    }
  }

  private stopCompatibilityPlayback(): void {
    const path = this.compatibilityPath;
    this.compatibilityPath = undefined;
    if (path) void fetch(path.replace(/\/index\.m3u8$/, ""), { method: "DELETE" }).catch(() => undefined);
  }

  private async requestPlay(): Promise<void> {
    const attempt = ++this.playAttempt;
    const generation = this.loadGeneration;
    try {
      await this.video.play();
    } catch (error) {
      if (attempt !== this.playAttempt || generation !== this.loadGeneration || this.recoveryTimer !== undefined) return;
      const name = error && typeof error === "object" && "name" in error ? error.name : undefined;
      // Source replacement and native autoplay can interrupt an earlier play
      // request. Keep waiting for media rather than presenting a false pause.
      if (name === "AbortError") return;
      if (name === "NotAllowedError" && !this.video.error) {
        this.cancelRecovery();
        this.playFailure = "permission required";
        this.clearPlaybackStartTimer();
        this.emit("paused");
      } else {
        if ((this.video.error?.code === 2 || (this.video.error?.code === 3 && this.hls))
          && this.scheduleNetworkRecovery()) return;
        this.playFailure = name === "NotSupportedError" ? "source unsupported" : "request failed";
        this.clearPlaybackStartTimer();
        this.emit("error");
      }
    }
  }

  private handleMediaError(): void {
    this.clearBufferingTimer();
    if ((this.video.error?.code === 2 || (this.video.error?.code === 3 && this.hls))
      && this.scheduleNetworkRecovery()) return;
    this.clearPlaybackStartTimer();
    this.emit("error");
  }

  private handleHlsError(type: string | undefined): void {
    const hls = this.hls;
    const recover = type === "networkError" ? () => {
      // startLoad resumes segment/level loading, but cannot retry a manifest
      // that failed before any levels were discovered.
      if (!hls?.levels?.length) hls?.loadSource?.(this.compatibilityPath ?? this.sourceUrl!);
      else hls.startLoad?.(this.liveSubtitleMode ? -1 : this.video.currentTime);
    } : type === "mediaError" ? () => { hls?.recoverMediaError?.(); void this.requestPlay(); } : undefined;
    if (recover && this.scheduleRecovery(recover)) return;
    this.clearPlaybackStartTimer();
    this.emit("error");
  }

  private scheduleNetworkRecovery(): boolean {
    if (this.hls) return this.scheduleRecovery(() => { this.hls?.recoverMediaError?.(); void this.requestPlay(); });
    if (this.remuxSession) return this.scheduleRecovery(() => this.remuxSession?.seek(this.recoveryStartSeconds));
    if (!this.sourceUrl) return false;
    return this.scheduleRecovery(() => {
      // Retry the same client-owned URL. Do not probe it through a helper or
      // replace the existing local compatibility/remux transport.
      if (!this.liveSubtitleMode) this.pendingSeekSeconds = this.recoveryStartSeconds;
      this.video.src = this.sourceUrl!;
      this.video.load();
      void this.requestPlay();
    });
  }

  /** Replays a failed app-buffered VOD URL through the native player at the same position. */
  private fallBackToNativeVod(streamUrl: string, resumeSeconds: number, reason: string, code: string): void {
    const wasPaused = this.userPaused;
    this.nativeVodFallbackUrl = streamUrl;
    this.nativeVodFallbackCode = code;
    this.load(streamUrl);
    if (resumeSeconds > 1) this.seekTo(resumeSeconds);
    if (wasPaused) this.pause();
    this.remuxStatus = `${reason}; playing natively`;
  }

  private scheduleRecovery(recover: () => void, startSeconds?: number): boolean {
    if (this.playbackFailed || this.userPaused || !this.sourceUrl) return false;
    if (this.recoveryTimer !== undefined) return true;
    const delay = NETWORK_RECOVERY_DELAYS_MS[this.recoveryAttempts];
    if (delay === undefined) return false;
    this.recoveryAttempts += 1;
    this.recoveryActive = true;
    // A failed MSE session has already detached its media, so its caller
    // supplies the playhead it reached instead of the reset element time.
    this.recoveryStartSeconds = startSeconds !== undefined && Number.isFinite(startSeconds) ? Math.max(0, startSeconds)
      : Number.isFinite(this.video.currentTime) ? Math.max(0, this.video.currentTime) : 0;
    this.clearPlaybackStartTimer();
    this.clearBufferingTimer();
    // Ignore a rejected play promise from the failed source during backoff.
    this.playAttempt += 1;
    const generation = this.loadGeneration;
    this.emit("buffering");
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      if (generation !== this.loadGeneration || this.userPaused || this.playbackFailed) return;
      this.playFailure = "none";
      this.armPlaybackStartTimer(generation);
      try { recover(); } catch { this.clearPlaybackStartTimer(); this.emit("error"); }
    }, delay);
    return true;
  }

  private cancelRecovery(): void {
    if (this.recoveryTimer !== undefined) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryActive = false;
  }

  private emit(state: PlaybackState): void {
    // pause() dispatches asynchronously. A timeout/failure must remain visible
    // when its cleanup pause event arrives after the error notification.
    if (this.playbackFailed && state !== "error") return;
    if (this.recoveryActive && (state === "playing" || state === "paused" || state === "ended")) return;
    if (state === "error") { this.cancelRecovery(); this.playbackFailed = true; }
    this.eventHandlers?.onStateChange(state);
  }

  private emitPlayingIfMediaIsAdvancing(): void {
    // MediaSource-backed live streams can dispatch a late loadstart after their
    // first playing event. A canplay event, or advancing playback time, is the
    // authoritative signal that the stream is no longer connecting.
    // HAVE_CURRENT_DATA is 2. Keep the numeric threshold so the platform-free
    // unit-test environment does not need a browser HTMLMediaElement global.
    if (!this.video.paused && this.video.readyState >= 2) {
      this.clearBufferingTimer();
      if (!this.recoveryActive && this.video.currentTime > 0) this.clearPlaybackStartTimer();
      this.emit("playing");
    }
  }

  private armPlaybackStartTimer(generation: number): void {
    this.clearPlaybackStartTimer();
    this.playbackStartTimer = setTimeout(() => {
      this.playbackStartTimer = undefined;
      if (generation !== this.loadGeneration || this.userPaused
        || (!this.recoveryActive && !this.video.paused && this.video.readyState >= 2 && this.video.currentTime > 0)) return;
      this.hls?.destroy();
      this.hls = undefined;
      this.startupTimedOut = true;
      this.remuxSession?.stop();
      this.video.pause();
      this.emit("error");
    }, this.vodSubtitleMode ? VOD_PLAYBACK_START_TIMEOUT_MS : PLAYBACK_START_TIMEOUT_MS);
  }

  private clearPlaybackStartTimer(): void {
    if (this.playbackStartTimer === undefined) return;
    clearTimeout(this.playbackStartTimer);
    this.playbackStartTimer = undefined;
  }

  private armBufferingTimer(): void {
    if (this.bufferingTimer !== undefined) return;
    this.bufferingStartTime = this.video.currentTime;
    this.bufferingTimer = setTimeout(() => {
      this.bufferingTimer = undefined;
      // A canplay/playing/timeupdate event clears this first. If the stream is
      // still waiting after the grace window, expose a genuine buffer state.
      const progressed = this.bufferingStartTime !== undefined && this.video.currentTime > this.bufferingStartTime;
      this.bufferingStartTime = undefined;
      if (!progressed) this.emit("buffering");
    }, BUFFERING_GRACE_MS);
  }

  private clearBufferingTimer(): void {
    if (this.bufferingTimer === undefined) return;
    clearTimeout(this.bufferingTimer);
    this.bufferingTimer = undefined;
    this.bufferingStartTime = undefined;
  }

  private emitProgress(): void {
    const probedDuration = this.compatibilityPath ? this.compatibilityDurationSeconds : null;
    const durationSeconds = probedDuration && Number.isFinite(probedDuration) && probedDuration > 0
      ? probedDuration : this.video.duration;
    const currentTimeSeconds = this.video.currentTime + (this.compatibilityPath ? this.compatibilityOffsetSeconds : 0);
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || !Number.isFinite(currentTimeSeconds)) return;
    this.eventHandlers?.onProgress?.({ currentTimeSeconds, durationSeconds });
  }

  private emitLiveBufferWindow(): void {
    this.eventHandlers?.onLiveBufferWindowChange?.(this.getLiveBufferWindow());
  }

  private emitAudioTracksChanged(): void {
    const tracks = this.getAudioTracks();
    const signature = JSON.stringify(tracks);
    if (signature === this.lastAudioTracksSignature) return;
    this.lastAudioTracksSignature = signature;
    this.eventHandlers?.onAudioTracksChange?.(tracks);
  }

  private readonly onAudioTracksChanged: EventListener = () => this.emitAudioTracksChanged();

  private readonly onNativeSubtitleTracksChanged: EventListener = () => {
    if (!this.liveSubtitleMode && !this.vodSubtitleMode) return;
    this.suppressNativeSubtitleDefaults();
    this.refreshEmbeddedSubtitleTracks();
  };

  private suppressNativeSubtitleDefaults(): void {
    if (!this.liveSubtitleMode && !this.vodSubtitleMode) return;
    const tracks = this.video.textTracks;
    if (!tracks) return;
    for (let index = 0; index < tracks.length; index += 1) {
      const track = tracks[index];
      if (track && track !== this.selectedNativeSubtitleTrack && track !== this.subtitleTrack?.track && isSubtitleKind(track.kind) && track.mode !== "disabled") {
        try { track.mode = "disabled"; } catch { /* The browser may not have initialized the track. */ }
      }
    }
  }

  private disableNativeSubtitleTracks(): void {
    const tracks = this.video.textTracks;
    if (!tracks) return;
    for (let index = 0; index < tracks.length; index += 1) {
      const track = tracks[index];
      if (track && isSubtitleKind(track.kind)) try { track.mode = "disabled"; } catch { /* The browser may not have initialized the track. */ }
    }
  }

  private disableOtherSubtitleRenderers(): void {
    const hls = this.hls as HlsSubtitleController | undefined;
    if (hls && "subtitleTrack" in hls) {
      try { hls.subtitleTrack = -1; hls.subtitleDisplay = false; } catch { /* Older HLS builds may not expose these controls. */ }
    }
    this.disableNativeSubtitleTracks();
  }

  private refreshEmbeddedSubtitleTracks(): void {
    if (!this.liveSubtitleMode && !this.vodSubtitleMode) return;
    this.suppressNativeSubtitleDefaults();
    this.vodSubtitleDiscoveryComplete = true;
    this.eventHandlers?.onEmbeddedSubtitleTracksChange?.(this.getEmbeddedSubtitleTracks());
  }

  private initializeDvbSubtitlePath(hls: HlsSubtitleController, events: Record<string, string>): void {
    if (this.dvbWorker || !hls.on || !events.FRAG_LOADED || !events.FRAG_DECRYPTED) return;
    try {
      this.dvbOverlay = new LiveDvbOverlay(this.video, () => {
        this.disposeDvbSubtitlePath();
        this.refreshEmbeddedSubtitleTracks();
      });
      this.dvbWorker = createLiveDvbWorkerClient((message) => this.onDvbWorkerMessage(message), this.workerFactory, () => this.onDvbWorkerAck());
      const onFragment = (_event: string, data: Record<string, unknown>) => {
        const fragment = data.frag as { type?: string; start?: number } | undefined;
        if (fragment?.type !== "main" || !(data.payload instanceof ArrayBuffer)) return;
        // Hls.js may surface the same media fragment through more than one
        // event. Fragment identity deduplicates those without assuming that
        // FRAG_DECRYPTED fires for main-media payloads.
        if (this.dvbSeenFragments.has(fragment)) return;
        this.dvbSeenFragments.add(fragment);
        const kept = this.dvbFragmentCopies.get(fragment);
        this.dvbFragmentCopies.delete(fragment);
        const payload = data.payload.byteLength > 0 ? data.payload : kept;
        if (!payload) return;
        if (import.meta.env.DEV && typeof window !== "undefined" && window.location?.search && new URLSearchParams(window.location.search).has("mediaDebug")) {
          console.info(`[live-dvb] ${JSON.stringify({ bytes: payload.byteLength, pending: this.dvbPendingFragments.length, busy: !!this.dvbCaptureFragment, skipped: payload.byteLength > DVB_MAX_CAPTURED_FRAGMENT_BYTES })}`);
        }
        if (payload.byteLength > DVB_MAX_CAPTURED_FRAGMENT_BYTES) {
          return;
        }
        const capture = {
          payload,
          startSeconds: Number(fragment.start) || 0,
          nextOffset: 0,
          byteLength: payload.byteLength,
        };
        // A busy worker must not silently lose the next live subtitle segment.
        // Bound the backlog and prefer the newest segments if playback outruns us.
        if (this.dvbCaptureFragment) {
          if (this.dvbPendingFragments.length === DVB_MAX_PENDING_FRAGMENTS) this.dvbPendingFragments.shift();
          this.dvbPendingFragments.push(capture);
          return;
        }
        this.dvbCaptureFragment = capture;
        this.pumpDvbCaptureWindow();
      };
      hls.on(events.FRAG_LOADED, onFragment);
      hls.on(events.FRAG_DECRYPTED, onFragment);
      this.dvbHlsListeners = [[events.FRAG_LOADED, onFragment], [events.FRAG_DECRYPTED, onFragment]];
    } catch {
      this.disposeDvbSubtitlePath();
    }
  }

  private keepDvbFragmentCopy(fragment: object, data: ArrayBuffer): void {
    if (!this.dvbWorker || data.byteLength === 0 || data.byteLength > DVB_MAX_CAPTURED_FRAGMENT_BYTES) return;
    this.dvbFragmentCopies.set(fragment, data.slice(0));
  }

  private onDvbWorkerMessage(message: LiveDvbWorkerResponse): void {
    if (message.type === "tracks") {
      const previous = this.liveDvbSubtitleTracks.map((track) => `${track.id}:${track.language}`).join("|");
      this.liveDvbSubtitleTracks = message.tracks;
      if (previous !== message.tracks.map((track) => `${track.id}:${track.language}`).join("|")) {
        this.refreshEmbeddedSubtitleTracks();
      }
    } else if (message.type === "frame") {
      this.dvbOverlay?.present(message);
    }
    else if (message.type === "clear") this.dvbOverlay?.clear();
    else if (message.type === "error") {
      this.disposeDvbSubtitlePath();
      this.refreshEmbeddedSubtitleTracks();
    }
  }

  private onDvbWorkerAck(): void {
    if (this.dvbWorker?.pendingFragments) { this.armDvbWatchdog(); return; }
    if (this.dvbCaptureFragment && this.dvbCaptureFragment.nextOffset < this.dvbCaptureFragment.byteLength) {
      this.pumpDvbCaptureWindow();
    } else {
      this.dvbCaptureFragment = this.dvbPendingFragments.shift();
      if (this.dvbCaptureFragment) this.pumpDvbCaptureWindow();
      else this.clearDvbWatchdog();
    }
  }

  private pumpDvbCaptureWindow(): void {
    const capture = this.dvbCaptureFragment;
    if (!capture || this.dvbWorker?.pendingFragments) return;
    const offset = capture.nextOffset;
    const captureBytes = Math.min(DVB_CAPTURE_WINDOW_BYTES, capture.byteLength - offset);
    const accepted = this.dvbWorker?.pushFragment(capture.payload, capture.startSeconds, captureBytes, offset) ?? false;
    if (!accepted) return;
    capture.nextOffset += captureBytes;
    this.armDvbWatchdog();
  }

  private armDvbWatchdog(): void {
    this.clearDvbWatchdog();
    this.dvbWatchdog = setTimeout(() => {
      this.dvbWatchdog = undefined;
      this.disposeDvbSubtitlePath();
      this.refreshEmbeddedSubtitleTracks();
    }, DVB_WORKER_WATCHDOG_MS);
  }

  private clearDvbWatchdog(): void {
    if (this.dvbWatchdog !== undefined) clearTimeout(this.dvbWatchdog);
    this.dvbWatchdog = undefined;
  }

  private disposeDvbSubtitlePath(): void {
    this.clearDvbWatchdog();
    this.dvbCaptureFragment = undefined;
    this.dvbPendingFragments = [];
    this.dvbSeenFragments = new WeakSet<object>();
    this.dvbFragmentCopies = new WeakMap<object, ArrayBuffer>();
    const hls = this.hls as HlsSubtitleController | undefined;
    for (const [event, listener] of this.dvbHlsListeners) {
      try { hls?.off?.(event, listener); } catch { /* Subtitle cleanup must not affect playback. */ }
    }
    this.dvbHlsListeners = [];
    this.dvbWorker?.dispose();
    this.dvbWorker = undefined;
    this.dvbOverlay?.dispose();
    this.dvbOverlay = undefined;
    this.liveDvbSubtitleTracks = [];
    this.selectedDvbSubtitleId = undefined;
  }

  private applyPendingSeek(): void {
    if (this.pendingSeekSeconds === null || this.video.readyState < 1) return;
    const seconds = this.pendingSeekSeconds;
    const localSeconds = Math.max(0, seconds - (this.compatibilityPath ? this.compatibilityOffsetSeconds : 0));
    if (this.compatibilityPath && Number.isFinite(this.video.duration) && localSeconds > this.video.duration) return;
    this.pendingSeekSeconds = null;
    try {
      this.video.currentTime = Math.min(localSeconds, Number.isFinite(this.video.duration) ? this.video.duration : localSeconds);
    } catch {
      // Some browser streams do not permit seeking until a seekable range exists.
      if (this.compatibilityPath) this.pendingSeekSeconds = seconds;
    }
  }

  async setSubtitle(subtitleText: string, label: string, language: string): Promise<SubtitleAttachment> {
    const previousSubtitle = this.subtitleText;
    const previousLabel = this.subtitleLabel;
    const previousLanguage = this.subtitleLanguage;
    this.subtitleText = subtitleText;
    this.subtitleLabel = label;
    this.subtitleLanguage = language;
    this.subtitleEnabled = true;
    this.subtitlesDisabled = false;
    this.selectedNativeSubtitleTrack = undefined;
    this.selectedDvbSubtitleId = undefined;
    this.dvbWorker?.select("");
    this.dvbOverlay?.clear();
    this.disableNativeSubtitleTracks();
    const hls = this.hls as HlsSubtitleController | undefined;
    if (hls && "subtitleTrack" in hls) {
      try { hls.subtitleTrack = -1; hls.subtitleDisplay = false; } catch { /* External VTT remains the sole selected renderer. */ }
    }
    try {
      this.replaceSubtitleTrack();
      return { enabled: true };
    } catch {
      this.subtitleText = previousSubtitle;
      this.subtitleLabel = previousLabel;
      this.subtitleLanguage = previousLanguage;
      return { enabled: false, reason: "The browser could not attach the selected subtitle." };
    }
  }

  setSubtitleTimingOffset(offsetSeconds: number): void {
    this.subtitleTimingOffsetSeconds = normalizeSubtitleOffsetSeconds(offsetSeconds);
    if (this.subtitleText !== undefined) {
      try {
        this.replaceSubtitleTrack();
      } catch {
        // Keep the previously attached track if rebuilding its timed cues fails.
      }
    }
  }

  getSubtitleRenderingCapabilities(): { timingAdjustment: boolean; styling: boolean; sharedOverlay: boolean } {
    if (this.subtitleText !== undefined) return { timingAdjustment: true, styling: false, sharedOverlay: false };
    return { timingAdjustment: false, styling: false, sharedOverlay: false };
  }

  setSubtitleEnabled(enabled: boolean): void {
    this.subtitleEnabled = enabled;
    this.subtitlesDisabled = !enabled;
    if (this.subtitleTrack) this.applySubtitleEnabled();
    const tracks = this.video.textTracks;
    if (tracks) {
      for (let index = 0; index < tracks.length; index += 1) {
        const track = tracks[index];
        if (track && track !== this.subtitleTrack?.track && isSubtitleKind(track.kind)) {
          try { track.mode = enabled && track === this.selectedNativeSubtitleTrack ? "showing" : "disabled"; } catch { /* Track may still be initializing. */ }
        }
      }
    }
    const hls = this.hls as HlsSubtitleController | undefined;
    if (hls && "subtitleTrack" in hls && hls.subtitleTrack !== undefined && hls.subtitleTrack >= 0) {
      try { hls.subtitleDisplay = enabled; } catch { /* Older HLS builds may not expose display control. */ }
    }
  }

  private replaceSubtitleTrack(): void {
    const timelineAdjustment = this.compatibilityPath ? -this.compatibilityOffsetSeconds : 0;
    const vtt = shiftWebVttCues(srtToWebVtt(this.subtitleText ?? ""), this.subtitleTimingOffsetSeconds + timelineAdjustment);
    const objectUrl = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
    let track: HTMLTrackElement | null = null;
    try {
      track = document.createElement("track");
      track.default = true;
      track.kind = "subtitles";
      track.label = this.subtitleLabel;
      track.srclang = this.subtitleLanguage;
      track.src = objectUrl;
      this.video.append(track);
      this.subtitleTrack = track;
      this.applySubtitleEnabled();
      this.video.querySelectorAll("track").forEach((existing) => {
        if (existing !== track) existing.remove();
      });
      const previousObjectUrl = this.subtitleObjectUrl;
      this.subtitleObjectUrl = objectUrl;
      if (previousObjectUrl) URL.revokeObjectURL(previousObjectUrl);
    } catch (error) {
      track?.remove();
      URL.revokeObjectURL(objectUrl);
      throw error;
    }
  }

  private removeSubtitleTrack(): void {
    this.video.querySelectorAll("track").forEach((track) => track.remove());
    this.subtitleTrack = undefined;
    if (this.subtitleObjectUrl) {
      URL.revokeObjectURL(this.subtitleObjectUrl);
      this.subtitleObjectUrl = undefined;
    }
  }

  private applySubtitleEnabled(): void {
    if (!this.subtitleTrack) return;
    try {
      this.subtitleTrack.track.mode = this.subtitleEnabled ? "showing" : "disabled";
    } catch {
      // The browser may not have initialized the track yet; mode is applied again on replacement.
    }
  }
}

interface BrowserAudioTrack {
  enabled: boolean;
  label?: string;
  language?: string;
}

interface BrowserAudioTrackList {
  length: number;
  [index: number]: BrowserAudioTrack | undefined;
  addEventListener?(type: string, listener: EventListener): void;
  removeEventListener?(type: string, listener: EventListener): void;
}

function audioTrackList(video: HTMLVideoElement): BrowserAudioTrackList | undefined {
  return (video as HTMLVideoElement & { audioTracks?: BrowserAudioTrackList }).audioTracks;
}

function cleanTrackText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  return cleaned || undefined;
}

interface HlsSubtitleController {
  liveSyncPosition?: number | null;
  levels?: Array<{ videoCodec?: string | undefined; audioCodec?: string | undefined; frameRate?: number | undefined; bitrate?: number | undefined }>;
  currentLevel?: number;
  destroy(): void;
  loadSource?(url: string): void;
  startLoad?(position?: number): void;
  recoverMediaError?(): void;
  on?(event: string, callback: (event: string, data: Record<string, unknown>) => void): void;
  off?(event: string, callback: (event: string, data: Record<string, unknown>) => void): void;
  subtitleTracks?: Array<{ lang?: string; name?: string }>;
  subtitleTrack?: number;
  subtitleDisplay?: boolean;
  audioTracks?: Array<{ lang?: string; name?: string; audioCodec?: string }>;
  audioTrack?: number;
}

function isSubtitleKind(kind: string): boolean {
  return kind === "subtitles" || kind === "captions";
}

function nativeSubtitleTracks(video: HTMLVideoElement, injected?: TextTrack): EmbeddedSubtitleTrack[] {
  const tracks = video.textTracks;
  if (!tracks) return [];
  const result: EmbeddedSubtitleTrack[] = [];
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    if (!track || track === injected || !isSubtitleKind(track.kind)) continue;
    const language = cleanTrackText(track.language);
    const label = cleanTrackText(track.label) || language || `Subtitle ${index + 1}`;
    result.push({ id: `text:${index}`, label, ...(language ? { language } : {}), playable: true, selected: track.mode === "showing" });
  }
  return result;
}
