import { execFile } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { RoomFileContent, RoomFileDirectory, RoomFileSearch, RoomFileSource } from "@myharness/shared";
import { isProtectedPath, readProtectedManifest, WorktreeProtectionError } from "../git/worktree-environment.js";
import { HttpError } from "../runtime/inputs.js";

export const roomFileLimits = { bytes: 256 * 1024, pathBytes: 4096, depth: 64, entries: 512, scanned: 4096, matches: 128, queryBytes: 512 };
const run = promisify(execFile);
const languages: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx", ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  json: "json", jsonc: "json", yaml: "yaml", yml: "yaml", toml: "toml", xml: "xml", html: "html", htm: "html",
  css: "css", scss: "scss", less: "less", py: "python", go: "go", rs: "rust", java: "java", kt: "kotlin",
  c: "c", h: "c", cpp: "cpp", hpp: "cpp", cs: "csharp", swift: "swift", rb: "ruby", php: "php", sql: "sql",
  sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell", bat: "batch", cmd: "batch",
  vue: "html", svelte: "html", graphql: "graphql", proto: "protobuf", ini: "ini", conf: "text", properties: "text",
  txt: "text", log: "text", csv: "text", tsv: "text", diff: "diff", patch: "diff", svg: "xml",
};
const textNames = /^(?:Dockerfile(?:\..+)?|Makefile|LICENSE(?:\..+)?|NOTICE|README|\.gitignore|\.gitattributes|\.gitmodules|\.gitkeep|\.dockerignore|\.editorconfig|\.prettierrc|\.eslintrc|\.eslintignore|\.npmrc|\.nvmrc|\.yarnrc|\.env\.(?:example|sample|template))$/iu;

function fileFormat(path: string): Pick<RoomFileContent, "format" | "language"> | undefined {
  const name = path.split("/").at(-1)!;
  const extension = name.split(".").at(-1)!.toLowerCase();
  if (extension === "md" || extension === "markdown") return { format: "markdown" };
  const language = Object.hasOwn(languages, extension) ? languages[extension] : textNames.test(name) ? "text" : undefined;
  return language ? { format: "code", language } : undefined;
}

export function roomFileSource(input: string | null): RoomFileSource {
  if (input === null || input === "repo") return "repo";
  if (input === "task") return "task";
  throw new HttpError(400, "source must be repo or task");
}

export function roomFilePathParts(path: string, content = false): string[] {
  if (Buffer.byteLength(path) > roomFileLimits.pathBytes || /\p{Cc}/u.test(path) || /[\\:]/u.test(path) || isAbsolute(path)) {
    throw new HttpError(400, "Invalid relative file path");
  }
  if (!path && !content) return [];
  const parts = path.split("/");
  if (parts.length > roomFileLimits.depth || parts.some((part) => !part || part === "." || part === "..")) {
    throw new HttpError(400, "Invalid relative file path");
  }
  if (parts.some((part) => part.toLowerCase() === ".git")) throw new HttpError(403, "Git metadata is not available");
  return parts;
}

export function roomFileError(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof WorktreeProtectionError) throw new HttpError(409, "Cannot verify protected workspace files");
  switch ((error as NodeJS.ErrnoException).code) {
    case "ENOENT": throw new HttpError(404, "File or directory not found");
    case "EACCES":
    case "EPERM": throw new HttpError(403, "File access is denied");
    case "ENOTDIR":
    case "ELOOP": throw new HttpError(409, "File path changed");
    case "EINVAL":
    case "ENAMETOOLONG": throw new HttpError(400, "Invalid file path");
    case "ABORT_ERR": throw new HttpError(409, "File request cancelled");
    default: throw error;
  }
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode && left.nlink === right.nlink;
}

function sameDirectories(left: Stats[], right: Stats[]): boolean {
  return left.length === right.length && left.every((info, index) => {
    const current = right[index]!;
    return sameFile(info, current) && info.mtimeMs === current.mtimeMs && info.ctimeMs === current.ctimeMs;
  });
}

async function inspectPath(root: string, parts: string[], content = false) {
  let target = root;
  let info = await lstat(root);
  if (!info.isDirectory() || await realpath(root) !== root) throw new HttpError(403, "Root is not a real directory");
  const directories = [info];
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    info = await lstat(target);
    const lastFile = content && index === parts.length - 1;
    if (lastFile ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) {
      throw new HttpError(403, "Only real directories and single-link regular files are available");
    }
    if (!lastFile && await lstat(join(target, ".git")).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    })) throw new HttpError(403, "Nested repositories are not available");
    if (!lastFile) directories.push(info);
  }
  const canonical = await realpath(target);
  const within = relative(root, canonical);
  if (canonical !== target || isAbsolute(within) || within.split(sep).includes("..")) {
    throw new HttpError(403, "File path leaves its root");
  }
  return { target, info, directories };
}

async function gitPaths(
  root: string, args: string[], signal?: AbortSignal, input?: string, onOutputLimit?: (partial: string) => string,
): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" });
  const pending = run("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: root, env, windowsHide: true, maxBuffer: 1024 * 1024, timeout: 5000, signal,
  });
  pending.child.stdin?.end(input);
  try {
    return (await pending).stdout;
  } catch (error) {
    if (args[0] === "check-ignore" && (error as { code?: number }).code === 1) return "";
    if ((error as { code?: string }).code === "ABORT_ERR") throw error;
    const limited = error as { code?: string; stdout?: string };
    if (onOutputLimit && limited.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && typeof limited.stdout === "string") {
      return onOutputLimit(limited.stdout);
    }
    throw new HttpError(409, "Cannot verify Git file visibility");
  }
}

async function metadataRoots(root: string, signal?: AbortSignal): Promise<string[]> {
  const output = await gitPaths(root, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], signal);
  return Promise.all(output.trimEnd().split(/\r?\n/u).map((path) => realpath(path)));
}

function inMetadata(metadata: string[], target: string): boolean {
  return metadata.some((root) => {
    const suffix = relative(root, target);
    return !isAbsolute(suffix) && !suffix.split(sep).includes("..");
  });
}

async function visiblePaths(root: string, paths: string[], protectedPaths: readonly string[], signal?: AbortSignal): Promise<Set<string>> {
  paths = paths.filter((path) => !isProtectedPath(path, protectedPaths));
  const visible = new Set<string>();
  for (let start = 0; start < paths.length;) {
    let end = start;
    let bytes = 0;
    while (end < paths.length && bytes + Buffer.byteLength(paths[end]!) + 32 <= 32 * 1024) {
      bytes += Buffer.byteLength(paths[end]!) + 32;
      end++;
    }
    const batch = paths.slice(start, end);
    const hidden = batch.filter((path) => path.split("/").some((part) => part.startsWith(".")));
    const [trackedOutput, ignoredOutput] = await Promise.all([
      hidden.length ? gitPaths(root, ["ls-files", "--cached", "-z", "--", ...hidden.map((path) => ":(literal)" + path)], signal) : "",
      gitPaths(root, ["check-ignore", "--no-index", "-z", "--stdin"], signal, batch.join("\0") + "\0"),
    ]);
    const tracked = trackedOutput.split("\0").filter(Boolean);
    const ignored = new Set(ignoredOutput.split("\0").filter(Boolean));
    for (const path of batch) {
      if (!ignored.has(path) && (!hidden.includes(path) || tracked.some((file) => file === path || file.startsWith(path + "/")))) {
        visible.add(path);
      }
    }
    start = end;
  }
  return visible;
}

async function visibleFile(root: string, path: string, signal?: AbortSignal) {
  const parts = roomFilePathParts(path, true);
  signal?.throwIfAborted();
  const before = await inspectPath(root, parts, true);
  const metadata = await metadataRoots(root, signal);
  if (inMetadata(metadata, before.target)) throw new HttpError(403, "Git metadata is not available");
  const protectedPaths = await readProtectedManifest(metadata[0]!);
  if (!(await visiblePaths(root, [path], protectedPaths, signal)).has(path)) throw new HttpError(403, "File is not visible");
  return { parts, before, protectedPaths };
}

export async function validateRoomFileReference(root: string, path: string, signal?: AbortSignal): Promise<void> {
  const { parts, before } = await visibleFile(root, path, signal);
  const after = await inspectPath(root, parts, true);
  if (!sameDirectories(before.directories, after.directories) || !sameFile(before.info, after.info)) {
    throw new HttpError(409, "File changed during reference validation");
  }
  signal?.throwIfAborted();
}

function gitSearchPathspec(needle: string): string[] {
  // Git icase is byte-oriented. ASCII i/k can come from Unicode İ/K;
  // letters in other scripts can have separate case forms. Prefilter only
  // with a literal fragment whose Git matching cannot exclude a JS match.
  const fragments = needle.split(/(?:[ik]|[^\x20-\x7e\p{Script=Han}])+/u);
  const literal = fragments.reduce((longest, part) => part.length > longest.length ? part : longest, "");
  return literal ? [":(icase)*" + literal.replace(/[\\*?\[\]]/gu, "\\$&") + "*"] : [];
}

export async function searchRoomFiles(
  root: string, source: RoomFileSource, query: string, signal?: AbortSignal,
): Promise<RoomFileSearch> {
  const needle = query.trim().toLowerCase();
  if (!needle || Buffer.byteLength(query) > roomFileLimits.queryBytes || /\p{Cc}/u.test(query)) {
    throw new HttpError(400, "Invalid file search query");
  }
  signal?.throwIfAborted();
  const before = await inspectPath(root, []);
  const metadata = await metadataRoots(root, signal);
  if (inMetadata(metadata, before.target)) throw new HttpError(403, "Git metadata is not available");
  const protectedPaths = await readProtectedManifest(metadata[0]!);
  let truncated = false;
  const listed = await gitPaths(root,
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...gitSearchPathspec(needle)],
    signal, undefined, (partial) => {
      truncated = true;
      return partial.slice(0, partial.lastIndexOf("\0") + 1);
    });
  const names = new Set<string>();
  for (const path of listed.split("\0")) {
    if (!path.toLowerCase().includes(needle) || names.has(path) || isProtectedPath(path, protectedPaths)) continue;
    try {
      roomFilePathParts(path, true);
    } catch (error) {
      if (error instanceof HttpError) continue;
      throw error;
    }
    if (names.size === roomFileLimits.scanned) {
      truncated = true;
      break;
    }
    names.add(path);
  }
  const candidates = [...names].sort((left, right) => left.localeCompare(right));
  const visible = await visiblePaths(root, candidates, protectedPaths, signal);
  const paths: string[] = [];
  for (const path of candidates) {
    signal?.throwIfAborted();
    if (!visible.has(path)) continue;
    try {
      const file = await inspectPath(root, roomFilePathParts(path, true), true);
      if (inMetadata(metadata, file.target)) continue;
      if (paths.length === roomFileLimits.matches) {
        truncated = true;
        break;
      }
      paths.push(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (!(error instanceof HttpError) || error.status !== 403)) {
        throw error;
      }
    }
  }
  const confirmed = await visiblePaths(root, paths, protectedPaths, signal);
  const after = await inspectPath(root, []);
  if (!sameDirectories(before.directories, after.directories)) throw new HttpError(409, "File root changed during search");
  return { source, root, paths: paths.filter((path) => confirmed.has(path)), truncated };
}

export async function readRoomDirectory(root: string, source: RoomFileSource, path: string, signal?: AbortSignal): Promise<RoomFileDirectory> {
  const parts = roomFilePathParts(path);
  const before = await inspectPath(root, parts);
  const metadata = await metadataRoots(root, signal);
  if (inMetadata(metadata, before.target)) throw new HttpError(403, "Git metadata is not available");
  const protectedPaths = await readProtectedManifest(metadata[0]!);
  if (path && !(await visiblePaths(root, [path], protectedPaths, signal)).has(path)) throw new HttpError(403, "Directory is not visible");
  const candidates: RoomFileDirectory["entries"] = [];
  let scanned = 0;
  let truncated = false;
  const directory = await opendir(before.target);
  for await (const entry of directory) {
    signal?.throwIfAborted();
    if (++scanned > roomFileLimits.scanned) { truncated = true; break; }
    if (entry.name.toLowerCase() === ".git" || /[\\:\p{Cc}]/u.test(entry.name)) continue;
    if (inMetadata(metadata, join(before.target, entry.name))) continue;
    const child = [...parts, entry.name].join("/");
    if (Buffer.byteLength(child) > roomFileLimits.pathBytes || parts.length >= roomFileLimits.depth || isProtectedPath(child, protectedPaths)) continue;
    const info = await lstat(join(before.target, entry.name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isDirectory()) candidates.push({ name: entry.name, path: child, kind: "directory" });
    else if (info?.isFile() && info.nlink === 1) {
      candidates.push({ name: entry.name, path: child, kind: "file", size: info.size,
        previewable: info.size <= roomFileLimits.bytes && !!fileFormat(child) });
    }
  }
  const visible = await visiblePaths(root, candidates.map(({ path: child }) => child), protectedPaths, signal);
  const entries = candidates.filter(({ path: child }) => visible.has(child)).sort((left, right) =>
    Number(right.kind === "directory") - Number(left.kind === "directory") || left.name.localeCompare(right.name));
  const after = await inspectPath(root, parts);
  if (!sameDirectories(before.directories, after.directories)) throw new HttpError(409, "Directory changed during listing");
  return { root, source, path, parent: parts.length ? parts.slice(0, -1).join("/") : undefined,
    entries: entries.slice(0, roomFileLimits.entries), truncated: truncated || entries.length > roomFileLimits.entries };
}

export async function readRoomFile(root: string, source: RoomFileSource, path: string, signal?: AbortSignal): Promise<RoomFileContent> {
  const { parts, before, protectedPaths } = await visibleFile(root, path, signal);
  const format = fileFormat(path);
  if (!format) throw new HttpError(415, "This file type cannot be previewed");
  if (before.info.size > roomFileLimits.bytes) throw new HttpError(413, "File exceeds the 256 KiB preview limit");
  const handle = await open(before.target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(before.info, opened) ||
      before.info.size !== opened.size || before.info.mtimeMs !== opened.mtimeMs || before.info.ctimeMs !== opened.ctimeMs) {
      throw new HttpError(409, "File changed before reading");
    }
    const buffer = Buffer.alloc(roomFileLimits.bytes + 1);
    let size = 0;
    while (size < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > roomFileLimits.bytes) throw new HttpError(413, "File exceeds the 256 KiB preview limit");
    const after = await inspectPath(root, parts, true);
    const current = await handle.stat();
    if (!sameDirectories(before.directories, after.directories) ||
      !sameFile(opened, after.info) || !sameFile(opened, current) || current.size !== size ||
      opened.size !== current.size || opened.mtimeMs !== current.mtimeMs || opened.ctimeMs !== current.ctimeMs) {
      throw new HttpError(409, "File changed during reading");
    }
    if (!(await visiblePaths(root, [path], protectedPaths, signal)).has(path)) throw new HttpError(409, "File visibility changed");
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)); }
    catch { throw new HttpError(415, "Binary or non-UTF-8 files cannot be previewed"); }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) throw new HttpError(415, "Binary files cannot be previewed");
    return { root, source, path, size, text, ...format };
  } finally {
    await handle.close();
  }
}
