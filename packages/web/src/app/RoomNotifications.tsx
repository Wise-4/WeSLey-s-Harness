import { Bell, BellOff, Volume2, VolumeX, X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { RoomActivityUpdate } from "@myharness/shared";
import { readPreference, savePreference } from "../shared/preferences.js";
import {
  expireAttentionNotices, noticeKey, noticeLevel, noticeTexts, upsertAttentionNotice,
  type AttentionNotice,
} from "./attention-notices.js";
import "../styles/attention.css";

const desktopMuteKey = "myharness.notifications.muted";
const soundMuteKey = "myharness.notifications.sound-muted";

type RoomNotice = AttentionNotice;

function permission() {
  return typeof Notification === "undefined" ? undefined : Notification.permission;
}

function savedMute(key: string): boolean {
  return readPreference(key) === "true";
}

function playNotice(audio: AudioContext | undefined) {
  if (audio?.state !== "running") return;
  const tone = audio.createOscillator();
  const volume = audio.createGain();
  const now = audio.currentTime;
  tone.frequency.value = 660;
  volume.gain.setValueAtTime(0.08, now);
  volume.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
  tone.connect(volume).connect(audio.destination);
  tone.start(now);
  tone.stop(now + 0.16);
}

export function useRoomNotifications(roomId: string | undefined, baseTitle: string, readActivity: Record<string, number>,
  onOpen: (notice: RoomNotice) => void) {
  const [desktopMuted, setDesktopMuted] = useState(() => savedMute(desktopMuteKey));
  const [soundMuted, setSoundMuted] = useState(() => savedMute(soundMuteKey));
  const [state, setPermission] = useState(permission);
  const [requesting, setRequesting] = useState(false);
  const [pending, setPending] = useState<RoomNotice[]>([]);
  const seen = useRef(new Set<string>());
  const order = useRef(0);
  const desktop = useRef(new Map<string, Notification>());
  const audio = useRef<AudioContext>(undefined);
  const openFromDesktop = useEffectEvent((notice: RoomNotice) => open(notice));

  function clear(id: string) {
    desktop.current.get(id)?.close();
    desktop.current.delete(id);
    setPending((current) => current.some(({ roomId: pendingRoomId }) => pendingRoomId === id)
      ? current.filter(({ roomId: pendingRoomId }) => pendingRoomId !== id) : current);
  }

  function open(notice: RoomNotice) {
    clear(notice.roomId);
    onOpen(notice);
  }

  function unlockAudio() {
    if (typeof AudioContext === "undefined") return;
    try {
      const context = audio.current ??= new AudioContext();
      if (context.state !== "running") void context.resume().catch(() => {});
    } catch { /* The platform can disable audio. */ }
  }

  const unlockOnGesture = useEffectEvent((event: Event) => {
    if (event.isTrusted && !soundMuted) unlockAudio();
  });

  useEffect(() => {
    const sync = () => setPermission(permission());
    const syncMute = (event: StorageEvent) => {
      if (event.key === desktopMuteKey) setDesktopMuted(savedMute(desktopMuteKey));
      if (event.key === soundMuteKey) setSoundMuted(savedMute(soundMuteKey));
    };
    const unlock = (event: Event) => unlockOnGesture(event);
    const toasts = desktop.current;
    document.addEventListener("visibilitychange", sync);
    document.addEventListener("click", unlock, true);
    document.addEventListener("keydown", unlock, true);
    window.addEventListener("focus", sync);
    window.addEventListener("storage", syncMute);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      document.removeEventListener("click", unlock, true);
      document.removeEventListener("keydown", unlock, true);
      window.removeEventListener("focus", sync);
      window.removeEventListener("storage", syncMute);
      for (const toast of toasts.values()) toast.close();
      toasts.clear();
      if (audio.current) void audio.current.close().catch(() => {});
      audio.current = undefined;
      document.title = "Straw";
    };
  }, []);

  useEffect(() => {
    if (!roomId) return;
    const read = () => {
      if (document.visibilityState === "visible") clear(roomId);
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, [roomId]);

  useEffect(() => {
    document.title = pending.length ? `(${pending.length}) ${baseTitle}` : baseTitle;
  }, [baseTitle, pending.length]);

  useEffect(() => {
    const rooms = new Set(pending.map(({ roomId: pendingRoomId }) => pendingRoomId));
    for (const [id, toast] of desktop.current) {
      if (rooms.has(id)) continue;
      toast.close();
      desktop.current.delete(id);
    }
  }, [pending]);

  async function toggleDesktop() {
    const current = permission();
    if (current === "granted") {
      setDesktopMuted(!desktopMuted);
      savePreference(desktopMuteKey, !desktopMuted);
    }
    if (current !== "default" || requesting) return;
    setRequesting(true);
    try {
      const granted = await Notification.requestPermission();
      setPermission(granted);
      if (granted === "granted") {
        setDesktopMuted(false);
        savePreference(desktopMuteKey, false);
      }
    } catch {
      setPermission(permission());
    } finally {
      setRequesting(false);
    }
  }

  function toggleSound() {
    if (soundMuted) unlockAudio();
    setSoundMuted(!soundMuted);
    savePreference(soundMuteKey, !soundMuted);
  }

  function observe(id: string, activity: RoomActivityUpdate) {
    const { workspaceId, title, openedProposalEventId } = activity;
    const notice = openedProposalEventId ? "approval" : activity.notice;
    const eventId = openedProposalEventId ?? activity.lastActivityId;
    if (notice === "completed" && activity.mainlineView?.needsDecision) return;
    const level = noticeLevel(notice);
    if (!eventId || !notice || notice === "reply" || !level) {
      setPending((current) => expireAttentionNotices(current, id, activity));
      return;
    }
    const key = noticeKey(id, notice, eventId);
    // Reading a room silences duplicate pings. Pending actions live in the room projection.
    if (eventId <= (readActivity[id] ?? 0) || seen.current.has(key) || activity.archivedAt != null) return;
    seen.current.add(key);
    if (seen.current.size > 512) seen.current.delete(seen.current.values().next().value!);
    if (id === roomId && document.visibilityState === "visible") {
      clear(id);
      return;
    }

    if (level === "P1" && pending.some(n => n.roomId === id && n.level === "P0")) return;
    const incoming: RoomNotice = { roomId: id, workspaceId, title, text: noticeTexts[notice], level, notice, eventId, order: ++order.current };
    setPending((current) => upsertAttentionNotice(current, incoming));
    if (!soundMuted) playNotice(audio.current);
    if (desktopMuted || permission() !== "granted") return;
    try {
      desktop.current.get(id)?.close();
      const toast = new Notification(title, { body: incoming.text, tag: `myharness:${id}:${notice}:${eventId}`, silent: true });
      desktop.current.set(id, toast);
      toast.onclose = () => { if (desktop.current.get(id) === toast) desktop.current.delete(id); };
      toast.onclick = () => {
        window.focus();
        openFromDesktop(incoming);
      };
    } catch { /* The in-page notice remains available. */ }
  }

  return { state, desktopMuted, soundMuted, requesting, toggleDesktop, toggleSound, observe, latest: pending[0], open, clear };
}

type Controls = ReturnType<typeof useRoomNotifications>;

export function RoomNotificationButtons({ controls, menu }: { controls: Controls; menu?: boolean }) {
  const { state, desktopMuted, soundMuted, requesting, toggleDesktop, toggleSound } = controls;
  const desktopLabel = state === "denied" ? "浏览器已禁止桌面通知"
    : state === "default" ? "启用桌面通知" : desktopMuted ? "取消静音桌面通知" : "静音桌面通知";
  const soundLabel = soundMuted ? "开启通知声音" : "静音通知声音";
  const DesktopIcon = state === "granted" && !desktopMuted ? Bell : BellOff;
  const SoundIcon = soundMuted ? VolumeX : Volume2;
  return <>
    {state && <button type="button" className={menu ? undefined : "icon-button"} role={menu ? "menuitem" : undefined} aria-label={desktopLabel} title={desktopLabel}
      disabled={state === "denied" || requesting} onClick={() => { void toggleDesktop(); }}>
      <DesktopIcon size={menu ? 15 : 18} aria-hidden="true" />{menu && desktopLabel}
    </button>}
    {typeof AudioContext !== "undefined" && <button type="button" className={menu ? undefined : "icon-button"} role={menu ? "menuitem" : undefined} aria-label={soundLabel} title={soundLabel}
      onClick={toggleSound}><SoundIcon size={menu ? 15 : 18} aria-hidden="true" />{menu && soundLabel}
    </button>}
  </>;
}

export function RoomNotificationToast({ controls }: { controls: Controls }) {
  const { latest, open, clear } = controls;
  if (!latest) return null;
  return <div className="mh-toast" data-level={latest.level}>
    <Bell size={16} aria-hidden="true" />
    <span role={latest.level === "P0" ? "alert" : "status"}><strong>{latest.title}</strong> {latest.text}</span>
    <button type="button" className="button secondary" onClick={() => open(latest)}>打开房间</button>
    <button type="button" className="icon-button" aria-label="关闭房间通知" onClick={() => clear(latest.roomId)}><X size={14} /></button>
  </div>;
}
