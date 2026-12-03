import { imageMimeTypes, isRoleHandle, messageMediaLimits, normalizeRoleHandle, type AdoptPlanInput, type ApprovalDecisionInput, type CommandSpec,
  type GitSnapshot, type ImageMimeType, type MessageImageInput, type MessageRouteInput, type RoleProfile, type RoomFileReference,
  type RoomRenameInput, type RoomRoleOverride, type RoomUpdateInput, type SpeedTier } from "@myharness/shared";

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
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
    rolePrompt: required(data.rolePrompt, "rolePrompt"),
    defaultAccess: access,
  };
}

export function roomInput(value: unknown): RoomRenameInput {
  return { title: required(object(value).title, "title") };
}

export function roomUpdateInput(value: unknown): RoomUpdateInput {
  const data = object(value);
  const title = optional(data.title, "title");
  const { toolPolicy } = data;
  if (toolPolicy !== undefined && toolPolicy !== "ask_unknown" && toolPolicy !== "auto_deny") throw new HttpError(400, "Invalid tool policy");
  if (title === undefined && toolPolicy === undefined) throw new HttpError(400, "No room settings to update");
  return { title, toolPolicy };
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
  const message: MessageInput = { ...task(data), text, intent, planApproval, continueAction, attachments, fileReferences };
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

export function revertInput(value: unknown): { expected: GitSnapshot } {
  const expected = object(object(value).expected);
  function tree(key: string) {
    const oid = required(expected[key], key);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new HttpError(400, "Invalid " + key);
    return oid;
  }
  return { expected: { head: tree("head"), worktreeTree: tree("worktreeTree"), indexTree: tree("indexTree") } };
}

export function approvalInput(value: unknown): ApprovalDecisionInput {
  const { decision, scope } = object(value);
  if (decision !== "allow" && decision !== "deny") throw new HttpError(400, "Invalid approval decision");
  if (scope !== undefined && scope !== "once" && scope !== "room" && scope !== "workspace") throw new HttpError(400, "Invalid approval scope");
  return { decision, scope };
}

export function memoryInput(value: unknown) {
  const data = object(value);
  return { title: required(data.title, "title"), text: required(data.text, "text") };
}

export function retryTurnInput(value: unknown) {
  return { trustGrantKey: optional(object(value).trustGrantKey, "trustGrantKey") };
}
