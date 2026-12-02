import { execFile } from "node:child_process";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { AcpPermissionRequest } from "../acp/acp-client.js";
import { builtInMcpTools } from "../transport/mcp-bridge.js";

type ToolCall = AcpPermissionRequest["toolCall"];

const mcpTools = new Set<string>(Object.values(builtInMcpTools));
const run = promisify(execFile);
const mutationKinds = new Set(["edit", "delete", "move"]);
const pathFields = [
  "path", "file", "filePath", "file_path", "paths", "filePaths", "file_paths",
  "source", "destination", "sourcePath", "destinationPath", "oldPath", "newPath",
];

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
  const root = await realpath(cwd);
  async function scoped(path: unknown, from: string, excludeRoot: boolean) {
    if (typeof path !== "string" || !path || /[\0*?]/u.test(path) || path.startsWith("~") || /^[a-z][a-z0-9+.-]*:\/\//i.test(path) ||
      path.split(/[\\/]/u).includes("..")) return false;
    const absolute = resolve(from, path);
    if ((!within(cwd, absolute) && !within(root, absolute)) ||
      (excludeRoot && (relative(cwd, absolute) === "" || relative(root, absolute) === ""))) return false;
    const actual = await existingPath(absolute);
    return actual !== undefined && within(root, actual) && (!excludeRoot || relative(root, actual) !== "");
  }
  return await scoped(base, cwd, false) && (await Promise.all(paths.map((path) => scoped(path, base, edit)))).every(Boolean);
}

function filePaths(call: ToolCall, raw: Record<string, unknown>, cwd: string): unknown[] {
  const locations = call.locations?.map(({ path }) => path) ?? [];
  const changes = call.fileChanges ?? [];
  if (changes.some(({ kind }) => kind === "delete")) return [];
  // Codex locations are source paths for a rename, and some diffs can be
  // omitted by the adapter. Require matching add/update evidence for its batch edits.
  if (call.kind === "edit" && (call.title === "Edit files" || call.title === "Editing files")) {
    const ids = new Set(changes.map(({ path }) => resolve(cwd, path)));
    if (!locations.length || changes.some(({ kind }) => kind !== "add" && kind !== "update") ||
      locations.some((path) => !ids.has(resolve(cwd, path))) ||
      ids.size !== new Set(locations.map((path) => resolve(cwd, path))).size) return [];
  }
  return [...locations, ...changes.map(({ path }) => path), ...pathFields.flatMap((key) => {
    const value = raw[key];
    return value === undefined ? [] : Array.isArray(value) ? value : [value];
  })];
}

function commandInput(call: ToolCall, raw: Record<string, unknown>): Record<string, unknown> {
  if (call.name === "run_command" && typeof raw.CommandLine === "string" &&
    Object.keys(raw).every((key) => ["CommandLine", "Cwd", "WaitMsBeforeAsync", "toolSummary"].includes(key))) {
    return { command: raw.CommandLine, cwd: raw.Cwd };
  }
  return raw;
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

function packageScript(program: string, [verb, name, ...extra]: string[]): string | undefined {
  if (program !== "pnpm" && program !== "npm" && program !== "yarn") return;
  if (verb === "run" && name && !extra.length && /^[a-z0-9][a-z0-9_:.-]*$/iu.test(name) &&
    !/^(?:install|add|remove|update|upgrade|publish|unpublish|push|deploy|release|exec|dlx|link|unlink|login|logout)(?:$|[:.-])/iu.test(name)) {
    return name;
  }
  // Shorthand resolves package manager built-ins before scripts. Only known
  // local task aliases are eligible here. Explicit run has no such ambiguity.
  if (name === undefined && verb && (program === "npm" ? verb === "test"
    : /^(?:build|check|format:check|lint|test|typecheck|verify)(?::[a-z0-9_-]+)*$/u.test(verb))) return verb;
}

async function declaredScript(cwd: string, base: string, name: string): Promise<boolean> {
  const manifest = resolve(base, "package.json");
  if (!await scopedPaths(cwd, base, [manifest])) return false;
  try {
    if (!(await lstat(manifest)).isFile()) return false;
    const root = await realpath(cwd);
    const path = relative(root, await realpath(manifest)).split(sep).join("/");
    const [current, original] = await Promise.all([
      readFile(manifest, "utf8"),
      run("git", ["--no-pager", "show", "HEAD:" + path], { cwd: root, windowsHide: true, timeout: 5000 }),
    ]);
    const scripts = inputOf(inputOf(JSON.parse(current)).scripts);
    const trusted = inputOf(inputOf(JSON.parse(original.stdout)).scripts);
    return Object.hasOwn(scripts, name) && typeof scripts[name] === "string" && !!scripts[name].trim() &&
      [name, "pre" + name, "post" + name].every((key) => scripts[key] === trusted[key]);
  } catch {
    return false;
  }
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
  const script = packageScript(program, args);
  return !!script && await scopedPaths(cwd, base, locations) && declaredScript(cwd, base, script);
}

export async function roomCommandPrefix(call: ToolCall, cwd: string, mode: "readonly" | "edit"): Promise<string | undefined> {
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
    return "node " + JSON.stringify(scriptPath) + (workdir ? " (cwd " + JSON.stringify(workdir) + ")" : "");
  } catch {
    return;
  }
}

export async function automaticPermission(
  call: ToolCall, cwd: string, mode: "readonly" | "edit", mcpServer: string,
): Promise<"allow" | "deny" | undefined> {
  const prefix = "mcp_" + mcpServer + "_";
  if (call.mcp ? call.mcp.server === mcpServer && mcpTools.has(call.mcp.tool)
    : call.name?.startsWith(prefix) && mcpTools.has(call.name.slice(prefix.length))) return "allow";
  if (mode === "readonly" && ((call.kind && mutationKinds.has(call.kind)) || call.fileChanges?.length)) return "deny";
  if (call.kind === "execute") return await ordinaryCommand(call, cwd, mode) ? "allow" : undefined;
  if (call.kind !== "read" && call.kind !== "edit") return;

  const raw = inputOf(call.rawInput);
  if (call.rawInput != null && call.rawInput !== raw) return;
  if (raw.additionalPermissions || raw.url || raw.recursive || raw.force) return;
  const base = raw.cwd === undefined ? cwd : raw.cwd;
  if (typeof base !== "string" || !isAbsolute(base)) return;
  if (raw.command !== undefined || raw.argv !== undefined) return;
  const paths = filePaths(call, raw, base);
  if (paths.length && await scopedPaths(cwd, base, paths, call.kind === "edit")) return "allow";
}
