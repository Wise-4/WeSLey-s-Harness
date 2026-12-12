import type { TeamConfig } from "@myharness/shared";

export interface OperatorProfile {
  name: string;
  avatar?: string;
}

const operatorProfileKey = "myharness.operator.profile";
const sidebarCollapsedKey = "myharness.sidebar.collapsed";
const defaultTeamKey = "myharness.team.default";

export const defaultOperatorProfile: OperatorProfile = { name: "你" };

export function readPreference(key: string): string | null {
  try { return localStorage.getItem(key); }
  catch { return null; }
}

export function readPreferenceObject(key: string): Record<string, unknown> {
  try {
    const raw = readPreference(key);
    const value = raw && JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export function savePreference(key: string, value: string | number | boolean | object): void {
  try {
    localStorage.setItem(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  } catch {
    // Preferences stay in memory for this page when storage is unavailable.
  }
}

function operatorProfile({ name, avatar }: { name?: unknown; avatar?: unknown }): OperatorProfile {
  const displayName = typeof name === "string" ? name.trim().slice(0, 32) : "";
  const picture = typeof avatar === "string" && avatar.length <= 512_000 && !avatar.includes("\0") ? avatar : undefined;
  return { name: displayName || defaultOperatorProfile.name, ...(picture && { avatar: picture }) };
}

export function readOperatorProfile(): OperatorProfile {
  return operatorProfile(readPreferenceObject(operatorProfileKey));
}

export function saveOperatorProfile(profile: OperatorProfile): OperatorProfile {
  const next = operatorProfile(profile);
  savePreference(operatorProfileKey, next);
  return next;
}

export function readSidebarCollapsed(): boolean {
  return readPreference(sidebarCollapsedKey) === "1";
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  savePreference(sidebarCollapsedKey, collapsed ? "1" : "0");
}

export function readDefaultTeam(): TeamConfig | undefined {
  const { neonRoleId, astraRoleId, subagentRoleIds, maxConcurrency } = readPreferenceObject(defaultTeamKey);
  if (typeof neonRoleId === "string" && typeof astraRoleId === "string" && Array.isArray(subagentRoleIds) &&
    subagentRoleIds.every((id) => typeof id === "string") && typeof maxConcurrency === "number" && Number.isSafeInteger(maxConcurrency) && maxConcurrency > 0) {
    return { neonRoleId, astraRoleId, subagentRoleIds, maxConcurrency };
  }
}

export function saveDefaultTeam(team: TeamConfig): void {
  // The settings dialog must report a failed save for future rooms.
  localStorage.setItem(defaultTeamKey, JSON.stringify(team));
}
