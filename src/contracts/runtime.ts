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
  /** The player can buffer VOD files in the app (MSE) as an opt-in alternative to native playback. */
  supportsBufferedVodStreaming: boolean;
  /** How the TV requests companion-staged local files; LG needs segmented HLS. */
  companionLocalMediaTransport: "progressive" | "hls";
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
