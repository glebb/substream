# Substream TV helper

A small local app that finds Samsung and LG TVs on this network, downloads the latest signed Substream release from GitHub, verifies it and installs it on a TV in Developer Mode. It can then send the playlist address and API keys to Substream on the TV, so they don't have to be typed with the remote.

## Getting it

Download `substream-tv-helper` for your computer from the [latest release](https://github.com/glebb/substream/releases) and start it; it opens in the browser. It needs neither Node.js, Tizen Studio nor LG's CLI.

| Computer | Download | Start |
| --- | --- | --- |
| Mac with Apple Silicon | `substream-tv-helper-macos-arm64.zip` | Unzip, then double-click `substream-tv-helper` |
| Mac with Intel | `substream-tv-helper-macos-x64.zip` | Unzip, then double-click `substream-tv-helper` |
| Windows | `substream-tv-helper-windows-x64.exe` | Double-click it |
| Linux (x64) | `substream-tv-helper-linux-x64.tar.gz` | `tar -xzf` it, then run `./substream-tv-helper` |

The executables are not signed with an Apple or Microsoft certificate, so the system asks before the first run:

- **macOS** says the app could not be verified. Open System Settings → Privacy & Security, scroll to the message about `substream-tv-helper` and choose **Open Anyway**. On Apple Silicon the first install also needs Rosetta, because Samsung builds `sdb` for Intel only: run `softwareupdate --install-rosetta` in Terminal if the helper says `sdb` could not be started.
- **Windows** shows "Windows protected your PC": choose **More info**, then **Run anyway**.

To check a download first, compare its SHA-256 with the release's `SHA256SUMS`; `SHA256SUMS.sig` is the maintainer's signature over that file (see [release signing](../../certificates/README.md#release-signing)).

From a clone of this repository the helper runs without a build:

```sh
npm run tv-helper                             # opens the helper in the browser
npm run tv-helper -- --no-open --port 8795    # fixed port, print the address only
npm run tv-helper -- --package tizen/packages/Substream.wgt   # also offer a locally built package
npm run tv-helper -- --package webos/packages/Substream.ipk   # the same for LG; --package can be given once per kind
```

The helper's page listens on `127.0.0.1` only. While a settings handoff is open it also listens on port 8797 on the local network, for the TV. Stop it with Ctrl+C.

## What it needs

For Samsung TVs:

- **Samsung's `sdb`.** An `sdb` already on the computer is used first, found the same way as `npm run launch:tizen` (`SDB`, Tizen Studio, or the VS Code extension's copy). Without one, the first install downloads Samsung's own `sdb` package (version 4.2.36, about 2 MB) from `download.tizen.org`, checks it against a SHA-256 pinned in [`sdb.ts`](sdb.ts), and keeps only the `sdb` executable in the helper's cache folder. The helper fetches it from Samsung instead of carrying it, because the package includes no licence text that would allow passing it on. Samsung publishes `sdb` for macOS, Windows and x64 Linux only.
- **Developer Mode on the TV, trusting this computer.** On the TV: Apps → 1 2 3 4 5, Developer mode On, Host PC IP = this computer's address, then restart the TV fully. The helper reads the TV's Developer Mode state and Host PC address when the TV reports them. It shows these steps with this computer's address filled in.

For LG TVs (see [LG TVs](#lg-tvs)):

- **LG's Developer Mode app on the TV**, with Dev Mode Status and, for the first install, Key Server on. Nothing needs installing on the computer.

For both:

- **Internet access to GitHub** for releases. It makes unauthenticated API requests, limited to 60 per hour per network.

## How a release is checked

Nothing reaches a TV unless all of these pass, and only a package that passes is cached:

1. **Publisher.** `SHA256SUMS.sig` is a valid signature by a pinned maintainer key over the release tag and `SHA256SUMS` (see [release signing](../../certificates/README.md#release-signing)). Releases without a signature are ignored and counted in the UI.
2. **Integrity.** The TV's package, `Substream.wgt` for Samsung or `Substream.ipk` for LG, matches its `SHA256SUMS` line.
3. **The TV will accept it as Substream.** A Samsung package declares `Substream0.Substream` and the tag's version, and its author certificate is the pinned community author, because a TV refuses an update signed by another author, or forces an uninstall that deletes the app's data. An LG package installs `org.substream.app` at the tag's version (from its `appinfo.json`); LG packages carry no signature of their own.

Downloads come only from `https://github.com/glebb/substream/releases/download/<tag>/`, and the size is capped. The pinned values are in [`pins.ts`](pins.ts); tests check them against `certificates/`.

Each kind of TV gets the newest release that carries its package, so an LG TV is offered nothing from releases made before LG packages were published. "Stable releases" skips GitHub prereleases. Choose "Include prereleases" while releases are still published as prereleases.

A local package (`--package`) has no release signature, so only its app ID and version (and a Samsung package's author) are checked. It's meant for development.

## Installing

On Samsung TVs, installs run one at a time: connect, push, install and launch, as `npm run launch:tizen` does. The TV's installer can print `install failed[118]` and still exit 0, so the helper reads its output as well. Error 118 usually means a Substream signed by another author is already installed. **Remove and reinstall** fixes that, but it deletes Substream's saved data on that TV (playlist, settings, favourites, resume points), so the UI asks first.

## LG TVs

The helper finds LG webOS TVs by LG's second-screen SSDP service (or, with "Also try every address", by its port 3000) and reads the name and model from the TV's UPnP description. Whether Developer Mode is on is read from whether the Developer Mode app's SSH port (9922) and key server (9991) answer; a typed address with no description is taken for an LG TV when ports 3000 and 9922 both answer.

To prepare the TV:

1. Install **Developer Mode** from LG's app store on the TV and open it.
2. Sign in with an LG developer account (free, at [webostv.developer.lge.com](https://webostv.developer.lge.com)).
3. Turn **Dev Mode Status** on; the TV restarts. Open the app again and turn **Key Server** on. It shows a passphrase.
4. In the helper, choose **Check again**, type the passphrase and choose **Install latest release**.

The install does what LG's `ares-novacom --getkey` and `ares-install` do, without LG's CLI:

1. It downloads Developer Mode's private key from `http://<tv>:9991/webos_rsa` and opens it with the passphrase. The passphrase is used for that one install and never stored, logged or shown again. The opened key is kept in the helper's cache folder (`webos-keys/<address>.pem`, readable by this user only), as LG's CLI keeps it in `~/.ssh`, so later installs don't ask. A kept key the TV no longer accepts (Developer Mode was turned off and on) is deleted, and the helper asks for the passphrase again.
2. It connects over SSH as `prisoner` on port 9922, copies the package to `/media/developer/temp/`, compares its MD5 with the TV's copy, closes a running Substream, installs it with `luna://com.webos.appInstallService/dev/install`, removes the copy and starts Substream. It uses the [`ssh2`](https://github.com/mscdex/ssh2) library, as LG's CLI does, with the same key exchange methods.

Like LG's CLI, the helper does not check the TV's SSH host key: anyone who can answer on the TV's address during an install receives the package (which is public) and nothing else. The TV's installer output is reduced to its short status code.

There is no **Remove and reinstall** for LG: an LG package carries no author signature that could stop an update. LG's Developer Mode session lasts a limited time (the app shows the time left); when it runs out, LG turns Developer Mode off and removes the apps installed this way. Extend the session in the Developer Mode app now and then.

## Sending settings to the TV

1. In **Settings for the TV**, enter the playlist address and any API keys, or load a `substream.json`/`substream.txt` file (the same format as the USB import). Choose **Send to TV**.
2. On the TV, in Substream's playlist setup screen, choose **Receive settings from computer**. The TV looks for the helper on its own network; if it can't, it asks for the computer address the helper shows.
3. Both screens show a six-digit code. If they match, choose **Send** in the helper.
4. The TV lists the settings it received, by name, and the code again. Choose **Save settings** on the TV.

The settings are sealed with `nacl.box` to a one-time key the TV made for this transfer, so only that TV can open them. The code is derived from both one-time keys and a nonce from each side, with the helper committing to its nonce before it sees the TV's, so nobody can steer the two codes to match; checking it on both screens is what stops another device on the network from posing as the TV or as the helper. Only one TV is sent the settings per handoff, and the TV's receipt is sealed too. The helper keeps the settings in memory only, for at most ten minutes, and drops them when the TV confirms, when you choose **Stop**, or when the helper exits. The TV saves them exactly as typed entry would, and replaces the settings already saved there. The protocol is in [`src/core/settings-handoff.ts`](../../src/core/settings-handoff.ts); the policy is the [client credential policy](../../docs/client-credential-policy.md).

The first handoff may make macOS or Windows ask whether Node.js may accept incoming network connections; allow it, or the TV can't reach the helper. Samsung and LG TVs both offer **Receive settings from computer**; an LG TV finds its own address through webOS's connection manager, and asks for the computer's address if it can't.

## Boundaries

- API requests need the per-run token embedded in the page and an exact `127.0.0.1`/`localhost` Host header. That stops other websites, including DNS rebinding, from starting scans or installs. No CORS headers are sent.
- The helper never contacts the provider, OpenSubtitles or TMDb, and never sends settings anywhere but the one TV whose code you approved. It writes no settings to disk and logs none; its page API returns setting names, never values. The settings handoff listener on port 8797 answers only while a handoff is open, refuses requests from web pages (an `http(s)` `Origin`), and hands out nothing but sealed boxes for the one approved key. It calls itself "Substream TV helper" on the network rather than publishing the computer's name. `/api/settings/parse` (token-protected, loopback only) returns the values of a file you picked in the page, to fill the form.
- Errors are reported as fixed codes and messages, never as raw error text. From a TV's description it keeps only the name, model, OS and Developer Mode state.
- An LG Developer Mode passphrase reaches the helper only with an install request, is used to open that TV's key and is then dropped; the page API never returns it. The opened Developer Mode key is the only thing the helper writes about a TV, in its cache folder. Neither is a provider or API credential, and neither leaves this computer except to the TV.

## Verified

On 2026-12-19, on a Tizen 3 (UE75MU8005) and a Tizen 6 (QE65Q70AATXXH) TV:

- SSDP and the network sweep both found both TVs. Both reported `developerMode` and a `developerIP` matching this computer, so the helper showed them as ready.
- On the Tizen 6 TV, the helper installed the locally built clean package (`--package`) **over the installed Substream without "Remove and reinstall"**. The TV accepted it as an update and launched it. Whether the app's saved data survived was not checked.

A helper started by the Claude desktop app's preview launcher found no TVs, while the same build started from a terminal found both. This is most likely macOS Local Network permission for that launcher; run the helper from a terminal.

## Building the standalone helper

`npm run package:tv-helper` writes the four downloads to `services/tv-helper/packages/` (ignored by Git); `npm run release` builds them too, lists them in `SHA256SUMS` before signing it, and uploads them. A release is built on macOS, the only system that can sign the macOS executables. The build bundles the helper with esbuild and joins it to the official Node.js binary of each platform as a [single executable application](https://nodejs.org/api/single-executable-applications.html). Those binaries are downloaded from `nodejs.org`, checked against that release's `SHASUMS256.txt`, and must be the same version as the Node.js running the build. The official macOS binary also does the building, since Homebrew's Node.js has that feature switched off. macOS executables get an ad hoc signature only.

Windows and Linux can build their own executable with the same command, which is how it is tried out there. `substream-tv-helper --self-test` checks the parts that differ between computers: that the page is served, that `sdb` is present (downloading it otherwise) and starts, and that an LG Developer Mode key can be opened and read by the bundled SSH client. It contacts no TV. ssh2's optional native add-ons are left out of the executables; it uses its JavaScript code instead. The `TV helper` GitHub Actions workflow builds the executable on Windows, Linux and macOS and runs that self-test on each.

## Not yet verified

- **LG beyond the first real install.** On 2026-12-20 the published v0.1.2 macOS helper found an LG 55UT91006LA (webOS 25) by SSDP, took its Developer Mode key with the passphrase the TV showed, installed and launched the signed `Substream.ipk` (the TV then held version 0.1.2), and sent it settings through the handoff, which the user reported working. That TV answers for its second-screen service and for DIAL, with two different descriptions; the helper prefers the second-screen one. Still unchecked: a second install reusing the stored key, an install while the Developer Mode session has expired, the unicast and sweep fallbacks on a network that drops multicast, other LG models and webOS versions, and whether saved settings survive an in-place update from one release to the next.

- The standalone executables on Windows, Linux and an Intel Mac, and the `sdb` download on a computer without Tizen Studio.

- An end-to-end run against a published, signed GitHub release on a Samsung TV (done for LG on 2026-12-20).
- Saved data surviving an in-place update, and an in-place update on Tizen 3.
- The settings handoff on a real TV: the TV's own address lookup, the network scan from the TV, and the remote-control flow.
