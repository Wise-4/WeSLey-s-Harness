import { execFile } from "node:child_process";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ToolPolicy } from "@myharness/shared";
import type { AcpPermissionRequest } from "../acp/acp-client.js";
import { builtInMcpTools, myHarnessMcpName } from "../transport/mcp-bridge.js";
import { exactPackageFilter, filteredWorkspaceManifest } from "./pnpm-workspace-policy.js";

type ToolCall = AcpPermissionRequest["toolCall"];

// Managed memory writes use the turn-bound MCP service, including during read-only turns.
const mcpTools = new Set<string>(Object.values(builtInMcpTools));
const leaderTools = new Set<string>([builtInMcpTools.delegateReadonlyBatch, builtInMcpTools.delegateExecution]);
const run = promisify(execFile);
const mutationKinds = new Set(["edit", "delete", "move"]);
const pathFields = [
  "path", "file", "filePath", "file_path", "paths", "filePaths", "file_paths",
  "source", "destination", "sourcePath", "destinationPath", "oldPath", "newPath",
  "AbsolutePath", "TargetFile", "DirectoryPath", "FilePath",
];
const readTools = new Set(["view_file", "read_file", "list_dir", "list_directory"]);
const editTools = new Set(["write_to_file", "write_file", "replace_file_content", "multi_replace_file_content", "replace", "apply_patch"]);
const destructiveName = /^(?:delete|remove|unlink|move|rename|truncate|destroy|deploy|push|merge)(?:[_-]|$)/iu;
const mutationName = /^(?:write|append|overwrite|save|edit|update|create)(?:[_-]|$)/iu;

function destructiveTool(name: string): boolean {
  return destructiveName.test(name) || /^(?:mcp_|(?:git|github|file|batch|bulk)[_.-])/iu.test(name) &&
    name.split(/[_.-]/u).some((part) => destructiveName.test(part));
}

function inputOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && !suffix.split(sep).some((part) => part === ".." || part.toLowerCase() === ".git");
}

// A new file is scoped by its nearest existing parent. A dangling symlink
// can't prove where a write will land.
async function existingPath(path: string): Promise<string | undefined> {
  for (let current = path; ; current = dirname(current)) {
    try {
      return await realpath(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(current) === current) return;
    }
    if (await lstat(current).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT")) return;
  }
}

async function scopedPaths(cwd: string, base: string, paths: unknown[], edit = false): Promise<boolean> {
  const canonical = await realpath(cwd).catch(() => undefined);
  if (!canonical) return false;
  const root = canonical;
  async function scoped(path: unknown, from: string, excludeRoot: boolean) {
    if (typeof path !== "string" || !path || /[\p{Cc}*?]/u.test(path) || path.startsWith("~") ||
      path.split(/[\\/]/u).includes("..")) return false;
    const portable = process.platform === "win32" ? path.replace(/^[a-z]:([\\/])/iu, "$1") : path;
    if (portable.includes(":") || process.platform === "win32" &&
      portable.split(/[\\/]/u).some((part) => part !== "." && /[. ]$/u.test(part))) return false;
    const absolute = resolve(from, path);
    if ((!within(cwd, absolute) && !within(root, absolute)) ||
      (excludeRoot && (relative(cwd, absolute) === "" || relative(root, absolute) === ""))) return false;
    const actual = await existingPath(absolute);
    return actual !== undefined && within(root, actual) && (!excludeRoot || relative(root, actual) !== "");
  }
  return await scoped(base, cwd, false) && (await Promise.all(paths.map((path) => scoped(path, base, edit)))).every(Boolean);
}

function completeFileEvidence(call: ToolCall, cwd: string, paths: unknown[], kind: "read" | "edit"): boolean {
  if (!paths.length) return false;
  const locations = call.locations?.map(({ path }) => path) ?? [];
  const changes = call.fileChanges ?? [];
  // Codex locations are source paths for a rename, and some diffs can be
  // omitted by the adapter. Require matching add/update evidence for its batch edits.
  if (kind === "edit" && (call.title === "Edit files" || call.title === "Editing files")) {
    const ids = new Set(changes.map(({ path }) => resolve(cwd, path)));
    if (!locations.length || changes.some(({ kind }) => kind !== "add" && kind !== "update") ||
      locations.some((path) => !ids.has(resolve(cwd, path))) ||
      ids.size !== new Set(locations.map((path) => resolve(cwd, path))).size) return false;
  }
  return true;
}

function commandInput(call: ToolCall, raw: Record<string, unknown>): Record<string, unknown> {
  if (call.name === "run_command" && typeof raw.CommandLine === "string" &&
    Object.keys(raw).every((key) => ["CommandLine", "Cwd", "WaitMsBeforeAsync", "toolSummary"].includes(key))) {
    return { command: raw.CommandLine, cwd: raw.Cwd };
  }
  return raw;
}

function explicitPaths(raw: Record<string, unknown>): unknown[] {
  return pathFields.flatMap((key) => {
    const value = raw[key];
    return value === undefined ? [] : Array.isArray(value) ? value : [value];
  });
}

function toolKind(call: ToolCall): string | undefined {
  const name = call.name ?? "";
  if (readTools.has(name)) return "read";
  if (editTools.has(name)) return "edit";
  if (name === "run_command" || name === "run_shell_command") return "execute";
  return call.kind ?? undefined;
}

const agyFastServer = "agy-fast_fast";
const agyFastPrefix = "mcp_" + agyFastServer + "_";
const agyFastReadTools = new Set(["batch_search", "quick_outline", "read_slices"]);
const readKinds = new Set(["other", "search", "read"]);

function agyFastTool(call: ToolCall): string | undefined {
  const flat = call.name?.startsWith(agyFastPrefix) ? call.name.slice(agyFastPrefix.length) : undefined;
  if (call.mcp?.server === agyFastServer) return call.mcp.tool;
  return flat;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function declaredPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function scopedGlob(value: unknown): boolean {
  return declaredPath(value) && !/^[\/~!]|[\\:\p{Cc}]/u.test(value) &&
    !/(?:^|[/,{])(?:\.{1,2}|\.git)(?:[/,}]|$)/iu.test(value);
}

function agyFastPaths(call: ToolCall, tool: string, raw: Record<string, unknown>): { base: string; paths: string[] } | undefined {
  if (call.kind && !readKinds.has(call.kind) || call.fileChanges?.length) return;
  if (call.mcp && (call.mcp.server !== agyFastServer || call.mcp.tool !== tool ||
    call.name?.startsWith(agyFastPrefix) && call.name !== agyFastPrefix + tool)) return;
  const args = Object.hasOwn(raw, "arguments") ? inputOf(raw.arguments) : raw;
  if (args !== raw && (!call.mcp || !onlyKeys(raw, ["server", "tool", "arguments"]) ||
    raw.server !== agyFastServer || raw.tool !== tool)) return;
  const { cwd, maxChars, toolSummary } = args;
  if (!declaredPath(cwd) || !isAbsolute(cwd) || maxChars !== undefined && !Number.isSafeInteger(maxChars) ||
    toolSummary !== undefined && typeof toolSummary !== "string") return;
  const general = ["cwd", "maxChars", "toolSummary"];
  const paths: string[] = [];
  if (tool === "quick_outline") {
    if (!onlyKeys(args, [...general, "paths"]) || !Array.isArray(args.paths) || !args.paths.length || args.paths.length > 40 ||
      !args.paths.every(declaredPath)) return;
    return { base: cwd, paths: args.paths };
  }
  if (tool === "batch_search") {
    if (!onlyKeys(args, [...general, "queries"]) || !Array.isArray(args.queries) || !args.queries.length || args.queries.length > 20) return;
    for (const value of args.queries) {
      const query = inputOf(value);
      if (query !== value || !onlyKeys(query, ["type", "pattern", "path", "glob", "fileType", "caseSensitive", "contextLines",
        "maxResults", "multiline", "outputMode", "sortBy"]) ||
        !["text", "regex", "glob", "fuzzy"].some((type) => type === query.type) || typeof query.pattern !== "string" || !query.pattern.trim() ||
        query.type === "glob" && !scopedGlob(query.pattern) || query.glob !== undefined && !scopedGlob(query.glob)) return;
      if (query.path === undefined) continue;
      if (!declaredPath(query.path)) return;
      paths.push(query.path);
    }
    return { base: cwd, paths };
  }
  const { outlines = [], slices = [], lineRanges = [] } = args;
  if (!onlyKeys(args, [...general, "outlines", "slices", "lineRanges"]) || !Array.isArray(outlines) || outlines.length > 40 ||
    !outlines.every(declaredPath) || !Array.isArray(slices) || slices.length > 30 || !Array.isArray(lineRanges) || lineRanges.length > 30) return;
  paths.push(...outlines);
  for (const value of slices) {
    const slice = inputOf(value);
    if (slice !== value || !onlyKeys(slice, ["path", "ranges"]) || !declaredPath(slice.path) ||
      !Array.isArray(slice.ranges) || !slice.ranges.length || !slice.ranges.every((pair: unknown) =>
        Array.isArray(pair) && pair.length === 2 && pair.every((line) => Number.isSafeInteger(line) && line > 0) && pair[1] >= pair[0])) return;
    paths.push(slice.path);
  }
  for (const value of lineRanges) {
    if (!declaredPath(value)) return;
    const path = /^(.+):[1-9]\d*(?:-[1-9]\d*)?(?:\s*,\s*[1-9]\d*(?:-[1-9]\d*)?)*$/u.exec(value)?.[1];
    if (!declaredPath(path)) return;
    paths.push(path);
  }
  if (paths.length) return { base: cwd, paths };
}

function mcpServerIdentity(call: ToolCall): string | undefined {
  const agyTool = agyFastTool(call);
  if (agyTool !== undefined) return agyFastReadTools.has(agyTool) ? agyFastServer : undefined;
  const identifier = /^[a-z0-9][a-z0-9_.-]{0,95}$/iu;
  if (call.mcp) return identifier.test(call.mcp.server) && identifier.test(call.mcp.tool) ? call.mcp.server : undefined;
}

function mcpReadLike(call: ToolCall): boolean {
  const agyTool = agyFastTool(call);
  return agyTool !== undefined ? agyFastReadTools.has(agyTool)
    : !!call.mcp && /^(?:search|read|get|list|view|lookup|find|fetch|query)(?:[_-]|$)/iu.test(call.mcp.tool);
}

function filteredPnpm(program: string, args: string[]): boolean {
  return /^pnpm(?:\.(?:exe|cmd|bat))?$/iu.test(program.split(/[\\/]/u).at(-1)!) &&
    args.some((arg) => /^--filter(?:-prod)?(?:=|$)|^-F/u.test(arg));
}

function redlineCommand([program, ...args]: [string, ...string[]]): boolean {
  const name = program.split(/[\\/]/u).at(-1)!.replace(/\.(?:exe|cmd|bat)$/iu, "").toLowerCase();
  if (/^(?:sh|bash|zsh|dash|fish|cmd|powershell|pwsh|env|sudo|doas|eval|exec|source|command|xargs|busybox|toybox|nohup|rm|rmdir|del|erase|mv|move|ren|shred|unlink|truncate|curl|wget|ssh|scp|sftp|rsync)$/u.test(name)) return true;
  if (name === "git") return gitPaths(args) === undefined;
  if (name === "rg") return rgPaths(args) === undefined;
  if (/^(?:node(?:js)?|tsx|ts-node|bun|py|python(?:\d+(?:\.\d+)*)?|pypy(?:\d+)?|ruby|perl)$/u.test(name) &&
      args.some((arg) => /^(?:-[a-z]*[epcr]|--(?:eval|print|require|import|(?:experimental-)?loader|env-file(?:-if-exists)?)(?:=|$))/iu.test(arg))) return true;
  if (name === "go" && args.some((arg) => /^-(?:exec|toolexec|vettool)(?:=|$)/u.test(arg))) return true;
  if (name === "cargo" && args.some((arg) => /^--config(?:=|$)/u.test(arg))) return true;
  if ((name === "jest" || name === "vitest") &&
    args.some((arg) => /^--(?:require|import|setupFiles|setupFilesAfterEnv|globalSetup|globalTeardown|resolver|testEnvironment)(?:=|$)/u.test(arg))) return true;
  if (/^(?:pnpm|npm|yarn|bun)$/u.test(name)) {
    if (filteredPnpm(program, args) && !packageScript(program, args)?.packageFilter) return true;
    const rest = name === "pnpm" && args[0] === "--filter" ? args.slice(2) : args;
    const [verb, first, ...tail] = rest;
    const task = (verb === "run" ? first : verb) ?? "";
    if (/^(?:add|install|remove|uninstall|update|upgrade|publish|unpublish|push|deploy|release|dlx|link|unlink|login|logout)(?:$|[:.-])/iu.test(task)) return true;
    if (verb === "exec") {
      if (!first || first.startsWith("-") || /^(?:pnpm|npm|yarn|bun)$/iu.test(first)) return true;
      return redlineCommand([first, ...tail]);
    }
  }
  return /^(?:npx|pnpx|bunx|gh|glab)$/u.test(name);
}

function goOperand(value: string): string {
  return /[\\/]\.\.\.$/u.test(value) ? value.slice(0, -4) || "." : value;
}

async function commandPaths([program, ...args]: [string, ...string[]], base: string): Promise<string[]> {
  if (program === "git") return gitPaths(args) ?? [];
  if (program === "rg") return rgPaths(args) ?? [];
  if (packageScript(program, args)) return [];
  const operands = (program === process.execPath ? args : [program, ...args]).map((arg) => {
    const value = arg.startsWith("-") && arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg;
    return /^(?:go|go\.exe)$/iu.test(program) && args[0] === "test" ? goOperand(value) : value;
  });
  const candidates = await Promise.all(operands.map(async (value) => {
    if (/[\\/:]/u.test(value) || value === "." || value === ".." || value.startsWith("~")) return value;
    if (!value || value.startsWith("-")) return;
    // A bare operand can designate a symlink or dangling link just as an explicit path can.
    const exists = await lstat(resolve(base, value)).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
    if (exists) return value;
  }));
  return candidates.filter((value): value is string => value !== undefined);
}

function literalCommand(call: ToolCall, cwd: string): { argv: [string, ...string[]]; base: string } | undefined {
  if (call.kind !== "execute") return;
  const raw = commandInput(call, inputOf(call.rawInput));
  if (Object.keys(raw).some((key) => !["command", "args", "argv", "cwd"].includes(key))) return;
  const base = raw.cwd === undefined ? cwd : raw.cwd;
  if (typeof base !== "string" || !isAbsolute(base)) return;

  const { command, args, argv } = raw;
  const tokens = Array.isArray(argv) && command === undefined && args === undefined ? argv
    : Array.isArray(command) && args === undefined && argv === undefined ? command
    : typeof command === "string" && Array.isArray(args) && argv === undefined ? [command, ...args]
    : typeof command === "string" && args === undefined && argv === undefined && /^[\p{L}\p{N}\p{M}_./=:+,@ -]+$/u.test(command)
      ? command.trim().split(/ +/u) : [];
  if (!tokens.length || !tokens.every((value): value is string =>
    typeof value === "string" && !!value && !/[\x00-\x1f\x7f;&|<>\x60$%^!'"*?]/u.test(value))) return;
  return { argv: tokens as [string, ...string[]], base };
}

function isNode(program: string): boolean {
  return program === process.execPath || program === "node" || (process.platform === "win32" && program === "node.exe");
}

const gitOptions = {
  status: new Set([
    "-s", "-b", "-sb", "-bs", "--short", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2",
    "--untracked-files=no", "--untracked-files=normal", "--untracked-files=all", "--ignore-submodules=all",
  ]),
  diff: new Set([
    "--stat", "--shortstat", "--name-only", "--name-status", "--check", "--cached", "--staged",
    "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all",
  ]),
  log: new Set(["--oneline", "--decorate", "--no-decorate", "--no-color", "--stat", "--name-only", "--name-status"]),
};

function gitPaths([operation, ...args]: string[]): string[] | undefined {
  if (operation !== "status" && operation !== "diff" && operation !== "log") return;
  const paths: string[] = [];
  let literal = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!literal && arg === "--") {
      literal = true;
    } else if (!literal && operation === "log" && (arg === "-n" || arg === "--max-count")) {
      if (!/^\d+$/u.test(args[++index] ?? "")) return;
    } else if (!literal && arg.startsWith("-")) {
      if (!gitOptions[operation].has(arg) && !(operation === "log" && /^(?:-n|--max-count=)\d+$/u.test(arg))) return;
    } else {
      // Git pathspec magic can reinterpret a validated path.
      if (arg.startsWith(":")) return;
      paths.push(arg);
    }
  }
  return paths;
}

async function safeGitInspection(base: string, operation: string | undefined): Promise<boolean> {
  const passivePager = /^(?:false|no|off|0|true|yes|on|1|cat|less|more)?$/iu;
  if (!passivePager.test(process.env.GIT_PAGER ?? process.env.PAGER ?? "") || process.env.LESSOPEN) return false;
  if (operation !== "status" && process.env.GIT_EXTERNAL_DIFF) return false;
  try {
    const { stdout } = await run("git", ["--no-pager", "config", "--null", "--list"], {
      cwd: base, windowsHide: true, timeout: 5000,
    });
    return !stdout.split("\0").some((entry) => {
      const newline = entry.indexOf("\n");
      const key = (newline === -1 ? entry : entry.slice(0, newline)).toLowerCase();
      const value = newline === -1 ? "true" : entry.slice(newline + 1).trim();
      if (key === "core.fsmonitor") return !/^(?:false|no|off|0)?$/iu.test(value);
      if (key === "core.pager" || key === "pager." + operation) return !passivePager.test(value);
      return operation !== "status" && !!value && (key === "diff.external" || /^diff\..+\.(?:command|textconv)$/u.test(key));
    });
  } catch {
    return false;
  }
}

const rgOptions = new Set([
  "-n", "-i", "-S", "-F", "-l", "-c", "-w", "--line-number", "--ignore-case", "--smart-case",
  "--fixed-strings", "--files-with-matches", "--count", "--word-regexp", "--no-heading", "--color=never", "--no-config",
]);

function rgPaths(args: string[]): string[] | undefined {
  const paths: string[] = [];
  let literal = false;
  let listing = false;
  let foundPattern = false;
  for (const arg of args) {
    if (!literal && arg === "--") {
      literal = true;
    } else if (!literal && arg.startsWith("-")) {
      if (arg === "--files" && !foundPattern && !paths.length) listing = true;
      else if (!rgOptions.has(arg)) return;
    } else if (!listing && !foundPattern) {
      foundPattern = true;
    } else {
      paths.push(arg);
    }
  }
  if (listing || foundPattern) return paths;
}

interface ScriptInvocation {
  name: string;
  packageFilter?: string;
}

const knownScriptPattern = /^(?:build|check|format:check|lint|test|typecheck|verify)(?::[a-z0-9_-]+)*$/u;
const acceptScriptPattern = /^(?:m\d+|p\d+|ux:v\d+):accept$/u;
const runScriptNamePattern = /^[a-z0-9][a-z0-9_:.-]*$/iu;
const redlineScriptVerbPattern = /^(?:install|add|remove|update|upgrade|publish|unpublish|push|deploy|release|exec|dlx|link|unlink|login|logout)(?:$|[:.-])/iu;

function knownScriptName(value: string): boolean {
  return knownScriptPattern.test(value) || acceptScriptPattern.test(value);
}

function packageScript(program: string, args: string[]): ScriptInvocation | undefined {
  if (program !== "pnpm" && program !== "npm" && program !== "yarn") return;
  if (program === "pnpm" && args[0] === "--filter") {
    const [, packageFilter, verb, name, ...extra] = args;
    if (!packageFilter || !exactPackageFilter(packageFilter)) return;
    if (verb === "run" && name && !extra.length && knownScriptName(name)) {
      return { name, packageFilter };
    }
    if (name === undefined && verb && knownScriptName(verb)) return { name: verb, packageFilter };
    return;
  }
  const [verb, name, ...extra] = args;
  if (verb === "run" && name && !extra.length && runScriptNamePattern.test(name) && !redlineScriptVerbPattern.test(name)) {
    return { name };
  }
  // Shorthand resolves package manager built-ins before scripts. Only known
  // local task aliases are eligible here. Explicit run has no such ambiguity.
  if (name === undefined && verb && (program === "npm" ? verb === "test" : knownScriptName(verb))) {
    return { name: verb };
  }
}

async function headFile(root: string, filePath: string): Promise<string> {
  const path = relative(root, await realpath(filePath)).split(sep).join("/");
  return (await run("git", ["--no-pager", "show", "HEAD:" + path], { cwd: root, windowsHide: true, timeout: 5000 })).stdout;
}

async function declaredPackageManifest(cwd: string, base: string, root: string, packageFilter?: string) {
  if (packageFilter) return filteredWorkspaceManifest(root, base, packageFilter);
  const manifest = resolve(base, "package.json");
  if (!await scopedPaths(cwd, base, [manifest]) || !(await lstat(manifest)).isFile()) return;
  const [currentText, headText] = await Promise.all([readFile(manifest, "utf8"), headFile(root, manifest)]);
  return { current: inputOf(JSON.parse(currentText)), trusted: inputOf(JSON.parse(headText)) };
}

async function declaredScript(cwd: string, base: string, invocation: ScriptInvocation): Promise<boolean> {
  try {
    const root = await realpath(cwd);
    const manifests = await declaredPackageManifest(cwd, base, root, invocation.packageFilter);
    if (!manifests) return false;
    const scripts = inputOf(manifests.current.scripts);
    const trusted = inputOf(manifests.trusted.scripts);
    const { name } = invocation;
    return Object.hasOwn(scripts, name) && typeof scripts[name] === "string" && !!scripts[name].trim() &&
      [name, "pre" + name, "post" + name].every((key) => scripts[key] === trusted[key]);
  } catch {
    return false;
  }
}

const testFlags: Record<string, ReadonlySet<string>> = {
  go: new Set(["-v", "-short", "-race", "-json", "-failfast", "-cover"]),
  pytest: new Set(["-q", "-v", "-vv", "-s", "-x", "--quiet", "--verbose", "--disable-warnings", "--collect-only", "--strict-markers"]),
  vitest: new Set(["--run", "--passWithNoTests", "--silent"]),
  jest: new Set(["--runInBand", "--ci", "--silent", "--passWithNoTests", "--detectOpenHandles", "--watch=false"]),
};
const mavenFlags = new Set(["-q", "-B", "-o", "-e", "--quiet", "--batch-mode", "--offline", "--no-transfer-progress"]);
const cargoFlags = new Set(["--lib", "--bins", "--tests", "--all-targets", "--doc", "--offline", "--locked", "--frozen", "-q", "--quiet"]);

function localTestPaths(program: string, args: string[]): string[] | undefined {
  let tool = process.platform === "win32" ? program.replace(/\.exe$/iu, "").toLowerCase() : program;
  let operands = args;
  if (/^(?:python(?:\d+(?:\.\d+)*)?|py)(?:\.exe)?$/u.test(program) && args[0] === "-m" && args[1] === "pytest") {
    tool = "pytest";
    operands = args.slice(2);
  } else if (program === "pnpm" && args[0] === "exec" && (args[1] === "vitest" || args[1] === "jest")) {
    tool = args[1];
    operands = args.slice(2);
  }
  if (tool === "mvn" || tool === "mvnw") {
    return operands.filter((arg) => arg === "test").length === 1 &&
      operands.every((arg) => mavenFlags.has(arg) || arg === "test" || /^-Dtest=[a-z0-9_.,-]+$/iu.test(arg)) ? [] : undefined;
  }
  if (tool === "cargo") {
    return operands[0] === "test" && operands.slice(1).every((arg) => cargoFlags.has(arg)) ? [] : undefined;
  }
  if (tool === "go") {
    if (operands[0] !== "test") return;
    operands = operands.slice(1);
  } else if (tool === "vitest") {
    if (operands[0] !== "run" && operands[0] !== "--run") return;
    operands = operands.slice(1);
  }
  if (!Object.hasOwn(testFlags, tool)) return;
  const paths: string[] = [];
  for (const arg of operands) {
    if (testFlags[tool]!.has(arg) || tool === "go" && /^-(?:count|parallel|timeout)=[a-z0-9.]+$/iu.test(arg)) continue;
    if (arg.startsWith("-")) return;
    paths.push(tool === "go" ? goOperand(arg) : arg);
  }
  return paths;
}

async function ordinaryCommand(call: ToolCall, cwd: string, mode: "readonly" | "edit"): Promise<boolean> {
  const command = literalCommand(call, cwd);
  if (!command) return false;
  const { argv: [program, ...args], base } = command;
  const locations = call.locations?.map(({ path }) => path) ?? [];
  if (program === "git" || program === "rg") {
    if (program === "rg" && process.env.RIPGREP_CONFIG_PATH) {
      const literal = args.indexOf("--");
      if (!(literal === -1 ? args : args.slice(0, literal)).includes("--no-config")) return false;
    }
    const paths = program === "git" ? gitPaths(args) : rgPaths(args);
    return paths !== undefined && await scopedPaths(cwd, base, [...paths, ...locations]) &&
      (program !== "git" || safeGitInspection(base, args[0]));
  }
  if (mode !== "edit") return false;
  const [verb, ...files] = args;
  if (isNode(program) && verb === "--test" && files.every((path) => !path.startsWith("-"))) {
    return scopedPaths(cwd, base, [...files, ...locations]);
  }
  if (program === "bun" && verb === "test" && !files.length) return scopedPaths(cwd, base, locations);
  const localTest = localTestPaths(program, args);
  if (localTest) return scopedPaths(cwd, base, [...localTest, ...locations]);
  const script = packageScript(program, args);
  return !!script && await scopedPaths(cwd, base, locations) && declaredScript(cwd, base, script);
}

async function workspaceCommandGrantKey(call: ToolCall, cwd: string, mode: "readonly" | "edit"): Promise<string | undefined> {
  if (mode !== "edit") return;
  const command = literalCommand(call, cwd);
  if (!command) return;
  const { argv: [program, file, ...args], base } = command;
  if (!isNode(program) || !file || file.startsWith("-") || !/\.(?:js|cjs|mjs)$/iu.test(file) ||
    args.some((arg) => arg.startsWith("-") || !/[\\/]/u.test(arg))) return;
  const locations = call.locations?.map(({ path }) => path) ?? [];
  if (!await scopedPaths(cwd, base, [file, ...args, ...locations])) return;

  try {
    const root = await realpath(cwd);
    const script = await realpath(resolve(base, file));
    const directory = await realpath(base);
    if (!within(root, script) || !within(root, directory) || !(await stat(script)).isFile()) return;
    for (const operand of args) {
      const path = await realpath(resolve(base, operand));
      if (!within(root, path) || !(await stat(path)).isFile()) return;
    }
    const scriptPath = "./" + relative(root, script).split(sep).join("/");
    const workdir = relative(root, directory).split(sep).join("/");
    return "command:node " + JSON.stringify(scriptPath) + (workdir ? " (cwd " + JSON.stringify(workdir) + ")" : "");
  } catch {
    return;
  }
}

function matchesBuiltInMcp(call: ToolCall, mcpServer: string, leaderAuthorized: boolean): "allow" | "deny" | undefined {
  const name = call.name ?? "";
  const single = `mcp_${mcpServer}_`;
  const double = `mcp__${mcpServer}__`;
  const flatTool = name.startsWith(single) ? name.slice(single.length) : name.startsWith(double) ? name.slice(double.length) : undefined;
  const tool = call.mcp ? call.mcp.server === mcpServer ? call.mcp.tool : undefined : flatTool;
  if (tool && mcpTools.has(tool)) {
    if (call.mcp && name.startsWith("mcp_") && flatTool !== tool) return "deny";
    if (leaderTools.has(name) && name !== tool) return "deny";
    return leaderTools.has(tool) && !leaderAuthorized ? "deny" : "allow";
  }
  if (call.mcp && (call.mcp.server === myHarnessMcpName || call.mcp.server.startsWith(myHarnessMcpName + "-") ||
      leaderTools.has(call.mcp.tool))) return "deny";
  const reportedTool = inputOf(call.rawInput).tool;
  if (leaderTools.has(name) || typeof reportedTool === "string" && leaderTools.has(reportedTool) ||
      /^mcp_{1,2}myharness-mcp[_-]/u.test(name) ||
      name.startsWith("mcp_") && [...leaderTools].some((tool) => name.endsWith(`_${tool}`))) return "deny";
}

function commandText(call: ToolCall, raw: Record<string, unknown>): string {
  const input = commandInput(call, raw);
  const { command, args, argv } = input;
  if (Array.isArray(argv)) return argv.map(String).join(" ");
  if (Array.isArray(command)) return command.map(String).join(" ");
  if (typeof command === "string") return Array.isArray(args) ? [command, ...args.map(String)].join(" ") : command;
  if (typeof input.CommandLine === "string") return input.CommandLine;
  return "";
}

function remotePushOrPublish(text: string): boolean {
  return /\bgit\b[^;&|\r\n]*\b(?:push|merge)\b/iu.test(text) ||
    /\b(?:npm|pnpm|yarn|bun)\b[^;&|\r\n]*\b(?:publish|unpublish)\b/iu.test(text) ||
    /(?:^|[;&|\s])(?:gh|glab)\b/iu.test(text);
}

async function fullAutoPermission(
  call: ToolCall, cwd: string, mode: "readonly" | "edit", mcpServer: string, leaderAuthorized: boolean,
): Promise<"allow" | "deny"> {
  const builtIn = matchesBuiltInMcp(call, mcpServer, leaderAuthorized);
  if (builtIn) return builtIn;
  const raw = inputOf(call.rawInput);
  const mcpArgs = inputOf(raw.arguments);
  const kind = toolKind(call);
  const name = call.mcp?.tool ?? call.name ?? "";
  const isMutation = (kind !== undefined && mutationKinds.has(kind)) || mutationName.test(name) ||
    destructiveTool(name) || !!call.fileChanges?.length;
  if (mode === "readonly" && isMutation) return "deny";

  const base = raw.cwd ?? raw.Cwd ?? mcpArgs.cwd ?? mcpArgs.Cwd ?? cwd;
  if (typeof base !== "string" || !isAbsolute(base)) return "deny";
  const paths = [
    ...(call.locations?.map(({ path }) => path) ?? []),
    ...(call.fileChanges?.map(({ path }) => path) ?? []),
    ...explicitPaths(raw), ...explicitPaths(mcpArgs),
  ];
  if ((isMutation || paths.length || base !== cwd) && !await scopedPaths(cwd, base, paths, isMutation)) return "deny";

  const command = raw.command !== undefined || raw.argv !== undefined || raw.CommandLine !== undefined;
  const structuredCommand = mcpArgs.command !== undefined || mcpArgs.argv !== undefined || mcpArgs.CommandLine !== undefined;
  if (mode === "readonly") {
    if (kind === "execute" || command || structuredCommand) {
      if (command && structuredCommand) return "deny";
      const input = commandInput(call, structuredCommand ? mcpArgs : raw);
      return await ordinaryCommand({ ...call, kind: "execute", rawInput: { ...input, cwd: input.cwd ?? base } }, cwd, mode) ? "allow" : "deny";
    }
  } else if ((command && remotePushOrPublish(commandText(call, raw))) ||
    (structuredCommand && remotePushOrPublish(commandText(call, mcpArgs)))) {
    return "deny";
  }
  return "allow";
}

export async function automaticPermission(
  call: ToolCall, cwd: string, mode: "readonly" | "edit", mcpServer: string, leaderAuthorized = false,
): Promise<"allow" | "deny" | undefined> {
  const builtIn = matchesBuiltInMcp(call, mcpServer, leaderAuthorized);
  if (builtIn) return builtIn;
  const raw = inputOf(call.rawInput);
  const mcpArgs = inputOf(raw.arguments);
  const kind = toolKind(call);
  const name = call.mcp?.tool ?? call.name ?? "";
  if ((call.rawInput != null && call.rawInput !== raw) || kind === "delete" || kind === "move" || destructiveTool(name) ||
      call.fileChanges?.some(({ kind: change }) => change === "delete" || change === "move" || change === "rename") ||
      [raw, mcpArgs].some(({ additionalPermissions, url, recursive, force, action, operation }) =>
        !!(additionalPermissions || url || recursive || force) ||
        [action, operation].some((value) => typeof value === "string" && destructiveTool(value)))) return "deny";
  if (mode === "readonly" && ((kind && mutationKinds.has(kind)) || mutationName.test(name) || call.fileChanges?.length)) return "deny";
  const agyTool = agyFastTool(call);
  const agyRead = agyTool !== undefined && agyFastReadTools.has(agyTool);
  if (agyTool !== undefined && !agyRead && (mode === "readonly" || kind === "read" || kind === "search" ||
    agyTool === "apply_edits" && kind !== "edit" || agyTool === "run_checks" && kind !== "execute")) return "deny";
  const agyPaths = agyRead ? agyFastPaths(call, agyTool, raw) : undefined;
  if (agyRead && !agyPaths) return "deny";
  const base = agyPaths?.base ?? raw.cwd ?? raw.Cwd ?? cwd;
  if (typeof base !== "string" || !isAbsolute(base) || raw.cwd !== undefined && raw.Cwd !== undefined && raw.cwd !== raw.Cwd) return "deny";
  const paths = [
    ...(call.locations?.map(({ path }) => path) ?? []),
    ...(call.fileChanges?.map(({ path }) => path) ?? []),
    ...explicitPaths(raw), ...explicitPaths(mcpArgs),
    ...[mcpArgs.cwd, mcpArgs.Cwd].filter((value) => value !== undefined),
    ...(agyPaths?.paths ?? []),
  ];
  if (!await scopedPaths(cwd, base, paths, kind === "edit")) return "deny";

  if (call.mcp || call.name?.startsWith("mcp_")) {
    if (raw.command !== undefined || raw.argv !== undefined || raw.CommandLine !== undefined ||
      mcpArgs.command !== undefined || mcpArgs.argv !== undefined || mcpArgs.CommandLine !== undefined ||
      mode === "readonly" && !(mcpReadLike(call) || kind === "read" || kind === "search")) return "deny";
    return;
  }
  if (kind === "execute" || raw.command !== undefined || raw.argv !== undefined || raw.CommandLine !== undefined) {
    const command = literalCommand({ ...call, kind: "execute" }, cwd);
    if (!command || redlineCommand(command.argv) ||
        !await scopedPaths(cwd, command.base, await commandPaths(command.argv, command.base))) return "deny";
    if (await ordinaryCommand({ ...call, kind: "execute" }, cwd, mode)) return "allow";
    return mode === "readonly" || command.argv[0] === "git" || command.argv[0] === "rg" ||
      filteredPnpm(command.argv[0], command.argv.slice(1)) ? "deny" : undefined;
  }
  if (kind === "read" || kind === "edit") {
    return completeFileEvidence(call, base, paths, kind) ? "allow" : "deny";
  }
}

export interface ToolPermissionCheck {
  decision?: "allow" | "deny";
  grantKey?: string;
}

export async function inspectToolPermission(
  call: ToolCall, cwd: string, mode: "readonly" | "edit", mcpServer: string, policy: ToolPolicy = "ask_unknown", leaderAuthorized = false,
): Promise<ToolPermissionCheck> {
  if (policy === "full_auto") return { decision: await fullAutoPermission(call, cwd, mode, mcpServer, leaderAuthorized) };
  const decision = await automaticPermission(call, cwd, mode, mcpServer, leaderAuthorized);
  if (decision !== undefined) return { decision };
  const server = mcpServerIdentity(call);
  if (server && mcpReadLike(call) &&
      !call.fileChanges?.length && !mutationKinds.has(toolKind(call) ?? "")) return { decision, grantKey: "mcp:" + server };
  const grantKey = await workspaceCommandGrantKey({ ...call, kind: toolKind(call) }, cwd, mode);
  return { decision, ...(grantKey && { grantKey }) };
}
