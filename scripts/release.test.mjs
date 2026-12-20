import { describe, expect, it } from "vitest";
import { releaseNotes, releaseSums } from "./release.mjs";

describe("release files", () => {
  it("lists every published file in SHA256SUMS by name", () => {
    const contents = { "/stage/Substream.wgt": "samsung", "/stage/Substream.ipk": "lg" };
    const sums = releaseSums(Object.keys(contents), (file) => Buffer.from(contents[file]));
    expect(sums.split("\n").filter(Boolean).map((line) => line.split("  ")[1])).toEqual(["Substream.wgt", "Substream.ipk"]);
    expect(() => releaseSums(["/a/Substream.ipk", "/b/Substream.ipk"], () => Buffer.alloc(0))).toThrow(/both called Substream\.ipk/);
  });

  it("describes both TV packages", () => {
    const notes = releaseNotes({ helpers: true });
    expect(notes).toContain("Substream.wgt");
    expect(notes).toContain("Substream.ipk");
    expect(notes).toContain("substream-tv-helper");
    expect(releaseNotes({ helpers: false })).not.toContain("substream-tv-helper");
  });
});
