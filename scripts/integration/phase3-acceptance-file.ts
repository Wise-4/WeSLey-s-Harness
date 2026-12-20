import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  AcceptanceEntry, AcceptanceFileView, RoomAcceptanceView, CommandSpec, EngineeringAudit, EngineeringResult, GitSnapshot, RoomEvent, RoomFileSource, RoomRecord,
} from "../../packages/shared/src/index.js";
import { commitAudited, createTaskWorktree, diff, git, snapshot } from "../../packages/server/src/git/git-guard.js";
import { writeProtectedManifest } from "../../packages/server/src/git/worktree-environment.js";
import { runCommand } from "../../packages/server/src/process/process-supervisor.js";
import { auditItemsEvidenceVersion, checklistAcceptanceError } from "../../packages/server/src/runtime/acceptance.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { roomFileLimits } from "../../packages/server/src/runtime/room-files.js";
import { Store } from "../../packages/server/src/storage/store.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import { startHttpServer } from "../../packages/server/src/transport/http-server.js";

const run = promisify(execFile);
const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-phase3-acceptance-file-")));
const repo = join(root, "repo");
const data = join(root, "state");
let store: Store | undefined;
let runtime: RoomRuntime | undefined;
let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;

async function execGit(cwd: string, ...args: string[]): Promise<string> {
  return (await run("git", args, { cwd, windowsHide: true })).stdout.trim();
}

try {
  await mkdir(repo);
  await execGit(repo, "init", "--initial-branch=main", "--template=");
  await execGit(repo, "config", "user.name", "Fixture");
  await execGit(repo, "config", "user.email", "fixture@example.invalid");
  await writeFile(join(repo, ".gitattributes"), "*.csv -text\nnormalized.csv text eol=crlf\n");
  await writeFile(join(repo, ".gitignore"), "ignored.csv\n");
  await writeFile(join(repo, "README.md"), "acceptance file fixture\n");
  await writeFile(join(repo, "verify.mjs"), [
    'import { readFileSync } from "node:fs";',
    'const text = readFileSync("export.csv", "utf8");',
    'const mode = process.argv[2] ?? "nonempty";',
    'console.log("export bytes", Buffer.byteLength(text), "has status", text.includes("status"));',
    'if (mode === "fail") process.exit(1);',
    'if (!text.trim()) process.exit(1);',
    "",
  ].join("\n"));
  await writeFile(join(repo, "export.csv"), "id,name\n0,base\n");
  await writeFile(join(repo, ".tracked-hidden.csv"), "tracked v0\n");
  await writeFile(join(repo, "ignored.csv"), "ignored v0\n");
  await writeFile(join(repo, "removed.csv"), "removed v0\n");
  await writeFile(join(repo, "large-previous.csv"), "base small\n");
  await writeFile(join(repo, "large-current.csv"), "base small\n");
  await writeFile(join(repo, "binary.csv"), "text\n");
  await writeFile(join(repo, "protected.csv"), "protected v0\n");
  await execGit(repo, "add", "--all");
  // A tracked file can later be covered by ignore rules. It must remain in the diff but out of preview.
  await execGit(repo, "add", "--force", "ignored.csv");
  await execGit(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Base fixture");
  const baseCommitSha = await execGit(repo, "rev-parse", "HEAD");

  await mkdir(data);
  const canonicalData = await realpath(data);
  store = new Store(join(canonicalData, "data.sqlite"));
  const mcp = new McpBridge();
  runtime = new RoomRuntime(store, canonicalData, mcp);
  const workspace = await runtime.registerWorkspace({ name: "Acceptance files", repoRoot: repo });

  const now = Date.now();
  const roomId = randomUUID();
  const room: RoomRecord = {
    id: roomId, workspaceId: workspace.id, title: "验收文件", status: "idle", createdAt: now, updatedAt: now,
    taskState: { roomId, mandateEpoch: 0, inboxGroup: "idle" },
  };
  store.rooms.createRoom(room);
  const requestEvent = store.roomEvents.appendEvent(room, {
    kind: "human_message", actorType: "human", actorId: "operator", contentText: "修复导出文件并核对 CSV 原件",
  });
  const taskSourceEventId = requestEvent.id;
  const acceptanceRevision = 1;

  const foreignRoomId = randomUUID();
  const foreignRoom: RoomRecord = {
    id: foreignRoomId, workspaceId: workspace.id, title: "其他房间", status: "idle", createdAt: now, updatedAt: now,
    taskState: { roomId: foreignRoomId, mandateEpoch: 0, inboxGroup: "idle" },
  };
  store.rooms.createRoom(foreignRoom);
  const foreignRequest = store.roomEvents.appendEvent(foreignRoom, {
    kind: "human_message", actorType: "human", actorId: "operator", contentText: "其他房间的委托",
  });

  const taskName = roomId + "-1";
  const taskBranch = "feat/myharness-" + roomId + "-1";
  const task = await createTaskWorktree(repo, join(canonicalData, "worktrees", taskName), taskBranch, baseCommitSha);
  const cwd = task.worktreePath;

  const nested = join(cwd, "nested");
  await mkdir(nested);
  await execGit(nested, "init", "--initial-branch=main", "--template=");
  await execGit(nested, "config", "user.name", "Fixture");
  await execGit(nested, "config", "user.email", "fixture@example.invalid");
  await writeFile(join(nested, "file.txt"), "nested repository\n");
  await execGit(nested, "add", "--all");
  await execGit(nested, "-c", "commit.gpgsign=false", "commit", "-m", "Nested fixture");

  let symlinkCreated = false;
  try {
    await symlink("export.csv", join(cwd, "linked.csv"), "file");
    symlinkCreated = true;
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }

  const verifyCommand: CommandSpec = { command: process.execPath, args: ["verify.mjs", "nonempty"], timeoutMs: 10_000 };
  const failedCommand: CommandSpec = { command: process.execPath, args: ["verify.mjs", "fail"], timeoutMs: 10_000 };
  const v1Text = "id,name\r\n1,\"Dawn, Jr.\"\r\n";
  const currentText = "\uFEFFid,name,status\r\n1,\"Dawn, Jr.\",ok\r\n2,\"multi\nline\",ok\r\n3,雪,ok\r\n";

  await writeFile(join(cwd, "export.csv"), v1Text);
  await writeFile(join(cwd, ".tracked-hidden.csv"), "tracked v1\n");
  await writeFile(join(cwd, "ignored.csv"), "ignored v1\n");
  await writeFile(join(cwd, "large-previous.csv"), "a".repeat(roomFileLimits.bytes + 1));
  await writeFile(join(cwd, "large-current.csv"), "small previous\n");
  await writeFile(join(cwd, "binary.csv"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
  await writeFile(join(cwd, "protected.csv"), "protected v1\n");
  const v1Snapshot = await snapshot(cwd);

  async function verifyTree(target: RoomRecord, refRoomId: string, taskId: number, revision: number,
    candidate: GitSnapshot, command: CommandSpec, label: string, legacy = false) {
    const check = await runCommand(command.command, command.args, { cwd, timeoutMs: 10_000 });
    assert.deepEqual(await snapshot(cwd), candidate, label + " must not change the candidate snapshot");
    const refId = randomUUID();
    const commit = await execGit(cwd, "commit-tree", "--no-gpg-sign", candidate.worktreeTree, "-p", baseCommitSha, "-m", label);
    await execGit(cwd, "update-ref", `refs/myharness/subtasks/${refRoomId}/${refId}`, commit);
    const event = store!.roomEvents.appendEvent(target, {
      kind: "test_result", actorType: "system", actorId: "daemon",
      contentText: JSON.stringify([command.command, ...command.args]) + " exit=" + check.code + "\n" + check.output,
      payload: {
        command, ...check, tree: candidate.worktreeTree, ...(!legacy && { head: candidate.head }), indexTree: candidate.indexTree,
        taskSourceEventId: taskId, acceptanceRevision: revision,
        history: { refId, exitCode: check.code, nodes: [] }, audience: "progress",
      },
    });
    return { event, check, refId, commit };
  }

  const v1Verification = await verifyTree(room, room.id, taskSourceEventId, acceptanceRevision, v1Snapshot, verifyCommand, "Verify v1", true);
  assert.equal(v1Verification.check.code, 0);
  assert.equal(v1Verification.check.timedOut, false);
  assert.equal(v1Verification.check.output.includes("has status false"), true);

  await writeFile(join(cwd, "export.csv"), "id,name\r\n1,\"Dawn, Jr.\"\r\n2,\"broken\"\r\n");
  const failedSnapshot = await snapshot(cwd);
  const failedVerification = await verifyTree(room, room.id, taskSourceEventId, acceptanceRevision, failedSnapshot, failedCommand, "Verify failed");
  assert.equal(failedVerification.check.code, 1);
  assert.equal(failedVerification.check.timedOut, false);

  await writeFile(join(cwd, "export.csv"), "id,name\r\nforeign\r\n");
  const foreignSnapshot = await snapshot(cwd);
  const foreignVerification = await verifyTree(foreignRoom, foreignRoom.id, foreignRequest.id, acceptanceRevision,
    foreignSnapshot, verifyCommand, "Verify foreign room");
  assert.equal(foreignVerification.check.code, 0);

  await writeFile(join(cwd, "export.csv"), "id,name\r\nwrong revision\r\n");
  const wrongRevisionSnapshot = await snapshot(cwd);
  const wrongRevisionVerification = await verifyTree(room, room.id, taskSourceEventId, acceptanceRevision + 1,
    wrongRevisionSnapshot, verifyCommand, "Verify wrong revision");
  assert.equal(wrongRevisionVerification.check.code, 0);

  await writeFile(join(cwd, "export.csv"), currentText);
  await rm(join(cwd, "removed.csv"));
  await writeFile(join(cwd, "large-previous.csv"), "small now\n");
  await writeFile(join(cwd, "large-current.csv"), "b".repeat(roomFileLimits.bytes + 1));
  await writeFile(join(cwd, "binary.csv"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
  await writeFile(join(cwd, "protected.csv"), "protected v2\n");
  await writeFile(join(cwd, "ignored.csv"), "ignored v2\n");
  await writeFile(join(cwd, ".tracked-hidden.csv"), "tracked v2\n");
  await writeFile(join(cwd, "only-current.csv"), "only current\n");
  await writeFile(join(cwd, ".hidden-untracked.csv"), "hidden untracked\n");
  await writeFile(join(cwd, "normalized.csv"), "id,name\r\n1,worktree\r\n");
  await writeFile(join(cwd, "pointer.csv"), "version https://git-lfs.github.com/spec/v1\noid sha256:" + "0".repeat(64) + "\nsize 500\n");
  const currentSnapshot = await snapshot(cwd);
  const currentVerification = await verifyTree(room, room.id, taskSourceEventId, acceptanceRevision, currentSnapshot, verifyCommand, "Verify current");
  assert.equal(currentVerification.check.code, 0);
  assert.equal(currentVerification.check.timedOut, false);
  assert.equal(currentVerification.check.output.includes("has status true"), true);

  await writeFile(join(cwd, "export.csv"), "id,name,status\r\n1,late,ok\r\n");
  const lateSnapshot = await snapshot(cwd);
  const lateVerification = await verifyTree(room, room.id, taskSourceEventId, acceptanceRevision, lateSnapshot, verifyCommand, "Verify after current");
  assert.equal(lateVerification.check.code, 0);
  assert(lateVerification.event.id > currentVerification.event.id);
  await writeFile(join(cwd, "export.csv"), currentText);
  assert.deepEqual(await snapshot(cwd), currentSnapshot);

  const actual = await diff(cwd, baseCommitSha, currentSnapshot);
  const changedFiles = new Set(actual.files);
  for (const path of ["export.csv", ".tracked-hidden.csv", "ignored.csv", "removed.csv", "large-previous.csv", "large-current.csv",
    "binary.csv", "protected.csv", "only-current.csv", ".hidden-untracked.csv", "nested"]) {
    assert(changedFiles.has(path), "diff must include " + path + ": " + JSON.stringify(actual.files));
  }
  if (symlinkCreated) assert(changedFiles.has("linked.csv"));
  assert(!changedFiles.has("README.md") && !changedFiles.has("verify.mjs"));

  const finalCommitSha = await commitAudited(cwd, currentSnapshot, "Acceptance fixture", taskBranch);
  assert.equal(await execGit(repo, "rev-parse", finalCommitSha + "^{tree}"), currentSnapshot.worktreeTree);
  assert.equal(await execGit(repo, "rev-parse", finalCommitSha + "^"), currentSnapshot.head);

  const currentBlob = await git(cwd, ["cat-file", "blob", currentSnapshot.worktreeTree + ":export.csv"], { isolated: true });
  assert(currentBlob.includes("id,name,status"));
  assert(currentBlob.includes("Dawn, Jr."));
  assert(currentBlob.includes("multi\nline"));
  assert(currentBlob.includes("雪"));

  const acceptance: AcceptanceEntry[] = [{ item: "导出文件包含 status 列", stage: "local" }];
  const audit: EngineeringAudit = {
    nodeId: "reviewer-1", snapshot: currentSnapshot, acceptanceRevision, verdict: "pass", summary: "导出文件已核对",
    findings: [],
    coverage: {
      functional: { status: "passed", detail: "实际导出的 Git 原件包含 status 列" },
      quality: { status: "passed", detail: "改动局部" },
      performance: { status: "unverified", detail: "未测性能" },
    },
    items: [{
      index: 0, item: "导出文件包含 status 列", stage: "local", status: "passed",
      observation: "实际读取 Git 原件，表头包含 id、name、status", evidenceEventIds: [currentVerification.event.id],
    }],
    environment: "local",
  };
  const auditEvent = store.roomEvents.appendEvent(room, {
    kind: "work_audit", actorType: "system", actorId: "daemon", contentText: audit.summary,
    payload: { ...audit, taskSourceEventId, itemsEvidenceVersion: auditItemsEvidenceVersion },
  });
  assert.equal(checklistAcceptanceError({ acceptance, audit, auditEventId: auditEvent.id, store,
    context: { roomId, workspaceId: workspace.id, taskSourceEventId, acceptanceRevision, candidate: currentSnapshot } }), undefined);

  const result: EngineeringResult = {
    kind: "change", summary: "导出文件已修复", evidenceEventIds: [currentVerification.event.id, auditEvent.id],
    limitations: ["未测性能"], acceptedAt: Date.now(), snapshot: currentSnapshot, commit: finalCommitSha,
  };
  store.roomEvents.appendEvent(room, {
    kind: "technical_result", actorType: "system", actorId: "daemon", contentText: result.summary,
    payload: { ...result, acceptanceRevision, taskSourceEventId },
  });

  const storedRoom = store.rooms.getRoom(roomId)!;
  store.rooms.updateRoom({
    ...storedRoom, status: "idle", updatedAt: Date.now(),
    taskState: {
      ...storedRoom.taskState, taskBranch, worktreePath: cwd, baseCommitSha, taskSourceEventId,
      lastAuditedTreeSha: currentSnapshot.worktreeTree, finalCommitSha, inboxGroup: "idle",
      organization: {
        flowVersion: 9, phase: "done", request: "修复导出文件", revisionCount: 0, nodes: [],
        engineering: { stage: "communicate", acceptance, acceptanceRevision, audit: { ...audit, eventId: auditEvent.id }, result },
        evidence: {
          head: currentSnapshot.head, indexTree: currentSnapshot.indexTree, tree: currentSnapshot.worktreeTree,
          files: actual.files, stat: actual.stat,
          verification: JSON.stringify([verifyCommand.command, ...verifyCommand.args]) + " exit=0\n" + currentVerification.check.output,
          exitCode: 0, test: verifyCommand,
        },
      },
    },
  });

  const worktreeGitDir = await realpath(await execGit(cwd, "rev-parse", "--path-format=absolute", "--git-dir"));
  const protectedManifest = join(worktreeGitDir, "myharness-local-files.json");
  await writeProtectedManifest(worktreeGitDir, ["protected.csv"]);

  await runtime.recover();
  server = await startHttpServer(runtime, (token, request, response) => mcp.handle(token, request, response), { port: 0 });
  mcp.setBaseUrl(server.url);
  runtime.startQueuedMessages();

  const baseParams = { taskSourceEventId, revision: acceptanceRevision, candidate: currentSnapshot.worktreeTree, path: "export.csv" };
  const queryOf = (params: Partial<Record<"taskSourceEventId" | "revision" | "candidate" | "path", string | number>>) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) query.append(key, String(value));
    return query;
  };
  const requestFile = async (targetRoomId: string,
    params: Partial<Record<"taskSourceEventId" | "revision" | "candidate" | "path", string | number>>, status = 200) => {
    const response = await fetch(server!.url + "/api/rooms/" + targetRoomId + "/acceptance-file?" + queryOf(params), {
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    assert.equal(response.status, status, `acceptance-file ${JSON.stringify(params)}: ${text}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (text ? JSON.parse(text) : undefined) as unknown;
  };

  const accepted = store.rooms.getRoom(roomId)!;
  const unbound = { ...accepted.taskState, finalCommitSha: undefined, lastAuditedTreeSha: undefined };
  const restored = runtime.roomState({ ...accepted, taskState: unbound }).mainlineView?.acceptance;
  assert(restored && !restored.candidate && restored.summary.blocked && restored.summary.localPassed === 0);
  const org = unbound.organization!;
  const failedTask: RoomRecord["taskState"] = { ...unbound, organization: { ...org,
    engineering: { ...org.engineering!, audit: undefined, result: undefined, stage: "implement" },
    evidence: { ...org.evidence!, tree: failedSnapshot.worktreeTree, indexTree: failedSnapshot.indexTree,
      head: failedSnapshot.head, test: failedCommand, exitCode: failedVerification.check.code!, verification: failedVerification.check.output },
  } };
  const failure = runtime.roomState({ ...accepted, taskState: failedTask }).mainlineView?.acceptance;
  for (const current of [failedTask, { ...unbound, organization: { ...org, engineering: { ...org.engineering!, result: undefined } } }]) {
    const reset: RoomAcceptanceView | undefined = runtime.roomState({ ...accepted, status: "paused", taskState: {
      ...current, lastTestCommand: undefined, lastTestExitCode: undefined, pauseReason: "Checkpoint restored",
    } }).mainlineView?.acceptance;
    assert(reset && !reset.candidate && reset.summary.localPassed === 0 && reset.summary.blocked);
    assert.equal(reset.failedVerificationEventId, undefined);
  }
  assert.equal(failure?.failedVerificationEventId, failedVerification.event.id);
  assert.equal(failure?.summary.localPassed, 0);
  assert.equal(runtime.roomState(accepted).mainlineView?.acceptance?.failedVerificationEventId, undefined);
  const currentView = await requestFile(roomId, baseParams) as AcceptanceFileView;
  assert.equal(currentView.taskSourceEventId, taskSourceEventId);
  assert.equal(currentView.revision, acceptanceRevision);
  assert.equal(currentView.path, "export.csv");
  assert.deepEqual(currentView.current, { tree: currentSnapshot.worktreeTree, eventId: currentVerification.event.id, text: currentText });
  assert.deepEqual(currentView.previous, { tree: v1Snapshot.worktreeTree, eventId: v1Verification.event.id, text: v1Text });
  assert.equal(currentView.current.text.charCodeAt(0), 0xfeff, "UTF-8 BOM and CSV content must be preserved");
  assert(currentView.previous?.text.includes("status") === false, "command success alone does not prove file content passed");
  assert.notEqual(currentView.previous?.tree, failedSnapshot.worktreeTree);
  assert.notEqual(currentView.previous?.tree, foreignSnapshot.worktreeTree);
  assert.notEqual(currentView.previous?.tree, wrongRevisionSnapshot.worktreeTree);
  assert.notEqual(currentView.previous?.tree, lateSnapshot.worktreeTree);

  const normalized = await requestFile(roomId, { ...baseParams, path: "normalized.csv" }) as AcceptanceFileView;
  assert.equal(normalized.current.text, "id,name\n1,worktree\n", "Git attributes normalize checkout bytes for the stored tree");
  await requestFile(roomId, { ...baseParams, path: "pointer.csv" }, 415);
  const previousTooLarge = await requestFile(roomId, { ...baseParams, path: "large-previous.csv" }) as AcceptanceFileView;
  assert.equal(previousTooLarge.current.text, "small now\n");
  assert.equal("previous" in previousTooLarge, false);
  assert.deepEqual(previousTooLarge.previousUnavailable, { eventId: v1Verification.event.id, reason: "too_large" });

  const onlyCurrent = await requestFile(roomId, { ...baseParams, path: "only-current.csv" }) as AcceptanceFileView;
  assert.equal(onlyCurrent.current.text, "only current\n");
  assert.equal("previous" in onlyCurrent, false);
  assert.deepEqual(onlyCurrent.previousUnavailable, { eventId: v1Verification.event.id, reason: "missing" });

  const trackedHidden = await requestFile(roomId, { ...baseParams, path: ".tracked-hidden.csv" }) as AcceptanceFileView;
  assert.equal(trackedHidden.current.text, "tracked v2\n");
  assert.equal(trackedHidden.previous?.text, "tracked v1\n");

  await requestFile(roomId, { ...baseParams, path: "removed.csv" }, 404);
  await requestFile(roomId, { ...baseParams, path: "large-current.csv" }, 413);
  await requestFile(roomId, { ...baseParams, path: "binary.csv" }, 415);
  await requestFile(roomId, { ...baseParams, path: "ignored.csv" }, 403);
  await requestFile(roomId, { ...baseParams, path: ".hidden-untracked.csv" }, 403);
  await requestFile(roomId, { ...baseParams, path: "nested" }, 403);
  if (symlinkCreated) await requestFile(roomId, { ...baseParams, path: "linked.csv" }, 403);
  await requestFile(roomId, { ...baseParams, path: "protected.csv" }, 403);
  await requestFile(roomId, { ...baseParams, path: "README.md" }, 403);

  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    await chmod(protectedManifest, 0o000);
    try {
      await requestFile(roomId, baseParams, 403);
    } finally {
      await chmod(protectedManifest, 0o600);
    }
  }

  for (const path of ["../outside.csv", "/export.csv", "a\\b.csv", ""]) await requestFile(roomId, { ...baseParams, path }, 400);
  await requestFile(roomId, { ...baseParams, path: ".git/config" }, 403);
  await requestFile(roomId, { ...baseParams, candidate: "HEAD" }, 400);
  await requestFile(roomId, { ...baseParams, candidate: currentSnapshot.worktreeTree.slice(0, 12) }, 400);
  await requestFile(roomId, { ...baseParams, candidate: v1Snapshot.worktreeTree }, 409);
  await requestFile(roomId, { ...baseParams, candidate: "0".repeat(40) }, 409);
  await requestFile(roomId, { ...baseParams, taskSourceEventId: taskSourceEventId + 1 }, 409);
  await requestFile(roomId, { ...baseParams, revision: acceptanceRevision + 1 }, 409);
  await requestFile(roomId, { revision: acceptanceRevision, candidate: currentSnapshot.worktreeTree, path: "export.csv" }, 400);

  const duplicateQuery = queryOf(baseParams);
  duplicateQuery.append("revision", String(acceptanceRevision));
  const duplicateResponse = await fetch(server.url + "/api/rooms/" + roomId + "/acceptance-file?" + duplicateQuery);
  assert.equal(duplicateResponse.status, 400);

  await requestFile(foreignRoomId, baseParams, 409);
  await requestFile(roomId, { ...baseParams, taskSourceEventId: foreignRequest.id }, 409);
  await requestFile(foreignRoomId, { taskSourceEventId: foreignRequest.id, revision: acceptanceRevision,
    candidate: foreignSnapshot.worktreeTree, path: "export.csv" }, 409);

  store.rooms.setRoomArchived(roomId, Date.now(), Date.now());
  try {
    const archived = await requestFile(roomId, baseParams) as AcceptanceFileView;
    assert.equal(archived.current.text, currentText);
  } finally {
    store.rooms.setRoomArchived(roomId, null, Date.now());
  }

  const originalFileRoot = runtime.delivery.fileRoot.bind(runtime.delivery);
  let fileRootCalls = 0;
  let switchedDuringRead = false;
  const setRevision = (revision: number) => {
    const current = store!.rooms.getRoom(roomId)!;
    const org = current.taskState.organization!;
    store!.rooms.updateRoom({ ...current, updatedAt: Date.now(), taskState: { ...current.taskState,
      organization: { ...org, engineering: { ...org.engineering!, acceptanceRevision: revision } } } });
  };
  runtime.delivery.fileRoot = async (targetRoomId: string, source: RoomFileSource, projectRoot?: string) => {
    const result = await originalFileRoot(targetRoomId, source, projectRoot);
    fileRootCalls++;
    if (fileRootCalls === 2 && !switchedDuringRead) {
      switchedDuringRead = true;
      setRevision(acceptanceRevision + 1);
    }
    return result;
  };
  try {
    await requestFile(roomId, baseParams, 409);
    assert.equal(switchedDuringRead, true, "the request must reach the post-read binding check");
  } finally {
    runtime.delivery.fileRoot = originalFileRoot;
    setRevision(acceptanceRevision);
  }

  store.workspaces.setWorkspaceDeleted(workspace.id, Date.now());
  try {
    await requestFile(roomId, baseParams, 404);
  } finally {
    store.workspaces.setWorkspaceDeleted(workspace.id, null);
  }

  const looseTree = join(repo, ".git", "objects", currentSnapshot.worktreeTree.slice(0, 2), currentSnapshot.worktreeTree.slice(2));
  await rm(looseTree);
  await requestFile(roomId, baseParams, 404);

  await rm(cwd, { recursive: true, force: true });
  await requestFile(roomId, baseParams, 404);

  console.log("PASS acceptance-file: real Git/SQLite current+previous candidates, command-backed provenance, CSV preservation, stale/cross-room/version-switch/archive/deleted-workspace boundaries, visibility and 256 KiB/UTF-8 limits passed.");
} finally {
  try {
    if (runtime) await runtime.close();
  } finally {
    try {
      if (server) await server.close();
    } finally {
      store?.close();
      await rm(root, { recursive: true, force: true });
    }
  }
}
