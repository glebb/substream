/**
 * Builds a synthetic LG .ipk for tests: an `ar` archive whose data.tar.gz
 * holds the given files, laid out as LG's packager does.
 */
import { gzipSync } from "node:zlib";

export type SyntheticIpkEntry = string | { name: string; content: string | Uint8Array };

export function syntheticIpk(entries: readonly SyntheticIpkEntry[]): Buffer {
  const tarBlocks: Buffer[] = [];
  for (const entry of entries) {
    const name = typeof entry === "string" ? entry : entry.name;
    const content = Buffer.from(typeof entry === "string" ? "synthetic fixture" : entry.content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header[156] = 48;
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    tarBlocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  const dataMember = gzipSync(Buffer.concat([...tarBlocks, Buffer.alloc(1024)]));
  const arHeader = Buffer.alloc(60, 32);
  arHeader.write("data.tar.gz/", 0, "ascii");
  arHeader.write("0", 16, 12, "ascii");
  arHeader.write("0", 28, 6, "ascii");
  arHeader.write("0", 34, 6, "ascii");
  arHeader.write("100644", 40, 8, "ascii");
  arHeader.write(String(dataMember.length).padEnd(10, " "), 48, 10, "ascii");
  arHeader.write("`\n", 58, 2, "ascii");
  return Buffer.concat([Buffer.from("!<arch>\n"), arHeader, dataMember, dataMember.length % 2 ? Buffer.from("\n") : Buffer.alloc(0)]);
}

/** A Substream .ipk with the given app ID and version in its appinfo.json. */
export function substreamIpk({ appId = "org.substream.app", version = "0.2.0", extra = [] as SyntheticIpkEntry[] } = {}): Buffer {
  return syntheticIpk([
    { name: `usr/palm/applications/${appId}/appinfo.json`, content: JSON.stringify({ id: appId, version, type: "web", main: "index.html" }) },
    { name: `usr/palm/applications/${appId}/index.html`, content: "<!doctype html>" },
    ...extra,
  ]);
}
