import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { join } from "node:path";
import type { RoomFileContent, RoomFileDirectory, RoomFileSearch, RoomFileSource } from "@myharness/shared";
import { isProtectedPath, readProtectedManifest } from "../git/worktree-environment.js";
import { HttpError } from "../errors.js";
import { folderGitScope, gitPaths, hiddenPath, ignoredPaths, inMetadata, inspectPath, metadataRoots, roomFilePathParts,
  roomFileLimits, sameFile, visibleFile, visiblePaths } from "../runtime/room-files.js";

export { roomFileError, roomFileSource, validateRoomFileReference } from "../runtime/room-files.js";
export { roomFilePathParts, roomFileLimits };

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

function gitSearchPathspec(needle: string): string[] {
  // Git icase is byte-oriented. ASCII i/k can come from Unicode İ/K;
  // letters in other scripts can have separate case forms. Prefilter only
  // with a literal fragment whose Git matching cannot exclude a JS match.
  const fragments = needle.split(/(?:[ik]|[^\x20-\x7e\p{Script=Han}])+/u);
  const literal = fragments.reduce((longest, part) => part.length > longest.length ? part : longest, "");
  return literal ? [":(icase)*" + literal.replace(/[\\*?\[\]]/gu, "\\$&") + "*"] : [];
}

async function searchFolder(root: string, source: RoomFileSource, needle: string, signal?: AbortSignal): Promise<RoomFileSearch> {
  const paths: string[] = [];
  const pending = [""];
  let scanned = 0;
  let truncated = false;
  for (const dir of pending) {
    signal?.throwIfAborted();
    const scope = await folderGitScope(root, dir ? dir.split("/") : []);
    if (scope) {
      // 在仓库边界复用 git ls-files，避免逐级扫描依赖和构建目录。
      const result = await searchRoomFiles(scope.directory, source, needle, signal);
      truncated ||= result.truncated;
      for (const file of result.paths) {
        const path = dir ? dir + "/" + file : file;
        if (path.split("/").length <= roomFileLimits.depth && Buffer.byteLength(path) <= roomFileLimits.pathBytes) paths.push(path);
        if (paths.length === roomFileLimits.matches) break;
      }
    } else {
      const listing = await listDirectory(root, source, dir, signal, true);
      truncated ||= listing.truncated;
      for (const entry of listing.entries) {
        if (++scanned > roomFileLimits.scanned) break;
        if (entry.kind === "directory") pending.push(entry.path);
        else if (entry.path.toLowerCase().includes(needle)) paths.push(entry.path);
        if (paths.length === roomFileLimits.matches) break;
      }
    }
    if (scanned >= roomFileLimits.scanned || paths.length === roomFileLimits.matches) {
      truncated = true;
      break;
    }
  }
  return { source, root, paths, truncated };
}

export async function searchRoomFiles(
  root: string, source: RoomFileSource, query: string, signal?: AbortSignal, folder = false,
): Promise<RoomFileSearch> {
  const needle = query.trim().toLowerCase();
  if (!needle || Buffer.byteLength(query) > roomFileLimits.queryBytes || /\p{Cc}/u.test(query)) {
    throw new HttpError(400, "Invalid file search query");
  }
  signal?.throwIfAborted();
  if (folder) return searchFolder(root, source, needle, signal);
  const before = await inspectPath(root, []);
  const metadata = await metadataRoots(root, signal);
  if (inMetadata(metadata, before.target)) throw new HttpError(403, "Git metadata is not available");
  const protectedPaths = await readProtectedManifest(metadata[0]!);
  let truncated = false;
  const listed = await gitPaths(root,
    ["ls-files", "-t", "--cached", "--others", "--exclude-standard", "-z", "--", ...gitSearchPathspec(needle)],
    signal, undefined, (partial) => {
      truncated = true;
      return partial.slice(0, partial.lastIndexOf("\0") + 1);
    });
  const names = new Set<string>();
  for (const entry of listed.split("\0")) {
    const path = entry.slice(2);
    if (!path || entry.startsWith("? ") && hiddenPath(path)) continue;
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
  const ignored = await ignoredPaths(root, candidates, signal);
  const paths: string[] = [];
  for (const path of candidates) {
    signal?.throwIfAborted();
    if (ignored.has(path)) continue;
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
  return { source, root, paths, truncated };
}

export async function searchRoomFilesAcross(
  projects: ReadonlyArray<{ project: string; projectName: string; root: string; folder?: boolean }>, source: RoomFileSource, query: string, signal?: AbortSignal,
): Promise<RoomFileSearch> {
  if (!projects.length) throw new HttpError(404, "Workspace has no projects");
  const hits: NonNullable<RoomFileSearch["hits"]> = [];
  let truncated = false;
  for (const project of projects) {
    signal?.throwIfAborted();
    const result = await searchRoomFiles(project.root, source, query, signal, project.folder);
    truncated ||= result.truncated;
    for (const path of result.paths) {
      if (hits.length >= roomFileLimits.matches) { truncated = true; break; }
      hits.push({ project: project.project, projectName: project.projectName, path });
    }
  }
  return { source, root: projects[0]!.root, paths: hits.map(({ path }) => path), hits, truncated };
}

export async function readRoomDirectory(root: string, source: RoomFileSource, path: string, signal?: AbortSignal, folder = false): Promise<RoomFileDirectory> {
  if (folder) {
    const parts = roomFilePathParts(path);
    const scope = await folderGitScope(root, parts);
    if (scope) {
      const subpath = scope.prefix ? path.slice(scope.prefix.length + 1) : path;
      const result = await listDirectory(scope.directory, source, subpath, signal, false);
      if (!scope.prefix) return result;
      return { ...result, root, path, parent: parts.slice(0, -1).join("/"),
        entries: result.entries.map(entry => ({ ...entry, path: scope.prefix + "/" + entry.path })) };
    }
  }
  return listDirectory(root, source, path, signal, folder);
}

async function listDirectory(root: string, source: RoomFileSource, path: string, signal: AbortSignal | undefined, folder: boolean): Promise<RoomFileDirectory> {
  const parts = roomFilePathParts(path);
  const before = await inspectPath(root, parts);
  const metadata = folder ? [] : await metadataRoots(root, signal);
  if (inMetadata(metadata, before.target)) throw new HttpError(403, "Git metadata is not available");
  const protectedPaths = folder ? [] : await readProtectedManifest(metadata[0]!);
  const candidates: RoomFileDirectory["entries"] = [];
  let scanned = 0;
  let truncated = false;
  const directory = await opendir(before.target);
  for await (const entry of directory) {
    signal?.throwIfAborted();
    if (++scanned > roomFileLimits.scanned) { truncated = true; break; }
    if (folder && entry.name.startsWith(".")) continue;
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
  const paths = candidates.map(({ path: child }) => child);
  if (path) paths.push(path);
  const visible = folder ? new Set(paths) : await visiblePaths(root, paths, protectedPaths, signal);
  if (path && !visible.has(path)) throw new HttpError(403, "Directory is not visible");
  const entries = candidates.filter(({ path: child }) => visible.has(child)).sort((left, right) =>
    Number(right.kind === "directory") - Number(left.kind === "directory") || left.name.localeCompare(right.name));
  return { root, source, path, parent: parts.length ? parts.slice(0, -1).join("/") : undefined,
    entries: entries.slice(0, roomFileLimits.entries), truncated: truncated || entries.length > roomFileLimits.entries };
}

export async function readRoomFile(root: string, source: RoomFileSource, path: string, signal?: AbortSignal, folder = false): Promise<RoomFileContent> {
  const before = await visibleFile(root, path, signal, folder);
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
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)); }
    catch { throw new HttpError(415, "Binary or non-UTF-8 files cannot be previewed"); }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) throw new HttpError(415, "Binary files cannot be previewed");
    return { root, source, path, size, text, ...format };
  } finally {
    await handle.close();
  }
}
