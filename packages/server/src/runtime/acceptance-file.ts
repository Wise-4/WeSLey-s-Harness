import { execFile } from "node:child_process";
import type {
  AcceptanceFileVersion, AcceptanceFileView, CommandSpec, GitSnapshot, RoomEvent, RoomRecord,
} from "@myharness/shared";
import { HttpError } from "../errors.js";
import { git, gitProcess } from "../git/git-guard.js";
import { isProtectedPath, readProtectedManifest } from "../git/worktree-environment.js";
import { checklistAcceptanceError, persistedAudit } from "./acceptance.js";
import { hiddenPath, ignoredPaths, metadataRoots, roomFileError, roomFileLimits, roomFilePathParts } from "./room-files.js";
import type { RoomRuntime } from "./room-runtime.js";

export interface AcceptanceFileInput {
  taskSourceEventId: number;
  revision: number;
  candidate: string;
  path: string;
}

interface AcceptanceBinding {
  room: RoomRecord;
  taskSourceEventId: number;
  revision: number;
  snapshot: GitSnapshot;
  finalCommitSha: string;
  currentEvent: RoomEvent;
  signature: string;
}

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  size: number;
}

const objectIdPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function conflict(message: string): never {
  throw new HttpError(409, message);
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function fullObjectId(value: unknown): value is string {
  return typeof value === "string" && objectIdPattern.test(value);
}

function commandSpec(value: unknown): CommandSpec | undefined {
  const command = objectRecord(value);
  if (!command || typeof command.command !== "string" || !command.command) return undefined;
  const args = command.args;
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === "string")) return undefined;
  const timeoutMs = command.timeoutMs;
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs))) return undefined;
  return { command: command.command, args, ...(timeoutMs !== undefined && { timeoutMs }) };
}

function sameCommand(left: unknown, right: unknown): boolean {
  const a = commandSpec(left);
  const b = commandSpec(right);
  return !!a && !!b && a.command === b.command && a.timeoutMs === b.timeoutMs &&
    a.args.length === b.args.length && a.args.every((arg, index) => arg === b.args[index]);
}

function checkExitCode(payload: Record<string, unknown>): number | undefined {
  if (payload.timedOut !== undefined && payload.timedOut !== false) return undefined;
  const raw = typeof payload.exitCode === "number" ? payload.exitCode : payload.code;
  return typeof raw === "number" && Number.isInteger(raw) ? raw : undefined;
}

function boundVerification(event: RoomEvent, roomId: string, taskSourceEventId: number, revision: number,
  tree: string, snapshot: GitSnapshot | undefined, command?: CommandSpec): Record<string, unknown> | undefined {
  if (event.roomId !== roomId || event.kind !== "test_result" || event.actorType !== "system") return undefined;
  const payload = objectRecord(event.payload);
  if (!payload || payload.taskSourceEventId !== taskSourceEventId || payload.acceptanceRevision !== revision) return undefined;
  if (!fullObjectId(payload.tree) || payload.tree !== tree) return undefined;
  // Older receipts only carry the verification tree. An explicit mismatch still rejects the receipt.
  if (payload.head != null && (!fullObjectId(payload.head) || (snapshot && payload.head !== snapshot.head))) return undefined;
  if (payload.indexTree != null && (!fullObjectId(payload.indexTree) || (snapshot && payload.indexTree !== snapshot.indexTree))) return undefined;
  if (!commandSpec(payload.command)) return undefined;
  if (command && !sameCommand(payload.command, command)) return undefined;
  return checkExitCode(payload) === 0 ? payload : undefined;
}

function bindAcceptance(runtime: RoomRuntime, roomId: string, input: AcceptanceFileInput): AcceptanceBinding {
  const room = runtime.getRoom(roomId);
  const state = room.taskState;
  const org = state.organization;
  const engine = org?.engineering;
  const result = engine?.result;
  const snapshot = result?.snapshot;
  const evidence = org?.evidence;
  if (!org || !engine || !result || result.kind !== "change" || !snapshot || !evidence) {
    conflict("No accepted engineering change is available for this room");
  }
  const taskSourceEventId = state.taskSourceEventId;
  if (taskSourceEventId === undefined || taskSourceEventId !== input.taskSourceEventId || engine.acceptanceRevision !== input.revision) {
    conflict("Task or acceptance revision changed; refresh before reading the file");
  }
  if (input.candidate !== snapshot.worktreeTree) conflict("Candidate does not match the current accepted change");
  const finalCommitSha = result.commit;
  if (!finalCommitSha || state.finalCommitSha !== finalCommitSha || !fullObjectId(finalCommitSha)) {
    conflict("Accepted commit does not match the current task");
  }
  if (state.lastAuditedTreeSha !== snapshot.worktreeTree) conflict("Accepted tree does not match the current task");
  if (!fullObjectId(snapshot.head) || !fullObjectId(snapshot.indexTree) || !fullObjectId(snapshot.worktreeTree)) {
    conflict("Accepted snapshot is invalid");
  }
  if (evidence.head !== snapshot.head || evidence.indexTree !== snapshot.indexTree || evidence.tree !== snapshot.worktreeTree) {
    conflict("Verification evidence does not match the accepted snapshot");
  }
  if (!Array.isArray(evidence.files) || !evidence.files.includes(input.path)) {
    throw new HttpError(403, "File is not part of the accepted change");
  }
  if (evidence.exitCode !== 0) conflict("Accepted verification did not succeed");
  const evidenceCommand = commandSpec(evidence.test);
  if (!evidenceCommand) conflict("The accepted verification command is invalid");

  const stored = persistedAudit({ store: runtime.store, roomId: room.id, workspaceId: room.workspaceId,
    taskSourceEventId: input.taskSourceEventId, acceptanceRevision: input.revision, candidate: snapshot, audit: engine.audit });
  if (!stored) conflict("The acceptance review original is unavailable or no longer matches this candidate");
  const { event: auditEvent, audit } = stored;
  const functional = audit.coverage && audit.coverage.functional;
  if (audit.verdict !== "pass" || !Array.isArray(audit.findings) || audit.findings.length !== 0 || !functional ||
      functional.status !== "passed") conflict("The acceptance review did not pass for this candidate");

  const evidenceIds = Array.isArray(result.evidenceEventIds) ? result.evidenceEventIds : [];
  if (!evidenceIds.length || evidenceIds.some(id => !Number.isSafeInteger(id) || id < 1)) {
    conflict("The acceptance evidence references are invalid");
  }
  if (!evidenceIds.includes(auditEvent.id)) conflict("The acceptance review original is not linked by the result");
  const events = runtime.store.roomEvents.eventsByIds(room.workspaceId, evidenceIds);
  if (events.size !== evidenceIds.length || [...events.values()].some(event => event.roomId !== room.id)) {
    conflict("The acceptance evidence references are unavailable in this room");
  }
  const currentEvent = [...events.values()]
    .filter(event => boundVerification(event, room.id, input.taskSourceEventId, input.revision,
      snapshot.worktreeTree, snapshot, evidenceCommand) !== undefined)
    .sort((left, right) => right.id - left.id)[0];
  if (!currentEvent) conflict("The accepted verification original is unavailable or no longer matches this candidate");
  if (checklistAcceptanceError({ acceptance: engine.acceptance, audit, auditEventId: auditEvent.id, store: runtime.store,
    context: { roomId: room.id, workspaceId: room.workspaceId, taskSourceEventId: input.taskSourceEventId,
      acceptanceRevision: input.revision, candidate: snapshot } })) conflict("The acceptance review is invalid");

  // Rebind after asynchronous reads, including the original audit and verification.
  const signature = [room.workspaceId, finalCommitSha, currentEvent.id, auditEvent.id].join(":");
  return { room, taskSourceEventId, revision: input.revision, snapshot, finalCommitSha, currentEvent, signature };
}

async function taskRoot(runtime: RoomRuntime, roomId: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  try {
    const state = runtime.getRoom(roomId).taskState;
    const pruned = !state.worktreePath && !!state.finalCommitSha && state.finalCommitSha === state.deliveredTaskSha;
    const root = await runtime.delivery.fileRoot(roomId, pruned ? "repo" : "task");
    signal?.throwIfAborted();
    return root;
  } catch (error) {
    if (signal?.aborted) throw new HttpError(409, "File request cancelled");
    if (error instanceof HttpError) throw error;
    roomFileError(error);
  }
}

async function readGit(root: string, args: string[], missingStatus: number, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  try {
    return await git(root, args, { isolated: true });
  } catch (error) {
    if (signal?.aborted) throw new HttpError(409, "File request cancelled");
    if (error instanceof HttpError) throw error;
    const code = (error as { code?: string | number }).code;
    if (code === "ABORT_ERR") throw new HttpError(409, "File request cancelled");
    if (code === "EACCES" || code === "EPERM") throw new HttpError(403, "File access is denied");
    if (typeof code === "number") {
      throw new HttpError(missingStatus, missingStatus === 404 ? "Verified Git object not found" : "Cannot read verified acceptance file");
    }
    throw new HttpError(409, "Cannot read verified acceptance file");
  }
}

async function readTreeEntry(root: string, tree: string, path: string, signal?: AbortSignal): Promise<TreeEntry | undefined> {
  if (!fullObjectId(tree)) conflict("Accepted snapshot is invalid");
  const output = await readGit(root, ["ls-tree", "-lz", tree, "--", ":(literal)" + path], 404, signal);
  const records = output.split("\0").filter(Boolean);
  if (!records.length) return undefined;
  if (records.length !== 1) conflict("Cannot read verified acceptance file");
  const record = records[0]!;
  const tab = record.indexOf("\t");
  if (tab < 0) conflict("Cannot read verified acceptance file");
  const [mode, type, oid, size, ...rest] = record.slice(0, tab).split(/ +/u);
  const name = record.slice(tab + 1);
  if (!mode || !type || !oid || rest.length || !fullObjectId(oid) || name !== path) {
    conflict("Cannot read verified acceptance file");
  }
  return { mode, type, oid, size: Number(size) };
}

function readBlob(root: string, oid: string, size: number, signal?: AbortSignal): Promise<Buffer> {
  if (!fullObjectId(oid)) conflict("Cannot read verified acceptance file");
  const command = gitProcess(root, ["cat-file", "blob", oid], { isolated: true });
  return new Promise<Buffer>((resolve, reject) => {
    execFile("git", command.args, { ...command.options, encoding: "buffer", maxBuffer: size + 1, signal }, (error, stdout) => {
      if (!error) {
        resolve(stdout);
        return;
      }
      const code = (error as { code?: string | number }).code;
      if (signal?.aborted || code === "ABORT_ERR") reject(new HttpError(409, "File request cancelled"));
      else if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new HttpError(413, "File exceeds the 256 KiB preview limit"));
      else if (code === "EACCES" || code === "EPERM") reject(new HttpError(403, "File access is denied"));
      else if (typeof code === "number") reject(new HttpError(404, "Verified Git object not found"));
      else reject(new HttpError(409, "Cannot read verified acceptance file"));
    });
  });
}

function decodeText(buffer: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new HttpError(415, "Binary or non-UTF-8 files cannot be previewed");
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) throw new HttpError(415, "Binary files cannot be previewed");
  if (text.startsWith("version https://git-lfs.github.com/spec/v1")) {
    throw new HttpError(415, "Git LFS pointer, not a CSV");
  }
  return text;
}

async function readVersion(root: string, tree: string, eventId: number, path: string,
  signal?: AbortSignal): Promise<AcceptanceFileVersion | undefined> {
  const entry = await readTreeEntry(root, tree, path, signal);
  if (!entry) return undefined;
  if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755")) {
    throw new HttpError(403, "Only regular files can be previewed");
  }
  const { size } = entry;
  if (!Number.isSafeInteger(size) || size < 0) conflict("Cannot read verified acceptance file");
  if (size > roomFileLimits.bytes) throw new HttpError(413, "File exceeds the 256 KiB preview limit");
  const buffer = await readBlob(root, entry.oid, size, signal);
  if (buffer.length !== size) conflict("Verified file changed while reading");
  return { tree, eventId, text: decodeText(buffer) };
}

async function verifyVisibility(root: string, path: string, signal?: AbortSignal): Promise<void> {
  try {
    const metadata = await metadataRoots(root, signal);
    const gitDir = metadata[0];
    if (!gitDir) conflict("Cannot verify file visibility");
    const protectedPaths = await readProtectedManifest(gitDir);
    if (isProtectedPath(path, protectedPaths)) throw new HttpError(403, "File is not visible");
    const ignored = await ignoredPaths(root, [path], signal);
    if (ignored.has(path)) throw new HttpError(403, "File is not visible");
  } catch (error) {
    if (signal?.aborted) throw new HttpError(409, "File request cancelled");
    if (error instanceof HttpError) throw error;
    roomFileError(error);
  }
}

async function requireTracked(root: string, indexTree: string, path: string, signal?: AbortSignal): Promise<void> {
  if (!fullObjectId(indexTree)) throw new HttpError(403, "File is not visible");
  const type = (await readGit(root, ["cat-file", "-t", indexTree], 409, signal)).trim();
  if (type !== "tree") conflict("Cannot verify file visibility");
  if (!await readTreeEntry(root, indexTree, path, signal)) throw new HttpError(403, "File is not visible");
}

async function assertAcceptedCommit(root: string, binding: AcceptanceBinding, signal?: AbortSignal): Promise<void> {
  const commit = await readGit(root, ["cat-file", "commit", binding.finalCommitSha], 404, signal);
  const [tree, parent] = commit.split("\n", 2);
  if (tree !== "tree " + binding.snapshot.worktreeTree || parent !== "parent " + binding.snapshot.head) {
    conflict("Accepted commit does not match the verified snapshot");
  }
}

async function readPreviousVersion(runtime: RoomRuntime, root: string, binding: AcceptanceBinding, path: string,
  signal?: AbortSignal): Promise<Pick<AcceptanceFileView, "previous" | "previousUnavailable">> {
  const candidates = runtime.store.roomEvents.acceptanceVerificationCandidates(binding.room.id, binding.taskSourceEventId,
    binding.revision, binding.currentEvent.id, binding.snapshot.worktreeTree);
  let selected: { event: RoomEvent; tree: string; indexTree?: string } | undefined;
  for (const event of candidates) {
    const payload = objectRecord(event.payload);
    if (!payload) continue;
    const tree = payload.tree;
    if (!fullObjectId(tree) || tree === binding.snapshot.worktreeTree) continue;
    if (!boundVerification(event, binding.room.id, binding.taskSourceEventId, binding.revision, tree, undefined)) continue;
    const indexTree = payload.indexTree;
    selected = { event, tree, ...(fullObjectId(indexTree) ? { indexTree } : {}) };
    break;
  }
  if (!selected) return {};
  const unavailable = (reason: NonNullable<AcceptanceFileView["previousUnavailable"]>["reason"]) =>
    ({ previousUnavailable: { eventId: selected.event.id, reason } });
  try {
    const treeType = (await readGit(root, ["cat-file", "-t", selected.tree], 404, signal)).trim();
    if (treeType !== "tree") return unavailable("missing");
    if (hiddenPath(path)) {
      if (!selected.indexTree) return unavailable("restricted");
      await requireTracked(root, selected.indexTree, path, signal);
    }
    const previous = await readVersion(root, selected.tree, selected.event.id, path, signal);
    return previous ? { previous } : unavailable("missing");
  } catch (error) {
    if (signal?.aborted || !(error instanceof HttpError)) throw error;
    return unavailable(error.status === 413 ? "too_large" : error.status === 415 ? "unsupported"
      : error.status === 403 ? "restricted" : "missing");
  }
}

export async function readAcceptanceFile(runtime: RoomRuntime, roomId: string, input: AcceptanceFileInput,
  signal?: AbortSignal): Promise<AcceptanceFileView> {
  if (!Number.isSafeInteger(input.taskSourceEventId) || input.taskSourceEventId < 1) throw new HttpError(400, "Invalid taskSourceEventId");
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) throw new HttpError(400, "Invalid revision");
  if (!fullObjectId(input.candidate)) throw new HttpError(400, "Invalid candidate tree");
  roomFilePathParts(input.path, true);

  const initial = bindAcceptance(runtime, roomId, input);
  if (!/\.csv$/iu.test(input.path)) throw new HttpError(403, "Only verified CSV files can be previewed");
  const root = await taskRoot(runtime, roomId, signal);


  let result: AcceptanceFileView | undefined;
  let failure: unknown;
  try {
    await assertAcceptedCommit(root, initial, signal);
    await verifyVisibility(root, input.path, signal);
    if (hiddenPath(input.path)) await requireTracked(root, initial.snapshot.indexTree, input.path, signal);
    const current = await readVersion(root, initial.snapshot.worktreeTree, initial.currentEvent.id, input.path, signal);
    if (!current) throw new HttpError(404, "Verified acceptance file not found");
    const previous = await readPreviousVersion(runtime, root, initial, input.path, signal);
    result = { taskSourceEventId: input.taskSourceEventId, revision: input.revision, path: input.path, current,
      ...previous };
  } catch (error) {
    failure = error;
  }

  const finalRoot = await taskRoot(runtime, roomId, signal);
  if (bindAcceptance(runtime, roomId, input).signature !== initial.signature) {
    conflict("Acceptance changed while reading the file");
  }
  if (finalRoot !== root) conflict("Task worktree changed while reading the file");
  if (failure) throw failure;
  return result!;
}
