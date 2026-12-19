import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { emulateChromium47Css, evaluateSupportsCondition, findMissingFallbacks } from "./chromium47-css.ts";

const root = resolve(import.meta.dirname, "..");

function kept(css: string): string {
  return emulateChromium47Css(css).css.replace(/\s+/g, " ").trim();
}

describe("Chromium 47 CSS parser emulation", () => {
  it("discards unknown properties and keeps the rest of the rule", () => {
    expect(kept(".a { display: flex; gap: 1rem; aspect-ratio: 16 / 9; inset: 0; color: red; }"))
      .toBe(".a { display: flex; color: red; }");
  });

  it("discards declarations whose value Chromium 47 cannot parse", () => {
    expect(kept(".a { color: #fff; color: var(--text); width: 10px; width: min(100%, 10px); font-size: clamp(1rem, 2vw, 2rem); }"))
      .toBe(".a { color: #fff; width: 10px; }");
    expect(kept(".a { display: flex; display: grid; justify-content: flex-start; justify-content: start; }"))
      .toBe(".a { display: flex; justify-content: flex-start; }");
    expect(kept(".a { color: #ffffff80; color: rgb(0 0 0); height: 100vh; height: 100dvh; }"))
      .toBe(".a { height: 100vh; }");
  });

  it("keeps original flexbox keywords, calc() and prefixed properties", () => {
    const css = ".a { justify-content: space-between; align-items: stretch; width: calc(50% - 8px); -webkit-align-items: flex-end; clip: rect(0, 0, 0, 0); font-family: Inter, system-ui, sans-serif; }";
    expect(kept(css)).toBe(css);
  });

  it("discards custom property definitions", () => {
    expect(kept(":root { --page: #000; color: #fff; }")).toBe(":root { color: #fff; }");
  });

  it("discards a whole rule when its selector list holds an unknown pseudo-class", () => {
    expect(kept("a:focus, a:focus-visible { outline: 0; } b:focus { outline: 0; } c:not(.x) { top: 0; } d:not(.x.y) { top: 0; }"))
      .toBe("b:focus { outline: 0; } c:not(.x) { top: 0; }");
  });

  it("evaluates @supports and @media as Chromium 47 would", () => {
    expect(evaluateSupportsCondition("(display: grid)")).toBe(false);
    expect(evaluateSupportsCondition("(display: flex) and (not (display: grid))")).toBe(true);
    expect(evaluateSupportsCondition("(gap: 1px) or (display: flex)")).toBe(true);
    expect(evaluateSupportsCondition("selector(:focus-visible)")).toBe(false);
    expect(kept("@supports (display: grid) { .a { margin: 0; } } @supports (display: flex) { .b { margin: 0; } }"))
      .toBe("@supports (display: flex) { .b { margin: 0; } }");
    expect(kept("@media (prefers-reduced-motion: reduce) { .a { top: 0; } } @media (max-width: 600px) { .b { top: 0; } } @media (width >= 600px) { .c { top: 0; } }"))
      .toBe("@media (max-width: 600px) { .b { top: 0; } }");
  });

  it("checks declarations inside keyframes without treating offsets as selectors", () => {
    expect(kept("@keyframes spin { to { transform: rotate(360deg); inset: 0; } }"))
      .toBe("@keyframes spin { to { transform: rotate(360deg); } }");
  });
});

describe("Chromium 47 fallback check", () => {
  const missing = (css: string) => findMissingFallbacks(emulateChromium47Css(css)).map((entry) => `${entry.uncovered.join(", ")} { ${entry.property} }`);

  it("accepts a fallback in the same rule or in an earlier rule for the same selector", () => {
    expect(missing(".a { color: #fff; color: var(--text); }")).toEqual([]);
    expect(missing(".a, .b { background: #000; } .a { background-color: var(--page); }")).toEqual([]);
    expect(missing(".a:focus { outline: 0; } .a:focus-visible { outline: 0; }")).toEqual([]);
  });

  it("reports discarded declarations that leave nothing behind", () => {
    expect(missing(".a { display: flex; gap: 1rem; }")).toEqual([".a { gap }"]);
    expect(missing(".a { color: #fff; } .a, .b { color: var(--text); }")).toEqual([".b { color }"]);
    expect(missing(".a:focus-visible { outline: 0; }")).toEqual([".a:focus-visible { outline }"]);
    expect(missing(".a { width: 10px; } @media (max-width: 600px) { .b { width: 5px; } .a, .b { width: min(1px, 2px); } }")).toEqual([]);
    expect(missing("@media (max-width: 600px) { .a { width: 5px; } } .a { width: min(1px, 2px); }")).toEqual([".a { width }"]);
  });

  it("skips enhancement blocks and rules marked chromium47-ok", () => {
    expect(missing("@supports (display: grid) { .a { display: grid; gap: 1rem; } }")).toEqual([]);
    expect(missing(".a { display: grid; } /* chromium47-ok: block layout is intended */")).toEqual([]);
    expect(missing(".a { display: grid; /* chromium47-ok: block layout is intended */ }")).toEqual([]);
    expect(missing("/* chromium47-ok */\n.a { display: grid; }")).toEqual([]);
    expect(missing("/* chromium47-ok */\n\n.a { display: grid; }")).toEqual([".a { display }"]);
    expect(emulateChromium47Css(".a { display: flex; } /* chromium47-ok: nothing lost */").unusedMarkers).toHaveLength(1);
  });

  it("treats :root and html as the same element", () => {
    expect(missing("html, body { color: #fff; } :root { color: var(--text); }")).toEqual([]);
  });
});

/*
 * Lost on Chromium 47 without changing layout or legibility. Everything else
 * needs a literal fallback, or a chromium47-ok marker stating where the
 * legacy presentation comes from.
 */
const COSMETIC_PROPERTIES = ["accent-color", "color-scheme", "font-variant-numeric"];

function inlineStyles(html: string): string {
  return [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join("\n");
}

describe.each([
  ["src/app/app.css", (text: string) => text],
  ["index.html", inlineStyles],
])("%s on Chromium 47", (path, extract) => {
  const result = emulateChromium47Css(extract(readFileSync(resolve(root, path), "utf8")));

  it("has a fallback for every declaration Chromium 47 discards", () => {
    const report = findMissingFallbacks(result, { cosmeticProperties: COSMETIC_PROPERTIES })
      .map((entry) => `${path}:${entry.line} ${entry.uncovered.join(", ")} { ${entry.property}: ${entry.value} } — ${entry.reason}`);
    expect(report).toEqual([]);
  });

  it("has no chromium47-ok marker on a rule that loses nothing", () => {
    expect(result.unusedMarkers.map((marker) => `${path}:${marker.line} ${marker.selector}`)).toEqual([]);
  });
});
