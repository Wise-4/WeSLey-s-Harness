export interface OperatorProfile {
  name: string;
  avatar?: string;
}

export interface SidebarSections {
  workspaces: boolean;
  rooms: boolean;
  team: boolean;
}

export const operatorProfileKey = "myharness.operator.profile";
export const sidebarCollapsedKey = "myharness.sidebar.collapsed";
export const sidebarSectionsKey = "myharness.sidebar.sections";

export const defaultOperatorProfile: OperatorProfile = { name: "你" };
export const defaultSidebarSections: SidebarSections = { workspaces: false, rooms: false, team: false };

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

export function readSidebarSections(): SidebarSections {
  const saved = readJson(sidebarSectionsKey);
  if (!saved || typeof saved !== "object") return defaultSidebarSections;
  const { workspaces, rooms, team } = saved as Partial<Record<keyof SidebarSections, unknown>>;
  return {
    workspaces: typeof workspaces === "boolean" ? workspaces : false,
    rooms: typeof rooms === "boolean" ? rooms : false,
    team: typeof team === "boolean" ? team : false,
  };
}

export function saveSidebarSections(sections: SidebarSections): void {
  writeJson(sidebarSectionsKey, sections);
}
