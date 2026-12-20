# Verification

## Automated checks

Run from the repository root:

```sh
npm run check
npm run build
npm run build:tizen
npm run build:webos
npm run package:webos
npm run test:android-packaging
npm run package:android
```

`check` typechecks the app/configuration and runs unit tests. Fixtures must be synthetic; never put private playlists, credentials, signed media URLs, or provider payloads in tests or logs. Successful builds do not establish physical-TV compatibility. Test totals are intentionally not recorded here because they change with the suite.

Android packaging requires JDK 17 and Android SDK Platform 35/Build Tools 34.0.0. Its clean debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. `test:android-packaging` checks the build environment and payload audit with synthetic values; it does not compile Kotlin or test a device. The clean package must contain no `.env` defaults. `package:android:personal` and `deploy android` produce a private APK with recoverable `.env` defaults; `deploy android` targets a running emulator only. See the [Mi Box guide](mi-box-port-plan.md).

For documentation-only changes, check links, script names, and claims against source; no personal playlist or TV session is needed.

Changes to settings, credential storage, transport, API clients, helper services,
logging or deployment must preserve the [mandatory client credential
policy](client-credential-policy.md). For credential-routing changes, verify
destinations and payloads with synthetic values, including error/retry paths;
Substream and helper endpoints must not receive client provider/API credentials.

LG clean packages intentionally ignore `.env` defaults and development proxy
settings. The explicit `build:webos:personal` and `package:webos:personal`
commands embed the configured client defaults and write to ignored private
directories. Keep that personal `.ipk` private. In either build, provider,
OpenSubtitles, and TMDb requests must remain direct from the TV to their intended
services; do not route those credentials through companion or relay services.
See [LG packaging](../webos/README.md) for the command and output paths.

## Chromium 47 CSS check

Chromium 47 silently discards CSS it cannot parse. `scripts/chromium47-css.ts` removes the same declarations, rules and `@supports`/`@media` blocks, using MDN browser-compat-data plus a short list of corrections. Two checks build on it and need no Docker:

- `npm run check` fails when `src/app/app.css` or the inline styles in `index.html` contain a discarded declaration with no surviving declaration of the same property for the same selector. Add a literal fallback first. When the legacy presentation comes from other rules, mark the rule with `/* chromium47-ok: reason */` (inside it, after it on the same line, or on the line above); unused markers also fail.
- `npm run dev:css47` serves the stylesheet as Chromium 47 would parse it and forces the TV interaction profile, so any modern browser shows the fallback layout with hot reload. Check 1280×720 and 1920×1080 here after CSS changes. It is development-only; builds refuse `CSS47=1`.

This models the CSS parser only. A fallback that exists but is overridden by a later supported declaration passes the test and is visible only in the preview. Layout-engine behavior of supported features (old flexbox sizing), inline styles set from TSX, the legacy JavaScript bundle and Samsung APIs are not covered; use the Docker preview below and the TV for those.

## Legacy UI preview

Start Docker Desktop, then use `npm run preview:chromium47` for a standard preview or `npm run preview:chromium47:personal` for the established local flow with private `.env` defaults. The preview enables TV layout/navigation while retaining browser video playback; it does not emulate AVPlay or Samsung APIs.

1. Give the noVNC canvas keyboard focus once, then use only arrows, Enter and Escape/Back for the app.
2. Open VOD from Home. Visit Favourites, Recent, Movies, Series, Search and Settings; test a populated list, page changes, details, episode selection and Back.
   On the web app, pair a TV from Settings, return Home, open a local video,
   and verify the in-memory TV selection survives route changes and file
   replacement. Local details must appear before playback; test computer
   playback, subtitle replacement/on-off/offset, TV staging/preparation progress and cancellation,
   automatic preferred-language subtitles for a release-style episode filename,
   seek/restart, remote stop, and ended-session restart with generated media.
3. Check visible focus, poster/fallback alignment, loading/empty/error states, and focus restoration. TV category and title lists should fill a bounded viewport with fixed surrounding controls. Check larger short-list rows, four-column title cards, and three-column category cards at 1280px. Settings must start on TV connection; arrows focus editor triggers and OK opens the editor. In Search, Down enters the editor trigger, Enter begins editing, Back restores the trigger, and Down reaches Refresh then results.
   In both TV preview and ordinary browser mode, navigate title → Sort/Refresh → previous action → Main menu using Up/Right, then return with Down. Confirm Sort opens only on OK, Back cancels, and refreshing Latest preserves header focus. Test two fresh Up presses without an intervening keyup.
4. Check 1280×720 and 1920×1080. Chromium 47 needs static-color/flexbox fallbacks and margin/padding spacing; flex `gap` cannot be the only spacing rule.
5. Exercise the changed behavior, then stop and remove the temporary build with `npm run preview:chromium47 -- stop`.

Keep personal previews local and their embedded credentials out of screenshots/logs. Use the personal preview for user-visible catalogue/artwork work when configured; synthetic checks remain independent of it. Also check modern browser layouts at 1440×900, 390×844 and 320×568 for overflow and readable controls.

## Regression checklist

Choose the rows affected by a change; automated fixtures cover many of these boundaries.

| Area | What to verify |
| --- | --- |
| Runtime/adapters | TV profile works without Samsung globals; denied or injected storage/transport remain isolated; screens use factory-selected players |
| Import/storage | Independent catalogue sessions can open/close concurrently; unknown entries and evidence survive reopen; year sorting includes unknown years; interrupted staged imports preserve the ready generation; blocked upgrades offer retry |
| Legacy fetch | Missing, compressed or oversized whole-response lengths fail before buffering; permitted small responses work; streamed readers cancel on early termination |
| Provider requests | Duplicate category names retain distinct IDs; reverse-order responses cannot replace the active selection; Back during loading does not reopen a view |
| Configuration | Denied local storage falls back safely; reset and confirmations behave deliberately; errors never expose URLs or credentials |
| Playback lifecycle | Live/VOD round trips; late callbacks ignored; failed cleanup blocks acquisition until explicit Retry succeeds; no overlapping player/provider sessions |
| VOD playback | Loading/buffering/pause/end/error, resume, subtitle timing/size, fullscreen shortcuts and replacement-session cleanup |
| HTML-video recovery | Native/HLS/remux transient failures get at most three retries with 1/2/4-second backoff; VOD/remux retain position; time advancement ends recovery and startup deadlines bound stale ready-state flags; intentional pause cancels startup/buffering deadlines and retries, and resume arms a fresh startup deadline; replacement/disposal cancel retries; permanent format/decode failures stay terminal |
| Navigation | [Navigation contract](navigation.md), held keys, page edges, Resume/Remove pairs, red-key favourites, editing and conditional Settings controls |
| Search | Browser and TV M3U local search and Xtream refresh/cache work without companion pairing; account caches stay isolated; results open details and Back restores Search |
| Companion | Disabled connection starts no network/timers; enabled connection receives commands from Home/Live/VOD; outage leaves normal browsing/playback usable; disable clears pending commands |
| LAN companion | Multiple named TVs remain isolated; browser target selection reaches only the selected TV; reconnect preserves pairing; pairing reset and re-pair work; matching movie/episode commands work; TLS/self-signed trust succeeds on target hardware; stopping `dev:personal` stops both services |
| Live TV | Cached categories/channels, missing EPG, current/next programme changes, rapid tuning, endpoint behavior, retry, live buffer when available, and return focus |
| SkyShowtime guide | Replacement is authoritative even when empty/failed; no provider EPG or DNA fallback; old caches without replacement provenance are ignored; TV requests are direct and hosted browser requests use `/public/nordic-epg` without a companion; deadline, retry and twelve-minute feed refresh work |
| Live subtitle relay | Dynamic DVB detection for Finnish live channels in relay-enabled TV builds; credential-free public output; pinned startup and acknowledgement; captions/languages/off; two bounded reconnects; old-session teardown before replacement or direct fallback |

Use alternate ports for relay tests when an existing development/TV session is active.

Pairing-reset tests must cover an in-flight old poll, sequence-1 delivery after
reset, a failed reset retaining the existing sequence, and disabling or changing
the connection while reset is pending. LG credential-boundary fixtures cover
service-scoped pairing auth, locally resolved provider streams and rejected
foreign selections; helper requests must contain no provider/API credentials.

Run `npm run test:web-integration` on Linux with Nginx/OpenSSL for host-route
changes. Its synthetic public-guide upstream checks both HTTP and HTTPS routes,
fixed destination, caller-header stripping, query/method rejection and upstream
cookie suppression. The fixture does not contact the publisher or establish
production TLS/feed availability. Static packaging does not install the Nginx
template; check host configuration separately when releasing this route.

## Browser live subtitles

Use an authorized MPEG-TS feed known to contain DVB subtitle packets. Run sustained playback with an advancing video clock, Finnish/English automatic selection, channel changes, and teardown. An advertised PID or a “Multi-Sub” label alone does not establish packet availability.

Test no track, advertised-but-inactive PID, and worker failure: video and controls must remain usable, and no worker, HLS listener, canvas or retained fragment should remain after leaving playback. Record only numeric counts/timing and sanitized outcomes. See [decoder limits and historical observations](live-dvb-subtitles.md).

## Samsung in-app live subtitles

On a Samsung TV, open a Finnish channel (`FI:` name) on the HLS source. The status line should read `HLS · In-app subtitles`, then name the selected subtitle language. Check on the TV itself, for at least 15 minutes and on a Tizen 3 set where possible:

1. Picture and sound start within a few seconds and stay in sync; note the audio codec the provider sends (MP2 is untested).
2. Subtitles appear with the speech, in the right place for the display mode, and disappear on time, including after a channel change and after returning from another app.
3. The remote stays responsive while segments load; 1080p channels do not stutter.
4. With the network cable pulled before playback starts, the app falls back within about 8 seconds and does not leave two streams open.
5. **Try direct TS source** plays through AVPlay as before.

Record the model, Tizen version, channel resolution and anything that fails. Generated streams with generated DVB subtitles are suitable for steps 1–3 when the provider is unavailable.

## Hosted live subtitle relay

Use [local setup](live-subtitle-relay.md) or the [deployment guide](live-subtitle-relay-deployment.md), depending on the environment. This is separate from the trusted-LAN companion.

```sh
npm run relay:test
npm run relay:smoke
npm run relay:local
```

The synthetic pipeline checks a single source connection, three-chunk pinned startup, authenticated playback acknowledgement, rolling handoff, cue/PNG timing, language/off, heartbeat and teardown. Request tests simulate a pause longer than 20 seconds, idle-window reset and the 90-second body timeout. Controller tests cover retry/fallback, stale events and cleanup ordering. These checks do not verify AVPlay or UI recovery on hardware.

For a local personal TV check, start `npm run relay:personal` with matching local defaults and install a freshly prepared/signed personal package. For a hosted check, preserve the hosted HTTPS defaults and use the deployment guide; the Mac relay is unnecessary. Refresh the private relay allowlist to include all Finnish IDs. Confirm unmarked MTV Viihde and Sky Showtime feeds use the relay, and usable DVB tracks appear dynamically from that same upstream. Verify no provider-media preflight occurs, channels without usable subtitles retain relay video, relay opt-out stays direct, and session requests contain IDs rather than provider URLs. Test saved override/opt-out precedence separately. Never expose personal credentials in screenshots or public builds.

Check `progress=local`, `ack=confirmed`, advancing `playheadMs`, `bufferEvents`, captions/language/off, audio selection and normal/fullscreen placement. Induce a source or service interruption: after established playback, the app should show `Subtitle relay · Reconnecting…`, close the old session, open a fresh session and reset subtitle timing. It permits two reconnect attempts per selected channel before direct fallback; changing channel or Retry resets the budget. Initial setup failure falls back after cleanup, and a failed close must prevent replacement playback. Rapid channel changes/exit during recovery must not leave an obsolete session or native player active. Fallback must not start an extra provider TS audio-language probe.

Mac logs report `inputIdleMs` and fixed failure reasons such as `upstream-ended` or `upstream-idle-timeout`. Record sanitized outcomes without URLs, tokens, capability paths or transport payloads. Avoid a second real provider stream while testing an active TV session unless account capacity is known.

Historical local and hosted Tizen playback was accepted on 2026-10-03. It establishes basic HTTPS trust/playback for those installed builds. A fresh personal package was subsequently reported installed after the architecture refactor, but physical-TV playback acceptance remains pending. Measured cue accuracy/drift, detailed recovery/control checks and a sustained soak remain outstanding; keep `clock=unverified` until measured. See [deployment](live-subtitle-relay-deployment.md) for generic host setup; actual deployment records stay in ignored local notes. A successful process healthcheck does not prove upstream channel availability.

## Physical-TV release check

Prepare, sign, collect and install the correct target using [the Tizen guide](../tizen/README.md). Previous targets were UE75MU8005 (Tizen 3) and QE65Q70AATXXH (Tizen 6); record the actual model, firmware, build and results for each run.

1. Confirm startup, migration/retry, offline Home, and repeated Live/VOD round trips with companion and subtitle relay disabled. Enable each integration separately and repeat outage/recovery checks.
2. Navigate Search, lists, sorting, pages, series episodes, Settings and confirmations using only the remote. Check red-key registration, held-key release, focus restoration and response time.
3. Verify VOD AVPlay sizing, loading/buffering/error states, play/pause, seek, aspect, resume and subtitle overlays. Check hidden/visible fullscreen controls separately.
4. Tune representative live streams, switch rapidly and leave during loading. Run a sustained playback/switching soak. Check EPG failure does not block tuning and live playback writes no Continue Watching entry.
5. Verify AVPlay Finnish/English embedded track selection on streams carrying them. Browser subtitle results do not establish TV support.
6. Confirm Tizen 3's dark colors, flex layouts, bounded list, spacing and yellow focus at native resolution.

Hardware playback, long-running stability and measured remote responsiveness remain release checks until recorded on the target device.

## Android TV / Mi Box S check

No physical Mi Box result is recorded yet. A locally produced debug APK and passing synthetic checks establish buildability, not device behavior. Record the box model, Android version, WebView version, display size/density, firmware and APK version code in ignored local deployment notes. Check Android 8.1 (API 27) separately if the available box has been updated.

1. Install the clean debug APK from USB using the [Mi Box installation steps](mi-box-port-plan.md#usb-installation). Confirm its launcher entry and first launch. Enter only test settings on the box; keep any personal APK off shared media.
2. Using only the remote, navigate Home, Search, Settings, categories, details, episodes and playback. Check D-pad, OK, Back, text entry, focus recovery, repeated keys and visible action controls for favourites. Test the actual box's CSS viewport, native video bounds and overlays in preview and fullscreen.
3. With companion and relay disabled, import a synthetic or otherwise authorized test catalogue; reopen the app and verify settings, favourites, unknown-entry classification evidence and VOD resume persist. Try a playlist larger than 16 MiB separately; the current Android request bridge cannot import it as one response.
4. Play known H.264/AAC HLS, MPEG-TS and MP4 samples, then test live channel changes, VOD seek/resume, audio tracks and external/embedded subtitles. Record 4K, HEVC, HDR and surround-audio outcomes separately. Do not infer codec or DVB subtitle support from the APK or emulator.
5. Test network loss/recovery, app Home/background/foreground, sleep/wake, repeated channel changes, playback exit and an extended session. Check native player release and audio-focus behavior. Confirm Android's unavailable subtitle timing/styling and live relay controls are not presented as working features.
6. If companion pairing or local-media receiving is enabled, test pairing, provider selection resolution, one staged synthetic file, stop/reconnect and helper outage separately. Inspect synthetic destinations and payloads to confirm provider/API credentials remain on the device and go only to their intended hosts.
7. For an update check, increment `versionCode`, sign with the same key, install over the existing app from USB and verify retained data. A debug APK and a differently signed release APK cannot update each other in place.

Record sanitized pass/fail outcomes and the device/software versions. Do not put provider URLs, credentials, signed media URLs or private device addresses in screenshots, logs or committed docs.

## LG webOS physical-TV check

The initial device check on 2026-10-10 showed webOS 25 / Chromium 120,
18 live categories loaded from personal defaults, and 1080p live video. The
user confirmed picture, sound and basic operation. A later companion smoke
check on 2026-10-10 deployed and launched the personal app, observed automatic
connection to the Mac companion, paired a temporary browser, and played one
browser-staged synthetic 60-second H.264/AAC MP4 on the TV. The TV video element
reached `readyState` 4 at 320×180 and advanced to about 7.8 seconds while
playing without an error. A stop command was accepted and removed the TV video
element and synthetic title without an error. Pairing reset then produced a
fresh code while the receiver remained connected and unpaired. Re-pairing
accepted a new sequence-1 local-play command; the second synthetic file played
without error, and a second reset left a fresh code visible. This confirms a
narrow pairing-reset/re-pair path; it does not establish provider-command
resolution, subtitle transfer, seek, broad codec support, or general
network/standby and full remote/lifecycle acceptance.

On 2026-12-20 the TV helper installed the published, signed v0.1.2
`Substream.ipk` on an LG 55UT91006LA through Developer Mode's key server and
SSH, without LG's CLI. The TV then held `org.substream.app` 0.1.2, the release
build, in place of the personal build, and the user reported the app working
after a settings handoff from the helper. This covers the helper's LG
discovery, key, install and handoff paths on one model; the checks below still
apply to the release build.

Build clean and personal packages separately. Configure the official LG CLI
using a synthetic example device name in documentation and keep actual device
records and keys in ignored local files:

```sh
npm run build:webos
npm run package:webos
npm run install:webos -- --device examplewebos webos/packages/Substream.ipk
npm run launch:webos -- --device examplewebos
npm run build:webos:personal
npm run package:webos:personal
npm run install:webos -- --device examplewebos webos/personal-packages/<generated-file>.ipk
npm run launch:webos -- --device examplewebos
```

On the TV, verify:

1. Clean and personal packages install and launch, and catalogue/settings
   persistence survives app close and relaunch. Confirm clean builds contain no
   personal defaults or local proxy settings.
2. Live category/channel browsing, first-channel playback, rapid channel
   changes, buffering/retry, and exit during startup. Record HLS, MP4, and
   provider MPEG-TS outcomes separately; do not infer support from the current
   successful channel.
3. VOD pause, seek, resume, end-of-media, next episode, audio selection, and
   embedded/external subtitle selection. Record which tracks and formats the
   TV actually exposes.
4. Magic Remote D-pad, pointer clicks and wheel scrolling, text entry, and
   transitions between pointer and focus navigation. Check Back (461) through
   overlays, player, lists, Home and the system keyboard. With the keyboard
   open, the first Back should dismiss it without navigating or closing the app.
5. Background/standby while playing, then return. Confirm playback resources
   are released while hidden, a previously playing session restores once, and
   a paused session remains paused until Play. After a full app relaunch, check
   for safe startup without duplicate players; do not assume a live session is
   restored across process termination. Repeat with network loss and return.
6. Pair the LG receiver with a browser and confirm reconnect and provider
   command delivery from Home/Live/VOD. Pairing and one browser-staged MP4
   playback and stop passed on 2026-10-10; provider identifiers resolving
   against the TV's saved playlist remain to be checked. Stage a local subtitle
   and check seek. Pairing reset/re-pair passed on 2026-10-10; repeat only if
   another reset implementation changes. Confirm the TV has no local-file
   picker and the Samsung live subtitle relay remains unavailable. Check that
   provider credentials go only to the provider, OpenSubtitles credentials only
   to OpenSubtitles, and TMDb credentials only to TMDb, with synthetic values
   when inspecting request destinations and retry paths.

Re-run `npm run check`, browser and Samsung builds after shared code changes.
LG engine support is model/firmware specific; a successful desktop build or
first-channel playback does not establish broad codec or embedded-track
support.
