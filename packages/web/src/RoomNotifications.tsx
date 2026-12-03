import { Bell, BellOff } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RoomStatus, TaskState } from "@myharness/shared";
import type { RoomEvent } from "./types.js";
import type { RoomObservation } from "./use-room.js";

const muteKey = "myharness.notifications.muted";
const manualPauses = new Set(["Stopped by operator", "Turn stopped by operator", "Writer interrupted by operator", "Turn restored"]);

function permission() {
  return typeof Notification === "undefined" ? undefined : Notification.permission;
}

function savedMute(): boolean {
  try { return localStorage.getItem(muteKey) === "true"; }
  catch { return false; }
}

interface NoticeCursor {
  id: string;
  title: string;
  status: RoomStatus;
  statusAt: number;
  eventId: number;
}

function transitionNotice(status: RoomStatus, reason?: string): string | undefined {
  if (status === "awaiting_approval") return "房间等待确认或处理";
  if (status === "interrupted_on_restart") return "服务已重启，房间等待继续";
  if (status === "needs_check") return "房间需要检查后台进程或工作区";
  if (status === "paused" && reason && !manualPauses.has(reason) && !reason.startsWith("复核已结束，")) return "房间异常暂停";
}

export function useRoomNotifications(roomId?: string) {
  const [muted, setMuted] = useState(savedMute);
  const [state, setPermission] = useState(permission);
  const [requesting, setRequesting] = useState(false);
  const cursor = useRef<NoticeCursor | undefined>(undefined);

  useLayoutEffect(() => { cursor.current = undefined; }, [roomId]);

  useEffect(() => {
    const sync = () => setPermission(permission());
    const syncMute = (event: StorageEvent) => { if (event.key === muteKey) setMuted(savedMute()); };
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("storage", syncMute);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("storage", syncMute);
    };
  }, []);

  function saveMute(value: boolean) {
    setMuted(value);
    try { localStorage.setItem(muteKey, String(value)); } catch { /* Keep the current tab usable. */ }
  }

  async function toggle() {
    const current = permission();
    if (current === "granted") saveMute(!muted);
    if (current !== "default" || requesting) return;
    setRequesting(true);
    try {
      const granted = await Notification.requestPermission();
      setPermission(granted);
      if (granted === "granted") saveMute(false);
    } catch {
      setPermission(permission());
    } finally {
      setRequesting(false);
    }
  }

  function show(current: NoticeCursor, text: string, tag: string) {
    if (muted || document.visibilityState !== "hidden" || permission() !== "granted") return;
    try {
      const toast = new Notification(current.title, { body: text, tag: `myharness:${current.id}:${tag}` });
      toast.onclick = () => { window.focus(); toast.close(); };
    } catch { /* Notification implementations may decline delivery. */ }
  }

  function observe(observation: RoomObservation) {
    const observedId = "room" in observation ? observation.room.id : observation.envelope.roomId;
    if (roomId !== observedId) return;

    function event(current: NoticeCursor, incoming: RoomEvent) {
      if (incoming.id <= current.eventId) return;
      current.eventId = incoming.id;
      if (incoming.kind === "commit_created") show(current, "任务已创建本地提交", String(incoming.id));
    }

    function status(current: NoticeCursor, next: RoomStatus, reason: string | undefined, timestamp: number) {
      if (timestamp < current.statusAt) return;
      current.statusAt = timestamp;
      if (next === current.status) return;
      current.status = next;
      const text = transitionNotice(next, reason);
      if (text) show(current, text, `${next}:${timestamp}`);
    }

    if ("room" in observation) {
      const { room } = observation;
      const current = cursor.current;
      if (current?.id !== room.id) {
        cursor.current = { id: room.id, title: room.title, status: room.status, statusAt: room.updatedAt, eventId: room.events.at(-1)?.id ?? 0 };
        return;
      }
      current.title = room.title;
      let first = room.events.length;
      while (first > 0 && room.events[first - 1]!.id > current.eventId) first--;
      for (; first < room.events.length; first++) event(current, room.events[first]!);
      status(current, room.status, room.taskState.pauseReason, room.updatedAt);
      return;
    }

    const { envelope } = observation;
    const current = cursor.current;
    if (current?.id !== envelope.roomId) return;
    if (envelope.type === "event.appended") event(current, envelope.payload as RoomEvent);
    if (envelope.type === "room.state_changed") {
      const { status: target, taskState } = envelope.payload as { status: RoomStatus; taskState: TaskState };
      status(current, target, taskState.pauseReason, envelope.ts);
    }
  }

  return { state, muted, requesting, toggle, observe };
}

export function RoomNotificationButton({ controls }: { controls: ReturnType<typeof useRoomNotifications> }) {
  const { state, muted, requesting, toggle } = controls;
  if (!state) return null;
  const label = state === "denied" ? "浏览器已禁止桌面通知"
    : state === "default" ? "启用桌面通知" : muted ? "取消静音桌面通知" : "静音桌面通知";
  const Icon = state === "granted" && !muted ? Bell : BellOff;
  return <button type="button" className="icon-button" aria-label={label} title={label}
    disabled={state === "denied" || requesting} onClick={() => { void toggle(); }}>
    <Icon size={18} aria-hidden="true" />
  </button>;
}
