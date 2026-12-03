import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, normalize, parse, relative, sep } from "node:path";
import type { KnowledgeDoc, KnowledgeImportResult, MemoryContext, MemoryScope } from "@myharness/shared";
import { HttpError } from "../runtime/inputs.js";
import { chunkKnowledge, knowledgeSummary } from "./markdown-chunker.js";
import type { KnowledgeDocInput, Store } from "./store.js";

export const knowledgeImportLimits = { depth: 16, entries: 4096, files: 256, bytes: 512 * 1024, totalBytes: 8 * 1024 * 1024 };
const textExtensions = new Set([".md", ".markdown", ".txt"]);
const windows = process.platform === "win32";
const separators = windows ? /[\\/]+/u : /\/+/u;
const pathControls = /\p{Cc}/u;
const binaryText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]/u;
const inputFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

interface ImportTarget extends MemoryContext {
  scope: MemoryScope;
  tags: string[];
}

interface FileIdentity {
  path: string;
  info: BigIntStats;
}

interface SourceFile {
  sourcePath: string;
  text: string;
}

const emptyCounts = (): KnowledgeImportResult => ({ imported: 0, updated: 0, unchanged: 0, deleted: 0 });

function gitComponent(name: string): boolean {
  return name.replace(windows ? /[. ]+$/u : /$/u, "").toLowerCase() === ".git";
}

function pathParts(path: string): string[] {
  return path.slice(parse(path).root.length).split(separators).filter(Boolean);
}

function samePath(left: string, right: string): boolean {
  return windows ? normalize(left).toLowerCase() === normalize(right).toLowerCase() : left === right;
}

function assertNoMetadata(path: string): void {
  if (pathParts(path).some(gitComponent)) throw new HttpError(403, "Git metadata cannot be imported");
}

function assertAbsolutePath(path: string): void {
  if (!isAbsolute(path) || Buffer.byteLength(path) > 4096 || pathControls.test(path) ||
      windows && (!/^[a-z]:[\\/]/iu.test(path) || /:/u.test(path.slice(2)))) {
    throw new HttpError(400, "Select a local absolute file or directory");
  }
  assertNoMetadata(path);
  if (pathParts(path).some((part) => part === "." || part === ".." || windows && /[. ]$/u.test(part))) {
    throw new HttpError(400, "Select a path without parent components or filesystem aliases");
  }
}

function changed(): HttpError {
  return new HttpError(409, "Import source changed during the scan. Try again.");
}

function limited(message: string): never {
  throw new HttpError(413, message);
}

function checkPathInfo(info: BigIntStats) {
  if (info.isSymbolicLink() || info.isFile() && info.nlink !== 1n) {
    throw new HttpError(403, "Linked files and directories cannot be imported");
  }
}

async function inspectPath(path: string): Promise<FileIdentity> {
  const info = await lstat(path, { bigint: true });
  checkPathInfo(info);
  const resolved = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw changed();
    throw error;
  });
  assertNoMetadata(resolved);
  if (!samePath(path, resolved)) throw new HttpError(403, "Linked files and directories cannot be imported");
  return { path: resolved, info };
}

function sameIdentity(left: BigIntStats, right: BigIntStats, content: boolean): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode && left.nlink === right.nlink &&
    (!content || left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs);
}

async function verify(identity: FileIdentity, content: boolean): Promise<void> {
  const current = await inspectPath(identity.path);
  if (!sameIdentity(identity.info, current.info, content)) throw changed();
}

async function choosePath(input: string, allowMissing: boolean): Promise<{ selected?: FileIdentity; ancestors: FileIdentity[] }> {
  assertAbsolutePath(input);
  const root = normalize(parse(input).root);
  let target = await inspectPath(root);
  const ancestors: FileIdentity[] = [];
  for (const part of pathParts(input)) {
    if (!target.info.isDirectory()) throw new HttpError(409, "A parent component is no longer a directory");
    ancestors.push(target);
    const candidate = join(target.path, part);
    try {
      target = await inspectPath(candidate);
    } catch (error) {
      if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      for (const ancestor of ancestors) await verify(ancestor, false);
      if (await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      })) throw changed();
      return { ancestors };
    }
  }
  return { selected: target, ancestors };
}

function checkedText(text: string): string {
  if (Buffer.byteLength(text) > knowledgeImportLimits.bytes) limited("Knowledge text is larger than 512 KiB");
  if (binaryText.test(text)) throw new HttpError(400, "Knowledge text must be UTF-8 text");
  return text;
}

async function readFile(entry: FileIdentity, signal: AbortSignal): Promise<{ file: SourceFile; bytes: number }> {
  if (!entry.info.isFile()) throw new HttpError(400, "Select a regular Markdown or text file");
  if (entry.info.size > BigInt(knowledgeImportLimits.bytes)) limited("A knowledge file is larger than 512 KiB");
  const handle = await open(entry.path, inputFlags);
  const buffer = Buffer.allocUnsafe(knowledgeImportLimits.bytes + 1);
  let size = 0;
  try {
    if (!sameIdentity(entry.info, await handle.stat({ bigint: true }), true)) throw changed();
    while (size < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size === buffer.length) limited("A knowledge file is larger than 512 KiB");
    if (!sameIdentity(entry.info, await handle.stat({ bigint: true }), true)) throw changed();
    await verify(entry, true);
  } finally {
    await handle.close();
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
  } catch {
    throw new HttpError(400, "Knowledge files must be UTF-8 text");
  }
  return { file: { sourcePath: entry.path, text: checkedText(text) }, bytes: size };
}

async function scanImport(input: string, signal: AbortSignal, resync = false): Promise<{ root?: string; files: SourceFile[] }> {
  try {
    signal.throwIfAborted();
    const { selected, ancestors } = await choosePath(input, resync);
    if (!selected) return { files: [] };
    if (resync && !selected.info.isFile()) throw new HttpError(409, "The original source is no longer a file");

    const files: SourceFile[] = [];
    const inspected: FileIdentity[] = [];
    let entries = 0;
    let bytes = 0;
    async function scan(entry: FileIdentity, depth: number) {
      signal.throwIfAborted();
      if (entry.info.isDirectory()) {
        if (depth > knowledgeImportLimits.depth) limited("Import directory is deeper than 16 levels");
        inspected.push(entry);
        for await (const child of await opendir(entry.path)) {
          signal.throwIfAborted();
          if (++entries > knowledgeImportLimits.entries) limited("Import contains more than 4096 entries");
          if (gitComponent(child.name)) continue;
          if (pathControls.test(child.name)) throw new HttpError(400, "An import path contains invalid characters");
          if (!child.isDirectory() && !child.isSymbolicLink() && !textExtensions.has(extname(child.name).toLowerCase())) continue;
          const current = await inspectPath(join(entry.path, child.name));
          const fromRoot = relative(selected!.path, current.path);
          if (!fromRoot || isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(".." + sep)) {
            throw new HttpError(403, "Import source leaves its selected root");
          }
          await scan(current, depth + 1);
        }
        return;
      }
      if (!textExtensions.has(extname(entry.path).toLowerCase())) {
        throw new HttpError(400, "Select a Markdown or text file");
      }
      if (files.length === knowledgeImportLimits.files) limited("Import contains more than 256 text files");
      const result = await readFile(entry, signal);
      bytes += result.bytes;
      if (bytes > knowledgeImportLimits.totalBytes) limited("Import is larger than 8 MiB");
      inspected.push(entry);
      files.push(result.file);
    }
    await scan(selected, 0);
    for (const entry of inspected) {
      signal.throwIfAborted();
      await verify(entry, true);
    }
    for (const ancestor of ancestors) await verify(ancestor, false);
    signal.throwIfAborted();
    files.sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));
    return { root: selected.info.isDirectory() ? selected.path : undefined, files };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (signal.aborted) throw changed();
    switch ((error as NodeJS.ErrnoException).code) {
      case "ENOENT": throw new HttpError(404, "Knowledge import path not found");
      case "EACCES":
      case "EPERM":
      case "ELOOP": throw new HttpError(403, "Cannot access the selected import path");
      case "ENOTDIR": throw changed();
      case "EINVAL":
      case "ENAMETOOLONG": throw new HttpError(400, "Invalid knowledge import path");
      default: throw error;
    }
  }
}

function draft(target: ImportTarget, text: string, title?: string, sourcePath?: string, importRoot?: string): KnowledgeDocInput {
  const extension = sourcePath ? extname(sourcePath) : "";
  const markdown = extension.toLowerCase() !== ".txt";
  const { firstHeading, sections } = chunkKnowledge(text, markdown);
  return {
    ...target,
    title: title ?? firstHeading ?? (sourcePath ? basename(sourcePath, extension) : "正文"),
    summary: knowledgeSummary(text, markdown),
    sourcePath,
    importRoot,
    contentHash: createHash("sha256").update(text).digest("hex"),
    sections,
  };
}

export function saveKnowledgeNote(store: Store, target: ImportTarget, title: string, text: string): KnowledgeDoc {
  if (!text.trim()) throw new HttpError(400, "Knowledge text is required");
  return store.putKnowledgeDoc(draft(target, checkedText(text), title)).doc;
}

export async function importKnowledgePath(store: Store, target: ImportTarget & { scope: "workspace" | "global" }, path: string,
  signal: AbortSignal): Promise<KnowledgeImportResult> {
  const { root, files } = await scanImport(path, signal);
  const counts = emptyCounts();
  const documents = files.map(({ text, sourcePath }) => draft(target, text, undefined, sourcePath, root));
  signal.throwIfAborted();
  return store.transaction(() => {
    for (const document of documents) counts[store.putKnowledgeDoc(document).status]++;
    if (root) counts.deleted = store.deleteMissingKnowledge(target, target.scope, root, files.map(({ sourcePath }) => sourcePath));
    return counts;
  });
}

export async function resyncKnowledgeDoc(store: Store, context: MemoryContext, docId: string, signal: AbortSignal): Promise<KnowledgeImportResult> {
  const source = store.getKnowledgeDocSource(context, docId);
  if (!source) throw new HttpError(404, "Memory document not found");
  if (source.scope === "room" || !source.sourcePath) throw new HttpError(409, "This document has no file source");
  const result = await scanImport(source.sourcePath, signal, true);
  const counts = emptyCounts();
  const file = result.files[0];
  const document = file ? draft({ scope: source.scope, workspaceId: source.workspaceId, roomId: source.roomId, tags: source.tags },
    file.text, undefined, source.sourcePath, source.importRoot) : undefined;
  signal.throwIfAborted();
  return store.transaction(() => {
    const current = store.getKnowledgeDocSource(context, docId);
    if (!current) throw new HttpError(404, "Memory document not found");
    if (current.sourcePath !== source.sourcePath || current.contentHash !== source.contentHash ||
        current.importRoot !== source.importRoot || JSON.stringify(current.tags) !== JSON.stringify(source.tags)) {
      throw new HttpError(409, "Memory document changed during resync");
    }
    if (document) counts[store.putKnowledgeDoc(document).status]++;
    else if (store.deleteKnowledgeDoc(context, docId)) counts.deleted = 1;
    return counts;
  });
}
