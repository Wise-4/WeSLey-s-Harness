import { Bell, BellOff, Volume2, VolumeX, X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { RoomActivityUpdate } from "@myharness/shared";
import { readPreference, savePreference } from "../shared/preferences.js";

const desktopMuteKey = "myharness.notifications.muted";
const soundMuteKey = "myharness.notifications.sound-muted";
const messages: Record<NonNullable<RoomActivityUpdate["notice"]>, string> = {
  approval: "等待你拍板",
  completed: "任务已完成",
  delivery: "任务已通过终审，等待合入",
  failure: "任务遇到异常，等待处理",
  reply: "直聊有新回复",
  reply_failed: "直聊回合异常结束",
};

interface RoomNotice {
  roomId: string;
  workspaceId: string;
  title: string;
  text: string;
}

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
  const seen = useRef(new Map<string, number>());
  const desktop = useRef(new Map<string, Notification>());
  const audio = useRef<AudioContext>(undefined);
  const openFromDesktop = useEffectEvent((notice: RoomNotice) => open(notice));

  function clear(id: string) {
    desktop.current.get(id)?.close();
    desktop.current.delete(id);
    setPending((current) => current.some(({ roomId }) => roomId === id) ? current.filter(({ roomId }) => roomId !== id) : current);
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
    const { workspaceId, title, lastActivityId, notice } = activity;
    if (!notice || !lastActivityId || lastActivityId <= Math.max(seen.current.get(id) ?? 0, readActivity[id] ?? 0)) return;
    seen.current.set(id, lastActivityId);
    if (id === roomId && document.visibilityState === "visible") return;

    const incoming = { roomId: id, workspaceId, title, text: messages[notice] };
    setPending((current) => [incoming, ...current.filter(({ roomId }) => roomId !== id)]);
    if (!soundMuted) playNotice(audio.current);
    if (desktopMuted || permission() !== "granted") return;
    try {
      const toast = new Notification(title, { body: incoming.text, tag: `myharness:${id}`, silent: true });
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
      onClick={toggleSound}><SoundIcon size={menu ? 15 : 18} aria-hidden="true" />{menu && soundLabel}</button>}
  </>;
}

export function RoomNotificationToast({ controls }: { controls: Controls }) {
  const { latest, open, clear } = controls;
  if (!latest) return null;
  return <div className="mh-toast">
    <Bell size={16} aria-hidden="true" />
    <span role="status"><strong>{latest.title}</strong> {latest.text}</span>
    <button type="button" className="button secondary" onClick={() => open(latest)}>打开房间</button>
    <button type="button" className="icon-button" aria-label="关闭房间通知" onClick={() => clear(latest.roomId)}><X size={14} /></button>
  </div>;
}
