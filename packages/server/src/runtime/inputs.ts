import type { CommandSpec, GitSnapshot, RoleProfile, RoomRoleOverride, SpeedTier } from "@myharness/shared";

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type RoleInput = Omit<RoleProfile, "id" | "profileVersion" | "defaultAccess"> & Partial<Pick<RoleProfile, "defaultAccess">>;
export type OverrideInput = Pick<RoomRoleOverride, "model" | "effort" | "speedTier">;

interface TaskInput {
  roleHandle?: string;
  auditHandle?: string;
  test?: CommandSpec;
  experiment?: CommandSpec;
}

export interface MessageInput extends TaskInput {
  text: string;
  intent?: "discuss" | "start" | "interrupt" | "continue";
}

export interface PlanInput extends TaskInput {
  sourceEventId: number;
  constraints: string[];
}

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
  const handle = required(data.handle, "handle").toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(handle)) throw new HttpError(400, "Invalid role handle");
  const access = data.defaultAccess;
  if (access !== undefined && access !== "code" && access !== "discuss" && access !== "audit") {
    throw new HttpError(400, "Invalid role access");
  }
  return {
    handle,
    displayName: required(data.displayName, "displayName"),
    acpCommand: required(data.acpCommand, "acpCommand"),
    acpArgs: strings(data.acpArgs, "acpArgs"),
    model: optional(data.model, "model"),
    effort: optional(data.effort, "effort"),
    speedTier: speed(data.speedTier),
    rolePrompt: required(data.rolePrompt, "rolePrompt"),
    defaultAccess: access,
  };
}

export function roomInput(value: unknown) {
  return { title: required(object(value).title, "title") };
}

export function messageInput(value: unknown): MessageInput {
  const data = object(value);
  const { intent } = data;
  if (intent !== undefined && intent !== "start" && intent !== "discuss" && intent !== "interrupt" && intent !== "continue") {
    throw new HttpError(400, "Invalid message intent");
  }
  return { ...task(data), text: required(data.text, "text"), intent };
}

export function planInput(value: unknown): PlanInput {
  const data = object(value);
  return {
    ...task(data),
    sourceEventId: number(data.sourceEventId, "sourceEventId"),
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

export function approvalInput(value: unknown): { decision: "allow" | "deny" } {
  const { decision } = object(value);
  if (decision !== "allow" && decision !== "deny") throw new HttpError(400, "Invalid approval decision");
  return { decision };
}

export function memoryInput(value: unknown) {
  const data = object(value);
  return { title: required(data.title, "title"), text: required(data.text, "text") };
}
