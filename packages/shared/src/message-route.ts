import type { RoleProfile, TaskState } from "./index.js";
import { findRoleMentions } from "./mentions.js";

export interface MessageRouteInput { text: string; recipient?: "team"; recipientRoleId?: string }

export type MessageRoutePreview =
  | { kind: "neon" | "direct"; roleId: string }
  | { kind: "invalid"; status: 400 | 409; message: string };

export type RoomResumeInput = { target: "conversation"; requestEventId: number } | { target: "organization" };
export interface RoomConversationRouting {
  messageFlowVersion?: 8 | 9;
  conversationRoleId?: string;
  resumeTarget?: { kind: "conversation"; roleId: string; requestEventId: number; reconcile?: true } | { kind: "organization"; roleId: string };
  organizationResumeRoleId?: string;
}

const multiple = { kind: "invalid", status: 400, message: "直聊一次只能点名一个角色" } as const;
const separators = /^[\s,，、]*$/u;

/** An address is a position in the message, not a guess about the meaning of its prose. */
function addressedHandles(text: string, v9: boolean): string[] {
  if (!text.includes("@") || !v9 && !text.trimStart().startsWith("@")) return [];
  const mentions = findRoleMentions(text);
  const firstContent = text.search(/\S/u);
  const [first, second] = mentions;
  if (!first) return [];
  const prefixAddress = first.start === firstContent;
  const adjacentPrefix = prefixAddress && second && separators.test(text.slice(first.end, second.start));
  if (!v9) return adjacentPrefix ? [first.handle, second.handle] : prefixAddress ? [first.handle] : [];

  const addresses = new Set<string>();
  for (let i = 0; i < mentions.length;) {
    const head = mentions[i++]!;
    const start = text.lastIndexOf("\n", head.start - 1) + 1;
    const newline = text.indexOf("\n", head.end);
    const end = newline < 0 ? text.length : newline;
    let tail = head, contiguous = true;
    while (i < mentions.length && mentions[i]!.start < end) {
      const next = mentions[i++]!;
      contiguous &&= separators.test(text.slice(tail.end, next.start));
      tail = next;
    }
    const before = text.slice(start, head.start);
    if (/^(?: {4}|\t| {0,3}>)/u.test(before)) continue;
    const header = start <= firstContent && firstContent < end;
    if (header && !before.trim()) {
      if (adjacentPrefix) return [first.handle, second.handle];
      addresses.add(head.handle);
      continue;
    }
    if (text.slice(tail.end, end).trim()) continue;
    if (!before.trim()) {
      if (head === tail) addresses.add(head.handle);
      else if (contiguous) return [head.handle, tail.handle];
    } else if (header && newline >= 0 && /\s$/u.test(text.slice(start, tail.start)) && /\S/u.test(text.slice(end))) {
      if (head !== tail) return [head.handle, tail.handle];
      addresses.add(tail.handle);
    }
  }
  return [...addresses];
}

export function hasExplicitRecipient(text: string) {
  return addressedHandles(text, true).length > 0;
}

export function resolveMessageRoutePreview(
  { text, recipient, recipientRoleId }: MessageRouteInput, roles: readonly Pick<RoleProfile, "id" | "handle">[],
  { taskState }: { taskState: Pick<TaskState, "team"> }, options?: { flowVersion: 8 | 9; conversationRoleId?: string },
): MessageRoutePreview {
  const v9 = options?.flowVersion === 9;
  const handles = addressedHandles(text, v9);
  if (handles.length > 1) return multiple;
  if (handles.length) {
    const role = roles.find(({ handle }) => handle === handles[0]);
    return role ? { kind: "direct", roleId: role.id } : { kind: "invalid", status: 400, message: "点名的角色不存在" };
  }
  if (recipientRoleId) {
    if (!v9) return { kind: "invalid", status: 400, message: "此房间请在正文开头点名" };
    return roles.some(role => role.id === recipientRoleId) ? { kind: "direct", roleId: recipientRoleId }
      : { kind: "invalid", status: 400, message: "收件角色已移除，请重新选择" };
  }
  if (v9 && recipient !== "team" && options.conversationRoleId && roles.some(r => r.id === options.conversationRoleId)) {
    return { kind: "direct", roleId: options.conversationRoleId };
  }
  const roleId = taskState.team?.neonRoleId;
  if (v9 && !roleId && taskState.team) return { kind: "direct", roleId: taskState.team.astraRoleId };
  return roleId ? { kind: "neon", roleId } : { kind: "invalid", status: 409, message: "请先配置房间团队，或用 @角色 直聊" };
}
