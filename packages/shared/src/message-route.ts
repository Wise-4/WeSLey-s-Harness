import type { RoleProfile, TaskState } from "./index.js";
import { findRoleMentions } from "./mentions.js";

export interface MessageRouteInput { text: string }

export type MessageRoutePreview =
  | { kind: "neon" | "direct"; roleId: string }
  | { kind: "invalid"; status: 400 | 409; message: string };

export function resolveMessageRoutePreview(
  { text }: MessageRouteInput, roles: readonly RoleProfile[], { taskState }: { taskState: Pick<TaskState, "team"> },
): MessageRoutePreview {
  const input = text.trimStart();
  if (input.startsWith("@")) {
    const [first, second] = findRoleMentions(input);
    if (first?.start === 0) {
      if (second && /^[\s,，、]*$/u.test(input.slice(first.end, second.start))) {
        return { kind: "invalid", status: 400, message: "直聊一次只能点名一个角色" };
      }
      const role = roles.find(({ handle }) => handle === first.handle);
      return role ? { kind: "direct", roleId: role.id } : { kind: "invalid", status: 400, message: "点名的角色不存在" };
    }
  }
  const roleId = taskState.team?.neonRoleId;
  return roleId ? { kind: "neon", roleId } : { kind: "invalid", status: 409, message: "请先配置房间团队，或用 @角色 直聊" };
}
