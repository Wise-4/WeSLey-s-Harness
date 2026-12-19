import { useCallback, useEffect, useRef, useState } from "react";
import type { OperatorState, OperatorStateChange, TeamConfig } from "@myharness/shared";
import { api, ApiError } from "../shared/api.js";
import { readPreference, removePreference } from "../shared/preferences.js";

const legacyReadActivityKey = "myharness.rooms.read-activity";
const legacyDefaultTeamKey = "myharness.team.default";

function legacyReadActivity(): Record<string, number> | undefined {
  const raw = readPreference(legacyReadActivityKey);
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const activity: Record<string, number> = {};
    for (const [roomId, eventId] of Object.entries(parsed)) {
      if (typeof eventId === "number" && Number.isSafeInteger(eventId) && eventId > 0) activity[roomId] = eventId;
    }
    return activity;
  } catch { return {}; }
}

function legacyDefaultTeam(): TeamConfig | undefined {
  const raw = readPreference(legacyDefaultTeamKey);
  if (raw === null) return undefined;
  try {
    const { neonRoleId, astraRoleId, subagentRoleIds, maxConcurrency } = JSON.parse(raw) as Record<string, unknown>;
    if (neonRoleId !== undefined && (typeof neonRoleId !== "string" || !neonRoleId || neonRoleId === astraRoleId)) return undefined;
    if (typeof astraRoleId !== "string" || !astraRoleId || !Array.isArray(subagentRoleIds) ||
      subagentRoleIds.some((id) => typeof id !== "string") || new Set(subagentRoleIds).size !== subagentRoleIds.length ||
      typeof maxConcurrency !== "number" || !Number.isSafeInteger(maxConcurrency) || maxConcurrency <= 0) return undefined;
    return { ...(neonRoleId && { neonRoleId }), astraRoleId, subagentRoleIds: subagentRoleIds as string[], maxConcurrency };
  } catch { return undefined; }
}

function mergeReadActivity(current: Record<string, number>, incoming: Record<string, number> | undefined): Record<string, number> {
  if (!incoming) return current;
  let changed = false;
  const next = { ...current };
  for (const [roomId, eventId] of Object.entries(incoming)) {
    if (typeof eventId === "number" && Number.isSafeInteger(eventId) && eventId > (next[roomId] ?? 0)) {
      next[roomId] = eventId;
      changed = true;
    }
  }
  return changed ? next : current;
}

export function useOperatorState() {
  const [readActivity, setReadActivity] = useState<Record<string, number>>(() => legacyReadActivity() ?? {});
  const [defaultTeam, setDefaultTeam] = useState<TeamConfig | null>(null);
  const [teamRevision, setTeamRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const readActivityRef = useRef(readActivity);
  const teamRevisionRef = useRef(0);
  const readyRef = useRef(false);
  const migratedRef = useRef(false);
  const pendingReadsRef = useRef<Record<string, number>>({});
  const flushingRef = useRef(false);
  const refreshChainRef = useRef<Promise<void>>(Promise.resolve());

  const applyChange = useCallback((change: OperatorStateChange) => {
    if (!change || typeof change !== "object") return;
    if (change.readActivity && typeof change.readActivity === "object") {
      const merged = mergeReadActivity(readActivityRef.current, change.readActivity);
      if (merged !== readActivityRef.current) {
        readActivityRef.current = merged;
        setReadActivity(merged);
      }
    }
    if (typeof change.teamRevision === "number" && change.teamRevision >= teamRevisionRef.current) {
      teamRevisionRef.current = change.teamRevision;
      setTeamRevision(change.teamRevision);
      setDefaultTeam(change.defaultTeam ?? null);
    }
  }, []);

  const flushReads = useCallback(async () => {
    if (flushingRef.current) return;
    flushingRef.current = true;
    let failed = false;
    try {
      while (Object.keys(pendingReadsRef.current).length) {
        const batch = pendingReadsRef.current;
        pendingReadsRef.current = {};
        try {
          const change = await api<OperatorStateChange>("/operator-state", { method: "PATCH", body: { readActivity: batch } });
          applyChange(change);
        } catch (error) {
          if (!(error instanceof ApiError) || error.status >= 500) {
            for (const [roomId, eventId] of Object.entries(batch)) {
              pendingReadsRef.current[roomId] = Math.max(pendingReadsRef.current[roomId] ?? 0, eventId);
            }
          }
          failed = true;
          break;
        }
      }
    } finally {
      flushingRef.current = false;
    }
    if (migratedRef.current && !Object.keys(pendingReadsRef.current).length) removePreference(legacyReadActivityKey);
    if (!failed && Object.keys(pendingReadsRef.current).length) void flushReads();
  }, [applyChange]);

  const markRead = useCallback((roomId: string, eventId: number) => {
    if (!roomId || !Number.isSafeInteger(eventId) || eventId <= (readActivityRef.current[roomId] ?? 0)) return;
    const next = { ...readActivityRef.current, [roomId]: eventId };
    readActivityRef.current = next;
    setReadActivity(next);
    pendingReadsRef.current[roomId] = Math.max(pendingReadsRef.current[roomId] ?? 0, eventId);
    void flushReads();
  }, [flushReads]);

  const importLegacy = useCallback(async () => {
    const hasRead = readPreference(legacyReadActivityKey) !== null;
    const hasTeam = readPreference(legacyDefaultTeamKey) !== null;
    if (!hasRead && !hasTeam) {
      migratedRef.current = true;
      return;
    }
    const team = legacyDefaultTeam();
    const sent = readActivityRef.current;
    try {
      const change = await api<OperatorStateChange>("/operator-state", {
        method: "PATCH", body: { readActivity: sent, ...(team && { defaultTeam: team }), importLegacy: true },
      });
      applyChange(change);
      migratedRef.current = true;
      if (hasTeam) removePreference(legacyDefaultTeamKey);
      for (const [roomId, eventId] of Object.entries(sent)) {
        if ((pendingReadsRef.current[roomId] ?? 0) <= eventId) delete pendingReadsRef.current[roomId];
      }
      if (!Object.keys(pendingReadsRef.current).length) removePreference(legacyReadActivityKey);
    } catch {
      // Keep legacy keys and local read state for a later retry.
    }
  }, [applyChange]);

  const refresh = useCallback(() => {
    const run = refreshChainRef.current.catch(() => undefined).then(async () => {
      try {
        const snapshot = await api<OperatorState>("/operator-state");
        const merged = mergeReadActivity(readActivityRef.current, snapshot.readActivity);
        readActivityRef.current = merged;
        setReadActivity(merged);
        if (snapshot.teamRevision >= teamRevisionRef.current) {
          teamRevisionRef.current = snapshot.teamRevision;
          setTeamRevision(snapshot.teamRevision);
          setDefaultTeam(snapshot.defaultTeam);
        }
        await importLegacy();
        readyRef.current = true;
        setReady(true);
        void flushReads();
      } catch {
        // Offline or daemon unavailable: keep local read state and legacy keys.
      }
    });
    refreshChainRef.current = run;
    return run;
  }, [flushReads, importLegacy]);

  const saveDefaultTeam = useCallback(async (team: TeamConfig | null, expectedTeamRevision: number) => {
    if (!readyRef.current) throw new Error("默认团队尚未加载，请稍后重试。");
    try {
      const change = await api<OperatorStateChange>("/operator-state", {
        method: "PATCH", body: { defaultTeam: team, expectedTeamRevision },
      });
      applyChange(change);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) await refresh();
      throw error;
    }
  }, [applyChange, refresh]);

  useEffect(() => { void refresh(); }, [refresh]);

  return { readActivity, defaultTeam, teamRevision, ready, markRead, saveDefaultTeam, applyChange, refresh };
}
