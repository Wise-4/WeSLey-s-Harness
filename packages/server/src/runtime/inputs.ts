import { decisionTextLimit, diffReviewBatchLimit, diffReviewBodyLimit, imageMimeTypes, isRoleHandle, messageMediaLimits, normalizeRoleHandle,
  operatorInstructionsLimit, routingCapabilityLimit, workerExperienceLimit, type CommandSpec, type DecisionInput, type DiffAnchor, type OperatorInstructions,
  type GitSnapshot, type ImageMimeType, type MemoryProfileTarget, type MessageInput, type MessageImageInput, type PreviousProcessAcknowledgement, type RoleInput, type RoomFileReference,
  type RoomRenameInput, type OverrideInput, type RoomUpdateInput, type SpeedTier, type WorkspaceSettingsUpdate } from "@myharness/shared";
import type { OperatorStatePatch, TeamConfig } from "@myharness/shared";
import { mappedPathKey, validMappedPath } from "../git/worktree-environment.js";
import { HttpError } from "../errors.js";

export { HttpError };

export function memoryProfileTarget(value: unknown): MemoryProfileTarget {
  if (value !== "preference" && value !== "facts") throw new HttpError(400, "Expected preference or facts");
  return value;
}

export function memoryProfileSaveInput(value: unknown): { markdown: string; expectedRevision: string } {
  const { markdown, expectedRevision } = object(value);
  if (typeof markdown !== "string") throw new HttpError(400, "markdown must be a string");
  if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/u.test(expectedRevision)) {
    throw new HttpError(400, "expectedRevision must be the current profile revision");
  }
  return { markdown, expectedRevision };
}

export function memoryUndoInput(value: unknown): { roomId: string; eventId: number } {
  const data = object(value);
  return { roomId: required(data.roomId, "roomId"), eventId: number(data.eventId, "eventId") };
}

export type { MessageInput, OverrideInput, RoleInput };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Expected a JSON object");
  return value as Record<string, unknown>;
}

function required(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new HttpError(400, field + " must be a nonempty string");
  }
  return value;
}

function optional(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : required(value, field);
}

function promptText(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new HttpError(400, "rolePrompt must be a string without null characters");
  }
  return value;
}

function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, "expectedRevision must be a nonnegative integer");
  }
  return value;
}

function teamRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, "expectedTeamRevision must be a nonnegative integer");
  }
  return value;
}

export function operatorInstructionsInput(value: unknown): { text: string; scope: OperatorInstructions["scope"]; expectedRevision: number } {
  const { text, scope, expectedRevision } = object(value);
  if (typeof text !== "string" || text.length > operatorInstructionsLimit || /[\0\ud800-\udfff]/u.test(text)) {
    throw new HttpError(400, `Provide valid instruction text of at most ${operatorInstructionsLimit} characters`);
  }
  if (scope !== "all" && scope !== "leads") throw new HttpError(400, "Expected all or leads");
  return { text, scope, expectedRevision: revision(expectedRevision) };
}

export function workerExperienceInput(value: unknown): { note: string; expectedRevision: number } {
  const { note, expectedRevision } = object(value);
  if (typeof note !== "string" || note.length > workerExperienceLimit || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(note)) {
    throw new HttpError(400, `note must fit on one line of at most ${workerExperienceLimit} characters`);
  }
  return { note: note.trim(), expectedRevision: revision(expectedRevision) };
}

function routingInput(value: unknown): RoleInput["routing"] {
  if (value === null || value === undefined) return value;
  const { capabilityLabel, cost } = object(value);
  const label = optional(capabilityLabel, "routing.capabilityLabel")?.trim();
  if (label && (label.length > routingCapabilityLimit || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(label))) {
    throw new HttpError(400, `routing.capabilityLabel must fit on one line of at most ${routingCapabilityLimit} characters`);
  }
  if (cost !== undefined && cost !== "included" && cost !== "metered") throw new HttpError(400, "Invalid routing cost preference");
  return label || cost ? { capabilityLabel: label, cost } : null;
}

function checkedHandle(value: unknown, field: string): string {
  const handle = normalizeRoleHandle(required(value, field));
  if (!isRoleHandle(handle)) throw new HttpError(400, "Invalid " + field);
  return handle;
}

function avatarInput(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return value;
  const avatar = required(value, "avatar").trim();
  if ([...avatar].length > 24 || /\p{Cc}/u.test(avatar)) throw new HttpError(400, "Invalid avatar");
  return avatar;
}

function strings(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.includes("\0"))) {
    throw new HttpError(400, field + " must be an array of strings");
  }
  return value;
}

function number(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(400, field + " must be a positive integer");
  }
  return value;
}

function speed(value: unknown): SpeedTier | undefined {
  if (value === undefined || value === "standard" || value === "fast") return value;
  throw new HttpError(400, "speedTier must be standard or fast");
}

function command(value: unknown): CommandSpec | undefined {
  if (value === undefined) return undefined;
  const spec = object(value);
  return {
    command: required(spec.command, "command"),
    args: strings(spec.args, "args"),
    timeoutMs: spec.timeoutMs === undefined ? undefined : number(spec.timeoutMs, "timeoutMs"),
  };
}

export function workspaceInput(value: unknown) {
  const data = object(value);
  const repoRoot = data.repoRoot === undefined ? undefined : required(data.repoRoot, "repoRoot");
  const projectRoots = data.projectRoots === undefined ? undefined : strings(data.projectRoots, "projectRoots");
  if (!repoRoot && !projectRoots?.length) throw new HttpError(400, "Select at least one Git project");
  return { name: required(data.name, "name"), repoRoot, projectRoots,
    primaryProjectRoot: optional(data.primaryProjectRoot, "primaryProjectRoot") };
}

export function workspaceSettingsInput(value: unknown): WorkspaceSettingsUpdate & {
  name?: string; projectRoots?: string[]; primaryProjectRoot?: string;
} {
  const data = object(value);
  const paths = data.symlinkFiles === undefined ? undefined : strings(data.symlinkFiles, "symlinkFiles");
  if (paths?.some((path) => !validMappedPath(path)) || paths && new Set(paths.map(mappedPathKey)).size !== paths.length) {
    throw new HttpError(400, "Provide distinct repository-relative workspace file paths");
  }
  const setupCommand = data.setupCommand === null ? null : command(data.setupCommand);
  if (setupCommand) {
    const executable = setupCommand.command.split(/[\\/]/u).at(-1)!;
    if (/\.(?:cmd|bat)$/iu.test(executable) || /^(?:sh|bash|dash|zsh|fish|cmd|powershell|pwsh)(?:\.exe)?$/iu.test(executable)) {
      throw new HttpError(400, "Workspace setup requires a direct executable and argv");
    }
    if (setupCommand.timeoutMs !== undefined && setupCommand.timeoutMs > 2_147_483_647) throw new HttpError(400, "Workspace setup timeout is too large");
  }
  const { opener } = data;
  if (opener !== undefined && opener !== "system" && opener !== "code" && opener !== "agy") {
    throw new HttpError(400, "Workspace opener must be system, code or agy");
  }
  const projectRoots = data.projectRoots === undefined ? undefined : strings(data.projectRoots, "projectRoots");
  return { symlinkFiles: paths, setupCommand, opener, name: optional(data.name, "name"), projectRoots,
    primaryProjectRoot: optional(data.primaryProjectRoot, "primaryProjectRoot") };
}

export function roleInput(value: unknown): RoleInput {
  const data = object(value);
  const handle = checkedHandle(data.handle, "role handle");
  const access = data.defaultAccess;
  if (access !== undefined && access !== "code" && access !== "discuss" && access !== "audit") {
    throw new HttpError(400, "Invalid role access");
  }
  const { isolateHostPlugins } = data;
  if (isolateHostPlugins !== undefined && typeof isolateHostPlugins !== "boolean") {
    throw new HttpError(400, "isolateHostPlugins must be a boolean");
  }
  return {
    handle,
    displayName: required(data.displayName, "displayName"),
    avatar: avatarInput(data.avatar),
    isolateHostPlugins,
    acpCommand: required(data.acpCommand, "acpCommand"),
    acpArgs: strings(data.acpArgs, "acpArgs"),
    model: optional(data.model, "model"),
    effort: optional(data.effort, "effort"),
    speedTier: speed(data.speedTier),
    rolePrompt: promptText(data.rolePrompt),
    routing: routingInput(data.routing),
    defaultAccess: access,
  };
}

export function roomInput(value: unknown): RoomRenameInput & { projectRoot?: string } {
  const data = object(value);
  return { title: required(data.title, "title"), ...(data.projectRoot !== undefined && { projectRoot: required(data.projectRoot, "projectRoot") }) };
}

export function teamConfigInput(value: unknown): TeamConfig {
  const team = object(value);
  const neonRoleId = optional(team.neonRoleId, "neonRoleId");
  const astraRoleId = required(team.astraRoleId, "astraRoleId");
  const subagentRoleIds = strings(team.subagentRoleIds, "subagentRoleIds");
  if (neonRoleId === astraRoleId || new Set(subagentRoleIds).size !== subagentRoleIds.length) {
    throw new HttpError(400, "Choose distinct leads and avoid duplicate execution roles");
  }
  return { neonRoleId, astraRoleId, subagentRoleIds,
    maxConcurrency: team.maxConcurrency === undefined ? 10 : number(team.maxConcurrency, "maxConcurrency") };
}

export function roomUpdateInput(value: unknown): RoomUpdateInput {
  const data = object(value);
  const title = optional(data.title, "title");
  if (data.team === undefined) {
    if (!title) throw new HttpError(400, "Expected title or team");
    return { title };
  }
  return { title, team: teamConfigInput(data.team) };
}

export function operatorStateInput(value: unknown): OperatorStatePatch {
  const data = object(value);
  const importLegacy = data.importLegacy;
  if (importLegacy !== undefined && typeof importLegacy !== "boolean") {
    throw new HttpError(400, "importLegacy must be a boolean");
  }
  let readActivity: Record<string, number> | undefined;
  if (data.readActivity !== undefined) {
    const cursors = object(data.readActivity);
    readActivity = {};
    for (const [roomId, cursor] of Object.entries(cursors)) {
      if (!roomId || roomId.includes("\0") || typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor <= 0) {
        throw new HttpError(400, "readActivity must map room IDs to positive activity event IDs");
      }
      readActivity[roomId] = cursor;
    }
  }
  const defaultTeam = data.defaultTeam === undefined ? undefined : data.defaultTeam === null ? null : teamConfigInput(data.defaultTeam);
  const expectedTeamRevision = data.expectedTeamRevision === undefined ? undefined : teamRevision(data.expectedTeamRevision);
  if (!importLegacy && defaultTeam !== undefined && expectedTeamRevision === undefined) {
    throw new HttpError(400, "expectedTeamRevision is required when saving the default team");
  }
  if (readActivity === undefined && defaultTeam === undefined) throw new HttpError(400, "Expected readActivity or defaultTeam");
  return { readActivity, defaultTeam, expectedTeamRevision, importLegacy };
}

export function decisionInput(value: unknown): DecisionInput {
  const data = object(value);
  if (Object.keys(data).some(key => !["cardId", "optionId", "text"].includes(key))) {
    throw new HttpError(400, "Expected cardId, optionId or text");
  }
  const cardId = required(data.cardId, "cardId");
  const optionId = optional(data.optionId, "optionId");
  const text = optional(data.text, "text");
  if (text !== undefined && text.length > decisionTextLimit) {
    throw new HttpError(400, `text must be at most ${decisionTextLimit} characters`);
  }
  if (optionId !== undefined) return { cardId, optionId, ...(text !== undefined && { text }) };
  if (text === undefined) throw new HttpError(400, "Choose an option or enter a decision response");
  return { cardId, text };
}

function diffVersion(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw new HttpError(400, "无效的 Diff 版本");
  return value;
}

function diffReviewBody(value: unknown): string {
  const body = required(value, "body").trim();
  if (body.length > diffReviewBodyLimit) throw new HttpError(400, `批注最多 ${diffReviewBodyLimit} 字`);
  return body;
}

export function diffReviewCreateInput(value: unknown) {
  const { version, anchor, body } = object(value);
  const { path: rawPath, side, line } = object(anchor);
  const path = required(rawPath, "path");
  if (Buffer.byteLength(path) > 4096 || (side !== "before" && side !== "after")) throw new HttpError(400, "无效的 Diff 行锚点");
  const target: Omit<DiffAnchor, "code"> = { path, side, line: number(line, "line") };
  return { version: diffVersion(version), anchor: target, body: diffReviewBody(body) };
}

export function diffReviewUpdateInput(value: unknown) {
  const { revision, body } = object(value);
  return { revision: number(revision, "revision"), body: diffReviewBody(body) };
}

export function diffReviewDeleteInput(value: unknown) {
  return number(object(value).revision, "revision");
}

export function diffReviewDispatchInput(value: unknown) {
  const { version, notes } = object(value);
  if (!Array.isArray(notes) || !notes.length || notes.length > diffReviewBatchLimit) throw new HttpError(400, "无效的交办批注列表");
  const selected = notes.map((item) => {
    const { id, revision } = object(item);
    return { id: required(id, "note id"), revision: number(revision, "revision") };
  });
  if (new Set(selected.map(({ id }) => id)).size !== selected.length) throw new HttpError(400, "重复选择了批注");
  return { version: diffVersion(version), notes: selected };
}

export function diffReviewResolveInput(value: unknown) {
  const { version, revision } = object(value);
  return { version: diffVersion(version), revision: number(revision, "revision") };
}

export function processAcknowledgementInput(value: unknown): PreviousProcessAcknowledgement {
  const { recoveryId, pids } = object(value);
  if (!Array.isArray(pids) || !pids.length || !pids.every(pid => Number.isSafeInteger(pid) && pid > 0) ||
    new Set(pids).size !== pids.length) throw new HttpError(400, "Expected a nonempty list of distinct positive process IDs");
  return { recoveryId: required(recoveryId, "recoveryId"), pids };
}

export function messageInput(value: unknown): MessageInput {
  const data = object(value);
  if (Object.keys(data).some((key) => !["text", "attachments", "fileReferences", "test", "reviewTaskHead", "mode", "expectedEpoch", "requestId", "sourceEventIds", "recipient", "recipientRoleId", "proposal", "proposalRef", "reviewEventId", "handoff"].includes(key))) {
    throw new HttpError(400, "Unsupported message field");
  }
  const attachments = mediaInputs(data.attachments, messageMediaLimits.images, "attachments", (item): MessageImageInput => {
    const name = required(item.name, "attachment name");
    if (Buffer.byteLength(name) > 255 || /[\\/\p{Cc}]/u.test(name)) throw new HttpError(400, "Invalid attachment name");
    const mimeType = item.mimeType as ImageMimeType;
    if (!imageMimeTypes.includes(mimeType)) throw new HttpError(415, "Attachments must be PNG, JPEG, WebP, or GIF");
    return { name, mimeType, data: required(item.data, "attachment data") };
  });
  const fileReferences = mediaInputs(data.fileReferences, messageMediaLimits.fileReferences, "file references", (item): RoomFileReference => {
    const { source } = item;
    if (source !== "repo" && source !== "task") throw new HttpError(400, "Invalid file reference source");
    const project = item.project === undefined ? undefined : required(item.project, "file reference project");
    return { source, path: required(item.path, "file reference path"), ...(project && { project }) };
  });
  const text = typeof data.text === "string" && !data.text.trim() && attachments?.length ? "" : required(data.text, "text");
  if (Buffer.byteLength(text) > 1024 * 1024) throw new HttpError(413, "Message text exceeds 1 MiB");
  const reviewTaskHead = optional(data.reviewTaskHead, "review task commit");
  if (reviewTaskHead && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(reviewTaskHead)) throw new HttpError(400, "Invalid review task commit");
  if (data.requestId !== undefined && (typeof data.requestId !== "string" || !/^[a-zA-Z0-9_.:-]{1,120}$/u.test(data.requestId))) throw new HttpError(400, "Invalid requestId");
  const reviewEventId = data.reviewEventId === undefined ? undefined : number(data.reviewEventId, "reviewEventId");
  const refs = data.sourceEventIds;
  if (refs !== undefined && (!Array.isArray(refs) || refs.length > 32 || refs.some(n => !Number.isSafeInteger(n) || n <= 0))) throw new HttpError(400, "Invalid sourceEventIds");
  if (data.recipient !== undefined && data.recipient !== "team") throw new HttpError(400, "Invalid recipient");
  const recipientRoleId = optional(data.recipientRoleId, "recipientRoleId");
  if (recipientRoleId && data.recipient) throw new HttpError(400, "Choose one recipient");
  if (data.handoff !== undefined) {
    const choice = object(data.handoff);
    if (!recipientRoleId || !data.requestId || Object.keys(choice).length!==2 ||
        Object.keys(data).some(key=>!["text","recipientRoleId","requestId","handoff"].includes(key))) {
      throw new HttpError(400,"接手选择只接受原回执、目标任务和收件人。");
    }
    return {text,recipientRoleId,requestId:data.requestId as string,handoff:{
      replyEventId:number(choice.replyEventId,"replyEventId"),sourceEventId:number(choice.sourceEventId,"sourceEventId"),
    }};
  }
  let proposal: MessageInput["proposal"];
  if (data.proposal !== undefined) {
    const bound = object(data.proposal);
    const head = required(bound.head, "proposal.head");
    if (data.mode !== "work" || reviewTaskHead || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)) {
      throw new HttpError(400, "Invalid proposal approval");
    }
    const newBranch = bound.newBranch === undefined ? undefined : required(bound.newBranch, "proposal.newBranch");
    if (bound.useExisting !== undefined && (bound.useExisting !== true || newBranch)) throw new HttpError(400, "请选择一种交付方式");
    proposal = { eventId: number(bound.eventId, "proposal.eventId"), branch: required(bound.branch, "proposal.branch"), head, newBranch,
      ...(bound.useExisting && { useExisting: true as const }),
      ...(bound.version !== undefined && { version: number(bound.version, "proposal.version") }),
      ...(bound.selectedOptionId !== undefined && { selectedOptionId: required(bound.selectedOptionId, "proposal.selectedOptionId") }) };
  }
  let proposalRef: MessageInput["proposalRef"];
  if (data.proposalRef !== undefined) {
    const ref = object(data.proposalRef);
    if (Object.keys(ref).some(key => !["eventId", "version", "selectedOptionId"].includes(key))) {
      throw new HttpError(400, "Invalid proposalRef");
    }
    proposalRef = { eventId: number(ref.eventId, "proposalRef.eventId"),
      ...(ref.version !== undefined && { version: number(ref.version, "proposalRef.version") }),
      ...(ref.selectedOptionId !== undefined && { selectedOptionId: required(ref.selectedOptionId, "proposalRef.selectedOptionId") }) };
    if (proposal && (proposal.eventId !== proposalRef.eventId ||
        proposal.version !== undefined && proposalRef.version !== undefined && proposal.version !== proposalRef.version ||
        proposal.selectedOptionId && proposalRef.selectedOptionId && proposal.selectedOptionId.toUpperCase() !== proposalRef.selectedOptionId.toUpperCase())) {
      throw new HttpError(409, "方案引用的事件、版本或选项不一致。");
    }
  }
  if (reviewEventId !== undefined && (!data.requestId || !proposalRef || proposalRef.version === undefined ||
      data.mode !== undefined || data.expectedEpoch !== undefined || data.proposal !== undefined || data.handoff !== undefined ||
      data.reviewTaskHead !== undefined || data.test !== undefined || data.sourceEventIds !== undefined || data.attachments !== undefined ||
      data.fileReferences !== undefined || data.recipient !== undefined)) {
    throw new HttpError(400, "复核请求只接受 requestId、reviewEventId 与完整 proposalRef，不能混用其他模式或附件。");
  }
  const input = { text, attachments, fileReferences, reviewTaskHead, proposal, recipientRoleId, recipient: data.recipient as "team" | undefined, test: command(data.test), requestId: data.requestId as string | undefined,
    sourceEventIds: refs === undefined ? undefined : [...new Set(refs as number[])], ...(proposalRef && { proposalRef }),
    ...(reviewEventId !== undefined && { reviewEventId }) };
  if (data.mode === "steer") return { ...input, mode: "steer", expectedEpoch: number(data.expectedEpoch, "expectedEpoch") };
  if (data.mode === "supplement") return { ...input, mode: "supplement", expectedEpoch: number(data.expectedEpoch, "expectedEpoch") };
  if ((data.mode !== undefined && data.mode !== "queue" && data.mode !== "work" && data.mode !== "consult") || data.expectedEpoch !== undefined) {
    throw new HttpError(400, "Invalid message mode or unexpected epoch");
  }
  return { ...input, mode: data.mode };
}

export function endTaskInput(value: unknown): import("@myharness/shared").EndTaskInput {
  const data = object(value);
  const expectedEpoch = data.expectedEpoch;
  if (typeof expectedEpoch !== "number" || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0 ||
      Object.keys(data).length !== 2) throw new HttpError(400, "请指定当前委托或方案及授权版本");
  return data.proposalEventId !== undefined
    ? {expectedEpoch, proposalEventId: number(data.proposalEventId, "proposalEventId")}
    : {expectedEpoch, taskSourceEventId: number(data.taskSourceEventId, "taskSourceEventId")};
}

export function roomResumeInput(value: unknown): import("@myharness/shared").RoomResumeInput | undefined {
  const data = object(value);
  if (!Object.keys(data).length) return;
  if (data.target === "organization" && Object.keys(data).every(k=>k === "target" || k === "expectedEpoch")) {
    return data.expectedEpoch === undefined ? {target:"organization"} : {target:"organization",expectedEpoch:number(data.expectedEpoch,"expectedEpoch")};
  }
  if (data.target === "conversation" && Object.keys(data).length === 2 && Number.isSafeInteger(data.requestEventId) && Number(data.requestEventId) > 0) {
    return {target:"conversation",requestEventId:Number(data.requestEventId)};
  }
  throw new HttpError(400, "Invalid resume target");
}

function mediaInputs<T>(value: unknown, limit: number, field: string, read: (item: Record<string, unknown>) => T): T[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new HttpError(400, `Invalid ${field}`);
  if (value.length > limit) throw new HttpError(413, `Too many ${field}`);
  return value.length ? value.map((item) => read(object(item))) : undefined;
}

export function overrideInput(value: unknown): OverrideInput {
  const data = object(value);
  return { model: optional(data.model, "model"), effort: optional(data.effort, "effort"), speedTier: speed(data.speedTier) };
}

function gitOid(value: unknown, field: string): string {
  const oid = required(value, field);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(oid)) throw new HttpError(400, "Invalid " + field);
  return oid;
}

export function deliveryHeadsInput(value: unknown) {
  const data = object(value);
  return { expectedDefaultHead: gitOid(data.expectedDefaultHead, "expectedDefaultHead"),
    expectedTaskHead: gitOid(data.expectedTaskHead, "expectedTaskHead"),
    expectedTargetVersion: optional(data.expectedTargetVersion, "expectedTargetVersion") };
}

export function deliveryTargetInput(value: unknown) {
  const data = object(value);
  return { ...deliveryHeadsInput(data), branch:required(data.branch,"branch"), expectedBranch:required(data.expectedBranch,"expectedBranch") };
}

export function worktreeRemovalInput(value: unknown) {
  const { expectedHead, confirmDirty } = object(value);
  if (confirmDirty !== undefined && typeof confirmDirty !== "boolean") throw new HttpError(400, "Invalid confirmDirty");
  return { expectedHead: gitOid(expectedHead, "expectedHead"), confirmDirty: confirmDirty ?? false };
}

export function workspaceOpenInput(value: unknown) {
  const data = object(value);
  if (Object.keys(data).some((key) => key !== "worktreeId")) throw new HttpError(400, "Only worktreeId is supported");
  return { worktreeId: optional(data.worktreeId, "worktreeId") };
}

export function revertInput(value: unknown): { expected: GitSnapshot } {
  const expected = object(object(value).expected);
  return { expected: { head: gitOid(expected.head, "head"), worktreeTree: gitOid(expected.worktreeTree, "worktreeTree"),
    indexTree: gitOid(expected.indexTree, "indexTree") } };
}
