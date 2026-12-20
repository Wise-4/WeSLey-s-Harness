import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, ApiError, errorText, workspacePath } from "../shared/api.js";
import type { AppAlert, HistoryTarget, Selection, SourceReturn } from "./app-model.js";
import type { StageRequest } from "../stage/Inspector.js";
import type { SearchSelection } from "./RoomSearch.js";
import type { MemorySource, RoomEvent, RoomSummary, Workspace } from "../shared/types.js";

interface SourceNavigationDependencies {
  workspaceId?: string;
  workspace?: Workspace;
  roomId?: string;
  selectedArchived: boolean;
  archivesOpen: boolean;
  documentTitle?: string;
  workspaces: Workspace[];
  setWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
  rooms: RoomSummary[];
  setFocusedSource: Dispatch<SetStateAction<RoomEvent | undefined>>;
  source?: RoomEvent;
  recordsOpen: boolean;
  wide: boolean;
  setHistoryTarget: Dispatch<SetStateAction<HistoryTarget | undefined>>;
  setSelection: Dispatch<SetStateAction<Selection>>;
  setArchiveWorkspace: Dispatch<SetStateAction<string | undefined>>;
  bumpCatalogAttempt(): void;
  bumpRoomsAttempt(): void;
  setNav: Dispatch<SetStateAction<boolean>>;
  setInspector(open: boolean): void;
  setMemoryOpen: Dispatch<SetStateAction<boolean>>;
  setStageRequest: Dispatch<SetStateAction<StageRequest | undefined>>;
  setAlert: Dispatch<SetStateAction<AppAlert | undefined>>;
}

export function useSourceNavigation(deps: SourceNavigationDependencies) {
  const { workspaceId, workspace, roomId, selectedArchived, archivesOpen, documentTitle,
    workspaces, setWorkspaces, rooms, setFocusedSource, source, recordsOpen, wide,
    setHistoryTarget, setSelection, setArchiveWorkspace, bumpCatalogAttempt, bumpRoomsAttempt, setNav, setInspector,
    setMemoryOpen, setStageRequest, setAlert } = deps;
  const [sourceReturn, setSourceReturn] = useState<SourceReturn>();
  const sourceRequest = useRef<AbortController | undefined>(undefined);
  const sourceRequestTarget = useRef<{ workspaceId: string; roomId?: string } | undefined>(undefined);

  useEffect(() => () => {
    sourceRequest.current?.abort();
    sourceRequestTarget.current = undefined;
  }, []);

  function selectRoom(next: Selection) {
    sourceRequest.current?.abort();
    sourceRequest.current = undefined;
    sourceRequestTarget.current = undefined;
    setSourceReturn(undefined);
    setFocusedSource(undefined);
    setHistoryTarget(undefined);
    setSelection(next);
  }

  function discardRoom(targetWorkspace: string, targetRoom: string) {
    const target = sourceRequestTarget.current;
    if (target && target.workspaceId === targetWorkspace && (!target.roomId || target.roomId === targetRoom)) {
      sourceRequest.current?.abort();
      sourceRequest.current = undefined;
      sourceRequestTarget.current = undefined;
    }
    setSourceReturn((current) => current && current.workspaceId === targetWorkspace && current.roomId === targetRoom ? undefined : current);
    setFocusedSource((current) => current && current.workspaceId === targetWorkspace && current.roomId === targetRoom ? undefined : current);
    setHistoryTarget((current) => current && current.roomId === targetRoom ? undefined : current);
  }

  function openRoomNotice({ workspaceId: targetWorkspace, roomId: targetRoom }: { workspaceId: string; roomId: string }) {
    if (!workspaces.some(({ id }) => id === targetWorkspace)) bumpCatalogAttempt();
    if (workspaceId === targetWorkspace && !rooms.some(({ id }) => id === targetRoom)) bumpRoomsAttempt();
    selectRoom({ workspaceId: targetWorkspace, roomId: targetRoom });
    setNav(false);
  }

  function openRoomSearchResult(hit: SearchSelection) {
    if (hit.archivedAt != null) setArchiveWorkspace(workspaceId);
    selectRoom({ workspaceId, roomId: hit.roomId, searchResult: true, archived: hit.archivedAt != null });
    if (hit.eventId !== null) setHistoryTarget({ roomId: hit.roomId, id: hit.eventId, opening: hit.opening });
    setNav(false);
    if (!wide) setInspector(false);
  }

  function toggleArchives() {
    if (archivesOpen && selectedArchived) selectRoom({ workspaceId });
    setArchiveWorkspace(archivesOpen ? undefined : workspaceId);
  }

  const openMemorySource = useCallback(async (hit: MemorySource, callerSignal?: AbortSignal, memory = false): Promise<void> => {
    const id = hit.sourceEventId;
    if (!workspaceId || id === undefined) throw new Error("这条记忆尚无可定位的原话。");
    const target = hit.workspaceId ?? workspaceId;
    if (target !== workspaceId && !hit.roomId) throw new Error("这条跨工作区引用缺少来源房间。");
    sourceRequest.current?.abort();
    const controller = new AbortController();
    sourceRequest.current = controller;
    sourceRequestTarget.current = { workspaceId: target, roomId: hit.roomId };
    const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
    try {
      const event = await api<RoomEvent>(`${workspacePath(target)}/events/${id}`, { signal });
      if (signal.aborted) return;
      if (event.id !== id || event.workspaceId !== target || (hit.roomId && event.roomId !== hit.roomId)) {
        throw new Error("原话与该记忆的房间信息不一致。");
      }
      if (sourceRequest.current === controller) sourceRequestTarget.current = { workspaceId: target, roomId: event.roomId };
      if (!workspaces.some((item) => item.id === target)) {
        const latest = await api<Workspace[]>("/workspaces", { signal });
        if (signal.aborted) return;
        if (!latest.some((item) => item.id === target)) throw new Error("来源工作区已不存在。");
        setWorkspaces(latest);
      }
      if (roomId && roomId !== event.roomId) setSourceReturn((previous) => previous ?? {
        workspaceId, roomId, archived: selectedArchived, memory, records: recordsOpen,
        label: [workspace?.name, documentTitle].filter(Boolean).join(" / "),
      });
      setMemoryOpen(false);
      setHistoryTarget(undefined);
      setFocusedSource(event);
      if (target !== workspaceId) setArchiveWorkspace(target);
      setSelection({ workspaceId: target, roomId: event.roomId, searchResult: true });
      if (target === workspaceId && !rooms.some(({ id: listedId }) => listedId === event.roomId)) bumpRoomsAttempt();
      setNav(false);
      if (!wide) setInspector(false);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 404) throw new Error("来源工作区中找不到这条原话。");
      throw error;
    } finally {
      if (sourceRequest.current === controller) {
        sourceRequest.current = undefined;
        sourceRequestTarget.current = undefined;
      }
    }
  }, [workspaceId, workspace?.name, roomId, selectedArchived, documentTitle, workspaces, rooms, wide, recordsOpen]);

  const openMemoryBadge = useCallback((hit: MemorySource, memory = false) => {
    setAlert(undefined);
    void openMemorySource(hit, undefined, memory).catch((error: unknown) => setAlert({ tone: "error", text: errorText(error) }));
  }, [openMemorySource]);

  function returnFromSource() {
    if (!sourceReturn) return;
    const { workspaceId: targetWorkspace, roomId: targetRoom, archived, memory, records } = sourceReturn;
    if (archived) setArchiveWorkspace(targetWorkspace);
    selectRoom({ workspaceId: targetWorkspace, roomId: targetRoom, archived, searchResult: true });
    if (memory || records) {
      setStageRequest({ roomId: targetRoom, memory, records: !memory && records });
      setInspector(true);
    }
  }

  function locateEvent(targetRoomId: string, id: number) {
    sourceRequest.current?.abort();
    sourceRequest.current = undefined;
    sourceRequestTarget.current = undefined;
    setFocusedSource(undefined);
    setHistoryTarget({ roomId: targetRoomId, id });
    if (!wide) setInspector(false);
  }

  useEffect(() => {
    if (source && selectedArchived) setArchiveWorkspace(source.workspaceId);
  }, [source, selectedArchived]);

  return {
    sourceReturn, selectRoom, discardRoom, openRoomNotice, openRoomSearchResult,
    toggleArchives, openMemorySource, openMemoryBadge, returnFromSource, locateEvent,
  };
}
