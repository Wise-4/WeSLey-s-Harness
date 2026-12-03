import { imageMimeTypes, isRoleHandle, messageMediaLimits, normalizeRoleHandle, type AdoptPlanInput, type ApprovalDecisionInput, type CommandSpec,
  type GitSnapshot, type ImageMimeType, type MemoryProfileTarget, type MessageImageInput, type MessageRouteInput, type RoleProfile, type RoomFileReference,
  type RoomRenameInput, type RoomRoleOverride, type RoomUpdateInput, type SpeedTier, type WorkspaceSettingsUpdate } from "@myharness/shared";
import { mappedPathKey, validMappedPath } from "../git/worktree-environment.js";

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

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

export type RoleInput = Omit<RoleProfile, "id" | "profileVersion" | "defaultAccess" | "avatar"> &
  Partial<Pick<RoleProfile, "defaultAccess">> & { avatar?: string | null };
export type OverrideInput = Pick<RoomRoleOverride, "model" | "effort" | "speedTier">;

interface TaskInput {
  roleHandle?: string;
  auditHandle?: string;
  test?: CommandSpec;
  experiment?: CommandSpec;
}

export interface MessageInput extends TaskInput, MessageRouteInput {
  attachments?: MessageImageInput[];
  fileReferences?: RoomFileReference[];
}

export type PlanInput = AdoptPlanInput;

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

function task(data: Record<string, unknown>): TaskInput {
  return {
    roleHandle: optional(data.roleHandle, "roleHandle"),
    auditHandle: optional(data.auditHandle, "auditHandle"),
    test: command(data.test),
    experiment: command(data.experiment),
  };
}

export function workspaceInput(value: unknown) {
  const data = object(value);
  return { name: required(data.name, "name"), repoRoot: required(data.repoRoot, "repoRoot") };
}

export function workspaceSettingsInput(value: unknown): WorkspaceSettingsUpdate {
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
  return { symlinkFiles: paths, setupCommand, opener };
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
    defaultAccess: access,
  };
}

export function roomInput(value: unknown): RoomRenameInput {
  return { title: required(object(value).title, "title") };
}

export function roomUpdateInput(value: unknown): RoomUpdateInput {
  const data = object(value);
  const title = optional(data.title, "title");
  const { toolPolicy, leaderAutoApprove } = data;
  const leaderRoleId = data.leaderRoleId === null ? null : optional(data.leaderRoleId, "leaderRoleId");
  if (toolPolicy !== undefined && toolPolicy !== "full_auto" && toolPolicy !== "ask_unknown" && toolPolicy !== "auto_deny") throw new HttpError(400, "Invalid tool policy");
  if (leaderAutoApprove !== undefined && typeof leaderAutoApprove !== "boolean") throw new HttpError(400, "leaderAutoApprove must be a boolean");
  if (title === undefined && toolPolicy === undefined && leaderRoleId === undefined && leaderAutoApprove === undefined) {
    throw new HttpError(400, "No room settings to update");
  }
  return { title, toolPolicy, ...(leaderRoleId !== undefined && { leaderRoleId }), ...(leaderAutoApprove !== undefined && { leaderAutoApprove }) };
}

export function messageInput(value: unknown): MessageInput {
  const data = object(value);
  const { intent, planApproval, continueAction } = data;
  if (intent !== undefined && intent !== "start" && intent !== "discuss" && intent !== "interrupt" && intent !== "continue" && intent !== "coordinate") {
    throw new HttpError(400, "Invalid message intent");
  }
  if (planApproval !== undefined && planApproval !== "confirm" && planApproval !== "delegated") {
    throw new HttpError(400, "Invalid planApproval");
  }
  if (continueAction !== undefined && continueAction !== "code" && continueAction !== "discuss") {
    throw new HttpError(400, "Invalid continueAction");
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
    return { source, path: required(item.path, "file reference path") };
  });
  const text = typeof data.text === "string" && !data.text.trim() && attachments?.length ? "" : required(data.text, "text");
  if (Buffer.byteLength(text) > 1024 * 1024) throw new HttpError(413, "Message text exceeds 1 MiB");
  const reviewTaskHead = optional(data.reviewTaskHead, "review task commit");
  if (reviewTaskHead && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(reviewTaskHead)) throw new HttpError(400, "Invalid review task commit");
  const message: MessageInput = { ...task(data), text, intent, planApproval, continueAction, attachments, fileReferences, reviewTaskHead };
  if (continueAction && (intent !== "continue" || !message.roleHandle)) throw new HttpError(400, "Choose a role for the requested continue action");
  if (intent !== "coordinate") return message;
  const coordinatorHandle = checkedHandle(data.coordinatorHandle, "coordinatorHandle");
  const targetHandles = strings(data.targetHandles, "targetHandles").map((handle) => checkedHandle(handle, "target handle"));
  if (!targetHandles.length || targetHandles.includes(coordinatorHandle) || new Set(targetHandles).size !== targetHandles.length) {
    throw new HttpError(400, "Choose distinct coordination targets other than the coordinator");
  }
  return { ...message, coordinatorHandle, targetHandles };
}

function mediaInputs<T>(value: unknown, limit: number, field: string, read: (item: Record<string, unknown>) => T): T[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new HttpError(400, `Invalid ${field}`);
  if (value.length > limit) throw new HttpError(413, `Too many ${field}`);
  return value.length ? value.map((item) => read(object(item))) : undefined;
}

export function planInput(value: unknown): PlanInput {
  const data = object(value);
  return {
    ...task(data),
    sourceEventId: number(data.sourceEventId, "sourceEventId"),
    summary: optional(data.summary, "summary")?.trim(),
    constraints: data.constraints === undefined ? [] : strings(data.constraints, "constraints"),
  };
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
  return { expectedDefaultHead: gitOid(data.expectedDefaultHead, "expectedDefaultHead"), expectedTaskHead: gitOid(data.expectedTaskHead, "expectedTaskHead") };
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

export function approvalInput(value: unknown): ApprovalDecisionInput {
  const { decision, scope } = object(value);
  if (decision !== "allow" && decision !== "deny") throw new HttpError(400, "Invalid approval decision");
  if (scope !== undefined && scope !== "once" && scope !== "workspace") throw new HttpError(400, "Invalid approval scope");
  return { decision, scope };
}

export function memoryInput(value: unknown) {
  const data = object(value);
  return { title: required(data.title, "title"), text: required(data.text, "text") };
}

export function retryTurnInput(value: unknown) {
  return { trustGrantKey: optional(object(value).trustGrantKey, "trustGrantKey") };
}
