import type { AudioTrack, EmbeddedSubtitleTrack, LiveBufferWindow, MediaPlayer, PlaybackState } from "../platform/media-player.ts";

export interface LivePlaybackControllerOptions {
  createDirect(): MediaPlayer | null;
  directStreamUrl: string;
  /**
   * Optional first choice, tried before direct playback: a player that loads
   * `preferredStreamUrl` itself. If it fails before it has played, it is
   * released and direct playback follows.
   */
  createPreferred?(): MediaPlayer | null;
  preferredStreamUrl?: string;
  onPreferredState?(state: "active" | "failed"): void;
  onPlayer(player: MediaPlayer | null): void;
  onState?(state: PlaybackState): void;
  onPlayerEvents?: (player: MediaPlayer) => {
    onProgress?(): void;
    onLiveBufferWindowChange?(value: LiveBufferWindow | null): void;
    onAudioTracksChange?(tracks: AudioTrack[]): void;
    onEmbeddedSubtitleTracksChange?(tracks: EmbeddedSubtitleTrack[]): void;
  };
  cleanupTimeoutMs?: number;
}

/** Owns one live playback session, including exclusive-player teardown. */
export class LivePlaybackController {
  private player: MediaPlayer | null = null;
  private generation = 0;
  private closed = false;
  private starting: Promise<void> | null = null;
  private readonly ownedPlayers = new Set<MediaPlayer>();
  private closePromise: Promise<void> | null = null;
  private readonly cleanupTimeoutMs: number;

  constructor(private readonly options: LivePlaybackControllerOptions) {
    this.cleanupTimeoutMs = Math.max(1_000, options.cleanupTimeoutMs ?? 15_000);
  }

  get currentPlayer(): MediaPlayer | null { return this.player; }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Playback session is closed."));
    if (this.starting) return this.starting;
    const generation = ++this.generation;
    this.starting = (async () => {
      if (this.isSession(generation) && !this.startPreferred(generation)) this.startDirect(generation);
    })().finally(() => { this.starting = null; });
    return this.starting;
  }

  private startPreferred(generation: number): boolean {
    const url = this.options.preferredStreamUrl;
    const preferred = url ? this.options.createPreferred?.() ?? null : null;
    if (!preferred || !url) return false;
    let played = false, abandoned = false;
    this.player = preferred;
    this.ownedPlayers.add(preferred);
    this.options.onPlayer(preferred);
    this.options.onPreferredState?.("active");
    this.bindHandlers(preferred, generation, (state) => {
      if (state === "playing") played = true;
      if (state !== "error" || played) return false;
      if (abandoned) return true;
      abandoned = true;
      void this.abandonPreferred(preferred, generation);
      return true;
    });
    preferred.load(url);
    return true;
  }

  /** Frees the provider connection before the next player opens its own. */
  private async abandonPreferred(preferred: MediaPlayer, generation: number): Promise<void> {
    this.detach(preferred);
    this.options.onPreferredState?.("failed");
    try {
      if (preferred.dispose) await disposeWithTimeout(preferred, this.cleanupTimeoutMs); else preferred.destroy();
      this.ownedPlayers.delete(preferred);
    } catch {
      this.options.onState?.("error");
      return;
    }
    if (this.isSession(generation)) this.startDirect(generation);
  }

  private startDirect(generation: number): void {
    if (this.closed || generation !== this.generation) return;
    const direct = this.options.createDirect();
    if (!direct) { this.options.onState?.("error"); return; }
    this.player = direct;
    this.ownedPlayers.add(direct);
    this.options.onPlayer(direct);
    this.bindHandlers(direct, generation);
    direct.load(this.options.directStreamUrl);
  }

  /** `intercept` may consume a state change, such as an error that triggers a fallback. */
  private bindHandlers(player: MediaPlayer, generation: number, intercept?: (state: PlaybackState) => boolean): void {
    player.setEventHandlers({
      onStateChange: (state) => {
        if (!this.isCurrent(generation, player)) return;
        if (intercept?.(state)) return;
        this.options.onState?.(state);
      },
      onProgress: () => { if (this.isCurrent(generation, player)) this.options.onPlayerEvents?.(player).onProgress?.(); },
      onLiveBufferWindowChange: (value) => { if (this.isCurrent(generation, player)) this.options.onPlayerEvents?.(player).onLiveBufferWindowChange?.(value); },
      onAudioTracksChange: (tracks) => { if (this.isCurrent(generation, player)) this.options.onPlayerEvents?.(player).onAudioTracksChange?.(tracks); },
      onEmbeddedSubtitleTracksChange: (tracks) => { if (this.isCurrent(generation, player)) this.options.onPlayerEvents?.(player).onEmbeddedSubtitleTracksChange?.(tracks); },
    });
  }

  private isCurrent(generation: number, player: MediaPlayer): boolean {
    return this.isSession(generation) && this.player === player;
  }

  private isSession(generation: number): boolean { return !this.closed && generation === this.generation; }

  private detach(player: MediaPlayer): void {
    player.setEventHandlers(null);
    if (this.player === player) this.player = null;
    this.options.onPlayer(null);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    ++this.generation;
    this.player = null;
    this.options.onPlayer(null);
    this.closePromise = this.cleanupOwnedPlayers();
    return this.closePromise;
  }

  /** Explicit retry after a bounded close failed; callers must keep other playback blocked until this resolves. */
  retryCleanup(): Promise<void> {
    this.closed = true;
    ++this.generation;
    this.closePromise = this.cleanupOwnedPlayers();
    return this.closePromise;
  }

  private async cleanupOwnedPlayers(): Promise<void> {
    const targets = [...this.ownedPlayers];
    const results = await Promise.all(targets.map(async (target) => {
      target.setEventHandlers(null);
      try { if (target.dispose) await disposeWithTimeout(target, this.cleanupTimeoutMs); else target.destroy(); }
      catch { throw new PlaybackCleanupError(); }
      this.ownedPlayers.delete(target);
    }).map((task) => task.then(() => null, (error: unknown) => error)));
    const failure = results.find((result) => result !== null);
    if (failure) throw failure;
  }
}

export class PlaybackCleanupError extends Error {
  constructor() {
    super("The previous playback session could not be released. Playback is blocked until cleanup succeeds.");
    this.name = "PlaybackCleanupError";
  }
}

function disposeWithTimeout(player: MediaPlayer, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve().then(() => player.dispose!()),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Playback operation timed out.")), ms); }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}
