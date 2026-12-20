/**
 * Values the helper trusts without asking the network. Tests check each one
 * against its source in certificates/, so a key rotation has to update both.
 */

/** GitHub repository whose releases the helper installs. */
export const RELEASE_REPOSITORY = "glebb/substream";

/** The Tizen application ID every Substream package must declare. */
export const SUBSTREAM_APP_ID = "Substream0.Substream";

/** The LG webOS app ID every Substream .ipk must install (webos/appinfo.json). */
export const WEBOS_APP_ID = "org.substream.app";

/**
 * SHA-256 of the public community author certificate (certificates/README.md).
 * A TV refuses an update signed by another author, or forces an uninstall that
 * deletes the app's data, so the helper refuses such a package up front.
 */
export const AUTHOR_CERTIFICATE_SHA256 = "2B:90:65:57:3E:EC:26:81:14:11:FE:38:AC:93:CB:2F:C1:88:2D:06:AA:E9:CA:47:4C:38:F5:4C:7B:F9:AC:34";

/** Maintainer release-signing public keys (certificates/substream-release-signing.pub). */
export const RELEASE_PUBLIC_KEYS: readonly string[] = [
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAownQxTeNRsIuW7FgH/g9p+GflnNIUQR6ca4OiBbl+cU=\n-----END PUBLIC KEY-----\n",
];
