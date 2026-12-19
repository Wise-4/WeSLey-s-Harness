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
  const confirmedReadsRef = useRef<Record<string, number>>({});
  const legacyReadsRef = useRef<Record<string, number>>(readActivity);
  const teamRevisionRef = useRef(0);
  const readyRef = useRef(false);
  const migratedRef = useRef(false);
  const pendingReadsRef = useRef<Record<string, number>>({});
  const flushingRef = useRef(false);
  const flushAgainRef = useRef(false);
  const refreshChainRef = useRef<Promise<void>>(Promise.resolve());

  const syncReadActivity = useCallback(() => {
    const next = mergeReadActivity(mergeReadActivity(confirmedReadsRef.current, legacyReadsRef.current), pendingReadsRef.current);
    if (next === readActivityRef.current) return;
    readActivityRef.current = next;
    setReadActivity(next);
  }, []);

  const applyConfirmed = useCallback((incoming?: Record<string, number>) => {
    const confirmed = mergeReadActivity(confirmedReadsRef.current, incoming);
    let changed = false;
    if (confirmed !== confirmedReadsRef.current) {
      confirmedReadsRef.current = confirmed;
      changed = true;
    }
    for (const roomId of Object.keys(pendingReadsRef.current)) {
      if (pendingReadsRef.current[roomId]! <= (confirmedReadsRef.current[roomId] ?? 0)) {
        delete pendingReadsRef.current[roomId];
        changed = true;
      }
    }
    if (changed) syncReadActivity();
  }, [syncReadActivity]);

  const applyChange = useCallback((change: OperatorStateChange) => {
    if (!change || typeof change !== "object") return;
    if (change.readActivity && typeof change.readActivity === "object") applyConfirmed(change.readActivity);
    if (typeof change.teamRevision === "number" && change.teamRevision >= teamRevisionRef.current) {
      teamRevisionRef.current = change.teamRevision;
      setTeamRevision(change.teamRevision);
      setDefaultTeam(change.defaultTeam ?? null);
    }
  }, [applyConfirmed]);

  const flushReads = useCallback(async () => {
    if (flushingRef.current) {
      flushAgainRef.current = true;
      return;
    }
    flushingRef.current = true;
    flushAgainRef.current = false;
    let transient = false;

    // 400 可能只是批次里单个房间的游标失效；对半拆分直到隔离坏项，保留同批正常房间。
    async function sendBatch(batch: Record<string, number>): Promise<boolean> {
      const entries = Object.entries(batch);
      if (!entries.length) return true;
      try {
        const change = await api<OperatorStateChange>("/operator-state", { method: "PATCH", body: { readActivity: batch } });
        applyConfirmed(batch);
        applyChange(change);
        return true;
      } catch (error) {
        if (error instanceof ApiError && error.status === 400) {
          if (entries.length === 1) {
            const [roomId, eventId] = entries[0]!;
            if ((pendingReadsRef.current[roomId] ?? 0) <= eventId) delete pendingReadsRef.current[roomId];
            syncReadActivity();
            return true;
          }
          const mid = Math.ceil(entries.length / 2);
          const left = Object.fromEntries(entries.slice(0, mid)) as Record<string, number>;
          const right = Object.fromEntries(entries.slice(mid)) as Record<string, number>;
          return await sendBatch(left) && await sendBatch(right);
        }
        if (!(error instanceof ApiError) || error.status >= 500) return false;
        for (const [roomId, eventId] of entries) {
          if ((pendingReadsRef.current[roomId] ?? 0) <= eventId) delete pendingReadsRef.current[roomId];
        }
        syncReadActivity();
        return true;
      }
    }

    try {
      for (;;) {
        const batch: Record<string, number> = {};
        for (const [roomId, eventId] of Object.entries(pendingReadsRef.current)) {
          if (eventId > (confirmedReadsRef.current[roomId] ?? 0)) batch[roomId] = eventId;
          else delete pendingReadsRef.current[roomId];
        }
        if (!Object.keys(batch).length) break;
        if (!await sendBatch(batch)) {
          transient = true;
          break;
        }
      }
    } finally {
      flushingRef.current = false;
    }
    if (migratedRef.current && !Object.keys(pendingReadsRef.current).length) removePreference(legacyReadActivityKey);
    if (transient) {
      if (flushAgainRef.current) {
        flushAgainRef.current = false;
        void flushReads();
      }
    } else if (Object.keys(pendingReadsRef.current).length) void flushReads();
  }, [applyChange, applyConfirmed, syncReadActivity]);

  const markRead = useCallback((roomId: string, eventId: number) => {
    if (!roomId || !Number.isSafeInteger(eventId) || eventId <= (readActivityRef.current[roomId] ?? 0)) return;
    pendingReadsRef.current[roomId] = Math.max(pendingReadsRef.current[roomId] ?? 0, eventId);
    syncReadActivity();
    void flushReads();
  }, [flushReads, syncReadActivity]);

  const importLegacy = useCallback(async () => {
    const hasRead = readPreference(legacyReadActivityKey) !== null;
    const hasTeam = readPreference(legacyDefaultTeamKey) !== null;
    if (!hasRead && !hasTeam) {
      migratedRef.current = true;
      return;
    }
    const team = legacyDefaultTeam();
    const sent = { ...readActivityRef.current };
    try {
      const change = await api<OperatorStateChange>("/operator-state", {
        method: "PATCH", body: { readActivity: sent, ...(team && { defaultTeam: team }), importLegacy: true },
      });
      applyChange(change);
      migratedRef.current = true;
      if (hasTeam) removePreference(legacyDefaultTeamKey);
      legacyReadsRef.current = {};
      for (const [roomId, eventId] of Object.entries(sent)) {
        if ((pendingReadsRef.current[roomId] ?? 0) <= eventId) delete pendingReadsRef.current[roomId];
      }
      syncReadActivity();
      if (!Object.keys(pendingReadsRef.current).length) removePreference(legacyReadActivityKey);
    } catch {
      // Keep legacy keys and local read state for a later retry.
    }
  }, [applyChange, syncReadActivity]);

  const refresh = useCallback(() => {
    const run = refreshChainRef.current.catch(() => undefined).then(async () => {
      try {
        const snapshot = await api<OperatorState>("/operator-state");
        applyConfirmed(snapshot.readActivity);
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
  }, [applyConfirmed, flushReads, importLegacy]);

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
