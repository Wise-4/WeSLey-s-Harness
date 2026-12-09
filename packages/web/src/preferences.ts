import type { RoleProfile, TeamConfig } from "@myharness/shared";

export interface OperatorProfile {
  name: string;
  avatar?: string;
}

export const operatorProfileKey = "myharness.operator.profile";
export const sidebarCollapsedKey = "myharness.sidebar.collapsed";
const defaultTeamKey = "myharness.team.default";

export const defaultOperatorProfile: OperatorProfile = { name: "你" };

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function storage(): StorageLike | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function readJson(key: string): unknown {
  try {
    const raw = storage()?.getItem(key);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // Preferences stay in memory for this page when storage is unavailable.
  }
}

export function readOperatorProfile(): OperatorProfile {
  const saved = readJson(operatorProfileKey);
  if (!saved || typeof saved !== "object") return defaultOperatorProfile;
  const { name, avatar } = saved as { name?: unknown; avatar?: unknown };
  const displayName = typeof name === "string" ? name.trim().slice(0, 32) : "";
  const picture = typeof avatar === "string" && avatar.length <= 512_000 && !avatar.includes("\0") ? avatar : undefined;
  return { name: displayName || defaultOperatorProfile.name, ...(picture && { avatar: picture }) };
}

export function saveOperatorProfile(profile: OperatorProfile): OperatorProfile {
  const next: OperatorProfile = {
    name: profile.name.trim().slice(0, 32) || defaultOperatorProfile.name,
    ...(profile.avatar && { avatar: profile.avatar }),
  };
  writeJson(operatorProfileKey, next);
  return next;
}

export function readSidebarCollapsed(): boolean {
  try {
    return storage()?.getItem(sidebarCollapsedKey) === "1";
  } catch {
    return false;
  }
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  try {
    storage()?.setItem(sidebarCollapsedKey, collapsed ? "1" : "0");
  } catch {
    // Collapse state stays in memory for this page when storage is unavailable.
  }
}

export function readDefaultTeam(): TeamConfig | undefined {
  const saved = readJson(defaultTeamKey);
  if (!saved || typeof saved !== "object") return;
  const { neonRoleId, astraRoleId, subagentRoleIds, maxConcurrency } = saved as Partial<TeamConfig>;
  if (typeof neonRoleId === "string" && typeof astraRoleId === "string" && Array.isArray(subagentRoleIds) &&
    subagentRoleIds.every((id) => typeof id === "string") && maxConcurrency && Number.isSafeInteger(maxConcurrency) && maxConcurrency > 0) {
    return { neonRoleId, astraRoleId, subagentRoleIds, maxConcurrency };
  }
}

export function saveDefaultTeam(team: TeamConfig): void {
  localStorage.setItem(defaultTeamKey, JSON.stringify(team));
}

export function suggestedTeam(roles: RoleProfile[]): TeamConfig {
  const neonRoleId = roles.find(({ handle }) => handle === "neon")?.id ?? "";
  const astraRoleId = roles.find(({ handle }) => handle === "astra")?.id ?? "";
  return {
    neonRoleId, astraRoleId, maxConcurrency: 10,
    subagentRoleIds: roles.filter(({ id }) => id !== neonRoleId && id !== astraRoleId).map(({ id }) => id),
  };
}
