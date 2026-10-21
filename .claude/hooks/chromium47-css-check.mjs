#!/usr/bin/env node
// PostToolUse check for the Tizen 3 / Chromium 47 CSS baseline (AGENTS.md).
// Reports unsupported CSS on lines added since HEAD. Exit code 2 feeds the
// findings back to Claude; the edit itself has already been applied.
//
// Accepted progressive enhancement (not reported):
//   - anything inside an @supports block
//   - a modern value preceded by a legacy value for the same property, in the
//     same rule or in an earlier rule sharing a selector
//   - a standalone :focus-visible rule whose :focus counterpart exists
//   - a line containing, or directly below, /* chromium47-ok */
//
// Manual use: node .claude/hooks/chromium47-css-check.mjs --all src/app/app.css
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";

const projectRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const marker = /chromium47-ok/;
const modernValue = /\b(?:var|min|max|clamp)\(/;
const unknownPseudo = /:(?:focus-visible|focus-within|is|where|has)\b/;
const alignmentProps = /^(?:align-items|align-self|align-content|justify-content|justify-items|justify-self|place-items|place-content|place-self)$/;

function addedLines(file) {
  const cwd = dirname(file);
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", file], { cwd, stdio: "ignore" });
  } catch {
    return null; // untracked or outside Git: every line is new
  }
  const diff = execFileSync("git", ["diff", "-U0", "--no-color", "HEAD", "--", file], { cwd, encoding: "utf8" });
  const lines = new Set();
  for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    for (let line = start; line < start + count; line++) lines.add(line);
  }
  return lines;
}

function splitSelectors(selector) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of selector) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      parts.push(current.trim().replace(/\s+/g, " "));
      current = "";
    } else current += char;
  }
  if (current.trim()) parts.push(current.trim().replace(/\s+/g, " "));
  return parts.map((part) => (part === ":root" ? "html" : part));
}

// Minimal CSS walker: rules with their selectors, declarations, line numbers
// and whether an enclosing at-rule is @supports.
function parseCss(source) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const rules = [];
  const stack = [];
  let buffer = "";
  let bufferLine = 1;
  let line = 1;
  const inSupports = () => stack.some((entry) => entry.kind === "at" && /^@supports\b/.test(entry.prelude));
  const flushDeclaration = () => {
    const top = stack[stack.length - 1];
    const raw = buffer.trim();
    if (top?.kind === "rule" && raw.includes(":")) {
      const index = raw.indexOf(":");
      top.rule.declarations.push({
        property: raw.slice(0, index).trim().toLowerCase(),
        value: raw.slice(index + 1).trim(),
        line: bufferLine,
      });
    }
    buffer = "";
    bufferLine = line;
  };
  for (const char of text) {
    if (char === "{") {
      const prelude = buffer.trim();
      if (prelude.startsWith("@")) stack.push({ kind: "at", prelude });
      else {
        const rule = { selector: prelude, selectors: splitSelectors(prelude), line: bufferLine, declarations: [], supports: inSupports() };
        rules.push(rule);
        stack.push({ kind: "rule", rule });
      }
      buffer = "";
      bufferLine = line;
    } else if (char === "}") {
      flushDeclaration();
      stack.pop();
    } else if (char === ";") {
      flushDeclaration();
    } else {
      if (!buffer.trim() && !/\s/.test(char)) bufferLine = line;
      buffer += char;
    }
    if (char === "\n") line++;
  }
  return rules;
}

function checkCss(source, isAdded) {
  const sourceLines = source.split("\n");
  const accepted = (line) => marker.test(sourceLines[line - 1] || "") || marker.test(sourceLines[line - 2] || "");
  const rules = parseCss(source);
  const findings = [];
  const report = (line, message) => {
    if (isAdded(line) && !accepted(line)) findings.push({ line, message });
  };
  const allSelectors = new Set(rules.flatMap((rule) => rule.selectors));

  const hasLegacyFallback = (rule, declaration) => {
    // A shorthand covers its longhands: "border" is a fallback for "border-color".
    const legacy = (candidate) =>
      (candidate.property === declaration.property || declaration.property.startsWith(`${candidate.property}-`)) &&
      !modernValue.test(candidate.value) &&
      !(candidate.property === "display" && /\bgrid\b/.test(candidate.value));
    const own = rule.declarations;
    if (own.slice(0, own.indexOf(declaration)).some(legacy)) return true;
    // The legacy section may come before or after the refreshed rules.
    return rules.some(
      (other) => other !== rule && !other.supports && other.selectors.some((selector) => rule.selectors.includes(selector)) && other.declarations.some(legacy),
    );
  };

  for (const rule of rules) {
    const modernSelectors = rule.selectors.filter((selector) => unknownPseudo.test(selector));
    if (modernSelectors.length && modernSelectors.length < rule.selectors.length) {
      report(rule.line, `selector list "${rule.selector}" mixes an unsupported pseudo-class with supported selectors; Chromium 47 drops the whole rule. Split it into its own rule.`);
    } else {
      for (const selector of modernSelectors) {
        const isFocusVisible = /:focus-visible\b/.test(selector) && !/:(?:focus-within|is|where|has)\b/.test(selector);
        if (!isFocusVisible) report(rule.line, `"${selector}" uses a pseudo-class Chromium 47 does not support; the rule is ignored there.`);
        else if (!allSelectors.has(selector.replace(/:focus-visible\b/g, ":focus"))) {
          report(rule.line, `"${selector}" has no matching ":focus" rule; Chromium 47 ignores :focus-visible, so add the :focus rule separately.`);
        }
      }
    }
    // Inside @supports, or a rule Chromium 47 drops whole: its declarations never apply there.
    if (rule.supports || modernSelectors.length === rule.selectors.length) continue;
    for (const declaration of rule.declarations) {
      const { property, value, line } = declaration;
      // Custom property definitions and grid-* placement are harmless no-ops on Chromium 47.
      if (property.startsWith("--") || property.startsWith("grid")) continue;
      if (/^(?:gap|row-gap|column-gap)$/.test(property)) {
        report(line, `"${property}" is ignored by Chromium 47 flexbox; use margins on the children (e.g. "> * + *").`);
      } else if (property === "display" && /\bgrid\b/.test(value)) {
        if (!hasLegacyFallback(rule, declaration)) report(line, `"display: ${value}" has no flex/block fallback; keep a flex baseline and put Grid inside @supports (display: grid).`);
      } else if (/^inset(?:-|$)/.test(property)) {
        report(line, `"${property}" is unsupported; use top/right/bottom/left.`);
      } else if (alignmentProps.test(property) && /(?:^|\s)(?:start|end|self-start|self-end)\b/.test(value)) {
        report(line, `"${property}: ${value}" uses logical alignment; use flex-start/flex-end.`);
      } else if (modernValue.test(value) && !hasLegacyFallback(rule, declaration)) {
        report(line, `"${property}: ${value}" has no legacy fallback; declare a plain "${property}" first (same rule or the baseline above).`);
      }
    }
  }
  return findings;
}

function checkTsx(source, isAdded) {
  const findings = [];
  source.split("\n").forEach((text, index) => {
    const line = index + 1;
    if (!isAdded(line) || marker.test(text)) return;
    // Object-literal style keys only, so prose such as "queue gap:" in strings is not matched.
    if (/(?:^|[{,])\s*(?:gap|rowGap|columnGap|inset)\s*:/.test(text)) findings.push({ line, message: "inline style uses gap/inset, which Chromium 47 ignores; use margins or top/right/bottom/left." });
    if (/\bdisplay\s*:\s*["'](?:inline-)?grid["']/.test(text)) findings.push({ line, message: "inline style uses display: grid; keep the layout in flex." });
    if (/["'](?:[^"']*\s)?(?:var|clamp|min|max)\([^"']*["']/.test(text)) findings.push({ line, message: "inline style value uses var()/min()/max()/clamp(), which Chromium 47 does not support." });
  });
  return findings;
}

function check(file, all) {
  const extension = extname(file);
  if (![".css", ".tsx", ".jsx"].includes(extension) || !existsSync(file)) return [];
  const added = all ? null : addedLines(file);
  const isAdded = (line) => added === null || added.has(line);
  const source = readFileSync(file, "utf8");
  return extension === ".css" ? checkCss(source, isAdded) : checkTsx(source, isAdded);
}

let file;
let all = false;
if (process.argv.includes("--all")) {
  all = true;
  file = resolve(process.argv[process.argv.indexOf("--all") + 1] || "");
} else {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try {
    const input = JSON.parse(raw);
    const path = input.tool_input?.file_path;
    if (path) file = isAbsolute(path) ? path : resolve(input.cwd || projectRoot, path);
  } catch {
    process.exit(0);
  }
}
if (!file) process.exit(0);

let findings;
try {
  findings = check(file, all);
} catch (error) {
  process.stderr.write(`chromium47-css-check could not run: ${error.message}\n`);
  process.exit(0);
}
if (findings.length) {
  const name = relative(projectRoot, file);
  const shown = findings.slice(0, all ? 999 : 15).map(({ line, message }) => `  ${name}:${line} ${message}`);
  if (findings.length > 15) shown.push(`  ...and ${findings.length - 15} more`);
  process.stderr.write(
    `Chromium 47 (Tizen 3) CSS baseline check, see AGENTS.md:\n${shown.join("\n")}\n` +
      "Fix these, or mark a deliberate progressive enhancement with /* chromium47-ok */ once the legacy layout is complete.\n",
  );
  process.exit(all ? 1 : 2);
}
