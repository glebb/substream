import type { PlaybackPlayerFactory } from "../platform/media-player.ts";
import type { PlaybackReleaseBarrier } from "../application/playback-release-barrier.ts";
import type { CatalogueRepositoryFactory, PreferencesRepository, TransportRepository } from "./repository.ts";

export type RuntimePlatform = "browser" | "tizen" | "webos" | "android";
export type InteractionProfile = "desktop" | "touch" | "tv";

export interface RuntimeCapabilities {
  nativeVideoSurface: boolean;
  tvInput: boolean;
  supportsLocalMediaPicker: boolean;
  directGuideRequests: boolean;
  supportsCompanion: boolean;
  supportsLiveRelay: boolean;
  /** A native-surface TV whose page can also play live HLS itself, to decode DVB subtitles the native player cannot show. */
  supportsInAppLiveSubtitles: boolean;
  /** The player can buffer VOD files in the app (MSE) as an opt-in alternative to native playback. */
  supportsBufferedVodStreaming: boolean;
  /** How the TV requests companion-staged local files; LG needs segmented HLS. */
  companionLocalMediaTransport: "progressive" | "hls";
}

/** Outcome of looking for a viewer-prepared settings file on removable storage. Carries no error text. */
export type SettingsFileReadResult =
  | { status: "found"; fileName: string; text: string }
  | { status: "too-large" | "unreadable"; fileName: string }
  | { status: "no-drive" | "no-file" | "unavailable" };

/**
 * Local-network access for receiving settings from the viewer's TV helper.
 * `request` sends no cookies or credentials of its own and rejects on network
 * failure or timeout; responses are parsed JSON (undefined if not JSON).
 */
export interface SettingsHandoffPort {
  localIpv4(): Promise<string | undefined>;
  request(url: string, init: { method: "GET" | "POST"; body?: string; timeoutMs: number }): Promise<{ status: number; body: unknown }>;
}

export interface AppRuntime {
  platform: RuntimePlatform;
  interactionProfile: InteractionProfile;
  capabilities: RuntimeCapabilities;
  input: { registerKeys(): void; platformBack?(): void; isKeyboardVisible?(): boolean };
  playbackFactory: PlaybackPlayerFactory;
  playbackRelease: PlaybackReleaseBarrier;
  transport: TransportRepository;
  preferences: PreferencesRepository;
  catalogue: CatalogueRepositoryFactory;
  /** Present only where the device can read a settings file from a USB drive. The file is read on the device and goes nowhere else. */
  settingsFile?: { read(): Promise<SettingsFileReadResult> };
  /** Present only where the TV can receive settings from the viewer's TV helper on this network. */
  settingsHandoff?: SettingsHandoffPort;
  subtitleDiscovery?: { discover(streamUrl: string, signal?: AbortSignal): Promise<import("../platform/browser/embedded-subtitle-discovery.ts").EmbeddedSubtitleDiscoveryResult> };
}

/** Narrow overrides let platforms and tests replace device services without changing app code. */
export type AppRuntimeOverrides = Partial<Omit<AppRuntime, "capabilities" | "input" | "transport" | "preferences" | "playbackFactory" | "catalogue">> & {
  capabilities?: Partial<RuntimeCapabilities>;
  input?: Partial<AppRuntime["input"]>;
  transport?: Partial<TransportRepository>;
  preferences?: PreferencesRepository;
  playbackFactory?: PlaybackPlayerFactory;
  catalogue?: CatalogueRepositoryFactory;
};
