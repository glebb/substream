# Substream

Substream is an IPTV live TV and video-on-demand player for Samsung Tizen TVs, LG webOS TVs, Android TV and browsers. It supports M3U libraries, on-demand Xtream catalogues, TMDb details, OpenSubtitles downloads, local video files, local favourites, and playback resume.

Live TV currently requires an Xtream-compatible `get.php` source. It browses Finnish provider categories, shows available programme information, and plays embedded subtitles when the stream and device support them. The optional trusted-LAN companion service sends VOD selections and streams a selected browser file from the computer to a paired TV. The computer and companion service must stay available during computer-file playback on the TV. Hosted browsers use the fixed `/public/nordic-epg` endpoint for the public SkyShowtime guide; packaged TVs fetch the feed directly. Local development can use a companion guide bridge. See [Current behavior and architecture](docs/status.md#live-tv).

![Substream home screen](docs/images/substream-home.png)

The UI and navigation are shared across platforms. Runtime ports select browser, Tizen, webOS and Android adapters; companion control and subtitle relay routing have independent enablement. Android debug APKs have been built locally; physical Mi Box compatibility and playback remain unverified. See [shared architecture](docs/cross-platform-architecture.md) and the [Mi Box build guide](docs/mi-box-port-plan.md).

## Features

- **Live TV:** browse Finnish Xtream categories, see current and next programme information, and play streams with embedded subtitles when the provider and device support them.
- **Tizen live subtitle relay:** relay-enabled personal Tizen builds route Finnish channels through one upstream for video and dynamic DVB subtitle discovery, including unmarked channels. Legacy Multi-Sub routing remains available. Run it locally with `npm run relay:personal`; the Mac must stay awake. Hosted HTTPS playback was accepted on Tizen on 2026-10-03; current deployment records stay in ignored local notes. For hosted playback the Mac relay is not needed.
- **VOD library:** browse and search M3U or Xtream movie and series catalogues, view TMDb details and artwork, and select episodes for playback. Series playback can continue to the next episode.
- **Local video files:** open one video from the browser without configuring IPTV, review filename-based details, then play on the computer or stage it for a paired TV. Release filenames with explicit season/episode markers automatically search OpenSubtitles in the preferred language. SRT/WebVTT subtitles can also be attached locally and shared with the active TV session. TV playback uses ffmpeg/ffprobe on the companion computer to prepare incompatible files as H.264 MP4 before streaming, preserving supported audio such as E-AC-3 5.1.
- **Playback and subtitles:** resume VOD playback, skip forward or back, adjust aspect mode, subtitle size and timing, and choose a preferred subtitle language.
- **Personal library:** save favourites and continue watching progress locally on the device.
- **Play on TV:** pair a browser with named TVs using one-time codes, choose a playback target, and send VOD selections or local media over the optional trusted-LAN companion service.
- **Settings from a USB drive (Samsung):** instead of typing with the remote, put the playlist address and API keys in `substream.txt` on a USB drive and import it on the TV. See [Tizen setup](tizen/README.md#import-settings-from-a-usb-drive).
- **Finnish and English UI:** switch the app language in Settings.
- **Samsung Tizen, LG webOS, Android TV and browsers:** Samsung uses AVPlay; LG uses the shared HTML-video player; Android uses a bundled WebView UI and native Media3 playback. Feature and codec support depend on the platform. See [current support](docs/status.md).

## Samsung Tizen TV

One ready-signed package, `Substream.wgt`, serves Tizen 3.0 (2017) and later TVs. Download it from the [latest release](https://github.com/glebb/substream/releases); no Samsung certificate or build is needed. Installing needs a computer on the same network as the TV.

**With the TV helper:** download `substream-tv-helper` for your computer from the same release and start it. It finds the TV, shows how to switch on Developer Mode, downloads and checks the package, installs it, and can send your playlist address and API keys to the TV. It needs neither Node.js nor Tizen Studio. See the [TV helper](services/tv-helper/README.md#getting-it).

**By hand,** about 15 minutes the first time:

1. Install [Tizen Studio with CLI](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html).
2. On the TV, open **Apps**, enter **1 2 3 4 5**, switch **Developer mode** on with the computer's address as Host PC IP, then restart the TV by holding the power button.
3. Connect with `~/tizen-studio/tools/sdb connect TV_IP`, and note the TV's target name from `~/tizen-studio/tools/sdb devices`.
4. From the download folder, run `~/tizen-studio/tools/ide/bin/tizen install -n Substream.wgt -t TV_NAME`.

The package is signed with a deliberately public [community author](certificates/README.md) and the Tizen SDK's public distributor, so anyone can build an identically signed package with `npm run package:tizen`, and released and self-built packages update each other. `npm run deploy tizen3` / `npm run deploy tizen6` build a personal package with `.env` defaults and install it. See [Tizen setup](tizen/README.md) for Windows paths, building, signing, `--reinstall` and troubleshooting, including `install failed[118]`.

## LG webOS TV

Each release also carries `Substream.ipk` for LG webOS TVs, installed through LG's Developer Mode app.

**With the TV helper:** the same `substream-tv-helper` finds LG TVs too. On the TV, install LG's **Developer Mode** app, sign in with a free LG developer account, turn **Dev Mode Status** and **Key Server** on, and type the passphrase the app shows into the helper once. The helper downloads and checks `Substream.ipk`, installs it and can send your settings to the TV. It needs neither Node.js nor LG's CLI. LG removes apps installed this way when the Developer Mode session runs out, so extend it in the Developer Mode app now and then. See the [TV helper](services/tv-helper/README.md#lg-tvs).

For development, deploy in one command with `npm run deploy <registered-LG-device>`. The command
builds the personal package from `.env`, installs it and launches the app.
Set `LG_WEBOS_DEVICE` in `.env` to use `npm run deploy` without an argument.

The LG port targets webOS 25 with a locally packaged `.ipk`, shared TV navigation,
HTML video playback, and device-owned settings/catalogue. Build with
`npm run package:webos`, or use `npm run package:webos:personal` to include
operator-provided `.env` defaults as with Tizen. Personal artifacts stay in the
ignored `webos/personal-packages/` directory. See [LG setup and installation](webos/README.md).
Audio, embedded subtitles and codecs depend on what the TV exposes. LG
companion pairing, staged H.264/AAC MP4 playback/stop, and pairing reset/re-pair
passed a physical smoke check on 2026-10-10. Provider commands, subtitles, seek
and broader device acceptance remain pending; the Samsung live subtitle relay
remains disabled on LG.

## Android TV and Xiaomi Mi Box S

Build a clean debug APK with `npm run package:android`. It can be copied to a USB drive and installed on the Mi Box using a TV file manager. `npm run deploy android` builds a private APK from `.env` defaults and installs it on a running **emulator only**. Keep that private APK local: its defaults can be recovered from the file. Android needs JDK 17 and the Android SDK as well as Node.js. The APK build has succeeded locally, but installation, remote navigation, playback, subtitles and persistence on a physical Mi Box still need acceptance. See the [Android build, USB installation and verification guide](docs/mi-box-port-plan.md).

## Start in a browser

Use Node.js 22.18+ (or a newer supported LTS) and npm. The inspection command needs Node's built-in TypeScript support.

```sh
npm install
npm run dev
```

Open the URL printed by Vite, add a playlist, and choose Live TV or Video-On-Demand. Add OpenSubtitles and TMDb credentials in Settings if needed. TMDb accepts a read access token (preferred) or API key.

Search is available in browser and TV profiles and works without companion pairing: import an M3U catalogue or refresh the full Xtream catalogue from Search. Cached titles remain searchable offline; playback still needs access to the provider.

## Personal development

Copy [`.env.example`](.env.example) to the ignored `.env`. Personal commands require `IPTV_M3U_URL`, `OPENSUBTITLES_API_KEY`, and either `TMDB_API_READ_ACCESS_TOKEN` or `TMDB_API_KEY`.

```sh
npm run dev:personal
```

This starts Vite with personal defaults and the trusted-LAN VOD/local-file companion; Ctrl+C stops both. The live subtitle relay is a separate process started with `npm run relay:personal`; `dev:personal` does not start it. Personal builds embed credentials in the client bundle. Anyone with the bundle can recover them: never share or commit personal builds, `.env`, playlist URLs, tokens, or signed media URLs. UI-entered configuration is stored locally on the device; it is not a secret vault.

Standard builds do not embed provider/API credentials. Standard browser builds may embed `COMPANION_SERVER_URL`; clean Tizen/LG/Android packages and public browser builds ignore `.env` defaults. Development proxies stay isolated to local tooling. Distributed apps must preserve the [client credential boundary](docs/client-credential-policy.md).

## Public static deployment

The [mandatory client credential policy](docs/client-credential-policy.md)
requires user-entered provider, OpenSubtitles and TMDb credentials to remain
stored on the client. The client sends them directly to their intended APIs;
Substream hosting and helper services must not collect, proxy or synchronize
them. The TV helper the user runs on their own computer may hand them to the
user's own Samsung or LG TV over the local network, sealed end to end, as the policy
describes. This requirement applies to future changes. Local storage is not a secret
vault, and HTTP delivery cannot guarantee protection against altered app code.

Use the public build for an internet-facing browser deployment:

```sh
npm run build:public
```

It always emits a static `dist/` directory, never starts the companion service, and ignores every `.env` package default. In particular, it does not embed `COMPANION_SERVER_URL`, playlist URLs, or OpenSubtitles/TMDb credentials. Deploy only `dist/`, never `scripts/companion-server.mjs` or any `/api/*` service.

The web server must reject `/api/` rather than routing it through the single-page-app fallback. Browser-entered credentials remain in that browser's local storage and are not a secure vault. Provider requests are made directly from the browser, so the provider will still receive its own request URLs and credentials.

Keep actual deployment domains, IPs and operations records in Git-ignored `.local/deployment/`; checked-in deployment templates use example hostnames.

The hosted web app uses temporary IP-bound access links created from the independent [Substream access portal](deploy/substream-access/README.md). Google login is restricted to the portal's private email allowlist. See [access service](deploy/substream-access/README.md), [web deployment](deploy/substream-web/README.md) and [hosted operations](deploy/substream-web/OPERATIONS.md) for configuration, packaging and rollback. The player is served over HTTP to support HTTP-only providers; its files and access URL remain unencrypted in transit. Install the web host's fixed public-guide route alongside the browser release; it serves public XMLTV only and accepts no provider URL or credentials.

## Common commands

| Command | Purpose |
| --- | --- |
| `npm run check` | Typecheck and run synthetic unit tests |
| `npm run build` | Browser output in `dist/` |
| `npm run build:tizen` | Tizen web payload (Tizen 3 and later) in `tizen/dist/` |
| `npm run package:tizen` | Clean, ready-signed `tizen/packages/Substream.wgt` and `SHA256SUMS` (needs Tizen Studio CLI) |
| `npm run package:tizen:personal` | Private signed Tizen package with `.env` defaults |
| `npm run launch:tizen -- TV_IP` | Install and launch the signed Tizen package; `--personal`, `--reinstall` |
| `npm run release` | Build the clean Samsung and LG packages and the standalone TV helper, and publish them as a signed GitHub prerelease |
| `npm run package:tv-helper` | Build the standalone TV helper executables (macOS only) |
| `npm run build:webos` / `npm run package:webos` | Clean LG payload / `webos/packages/Substream.ipk` and `SHA256SUMS` (needs LG's CLI) |
| `npm run build:android:web` | Build and audit clean Android WebView assets |
| `npm run package:android` | Build assets and create Android debug APK |
| `npm run package:android:personal` | Private Android debug APK with `.env` defaults |
| `npm run package:android:release` | Build assets and create unsigned Android release APK |
| `npm run test:android-packaging` | Synthetic Android asset and credential boundary checks |
| `npm run package:webos:personal` | Private LG `.ipk` with `.env` defaults |
| `npm run deploy <registered-LG-device>` | Build personal LG package, install and launch |
| `npm run deploy` | Same LG deployment using `LG_WEBOS_DEVICE` from `.env` |
| `npm run deploy tizen3` / `npm run deploy tizen6` | Build and sign the personal Tizen package and install it; the name selects which configured TV receives it |
| `npm run deploy android` | Build private Android APK from `.env`, install and launch on the running emulator; append an emulator serial when several are running |
| `npm run test:webos-packaging` | Synthetic LG build flags, package audit and CLI credential isolation |
| `npm run preview:chromium47` | Docker-based legacy UI preview; append `-- stop` to clean up |
| `npm run preview:chromium47:personal` | Preview with private `.env` defaults |
| `npm run inspect:m3u` | Fetch the configured private playlist and print a credential-safe summary |
| `npm run relay:personal` | Allowlist Finnish and legacy Multi-Sub channels and run the separate local subtitle relay using private `.env` / `.env.live-relay` |
| `npm run relay:test` | Synthetic relay protocol, server, decoder and client tests |
| `npm run relay:smoke` / `npm run relay:local` | Synthetic FFmpeg packaging / complete local relay pipeline checks |

Build commands also have `:personal` variants. See [package.json](package.json) for the complete script list. `build:tizen` output is not an installable package; use `package:tizen`.

## Guides

- [Current behavior](docs/status.md): supported features and remaining limitations.
- [Shared architecture](docs/cross-platform-architecture.md): runtime ports, ownership, optional services and refactor diagram.
- [Tizen setup and deployment](tizen/README.md): certificates, signing, installation, and troubleshooting.
- [LG webOS setup and deployment](webos/README.md): Developer Mode, clean/personal builds, `.env`, one-command deployment and troubleshooting.
- [LG port status and remaining work](docs/lg-webos-port-plan.md): implementation milestones and pending device acceptance.
- [Search and Play on TV](docs/companion-search.md): optional LAN relay and browser media compatibility.
- [Remote navigation](docs/navigation.md): keyboard/remote behavior and focus rules.
- [Verification](docs/verification.md): automated checks, legacy preview, and device smoke tests.
- [Embedded live subtitles](docs/live-dvb-subtitles.md): decoder limits and provider diagnostics.
- [Local-file playback](docs/local-file-playback.md): file ownership, subtitles, computer-to-TV streaming and limitations.
- [Live subtitle relay](docs/live-subtitle-relay.md): automatic Multi-Sub routing, local setup and recovery.
- [Subtitle relay deployment](docs/live-subtitle-relay-deployment.md): generic hosted setup, update workflow and validation; actual deployment records stay local.
- [Mi Box Android build and port status](docs/mi-box-port-plan.md): prerequisites, APK commands, USB installation, and remaining device acceptance.

TMDb supplies metadata and artwork; Substream is not endorsed or certified by TMDb. Keep the required TMDb attribution visible when distributing the app. OpenSubtitles is an external service; Substream is not affiliated with or endorsed by it.
