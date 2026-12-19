import { Component, lazy, Suspense, useContext, useEffect, useRef, useState, type ErrorInfo, type FormEvent, type ReactNode } from "react";
import { isBackKey, normalizedRemoteKey } from "../contracts/input.ts";
import { useRuntime } from "./runtime.tsx";
import { createDeviceSettings } from "../bootstrap/settings.ts";
import { LocalMediaSource } from "../platform/browser/local-media-source.ts";
import { LanguageContext, Localized, translate, type UiLanguage } from "./language.tsx";
import { applySettingsFile, settingNames } from "../application/settings-file.ts";
import { receiveSettings, type HandoffCancel, type HandoffConfirmation, type HandoffOutcome, type HandoffProgress } from "../application/settings-handoff-receiver.ts";
import "./app.css";
import { useCompanion } from "./companion.tsx";
import { LoadingStatus } from "./LoadingStatus.tsx";

const LiveTv = lazy(() => import("./LiveTv.tsx").then((module) => ({ default: module.LiveTv })));
const loadVodApp = () => import("./VodApp.tsx").then((module) => ({ default: module.VodApp }));
const VodApp = lazy(loadVodApp);

type AppRoute = "home" | "live" | "vod" | "settings" | "local";

function RouteLoading({ onBack }: { onBack(): void }) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [showControls, setShowControls] = useState(false);
  const { language } = useContext(LanguageContext);
  // Show progress immediately, but avoid flashing temporary navigation on fast loads.
  // Keep the remote Back key available even before the button appears.
  useEffect(() => {
    const timeout = window.setTimeout(() => setShowControls(true), 300);
    return () => window.clearTimeout(timeout);
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isBackKey(event)) return;
      event.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack]);
  useEffect(() => {
    if (!showControls) return;
    const frame = window.requestAnimationFrame(() => buttonRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [showControls]);
  return <Localized language={language}><main className="app-home route-transition" aria-busy="true"><section className="route-transition-content" aria-live="polite">
    <LoadingStatus>Opening catalogue…</LoadingStatus>
    {showControls && <>
      <button type="button" ref={buttonRef} onClick={onBack}>Back to main menu</button>
    </>}
  </section></main></Localized>;
}

function RouteFailure({ onBack }: { onBack(): void }) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const { language } = useContext(LanguageContext);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isBackKey(event)) return;
      event.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    window.requestAnimationFrame(() => buttonRef.current?.focus());
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack]);
  return <Localized language={language}><main className="app-home route-transition"><section className="route-transition-content" role="alert">
    <p>Could not open this screen. Please try again.</p>
    <button type="button" ref={buttonRef} onClick={onBack}>Back to main menu</button>
  </section></main></Localized>;
}

class RouteErrorBoundary extends Component<{ onBack(): void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }
  componentDidCatch(_error: Error, _info: ErrorInfo): void { /* Error details may contain private URLs; keep them out of the UI. */ }
  render() { return this.state.failed ? <RouteFailure onBack={this.props.onBack} /> : this.props.children; }
}

export function App() {
  const companion = useCompanion();
  const runtime = useRuntime();
  const isTouchProfile = runtime.interactionProfile === "touch";
  const remoteFocusClass = isTouchProfile ? "" : "remote-focused";
  const { loadPlaylistUrl, savePlaylistUrl, saveOpenSubtitlesApiKey, saveTmdbCredentials, loadUiLanguage, saveUiLanguage } = createDeviceSettings(runtime.preferences);
  const [language, setLanguageState] = useState<UiLanguage>(loadUiLanguage);
  const setLanguage = (next: UiLanguage) => { setLanguageState(next); saveUiLanguage(next); };
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  const [route, setRoute] = useState<AppRoute>("home");
  // Configuration can change on any screen; only changed values restart the service.
  useEffect(() => { companion.refreshConfiguration(); });
  useEffect(() => {
    if (companion.commands.some((item) => item.command.kind !== "stop-local")) setRoute("vod");
    else if (companion.commands.length && route !== "vod" && route !== "settings" && route !== "local") {
      companion.consumeCommands(companion.commands[companion.commands.length - 1]!.id);
    }
  }, [companion.commands, companion.consumeCommands, route]);
  const routeBackFocusRef = useRef(0);
  const [homeFocus, setHomeFocus] = useState(0);
  const [localSource, setLocalSource] = useState<LocalMediaSource | null>(null);
  const [browserCompanions, setBrowserCompanions] = useState<import("../platform/companion/client.ts").BrowserCompanionConnection[]>([]);
  const [selectedTvDeviceId, setSelectedTvDeviceId] = useState("");
  const [playlistSetupOpen, setPlaylistSetupOpen] = useState(() => !loadPlaylistUrl());
  useEffect(() => {
    if (route !== "home" || playlistSetupOpen) return;
    // Parsing the VOD bundle blocks the main thread for over a second on
    // Tizen 3, so wait until the remote has been idle on Home before warming
    // it. Each key press restarts the wait; module caching then also helps
    // Settings and local-file entry points.
    let timer = 0;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        window.removeEventListener("keydown", schedule, true);
        void loadVodApp().catch(() => undefined);
      }, 2_500);
    };
    window.addEventListener("keydown", schedule, true);
    schedule();
    return () => {
      window.removeEventListener("keydown", schedule, true);
      window.clearTimeout(timer);
    };
  }, [route, playlistSetupOpen]);
  const [playlistDraft, setPlaylistDraft] = useState("");
  const [playlistError, setPlaylistError] = useState("");
  const cardRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const playlistInputRef = useRef<HTMLInputElement | null>(null);
  const playlistSaveRef = useRef<HTMLButtonElement | null>(null);
  const localFileInputRef = useRef<HTMLInputElement | null>(null);
  const localHomeActionRef = useRef<HTMLButtonElement | null>(null);
  const setupSettingsRef = useRef<HTMLButtonElement | null>(null);
  const playlistShowRef = useRef<HTMLButtonElement | null>(null);
  const playlistCancelRef = useRef<HTMLButtonElement | null>(null);
  const usbImportRef = useRef<HTMLButtonElement | null>(null);
  const settingsFile = runtime.settingsFile;
  const importBusyRef = useRef(false);
  const settingsHandoff = runtime.settingsHandoff;
  const handoffRef = useRef<HTMLButtonElement | null>(null);
  const handoffAddressRef = useRef<HTMLInputElement | null>(null);
  const handoffConnectRef = useRef<HTMLButtonElement | null>(null);
  const handoffCancelRef = useRef<HTMLButtonElement | null>(null);
  const handoffRun = useRef<HandoffCancel | null>(null);
  const handoffSaveRef = useRef<HTMLButtonElement | null>(null);
  const handoffDecision = useRef<((accepted: boolean) => void) | null>(null);
  /** The receive panel just closed: focus goes back to its button, not to the first field. */
  const handoffFocusPending = useRef(false);
  // The receive panel shows progress, the code to compare and setting names, never the received values.
  const [handoff, setHandoff] = useState<HandoffProgress | ({ phase: "confirm" } & HandoffConfirmation) | { phase: "address"; message: string } | null>(null);
  const [handoffAddress, setHandoffAddress] = useState("");
  // Messages name the settings that were imported, never their values.
  const [importMessage, setImportMessage] = useState("");
  const [homeNotice, setHomeNotice] = useState("");
  // Only a URL being typed can be revealed; the saved one is never shown.
  const [showPlaylistCharacters, setShowPlaylistCharacters] = useState(false);
  const [playlistSaved, setPlaylistSaved] = useState(() => Boolean(loadPlaylistUrl()));
  const supportsLocalMediaPicker = runtime.capabilities.supportsLocalMediaPicker;
  const localHomeIndex = 2;
  const settingsHomeIndex = supportsLocalMediaPicker ? 3 : 2;
  const openRoute = (next: AppRoute, backFocus: number) => {
    setHomeNotice("");
    routeBackFocusRef.current = backFocus;
    setRoute(next);
  };
  const leaveWhileLoading = () => {
    if (route === "local") {
      localSource?.dispose();
      setLocalSource(null);
    }
    backToHome(routeBackFocusRef.current);
  };
  const openLocalPicker = () => localFileInputRef.current?.click();
  const acceptLocalFile = (event: FormEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    const next = new LocalMediaSource(file);
    setLocalSource(next);
    setHomeFocus(localHomeIndex);
    openRoute("local", localHomeIndex);
    // VodApp owns URL cleanup after it has destroyed the current player.
  };
  const leaveLocal = () => {
    setLocalSource(null);
    setRoute("home");
    setHomeFocus(localHomeIndex);
  };
  const openPlaylistSetup = () => {
    // Start empty: a masked saved URL cannot be edited usefully, and an empty
    // field lets the new one be typed with its characters visible.
    setPlaylistDraft("");
    setShowPlaylistCharacters(false);
    setPlaylistSaved(Boolean(loadPlaylistUrl()));
    setPlaylistError("");
    setImportMessage("");
    setHomeNotice("");
    setPlaylistSetupOpen(true);
    setRoute("home");
  };
  /**
   * Reads substream.txt / substream.json from a USB drive and saves its
   * values on this device, exactly as if they had been typed here.
   */
  const importSettingsFromUsb = async () => {
    if (!settingsFile || importBusyRef.current) return;
    importBusyRef.current = true;
    setPlaylistError("");
    setImportMessage(translate("Reading the USB drive…", language));
    const read = await settingsFile.read().catch(() => ({ status: "unavailable" as const }));
    importBusyRef.current = false;
    const { message, imported } = applySettingsFile(read, { savePlaylistUrl, saveOpenSubtitlesApiKey, saveTmdbCredentials }, (text) => translate(text, language));
    const saved = Boolean(loadPlaylistUrl());
    setPlaylistSaved(saved);
    if (imported.length && saved) {
      setPlaylistDraft("");
      setShowPlaylistCharacters(false);
      setImportMessage("");
      setHomeNotice(message);
      setPlaylistSetupOpen(false);
    } else {
      setImportMessage(message);
    }
  };
  /**
   * Receives the playlist address and API keys from the Substream TV helper
   * on the viewer's computer, after the viewer confirms the code there, and
   * saves them on this device exactly as if they had been typed here.
   */
  const receiveFromComputer = async (address?: string) => {
    if (!settingsHandoff || handoffRun.current) return;
    const run: HandoffCancel = { cancelled: false };
    handoffRun.current = run;
    setPlaylistError("");
    setImportMessage("");
    const outcome: HandoffOutcome = await receiveSettings({
      port: settingsHandoff,
      store: { savePlaylistUrl, saveOpenSubtitlesApiKey, saveTmdbCredentials },
      cancel: run,
      onProgress: (progress) => { if (!run.cancelled) setHandoff(progress); },
      confirm: (details) => new Promise<boolean>((resolve) => {
        if (run.cancelled) return resolve(false);
        handoffDecision.current = resolve;
        setHandoff({ phase: "confirm", ...details });
      }),
      ...(address !== undefined ? { address } : {}),
    }).catch((): HandoffOutcome => ({ status: "failed" }));
    // A run the viewer cancelled may finish after a newer one started: leave that one's handle alone.
    if (handoffRun.current === run) handoffRun.current = null;
    if (outcome.status === "cancelled") return;
    if (outcome.status === "no-address" || outcome.status === "not-found") {
      setHandoff({ phase: "address", message: translate(outcome.status === "no-address"
        ? "This TV cannot look for the helper by itself. Enter the computer address the helper shows."
        : "The helper was not found. Check that it is open on a computer on this network and waiting for the TV, or enter the computer address it shows.", language) });
      return;
    }
    setHandoff(null);
    handoffFocusPending.current = outcome.status !== "saved";
    setTimeout(() => handoffRef.current?.focus(), 0);
    if (outcome.status === "saved") {
      const names = (fields: Parameters<typeof settingNames>[0]) => settingNames(fields, (text) => translate(text, language));
      const message = [
        `${translate("Received from the computer:", language)} ${names(outcome.saved)}.`,
        outcome.invalid.length ? `${translate("Not imported because the value is not valid:", language)} ${names(outcome.invalid)}.` : "",
      ].filter(Boolean).join(" ");
      const saved = Boolean(loadPlaylistUrl());
      setPlaylistSaved(saved);
      if (saved) {
        setPlaylistDraft("");
        setShowPlaylistCharacters(false);
        setHomeNotice(message);
        setPlaylistSetupOpen(false);
      } else {
        setImportMessage(message);
      }
      return;
    }
    setImportMessage(translate(outcome.status === "declined" ? "The settings were not sent. Choose Send on the computer only when both codes match."
      : outcome.status === "expired" ? "The helper stopped waiting. Start again on the computer and on this TV."
        : outcome.status === "timed-out" ? "Nobody chose Send on the computer in time. Choose Receive settings from computer to try again."
          : outcome.status === "busy" ? "The helper is busy with another TV or with earlier attempts. On the computer, choose Stop, then Send to TV again."
        : outcome.status === "nothing-to-save" ? "The computer sent no settings Substream can save."
          : "Receiving the settings failed. Try again.", language));
  };
  const decideHandoff = (accepted: boolean) => {
    const decide = handoffDecision.current;
    handoffDecision.current = null;
    decide?.(accepted);
  };
  const cancelHandoff = () => {
    decideHandoff(false);
    if (handoffRun.current) handoffRun.current.cancelled = true;
    handoffRun.current = null;
    setHandoff(null);
    handoffFocusPending.current = true;
    setTimeout(() => handoffRef.current?.focus(), 0);
  };
  const handoffPhase = handoff?.phase;
  useEffect(() => {
    if (handoffPhase === "address") handoffAddressRef.current?.focus();
    // Also for the save prompt: it can appear unasked a moment after the code,
    // so a press meant for Cancel must not land on Save.
    else if (handoffPhase) handoffCancelRef.current?.focus();
  }, [handoffPhase]);
  const cancelPlaylistSetup = () => {
    setPlaylistDraft("");
    setShowPlaylistCharacters(false);
    setPlaylistError("");
    setImportMessage("");
    setPlaylistSetupOpen(false);
  };
  const saveHomePlaylist = (event: FormEvent) => {
    event.preventDefault();
    const url = playlistDraft.trim();
    if (!url) {
      setPlaylistError("Enter your M3U playlist URL to continue.");
      playlistInputRef.current?.focus();
      return;
    }
    if (!/^https?:\/\/[^\s/]+\S*$/i.test(url)) {
      setPlaylistError("The playlist URL must start with http:// or https:// and contain no spaces.");
      playlistInputRef.current?.focus();
      return;
    }
    savePlaylistUrl(url);
    setPlaylistDraft("");
    setShowPlaylistCharacters(false);
    setPlaylistSaved(true);
    setPlaylistError("");
    setPlaylistSetupOpen(false);
  };
  useEffect(() => {
    if (route !== "home") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (playlistSetupOpen && handoff) {
        if (isBackKey(event)) {
          if (runtime.input.isKeyboardVisible?.()) return;
          event.preventDefault();
          cancelHandoff();
          return;
        }
        const key = normalizedRemoteKey(event);
        const order = [handoffAddressRef.current, handoffConnectRef.current, handoffSaveRef.current, handoffCancelRef.current]
          .filter((control): control is HTMLInputElement | HTMLButtonElement => control !== null);
        const index = order.indexOf(document.activeElement as HTMLButtonElement);
        if ((key === "ArrowDown" || key === "ArrowUp") && index >= 0) {
          event.preventDefault();
          order[Math.max(0, Math.min(order.length - 1, index + (key === "ArrowDown" ? 1 : -1)))]?.focus();
        }
        return;
      }
      if (playlistSetupOpen) {
        if (isBackKey(event)) {
          if (runtime.input.isKeyboardVisible?.()) return;
          event.preventDefault();
          // With a playlist already saved, Back returns to the app instead
          // of leaving it.
          if (playlistSaved) cancelPlaylistSetup();
          else runtime.input.platformBack?.();
          return;
        }
        const key = normalizedRemoteKey(event);
        const order = [localHomeActionRef.current, playlistInputRef.current, playlistShowRef.current, playlistSaveRef.current, playlistCancelRef.current, usbImportRef.current, handoffRef.current, setupSettingsRef.current]
          .filter((control): control is HTMLInputElement | HTMLButtonElement => control !== null);
        const index = order.indexOf(document.activeElement as HTMLButtonElement);
        if ((key === "ArrowDown" || key === "ArrowUp") && index >= 0) {
          event.preventDefault();
          order[Math.max(0, Math.min(order.length - 1, index + (key === "ArrowDown" ? 1 : -1)))]?.focus();
        } else if (key === "Enter" && document.activeElement === localHomeActionRef.current) {
          event.preventDefault();
          openLocalPicker();
        }
        return;
      }
      const key = normalizedRemoteKey(event);
      if (key === "ArrowLeft" || key === "ArrowUp" || key === "ArrowRight" || key === "ArrowDown") {
        event.preventDefault();
        const current = homeFocus;
        const lastIndex = supportsLocalMediaPicker ? 3 : 2;
        const nextIndex = key === "ArrowLeft" ? Math.max(0, current - 1)
          : key === "ArrowRight" ? Math.min(lastIndex, current + 1)
            : key === "ArrowUp" ? 0 : lastIndex;
        setHomeFocus(nextIndex); cardRefs.current[nextIndex]?.focus();
      }
      if (isBackKey(event)) {
        if (runtime.input.isKeyboardVisible?.()) return;
        event.preventDefault();
        runtime.input.platformBack?.();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    if (!isTouchProfile) window.requestAnimationFrame(() => {
      const backFromHandoff = handoffFocusPending.current && playlistSetupOpen && !handoff;
      handoffFocusPending.current = false;
      if (backFromHandoff && handoffRef.current) handoffRef.current.focus();
      else (playlistSetupOpen ? (localHomeActionRef.current ?? playlistInputRef.current) : cardRefs.current[homeFocus])?.focus();
    });
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [homeFocus, playlistSaved, playlistSetupOpen, route, supportsLocalMediaPicker, runtime, handoff]);
  const backToHome = (focus: number) => { setHomeFocus(focus); setRoute("home"); };
  const loading = <RouteLoading onBack={leaveWhileLoading} />;
  const lazyScreen = (children: ReactNode) => <RouteErrorBoundary onBack={leaveWhileLoading}><Suspense fallback={loading}>{children}</Suspense></RouteErrorBoundary>;
  if (route === "live") return <LanguageContext.Provider value={{ language, setLanguage }}><Localized language={language}>{lazyScreen(<LiveTv onMainMenu={() => backToHome(0)} />)}</Localized></LanguageContext.Provider>;
  if (route === "vod") return <LanguageContext.Provider value={{ language, setLanguage }}><Localized language={language}>{lazyScreen(<div className="vod-route"><VodApp browserCompanions={browserCompanions} setBrowserCompanions={setBrowserCompanions} selectedTvDeviceId={selectedTvDeviceId} setSelectedTvDeviceId={setSelectedTvDeviceId} onMainMenu={() => backToHome(1)} onPlaylistSetup={openPlaylistSetup} /></div>)}</Localized></LanguageContext.Provider>;
  if (route === "settings") return <LanguageContext.Provider value={{ language, setLanguage }}><Localized language={language}>{lazyScreen(<div className="vod-route"><VodApp browserCompanions={browserCompanions} setBrowserCompanions={setBrowserCompanions} selectedTvDeviceId={selectedTvDeviceId} setSelectedTvDeviceId={setSelectedTvDeviceId} settingsOnOpen onMainMenu={() => backToHome(settingsHomeIndex)} onPlaylistSetup={openPlaylistSetup} /></div>)}</Localized></LanguageContext.Provider>;
  if (route === "local" && localSource) return <LanguageContext.Provider value={{ language, setLanguage }}><Localized language={language}>{lazyScreen(<div className="vod-route"><VodApp key={localSource.url} localSource={localSource} browserCompanions={browserCompanions} setBrowserCompanions={setBrowserCompanions} selectedTvDeviceId={selectedTvDeviceId} setSelectedTvDeviceId={setSelectedTvDeviceId} onChooseLocalFile={openLocalPicker} onMainMenu={leaveLocal} onPlaylistSetup={openPlaylistSetup} />{supportsLocalMediaPicker && <input ref={localFileInputRef} className="sr-only" type="file" accept="video/*,.mkv,.mp4,.m4v,.mov,.webm,.avi,.ts,.m2ts,.mpg,.mpeg" onChange={acceptLocalFile} aria-label="Choose a local video file" />}</div>)}</Localized></LanguageContext.Provider>;
  return <LanguageContext.Provider value={{ language, setLanguage }}><Localized language={language}><main className="app-home">
    <div className="home-brand" aria-hidden="true"><img src="./branding/substream-icon.png" alt="" /><strong>Substream</strong></div>
    <section className="home-content" aria-label={playlistSetupOpen ? "Set up your playlist" : "Choose what to watch"}>
      {playlistSetupOpen && handoff ? <form className="home-playlist-setup" onSubmit={(event) => { event.preventDefault(); if (handoff.phase === "address") void receiveFromComputer(handoffAddress.trim()); }}>
        <h1>Receive settings from a computer</h1>
        {handoff.phase === "searching" && <p role="status">Looking for the Substream TV helper on this network…</p>}
        {handoff.phase === "code" && <>
          <p>Check that the TV helper shows this code, then choose Send on the computer.</p>
          <p className="home-handoff-code" role="status">{`${handoff.code.slice(0, 3)} ${handoff.code.slice(3)}`}</p>
          <p className="hint">{handoff.helperName}</p>
        </>}
        {handoff.phase === "confirm" && <>
          <p role="status">{`${translate("Received from", language)} ${handoff.helperName}: ${settingNames(handoff.fields, (text) => translate(text, language))}.`}</p>
          <p className="home-handoff-code">{`${handoff.code.slice(0, 3)} ${handoff.code.slice(3)}`}</p>
          <p>Save only if the TV helper on your computer showed this same code. Saving replaces the settings already on this TV.</p>
          {handoff.invalid.length > 0 && <p className="hint">{`${translate("Not imported because the value is not valid:", language)} ${settingNames(handoff.invalid, (text) => translate(text, language))}.`}</p>}
          <button type="button" ref={handoffSaveRef} onClick={() => decideHandoff(true)}>Save settings</button>
        </>}
        {handoff.phase === "address" && <>
          <p role="status">{handoff.message}</p>
          <label htmlFor="home-handoff-address">Computer address</label>
          <input id="home-handoff-address" type="text" inputMode="decimal" autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" placeholder="192.168.1.20" value={handoffAddress} onChange={(event) => setHandoffAddress(event.target.value)} ref={handoffAddressRef} />
          <button type="submit" ref={handoffConnectRef}>Connect</button>
        </>}
        <button type="button" ref={handoffCancelRef} onClick={cancelHandoff}>Cancel</button>
      </form> : playlistSetupOpen ? <form className="home-playlist-setup" onSubmit={saveHomePlaylist}>
        <h1>Connect your IPTV playlist</h1>
        <p>{playlistSaved ? "A playlist is already saved on this device. Enter a new M3U playlist URL to replace it." : "Enter your M3U playlist URL to use Live TV and Video-On-Demand."}</p>
        <label htmlFor="home-playlist-url">M3U playlist URL</label>
        <input id="home-playlist-url" type={showPlaylistCharacters ? "url" : "password"} inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="http://" value={playlistDraft} onChange={(event) => setPlaylistDraft(event.target.value)} autoComplete="off" ref={playlistInputRef} />
        <button type="button" aria-pressed={showPlaylistCharacters} ref={playlistShowRef} onClick={() => setShowPlaylistCharacters((shown) => !shown)}>{showPlaylistCharacters ? "Hide characters" : "Show characters"}</button>
        {supportsLocalMediaPicker && <button type="button" onClick={openLocalPicker} ref={localHomeActionRef}>Open local video file</button>}
        <button type="submit" ref={playlistSaveRef}>Save playlist</button>
        {playlistSaved && <button type="button" ref={playlistCancelRef} onClick={cancelPlaylistSetup}>Cancel</button>}
        {settingsFile && <button type="button" ref={usbImportRef} onClick={() => { void importSettingsFromUsb(); }}>Import settings from USB</button>}
        {settingsHandoff && <button type="button" ref={handoffRef} onClick={() => { void receiveFromComputer(); }}>Receive settings from computer</button>}
        <button type="button" ref={setupSettingsRef} onClick={() => { openRoute("settings", settingsHomeIndex); setHomeFocus(settingsHomeIndex); }}>{runtime.capabilities.supportsCompanion ? "Settings and TV pairing" : "Settings"}</button>
        {settingsFile && <p className="hint home-usb-import-hint">On a computer, save the playlist address and API keys in a file named substream.txt on a USB drive, then import it here. The file is read on this TV and not sent anywhere.</p>}
        {settingsHandoff && <p className="hint home-usb-import-hint">Or open the Substream TV helper on a computer on this network and choose Send to TV there. Nothing is sent until you confirm the code on the computer.</p>}
        {importMessage && <p className="home-import-status" role="status">{importMessage}</p>}
        {playlistError && <p className="error" role="alert">{playlistError}</p>}
      </form> : <div className="home-cards">
        <button className={`home-card ${homeFocus === 0 ? remoteFocusClass : ""}`} type="button" ref={(element) => { cardRefs.current[0] = element; }} onFocus={() => setHomeFocus(0)} onClick={() => openRoute("live", 0)}><strong>Live TV</strong></button>
        <button className={`home-card ${homeFocus === 1 ? remoteFocusClass : ""}`} type="button" ref={(element) => { cardRefs.current[1] = element; }} onFocus={() => setHomeFocus(1)} onClick={() => openRoute("vod", 1)}><strong>Video-On-Demand</strong></button>
        {supportsLocalMediaPicker && <button className={`home-card ${homeFocus === localHomeIndex ? remoteFocusClass : ""}`} type="button" ref={(element) => { cardRefs.current[localHomeIndex] = element; }} onFocus={() => setHomeFocus(localHomeIndex)} onClick={openLocalPicker}><strong>Open local video file</strong></button>}
        <button className={`home-card ${homeFocus === settingsHomeIndex ? remoteFocusClass : ""}`} type="button" ref={(element) => { cardRefs.current[settingsHomeIndex] = element; }} onFocus={() => setHomeFocus(settingsHomeIndex)} onClick={() => openRoute("settings", settingsHomeIndex)}><strong>Settings</strong></button>
      </div>}
      {!playlistSetupOpen && homeNotice && <p className="home-notice" role="status">{homeNotice}</p>}
      {supportsLocalMediaPicker && <input ref={localFileInputRef} className="sr-only" type="file" accept="video/*,.mkv,.mp4,.m4v,.mov,.webm,.avi,.ts,.m2ts,.mpg,.mpeg" onChange={acceptLocalFile} aria-label="Choose a local video file" />}
    </section>
  </main></Localized></LanguageContext.Provider>;
}
