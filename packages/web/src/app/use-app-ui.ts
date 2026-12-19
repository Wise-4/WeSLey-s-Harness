import { useCallback, useEffect, useState } from "react";
import type { CollapseAllSignal, ChatDisplay } from "../chat/timeline-types.js";
import type { StageRequest } from "../stage/Inspector.js";
import type { DialogRequest } from "../shared/dialog-types.js";
import { readOperatorProfile, readPreference, readSidebarCollapsed, savePreference, saveSidebarCollapsed, type OperatorProfile } from "../shared/preferences.js";
import { applyTheme, readTheme, type Theme } from "../shared/themes.js";
import { chatDisplayKey, dockKey, readChatDisplay, type AppAlert } from "./app-model.js";

export function useAppUi({ roomId }: { roomId?: string }) {
  const [chatDisplay, setChatDisplay] = useState(readChatDisplay);
  const [dialog, setDialog] = useState<DialogRequest>();
  // 收窄时保留显式打开的工作面板。操作抽屉不改变桌面的开合状态。
  const [desktopPanel, setDesktopPanel] = useState<boolean>();
  const [drawer, setDrawer] = useState<boolean>();
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1051px)").matches);
  const inspector = wide ? desktopPanel ?? true : drawer ?? desktopPanel ?? false;
  const setInspector = wide ? setDesktopPanel : setDrawer;
  const [docked, setDocked] = useState(() => readPreference(dockKey) === "right");
  const chatRight = docked && wide && inspector;
  const [diffVisible, setDiffVisible] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const [collapseAll, setCollapseAll] = useState<CollapseAllSignal>({ collapsed: false, version: 0 });
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [profile, setProfile] = useState<OperatorProfile>(readOperatorProfile);
  const [profileOpen, setProfileOpen] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [stageRequest, setStageRequest] = useState<StageRequest>();
  const [nav, setNav] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [alert, setAlert] = useState<AppAlert>();

  function moveConversation() {
    setDesktopPanel(undefined);
    setDrawer(undefined);
    setDocked(!chatRight);
    savePreference(dockKey, chatRight ? "center" : "right");
  }

  const toggleTerminal = useCallback(() => {
    setNav(false);
    setInspector(true);
    setTerminalOpen((current) => !current);
  }, [setInspector]);

  useEffect(() => { if (!inspector) setTerminalOpen(false); }, [inspector]);

  useEffect(() => {
    setCollapseAll((current) => current.version === 0 ? current : { collapsed: false, version: 0 });
  }, [roomId]);

  useEffect(() => {
    const query = window.matchMedia("(min-width: 1051px)");
    const update = () => {
      setWide(query.matches);
      if (query.matches) setNav(false);
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    setAlert((current) => current?.roomId === roomId ? current : undefined);
  }, [roomId]);

  useEffect(() => {
    if (!alert) return;
    const timer = window.setTimeout(() => setAlert(undefined), alert.action ? 12000 : alert.tone === "error" ? 8000 : 4500);
    return () => window.clearTimeout(timer);
  }, [alert]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed(!sidebarCollapsed);
    saveSidebarCollapsed(!sidebarCollapsed);
  }, [sidebarCollapsed]);

  const openStage = useCallback((request: Omit<StageRequest, "roomId"> = {}) => {
    if (!roomId) return;
    setNav(false);
    setInspector(true);
    setStageRequest({ roomId, ...request });
  }, [roomId, setInspector]);
  const openTimelineStage = useCallback((nodeId?: string) => openStage({ nodeId }), [openStage]);
  const openPlan = useCallback(() => openStage({ progress: true }), [openStage]);
  const openRecords = useCallback(() => openStage({ records: true }), [openStage]);
  const openTaskDiff = useCallback(() => openStage({ source: "task" }), [openStage]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && !event.altKey && key === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (mod && !event.altKey && (key === "\\" || event.code === "Backslash" || key === "b")) {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (mod && !event.altKey && key === "j") {
        if (!roomId) return;
        event.preventDefault();
        toggleTerminal();
        return;
      }
      if (mod && !event.altKey && (key === "i" || event.key === ".")) {
        if (!roomId) return;
        event.preventDefault();
        setInspector(!inspector);
        return;
      }
      if (event.key === "Escape") {
        if (paletteOpen) { setPaletteOpen(false); return; }
        if (nav) { setNav(false); return; }
        if (document.querySelector("dialog[open]")) return;
        if (inspector) setInspector(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [roomId, paletteOpen, nav, inspector, setInspector, toggleSidebar, toggleTerminal]);

  function changeChatDisplay(value: ChatDisplay) {
    setChatDisplay(value);
    savePreference(chatDisplayKey, value);
    if (value !== "briefing") openRecords();
    else if (inspector) openPlan();
  }

  function changeTheme(value: Theme) {
    applyTheme(value);
    setTheme(value);
  }

  function toggleCollapseAll() {
    setCollapseAll((current) => ({ collapsed: !current.collapsed, version: current.version + 1 }));
  }

  return {
    wide, inspector, setInspector, chatRight, moveConversation,
    sidebarCollapsed, toggleSidebar, theme, changeTheme,
    collapseAll, toggleCollapseAll, profile, setProfile, profileOpen, setProfileOpen,
    instructionsOpen, setInstructionsOpen, paletteOpen, setPaletteOpen,
    terminalOpen, setTerminalOpen, toggleTerminal, nav, setNav, dialog, setDialog,
    memoryOpen, setMemoryOpen, recordsOpen, setRecordsOpen, diffVisible, setDiffVisible,
    stageRequest, setStageRequest, openStage, openTimelineStage, openPlan, openRecords, openTaskDiff,
    chatDisplay, changeChatDisplay, alert, setAlert,
  };
}
