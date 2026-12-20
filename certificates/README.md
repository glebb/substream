# Public Substream community author

`substream-community-author.p12` is the author certificate for Substream's Tizen packages. It is **deliberately public**: its password is `substream-community`, and neither the key nor the password is a secret. The same pattern is used by other sideloaded Tizen apps such as the Jellyfin Tizen builds and AirTizen. It lets anyone, including a build machine with no secrets, produce a ready-signed `Substream.wgt` that installs on any Samsung TV in Developer Mode, without a Samsung account or the TV's DUID.

`npm run package:tizen` signs with this author and with the public distributor certificate shipped in Tizen Studio (`tools/certificate-generator/certificates/distributor/tizen-distributor-signer.p12`, password `tizenpkcs12passfordsigner`).

## What it does and does not mean

- A TV only installs an update over an existing Substream when the update has the same author certificate. Keep this file unchanged: replacing it means every user has to uninstall Substream, losing its saved data, before the next update installs.
- Because the key is public, anyone can sign a package that installs over Substream as an update and can then read what Substream saved on that TV, including the playlist address, provider credentials and API keys. Installing a package needs the TV in Developer Mode, and the TV accepts sdb installs from its configured Host PC address; that is an IP check, not authentication. Install only packages you built yourself or downloaded from this repository's releases. `SHA256SUMS` confirms that a download is intact; it does not prove who published it.
- It is not a Samsung-issued identity and does not authenticate a trusted publisher. Samsung's own store and some firmware need a Samsung certificate; see the custom identity options in [Tizen setup](../tizen/README.md#signing).

## Certificate details

Issued on 2026-12-19 under the renewed Tizen Developers CA from Tizen certificate-generator 0.1.6 (Tizen SDK 10.0):

| | |
|---|---|
| Subject | `O=Substream, CN=Substream community sideload author` |
| Issuer | `CN=Tizen Developers CA` (Tizen Association), valid 2026-12-11 to 2041-12-07, issued by `Tizen Developers Root Class` (valid 2013-12-30 to 2033-12-25). The CA certificate is included in the P12 and in the package signature. |
| Key | RSA 1024-bit, the size `tizen certificate` generates |
| Extensions | Basic constraints `CA:FALSE` (critical), key usage digital signature, extended key usage code signing; signed with SHA-512 |
| Valid until | 2041-12-07, the renewed CA's expiry |
| Certificate SHA-256 | `2B:90:65:57:3E:EC:26:81:14:11:FE:38:AC:93:CB:2F:C1:88:2D:06:AA:E9:CA:47:4C:38:F5:4C:7B:F9:AC:34` |
| CA certificate SHA-256 | `17:1E:41:C9:CF:30:11:EB:D2:4C:9D:A7:FC:16:7F:90:05:77:EB:AB:9E:C2:02:8C:61:70:3B:0B:0E:A5:E7:BC` |
| File SHA-256 | `27c4d2f813ba594f63d2a71c22c470123b8e49fc181c5b173fed85bace209b40` |

### Why it was issued by hand

`tizen certificate` (Tizen CLI 2.5.25) and certificate-generator 0.1.6 both hard-code the end of every author certificate to 2027-01-01, even though 0.1.6 renews the Tizen Developers CA to 2041. The CA's private key and its password (`PASSWD_OF_ISSUER_FOR_DEV` in `certificates/developer/conf.ini`) ship with every Tizen Studio for developer-certificate generation, so this author was issued with OpenSSL instead, matching the generator's output (subject form, key size, extensions, SHA-512, P12 layout and legacy encryption) except for the end date. AirTizen reissued its community author under the same CA in the same way. Roughly:

```sh
openssl genrsa -traditional -out author.key 1024
openssl req -new -key author.key -subj "/O=Substream/CN=Substream community sideload author" -out author.csr
openssl x509 -req -in author.csr -CA tizen-developer-ca.cer -CAkey ca.key -set_serial SERIAL \
  -not_before NOW -not_after 20411207090903Z -sha512 -extfile ext.cnf -out author.pem
openssl pkcs12 -export -legacy -inkey author.key -in author.pem -certfile tizen-developer-ca.cer \
  -name substreamcommunity -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-RC2-40 -macalg sha1 \
  -passout pass:substream-community -out substream-community-author.p12
```

where `ext.cnf` sets `basicConstraints = critical, CA:FALSE`, `keyUsage = digitalSignature` and `extendedKeyUsage = codeSigning`. The chain verifies with `openssl verify` up to `Tizen_Developers_Root_Class.pem` from the SDK's `default-root-certs/developer/`. Do not reissue it: a new author breaks in-place updates for everyone.

### Verified on a TV

- 2026-12-19: a Tizen 3 (2017) TV installed the clean `Substream.wgt` signed with this author and the SDK public distributor (`install completed`, exit status 0). It therefore trusts the renewed CA's root, `Tizen Developers Root Class`, and accepts the hand-issued author. The install replaced a build signed with a Samsung author certificate, so it used `--reinstall`.
- 2026-12-19: a Tizen 6 TV installed and launched the same package, also with `--reinstall` over a Samsung-signed build.
- Both TVs accepted the SDK public distributor, although its certificate expired in 2012 and its CA in 2022; the Jellyfin Tizen builds and AirTizen rely on the same behavior.

### Not yet verified on a TV

- Updating over this package without `--reinstall`, which needs a second release signed with the same author.

If a TV rejects the package, keep the full installer output and check this certificate before anything else.

## Release signing

The author key above is public, and `SHA256SUMS` is published in the same release as the package, so neither shows who published a download. Each release therefore also carries `SHA256SUMS.sig`: an Ed25519 signature by the maintainer over the release tag and `SHA256SUMS`. `substream-release-signing.pub` in this folder pins the public key. Unlike the author key, the **private key is secret**: it is kept outside the repository, by default at `~/.config/substream/release-signing/ed25519-private.pem` (override with `SUBSTREAM_RELEASE_KEY`). Back it up offline.

- `npm run release` refuses to build a release without the key, signs `SHA256SUMS` (which lists `Substream.wgt`, `Substream.ipk` and the TV helper downloads) for the release tag, checks the result against the pinned public key and uploads `SHA256SUMS.sig` with the packages.
- Check a downloaded release with `node scripts/release-signing.mjs verify SHA256SUMS --tag vX.Y.Z` (with `SHA256SUMS.sig` beside it), then compare `Substream.wgt` or `Substream.ipk` with `SHA256SUMS`.
- Installers, such as the [TV helper](../services/tv-helper/README.md), must verify this signature and refuse a release without one. The tag is part of the signed message, so an older signed release cannot be passed off under a newer tag.
- `node scripts/release-signing.mjs keygen` creates a key once. It refuses to replace an existing private key. Replacing the pinned public key means older installers no longer accept new releases; add a new key alongside the old one deliberately instead.

The signature shows that the maintainer published a release. It does not make Developer Mode installation authenticated: a TV still accepts any package signed with the public author key from its Host PC address.
