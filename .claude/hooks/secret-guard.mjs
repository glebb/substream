#!/usr/bin/env node
// PreToolUse guard: keeps Claude from reading, editing or printing private
// configuration (see AGENTS.md "Safety"). Exit code 2 blocks the tool call and
// returns stderr to Claude. This is a guardrail, not a sandbox.
import { isAbsolute, relative, resolve, sep } from "node:path";

const projectRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();

// Root-level directories that hold private deployment notes, former relay state or keys.
const privateRootDirs = new Set([".local", ".live-subtitle-relay", ".companion-certs"]);

function isSecretName(name) {
  if (/\.example$/.test(name)) return false;
  if (/^\.env(?:$|[.*?[])/.test(name)) return true;
  return /^\.(?:tizen|webos)-[\w*?-]*\.local$/.test(name);
}

function secretReason(rawPath, cwd) {
  if (!rawPath) return null;
  const path = rawPath.replace(/^~(?=\/|$)/, process.env.HOME || "~");
  const absolute = isAbsolute(path) ? path : resolve(cwd, path);
  const segments = absolute.split(sep).filter(Boolean);
  const name = segments.find(isSecretName);
  if (name) return `${name} is private configuration`;
  const inProject = relative(projectRoot, absolute);
  if (!inProject.startsWith("..") && !isAbsolute(inProject)) {
    const first = inProject.split(sep)[0];
    if (privateRootDirs.has(first)) return `${first}/ is private local state`;
  }
  return null;
}

function bashReason(command, cwd) {
  if (/(?:^|[\s;&|(])(?:printenv|export\s+-p)(?=$|[\s;&|)])/.test(command)) return "printing the environment can expose secrets";
  if (/(?:^|[;&|(]\s*)env\s*(?:$|[;&|)])/.test(command)) return "printing the environment can expose secrets";
  const tokens = command.split(/[\s;&|<>()`]+/).map((token) => token.replace(/^['"]+|['"]+$/g, "")).filter(Boolean);
  for (const token of tokens) {
    // `node --env-file=.env script` loads secrets without printing them (npm scripts rely on it).
    if (/^--env-file(?:-if-exists)?=/.test(token)) continue;
    const candidates = [token, ...token.split(/[=:]/).slice(1)];
    for (const candidate of candidates) {
      const reason = secretReason(candidate, cwd);
      if (reason) return reason;
    }
  }
  return null;
}

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}

const cwd = input.cwd || projectRoot;
const toolInput = input.tool_input || {};
let reason = null;
switch (input.tool_name) {
  case "Read":
  case "Edit":
  case "Write":
  case "NotebookEdit":
    reason = secretReason(toolInput.file_path || toolInput.notebook_path, cwd);
    break;
  case "Grep":
  case "Glob":
    reason = secretReason(toolInput.path, cwd);
    break;
  case "Bash":
    reason = bashReason(String(toolInput.command || ""), cwd);
    break;
}

if (reason) {
  process.stderr.write(
    `Blocked by secret-guard: ${reason}. AGENTS.md forbids printing or editing .env, private device files and .local/. ` +
      "Use the *.example templates, or ask the user to make this change themselves.\n",
  );
  process.exit(2);
}
