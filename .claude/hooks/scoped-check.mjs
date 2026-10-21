#!/usr/bin/env node
// PostToolUse check after TypeScript/JavaScript edits: an incremental
// `tsc --noEmit` for the whole project plus the Vitest tests related to the
// edited file. Exit code 2 feeds failures back to Claude; the edit itself has
// already been applied. Set CLAUDE_SKIP_SCOPED_CHECK=1 to turn it off.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

const projectRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const checkedRoots = ["src", "scripts", "services"];
const checkedExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".mjs"]);
// These scan source files from disk instead of importing them, so
// `vitest related` never selects them.
const sourceScanningTests = ["src/architecture-boundaries.test.ts", "src/react-hook-order.test.ts"];
const buildInfo = "node_modules/.cache/claude-scoped-check.tsbuildinfo";
const maxLines = 40;

if (process.env.CLAUDE_SKIP_SCOPED_CHECK === "1") process.exit(0);

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let path;
try {
  const input = JSON.parse(raw);
  path = input.tool_input?.file_path;
  if (path && !isAbsolute(path)) path = resolve(input.cwd || projectRoot, path);
} catch {
  process.exit(0);
}
if (!path || !existsSync(path)) process.exit(0);
const file = relative(projectRoot, path);
if (file.startsWith("..") || !checkedRoots.includes(file.split(sep)[0]) || !checkedExtensions.has(extname(file))) process.exit(0);

const binary = (name) => resolve(projectRoot, "node_modules/.bin", name);
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: projectRoot, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" } });
  return { ok: result.status === 0, output: `${result.stdout || ""}${result.stderr || ""}` };
};
const trim = (text) => {
  const lines = text.trim().split("\n");
  return lines.length > maxLines ? [...lines.slice(0, maxLines), `... ${lines.length - maxLines} more lines`].join("\n") : lines.join("\n");
};

const problems = [];

const typecheck = run(binary("tsc"), ["--noEmit", "--pretty", "false", "--incremental", "--tsBuildInfoFile", buildInfo]);
if (!typecheck.ok) {
  const errors = typecheck.output.split("\n").filter((line) => /error TS\d+/.test(line));
  problems.push(`Typecheck failed (${errors.length} error${errors.length === 1 ? "" : "s"}):\n${trim(errors.join("\n") || typecheck.output)}`);
}

const testArgs = ["related", "--run", "--reporter=dot", "--passWithNoTests", file];
if (file.startsWith(`src${sep}`)) testArgs.push(...sourceScanningTests);
const tests = run(binary("vitest"), testArgs);
if (!tests.ok) {
  // Keep the failure details and summary, not the progress dots.
  const start = tests.output.search(/⎯+ Failed Tests|FAIL /);
  problems.push(`Related tests failed:\n${trim(start >= 0 ? tests.output.slice(start) : tests.output)}`);
}

if (problems.length) {
  process.stderr.write(
    `Scoped check after editing ${file}:\n\n${problems.join("\n\n")}\n\n` +
      "If this is an intermediate step of a multi-file change, finish the change first; otherwise fix these before moving on. " +
      "Run `npm run check` for the full suite.\n",
  );
  process.exit(2);
}
