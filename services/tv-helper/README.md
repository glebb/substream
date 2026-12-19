# Substream TV helper

A small local app that finds Samsung TVs on this network, downloads the latest signed Substream release from GitHub, verifies it and installs it on a TV in Developer Mode. It can then send the playlist address and API keys to Substream on the TV, so they don't have to be typed with the remote.

```sh
npm run tv-helper                             # opens the helper in the browser
npm run tv-helper -- --no-open --port 8795    # fixed port, print the address only
npm run tv-helper -- --package tizen/packages/Substream.wgt   # also offer a locally built package
```

The helper's page listens on `127.0.0.1` only. While a settings handoff is open it also listens on port 8797 on the local network, for the TV. Stop it with Ctrl+C.

## What it needs

- **Samsung's `sdb`.** It's found the same way as `npm run launch:tizen` (`SDB`, Tizen Studio, or the VS Code extension's copy). Bundling `sdb`, so that Tizen Studio isn't required, is planned.
- **Developer Mode on the TV, trusting this computer.** On the TV: Apps → 1 2 3 4 5, Developer mode On, Host PC IP = this computer's address, then restart the TV fully. The helper reads the TV's Developer Mode state and Host PC address when the TV reports them. It shows these steps with this computer's address filled in.
- **Internet access to GitHub** for releases. It makes unauthenticated API requests, limited to 60 per hour per network.

## How a release is checked

Nothing reaches a TV unless all of these pass, and only a package that passes is cached:

1. **Publisher.** `SHA256SUMS.sig` is a valid signature by a pinned maintainer key over the release tag and `SHA256SUMS` (see [release signing](../../certificates/README.md#release-signing)). Releases without a signature are ignored and counted in the UI.
2. **Integrity.** `Substream.wgt` matches its `SHA256SUMS` line.
3. **The TV will accept it as Substream.** The package declares `Substream0.Substream` and the tag's version. Its author certificate is the pinned community author, because a TV refuses an update signed by another author, or forces an uninstall that deletes the app's data.

Downloads come only from `https://github.com/glebb/substream/releases/download/<tag>/`, and the size is capped. The pinned values are in [`pins.ts`](pins.ts); tests check them against `certificates/`.

"Stable releases" skips GitHub prereleases. Choose "Include prereleases" while releases are still published as prereleases.

A local package (`--package`) has no release signature, so only its author, app ID and version are checked. It's meant for development.

## Installing

Installs run one at a time: connect, push, install and launch, as `npm run launch:tizen` does. The TV's installer can print `install failed[118]` and still exit 0, so the helper reads its output as well. Error 118 usually means a Substream signed by another author is already installed. **Remove and reinstall** fixes that, but it deletes Substream's saved data on that TV (playlist, settings, favourites, resume points), so the UI asks first.

## Sending settings to the TV

1. In **Settings for the TV**, enter the playlist address and any API keys, or load a `substream.json`/`substream.txt` file (the same format as the USB import). Choose **Send to TV**.
2. On the TV, in Substream's playlist setup screen, choose **Receive settings from computer**. The TV looks for the helper on its own network; if it can't, it asks for the computer address the helper shows.
3. Both screens show a six-digit code. If they match, choose **Send** in the helper.
4. The TV lists the settings it received, by name, and the code again. Choose **Save settings** on the TV.

The settings are sealed with `nacl.box` to a one-time key the TV made for this transfer, so only that TV can open them. The code is derived from both one-time keys and a nonce from each side, with the helper committing to its nonce before it sees the TV's, so nobody can steer the two codes to match; checking it on both screens is what stops another device on the network from posing as the TV or as the helper. Only one TV is sent the settings per handoff, and the TV's receipt is sealed too. The helper keeps the settings in memory only, for at most ten minutes, and drops them when the TV confirms, when you choose **Stop**, or when the helper exits. The TV saves them exactly as typed entry would, and replaces the settings already saved there. The protocol is in [`src/core/settings-handoff.ts`](../../src/core/settings-handoff.ts); the policy is the [client credential policy](../../docs/client-credential-policy.md).

The first handoff may make macOS or Windows ask whether Node.js may accept incoming network connections; allow it, or the TV can't reach the helper. Receiving settings is offered on Samsung TVs only for now.

## Boundaries

- API requests need the per-run token embedded in the page and an exact `127.0.0.1`/`localhost` Host header. That stops other websites, including DNS rebinding, from starting scans or installs. No CORS headers are sent.
- The helper never contacts the provider, OpenSubtitles or TMDb, and never sends settings anywhere but the one TV whose code you approved. It writes no settings to disk and logs none; its page API returns setting names, never values. The settings handoff listener on port 8797 answers only while a handoff is open, refuses requests from web pages (an `http(s)` `Origin`), and hands out nothing but sealed boxes for the one approved key. It calls itself "Substream TV helper" on the network rather than publishing the computer's name. `/api/settings/parse` (token-protected, loopback only) returns the values of a file you picked in the page, to fill the form.
- Errors are reported as fixed codes and messages, never as raw error text. From a TV's description it keeps only the name, model, OS and Developer Mode state.

## Verified

On 2026-12-19, on a Tizen 3 (UE75MU8005) and a Tizen 6 (QE65Q70AATXXH) TV:

- SSDP and the network sweep both found both TVs. Both reported `developerMode` and a `developerIP` matching this computer, so the helper showed them as ready.
- On the Tizen 6 TV, the helper installed the locally built clean package (`--package`) **over the installed Substream without "Remove and reinstall"**. The TV accepted it as an update and launched it. Whether the app's saved data survived was not checked.

A helper started by the Claude desktop app's preview launcher found no TVs, while the same build started from a terminal found both. This is most likely macOS Local Network permission for that launcher; run the helper from a terminal.

## Not yet verified

- An end-to-end run against a published, signed GitHub release (none exists yet).
- Saved data surviving an in-place update, and an in-place update on Tizen 3.
- The settings handoff on a real TV: the TV's own address lookup, the network scan from the TV, and the remote-control flow.
