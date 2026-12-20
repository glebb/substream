# Mandatory client credential policy

This is a hard product and architecture requirement. Future features, fixes,
refactors and deployments must preserve it. It must not be removed, weakened
or bypassed unless the user explicitly authorizes a change to this specific
policy. A general request to fix CORS, improve playback or add an integration
does not authorize an exception.

## Required behavior

User-entered playlist/provider credentials, OpenSubtitles API keys and account
credentials, and TMDb API keys/read-access tokens belong to the client device.
Persist them only in client-owned storage, or retain them in client memory when
persistence is unavailable. Do not synchronize them with the Google account
or any server-side user profile.

The client may transmit a credential directly to its intended provider/API
when required to authenticate or perform the requested operation. Thus
"locally stored" does not mean that a key never leaves the device: its intended
API must receive it. It means that Substream does not collect or retain it on
the user's behalf.

Substream hosting/access services, the existing bot service, companion services and subtitle
relays must not receive or store these client credentials. This prohibition
includes requests, headers, query strings, uploaded configuration, database
records, logs, analytics, error/crash reports, backups and credential-bearing
playlist or media URLs. Do not introduce a server proxy, account sync, credential
verification endpoint or background upload that crosses this boundary.

Provider catalogue/media and TMDb/OpenSubtitles requests originate from the
client and go directly to their respective services. CORS or mixed-content
problems must not be resolved by forwarding client credentials through a
Substream service. Public release bundles must contain no personal defaults.

## Separate service authentication

Google login and the access service necessarily process Google identity,
sessions, source IPs and temporary grants. Companion pairing and subtitle-relay
sessions use their own service-specific authentication. These are distinct
from provider/API credentials; do not reuse provider/API keys as service tokens.

Companion playback messages carry the allowed provider identifiers and display
metadata, not credential-bearing stream URLs or the client's settings. A
subtitle relay may use its own independently provisioned private server
configuration; it must not obtain provider credentials from client settings.

Existing isolated local development previews may explicitly use a local
provider proxy, and private personal builds may embed operator-provided
defaults. Neither is the hosted public app. Keep those modes isolated and
disabled in public artifacts; they do not authorize adding credential
collection to shipped client workflows.

## LG packaged builds and deployment tooling

The LG app follows the same mandatory client boundary. Its settings and
catalogue belong to the TV, and provider, TMDb and OpenSubtitles requests go
directly from that TV to the intended service. LG companion pairing and receiver
commands use separate service authentication and credential-safe provider
identifiers; the TV resolves those identifiers against its own saved playlist.
LG live subtitle relay remains disabled. Network or codec failures do not
authorize forwarding credentials through a server.

The clean LG package (`npm run package:webos`, also published in each release
as `Substream.ipk`) ignores `.env` defaults, and its packaging fails if any
value of the private `.env` / `.env.live-relay` settings appears in the
package, reporting only the setting's name. Explicit personal LG commands
may embed operator-provided playlist/OpenSubtitles/TMDb defaults under the
existing private-personal-build allowance above. Those `.ipk` files contain
recoverable credentials: keep their output directories ignored and do not
publish them. This allowance does not extend to collecting user-entered
credentials or changing shipped request routing.

`LG_WEBOS_DEVICE` and `LG_WEBOS_LOCAL_IP` belong in ignored `.env`.
`LG_WEBOS_LOCAL_IP` is the Mac's LAN address used as the companion host in a
personal LG package; it is not the registered TV target. Actual connection
diagnostics and operations records stay in ignored `.local/deployment/`.
Registered SSH keys remain in the CLI's external key store. The personal Vite
build receives the app defaults it needs;
`ares-package`, `ares-install`, `ares-launch` and best-effort app closure receive
only an allowlist of runtime/path/key-store environment variables. Their raw
output is suppressed. Deployment settings are not compiled into the app, and
package auditing rejects `.env` and `.local` records. See [LG setup](../webos/README.md).

## Samsung Tizen packaged builds and signing

The clean Tizen package (`npm run package:tizen`, also published as a ready-signed release) uses public build mode and ignores `.env` defaults. Its packaging rejects `.env`, `.local`, certificate and old build files, and fails if any value of the private `.env` / `.env.live-relay` settings appears in the package, reporting only the setting's name. Explicit personal Tizen packages may embed operator-provided defaults under the private-personal-build allowance above; they go to the ignored `tizen/personal-packages/`, contain recoverable credentials and must not be published. Tizen Studio's `tizen` and `sdb` receive only an allowlist of runtime environment variables.

Packages are signed with a deliberately public community author key (see [certificates](../certificates/README.md)). A package signature therefore identifies the app, not a trusted publisher: anyone holding the public key can sign a package that a TV accepts as a Substream update, and that update could read the credentials saved on that TV. Installation requires the TV's Developer Mode and comes from its configured Host PC address, an IP check rather than authentication. Do not describe the signature as protection for saved credentials; tell users to install only packages built from this repository or downloaded from its releases. `SHA256SUMS` checks download integrity, not who published it. Releases also carry `SHA256SUMS.sig`, the maintainer's Ed25519 signature over the release tag and `SHA256SUMS`, checked against the pinned key in `certificates/substream-release-signing.pub`. Installers must verify it and refuse unsigned releases. It identifies the publisher of a download; it does not stop another package signed with the public author key from being installed on a Developer Mode TV.

## Android packaged builds and deployment tooling

Android settings and catalogue remain device-owned. Runtime provider/API requests use a native HTTP(S) bridge that connects from the device directly to the requested host; Media3 requests provider media from the device. Android companion authentication remains separate from provider/API credentials, and live subtitle relay is disabled. This routing must be checked with synthetic credentials whenever it changes.

Explicit personal Android packaging and emulator deployment use the same private-build allowance. The `.env` defaults are compiled into a private, ignored APK for local testing, and are recoverable from that APK. Vite receives the personal build inputs; Gradle and ADB receive only an allowlist of tool environment variables, with raw output suppressed. Clean Android assets and APKs use public build mode and are kept separate from the private build workspace. Do not publish or distribute the personal APK. Local Android WebView storage is not a secret vault.

## Current implementation and limits

The browser settings adapters store playlist, OpenSubtitles and TMDb settings
in localStorage through device-owned preferences. API clients issue direct
requests to the provider, OpenSubtitles or TMDb. The hosted access service
handles login/grants and does not accept the player's credential settings.
The static host publishes no provider/API proxy.

Its fixed `/public/nordic-epg` route fetches only the public Swedish XMLTV
feed. It accepts no configurable destination, rejects query strings and
non-read methods, strips caller headers and bodies, and suppresses upstream
cookies. Client guide requests omit credentials and referrers. This public
data bridge does not authorize any provider/API credential forwarding.

On Samsung TVs the playlist setup screen can import these settings from a
`substream.txt` or `substream.json` file on a USB drive. The TV reads the file
read-only and saves the values through the same device-owned preferences as
typed entry; the import performs no network request, and its status messages
name settings, never values. The file is plain text the user created and
remains readable to anyone holding the drive.

Samsung and LG TVs can also receive these settings from the Substream TV helper
(`services/tv-helper`), a program the user runs on their own computer. This is
a transfer between the user's own devices on their local network, like the USB
drive, and not a Substream service: no hosted, companion or relay service takes
part, and the helper keeps no copy on disk and writes no logs of the values.
The values the user types or loads in the helper stay in its memory only while
a handoff is open (at most ten minutes), and are dropped when the TV confirms
receipt, when the user stops the handoff or when the helper exits. The page's
form is cleared after a successful send. The helper's own page and API listen
on the computer's loopback address and require a per-run token; its handoff
listener on the local network answers only while a handoff is open, refuses
requests that carry a web page's `http(s)` origin, and never returns values
in the clear.

The TV offers a one-time X25519 public key. The helper commits to a random
nonce, the TV sends its own nonce, and only then does the helper reveal its
nonce. Both screens show a six-digit code derived from both public keys and
both nonces. The helper seals the settings to the TV's key with `nacl.box`
(X25519, XSalsa20-Poly1305) only after the user approves that TV's code in the
helper, and only one TV per handoff. The TV saves nothing until the user
confirms on the TV, beside the same code and the names of the received
settings, that the helper showed that code. Because of the commitment, a
device on the network posing as the TV or as the helper cannot choose keys or
nonces that make the two codes agree; each attempt matches by chance with
probability one in a million and shows on the helper's screen. This depends
on the user actually comparing the codes: approving without comparing gives
no protection against such a device. The TV saves the received values through
the same parser and device-owned preferences as typed entry and USB import,
and reports back, sealed to the helper's key, only which settings it saved, by
name. The helper sends values only to the TV it approved; it never contacts
the provider, OpenSubtitles or TMDb. The helper does not publish the
computer's name. A device on the network can still see that a handoff is open
and take up offer slots; limits per address keep it from blocking the real TV
for long, and the user can stop and start again.

Browser local storage is not an encrypted secret vault. It is accessible to
code executing with the player's origin, persists across sessions, and is not
automatically separated by Google account. Signing out of the access portal
does not erase the player's local settings.

The HTTP player cannot provide an absolute guarantee against credential theft:
an attacker able to alter delivered JavaScript can change its behavior and read
client storage. This policy describes the application's required behavior;
it does not remove HTTP transport-integrity risks. Do not claim otherwise.

## Required review and verification

- Review changes to settings, storage, transport, API clients, optional services,
  logging, diagnostics and deployment for this boundary.
- For credential-routing changes, use synthetic credentials and inspect request
  destinations, URLs, headers and bodies. Assert that only the intended
  provider/API receives its credential and that Substream/helper endpoints do
  not receive it. Include error, retry and optional-service paths as applicable.
- Keep credential-bearing values out of test output and diagnostics; never use
  the user's real playlist or keys in fixtures.
- Confirm public artifacts disable development proxies and personal defaults.
  Server availability or a passing login test alone does not verify credential
  handling.

This policy must remain linked from the repository's contributor instructions,
architecture documentation and user-facing README.
