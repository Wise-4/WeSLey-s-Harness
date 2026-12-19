import { useCallback, useEffect, useState } from "react";
import type { RoomMilestone } from "@myharness/shared";
import { api, roomPath } from "./api.js";

export type RoomDirectory<T = RoomMilestone> = {
  items: T[];
  ready: boolean;
  failed: boolean;
  request: () => void;
};

export function useRoomDirectory<T = RoomMilestone>(
  roomId: string | undefined, latestEventId: number | undefined, prefetch: boolean, taskId?: number,
): RoomDirectory<T> {
  const key = roomId && roomId + ":" + (taskId ?? "");
  const [snapshot, setSnapshot] = useState<{ key: string; items: T[]; through?: number; failed: boolean }>();
  const [attempt, setAttempt] = useState<{ key?: string }>();
  const current = snapshot?.key === key ? snapshot : undefined;
  const enabled = prefetch || attempt?.key === key || !!current;
  const request = useCallback(() => setAttempt(previous =>
    previous?.key === key && !current?.failed ? previous : { key }), [key, current?.failed]);

  useEffect(() => {
    if (!enabled || !roomId || !key) return;
    if (current?.through !== undefined && (latestEventId ?? 0) <= current.through && !current.failed) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ afterId: String(current?.through ?? 0) });
    if (taskId !== undefined) params.set("taskId", String(taskId));
    void api<{ milestones: T[]; throughId: number }>(roomPath(roomId) + "/milestones?" + params, { signal: controller.signal })
      .then(({ milestones, throughId }) => {
        if (!controller.signal.aborted) setSnapshot({ key, through: throughId, failed: false,
          items: current ? current.items.concat(milestones) : milestones });
      }).catch(() => {
        if (!controller.signal.aborted) setSnapshot({ key, items: current?.items ?? [], through: current?.through, failed: true });
      });
    return () => controller.abort();
  }, [enabled, key, latestEventId, attempt]);

  return { items: current?.items ?? [], ready: current?.through !== undefined, failed: !!current?.failed, request };
}
