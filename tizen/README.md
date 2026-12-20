# Tizen setup and deployment

Substream runs on Samsung TVs with Tizen 3.0 (2017) and later. There are two ways to get it on a TV:

- **Install the ready-signed package.** Download `Substream.wgt` from the [latest release](https://github.com/glebb/substream/releases) and install it. You need Tizen Studio's tools for the installation, but no certificate and no build.
- **Build it yourself.** `npm run package:tizen` builds and signs the same clean package; `npm run deploy tizen3` / `npm run deploy tizen6` build a personal package with your `.env` defaults and install it on a configured TV.

Both use Tizen Studio's `tizen` CLI and its `sdb` tool. A registered LG device name given to `npm run deploy` instead selects the separate webOS `.ipk` workflow; see [LG setup and deployment](../webos/README.md). The application ID is `Substream0.Substream`.

## One package

A single package, `Substream.wgt`, serves every supported TV from Tizen 3 (Chromium 47) upwards:

- **JavaScript:** only the SystemJS-compatible legacy entry, compiled for Chromium 47. It is the only entry Tizen 3 can run, and it avoids the modern-module splash-screen failure observed on Tizen 6.
- **CSS:** emitted for Chromium 47, so newer syntax such as hex colours with alpha is never produced by the minifier. The stylesheet's own fallbacks are verified by the [Chromium 47 CSS check](../docs/verification.md#chromium-47-css-check).

The package replaced separate `tizen3.wgt` and `tizen6.wgt` variants. Its JavaScript and CSS are byte-identical to the former Tizen 3 legacy entry; compared with the former Tizen 6 variant only minifier colour syntax differs. It has not yet been installed on a TV: confirm launch and playback on both a Tizen 3 and a Tizen 6 set.

## One-time setup

The computer and the TV must be on the same network. Allow about 15 minutes the first time.

### 1. Install Tizen Studio with CLI

Install [Tizen Studio with CLI](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html) (Windows, macOS or Linux) into its default folder. The CLI-only installer is enough; it is at [download.tizen.org](https://download.tizen.org/sdk/Installer/), for example `tizen-studio_6.1/web-cli_Tizen_Studio_6.1_macos-64.bin`:

```sh
chmod +x web-cli_Tizen_Studio_6.1_macos-64.bin
./web-cli_Tizen_Studio_6.1_macos-64.bin --accept-license ~/tizen-studio
```

The macOS build is x86-64 and runs through Rosetta 2 on Apple silicon. On Windows, also install the Visual C++ Redistributable for Visual Studio 2013 (x86 and x64). No Samsung extension or Samsung certificate is needed.

The tools used below are in:

| OS | `sdb` | `tizen` |
|---|---|---|
| macOS, Linux | `~/tizen-studio/tools/sdb` | `~/tizen-studio/tools/ide/bin/tizen` |
| Windows | `C:\tizen-studio\tools\sdb.exe` | `C:\tizen-studio\tools\ide\bin\tizen.bat` |

The npm commands find Tizen Studio there. Set `TIZEN_STUDIO` to its folder if it is installed elsewhere, or `SDB` to use another `sdb`.

### 2. Turn on Developer Mode on the TV

1. Find the computer's LAN address, for example `192.168.1.20`.
2. On the TV, open **Apps** and enter **1 2 3 4 5** with the remote.
3. Switch **Developer mode** to **On**, enter the computer's address as Host PC IP and select **OK**.
4. Restart the TV fully: hold the remote's power button until the TV turns off and on again. Switching it to standby is not enough.
5. Note the TV's address: **Settings → General → Network → Network Status → IP Settings**.

Update the Host PC IP after the computer's address changes. Samsung's guide: [Connecting the TV and SDK](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-device.html).

### 3. Check the connection

```sh
~/tizen-studio/tools/sdb connect TV_IP
~/tizen-studio/tools/sdb devices
```

`connect` should print `connected to TV_IP:26101`, and `devices` should list the TV with its model as the target name (for example `UE65MU6100`). Only `List of devices attached` means the TV is not reachable; see [troubleshooting](#general-troubleshooting).

## Install the ready-signed package

From the folder that contains the downloaded `Substream.wgt`, first check it against the release's `SHA256SUMS` to confirm the download is intact:

```sh
shasum -a 256 -c SHA256SUMS
```

Then install it to the target name from `sdb devices`.

macOS and Linux:

```sh
~/tizen-studio/tools/ide/bin/tizen install -n Substream.wgt -t TV_NAME
```

Windows:

```bat
C:\tizen-studio\tools\ide\bin\tizen.bat install -n Substream.wgt -t TV_NAME
```

Check the output for `install failed`: the CLI can report that and still exit successfully. Substream then appears under **Apps**, from where it can be moved to the home bar. On first start, enter the playlist address or [import settings from a USB drive](#import-settings-from-a-usb-drive).

The release package is a clean build: it contains no playlist, API keys, companion address or relay settings.

## Signing

Every package is signed with:

- **Author:** the deliberately public Substream community author in [`certificates/`](../certificates/README.md), password `substream-community`. A TV installs an update over Substream only when it has the same author, so released, self-built and personal packages all update each other and keep the app's saved data.
- **Distributor:** the public distributor certificate shipped with Tizen Studio. It needs no Samsung account and no DUID; Developer Mode TVs accept it, as they do for the Jellyfin Tizen builds and AirTizen.

Because the author key is public, anyone can sign a package that installs over Substream and reads what it saved on the TV. Install only packages you built or downloaded from this repository, and read the [certificate notes](../certificates/README.md). The author is valid until 2041 and was issued under the SDK's renewed Tizen Developers CA; Tizen 3 and Tizen 6 TVs accepted it on 2026-12-19.

To sign with another identity instead, for example a Samsung distributor for firmware that rejects the public one, set both values of a pair:

| Variables | Replaces |
|---|---|
| `TIZEN_AUTHOR_P12`, `TIZEN_AUTHOR_PASSWORD` | the community author; packages then no longer update installs from the community author |
| `TIZEN_DISTRIBUTOR_P12`, `TIZEN_DISTRIBUTOR_PASSWORD` | the SDK public distributor |

Keep your own certificate files, passwords and DUIDs outside the repository. The Tizen CLI takes certificate passwords as command-line arguments, so other processes on the computer can see a configured password while a package is being signed; the public community and SDK passwords are not secret.

Earlier builds were signed in VS Code with a personal Samsung certificate. A TV that has one of those installed refuses the first community-signed package: install it once with `--reinstall` (see below), which deletes the app's saved data.

## Build and install from source

```sh
npm run check
npm run package:tizen
npm run launch:tizen -- TV_IP
```

`package:tizen` builds the clean web assets, stamps the `package.json` version into a staged copy of `config.xml`, signs the package with a temporary Tizen CLI signing profile (your own CLI profiles are left untouched) and writes `tizen/packages/Substream.wgt` with `SHA256SUMS`. It then checks that both signatures and the app files are present and that no `.env` file, certificate or old build output was packed. For the clean build, it also checks that no value from `.env` or `.env.live-relay` appears in the package; a match stops the build and names the setting, never its value.

`package:tizen:personal` builds the personal variant with embedded `.env` defaults into the ignored `tizen/personal-packages/`; [personal configuration](../README.md#personal-development) requires the playlist, OpenSubtitles key and a TMDb credential. Keep that package private: its defaults can be read from the file.

`launch:tizen` connects by IP, pushes the package, installs it over the existing app and attempts to launch it. Add `--personal` to install the personal package. An update signed by the same author keeps the app's saved data. The launcher reads the installer's output as well as its exit status, because the TV can print `install failed[118]` and still exit with 0; it then stops with an error.

It never uninstalls the app on its own. If the installed copy was signed by a different author, the update is refused: remove the installed app first with

```sh
npm run launch:tizen -- TV_IP --reinstall
```

`--reinstall` deletes the app's saved playlist, settings, favourites and resume points on the TV. If remote launch is rejected after installation succeeds, open Substream manually from the TV Apps screen; this occurred on the previously tested UE75MU8005.

### Personal deployment

Copy `.tizen-devices.local.example` to the ignored `.tizen-devices.local` and set `TIZEN3_TV_IP` / `TIZEN6_TV_IP`.

```sh
npm run deploy tizen6
# Or override the configured address:
npm run deploy tizen3 -- TV_IP
```

Deploy builds and signs the personal package, then installs and launches it on that TV. Add `--reinstall` (for example `npm run deploy tizen6 -- --reinstall`) only when the installed copy must be removed first; see above.

### Publishing a release

```sh
npm run release
```

It refuses uncommitted changes or an unpushed commit, builds and checks the clean package as above, the clean LG `Substream.ipk` (see [LG setup](../webos/README.md)) and the standalone TV helper, then creates the GitHub prerelease `v<package.json version>` at the current commit with all of them, `SHA256SUMS` and its signature `SHA256SUMS.sig`. It needs Tizen Studio's CLI, LG's `ares-package` and the release signing key. Raise `version` in `package.json` for each release; an existing release is never replaced. It needs the GitHub CLI (`gh`) signed in with permission to create releases.

## Import settings from a USB drive

Typing a playlist address and API keys with a TV remote is slow. On Samsung TVs the playlist setup screen (first start, or Settings → Change playlist URL) has **Import settings from USB**.

1. On a computer, create a plain-text file named `substream.txt` in the top folder of a USB drive:

   ```text
   # Lines starting with # are ignored. Leave a line out, or empty, to keep that setting unchanged.
   PLAYLIST_URL=http://provider.example/get.php?username=USER&password=PASS&type=m3u_plus
   OPENSUBTITLES_API_KEY=your-opensubtitles-key
   TMDB_API_READ_ACCESS_TOKEN=your-tmdb-token
   TMDB_API_KEY=your-tmdb-key
   ```

   The names used by the personal build (`IPTV_M3U_URL` and so on) are accepted too, as is a `substream.json` object with `playlistUrl`, `openSubtitlesApiKey`, `tmdbReadAccessToken` and `tmdbApiKey`.
2. Connect the drive to the TV, open the playlist setup screen and choose Import settings from USB.
3. The TV lists which settings were imported. Values that are not valid (for example an address that does not start with `http://` or `https://`) are named and skipped.

The app looks only in the top folder of mounted USB drives, opens the file read-only and saves the values in the TV's own app storage, exactly as if they had been typed. Nothing is sent anywhere by the import; see the [client credential policy](../docs/client-credential-policy.md). The file itself is plain text: anyone holding the drive can read it, so delete it afterwards.

The package declares the public `filesystem.read` and `externalstorage` privileges for this. Reading a real drive on a physical TV has not been verified yet.

## Troubleshooting and validation

### Finnish live subtitle relay

Personal Tizen preparation/build/packaging embeds settings from the gitignored `.env.live-relay`. Finnish channels select the relay automatically for dynamic DVB discovery on the same upstream as video, regardless of `Multi-Sub` naming; no manual TV address, credential or channel mapping is needed. Hosted playback does not need the Mac relay; keep actual process/deployment state in ignored local notes. For explicit local development, `npm run relay:personal` creates local defaults, allowlists Finnish channels plus legacy marked channels and starts the Mac subtitle service; avoid invoking it just to rebuild a hosted package. `dev:personal` starts the separate VOD/local-file companion.

Saved relay settings on the TV override bundled defaults, including an explicit opt-out. Standard/public packages do not enable or embed the personal relay credential. Personal packages remain private. See [local setup and configuration](../docs/live-subtitle-relay.md#automatic-personal-setup) and the [generic hosted operations](../deploy/live-subtitle-relay/OPERATIONS.md).

`Subtitle relay · Timing test` identifies relay playback. `progress=local`, `ack=confirmed`, and a changing `playheadMs` confirm the native playback clock and startup acknowledgement; `clock=unverified` remains until quantitative timing checks. `bufferEvents` counts native buffering starts. Runtime failures try two new relay sessions with `Subtitle relay · Reconnecting…` before `Relay unavailable · Direct playback`; initial setup failures go directly to fallback after teardown. Reconnection pauses are expected. The fallback does not open the extra provider TS audio-language probe.

The user reported a fresh personal TV installation after the architecture refactor on 2026-10-04. A separate hosted relay diagnostic passed; post-refactor physical-TV playback acceptance remains pending. Client changes require a newly built, signed and installed TV package. A server-only change may require restarting the relay, depending on the change. For hosted deployments, consult the [deployment guide](../docs/live-subtitle-relay-deployment.md). Sustained stability and measured subtitle timing remain unverified (`clock=unverified`).

### General troubleshooting

- **Cannot connect, or `sdb devices` shows only `List of devices attached`:** check that the TV and computer are on the same network, Developer Mode is on with the computer's current address, the TV was fully restarted, port 26101 is reachable and the router has no client/LAN isolation. Then run `sdb connect TV_IP` again.
- **Developer Mode turned itself off:** some firmware switches it off after a while. Turn it on again with the Host PC IP; installed apps stay.
- **Install rejected with a certificate error:** Substream is usually already installed from another author, such as an earlier build signed with a personal Samsung certificate. Use `--reinstall` (deletes saved data), or uninstall it by hand from the TV's **Apps** settings, not just from the home bar, and install again. If a TV with no Substream installed rejects the package, its firmware may require a Samsung distributor; see [Signing](#signing).
- **`install failed[118]`:** the code is generic. It covers certificate-chain rejection, an author mismatch with the installed app and manifest problems. Keep the full installer output, the package version and whether Substream was already installed, then check the certificate first.
- **Missing package:** run `npm run package:tizen` (or `package:tizen:personal` for `--personal`). Packages are always rebuilt from the current source, so they cannot be stale.
- **Installed but not launched:** open the app manually; distinguish installation failure from the final remote-execute failure.
- **Old icon after an update:** the TV caches app icons. Uninstall Substream, unplug the TV for 30 seconds, then install again (uninstalling deletes saved data).
- **Splash only:** check the package version and that the installed copy is the new one; the launcher prints the installer's output.
- **Tizen CLI problems:** packaging uses a temporary signing profile and restores the CLI's `profiles.path` setting afterwards. If a build was interrupted (for example with Ctrl+C), check it with `~/tizen-studio/tools/ide/bin/tizen cli-config -l` and remove the leftover `substream-tizen-*` folder from the system temporary folder: for a personal build it contains your embedded defaults.
- **Migration blocked:** close other app/tab connections and use Try again. Do not reset the catalogue merely because an upgrade is blocked.

Use the [verification guide](../docs/verification.md) for the Chromium 47 preview and physical-TV checks. A browser preview does not verify Samsung APIs, AVPlay, certificates, or device playback.
