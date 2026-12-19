import { useCallback, useEffect, useEffectEvent, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { RoleProfile } from "@myharness/shared";
import { api, errorText, workspacePath, workspaceRooms } from "../shared/api.js";
import { mergeRoomActivity, savedSelection, type ObservedActivity, type RoomLists, type Selection } from "./app-model.js";
import type { RolePreset, RoomSummary, Workspace } from "../shared/types.js";

export function useWorkspaceData() {
  const [selection, setSelection] = useState<Selection>(savedSelection);
  const [archiveWorkspace, setArchiveWorkspace] = useState<string | undefined>(selection.archived ? selection.workspaceId : undefined);
  const [workspaces, setWorkspaceState] = useState<Workspace[]>([]);
  const workspaceRevision = useRef(0);
  const catalogRefresh = useRef<{ controller: AbortController } | undefined>(undefined);
  const setWorkspaces = useCallback<Dispatch<SetStateAction<Workspace[]>>>((update) => {
    workspaceRevision.current++;
    setWorkspaceState(update);
  }, []);
  const [removedWorkspaces, setRemovedWorkspaces] = useState<Workspace[]>([]);
  const [roles, setRoles] = useState<RoleProfile[]>([]);
  const [presets, setPresets] = useState<RolePreset[]>([]);
  const [roomLists, setRoomLists] = useState<RoomLists>();
  const workspaceActivity = useRef(new Map<string, ObservedActivity>());
  const receivedActivity = useRef(0);
  const [catalogReady, setCatalogReady] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [roomsError, setRoomsError] = useState("");
  const [roomsAttempt, setRoomsAttempt] = useState(0);
  const roomListRevision = useRef(0);
  const roomListSync = useRef<{ reload(): void; cancel(): void } | undefined>(undefined);

  const workspace = selection.workspaceId ? workspaces.find(({ id }) => id === selection.workspaceId) : workspaces[0];
  const missingWorkspace = catalogReady && !!selection.workspaceId && !workspace;
  const workspaceId = workspace?.id;
  const archivesOpen = !!workspaceId && archiveWorkspace === workspaceId;
  const roomList = roomLists?.workspaceId === workspaceId ? roomLists : undefined;
  const rooms = roomList?.rooms ?? [];
  const roomListReady = roomList !== undefined;
  const archivedSelectionLoading = selection.archived && archivesOpen && !roomList?.includesArchive;
  const selectedRoom = rooms.find(({ id, archivedAt }) => id === selection.roomId && (archivesOpen || archivedAt == null)) ??
    (archivedSelectionLoading ? undefined : rooms.find(({ archivedAt }) => archivedAt == null));

  const refreshWorkspaceCatalog = useEffectEvent(async () => {
    if (!catalogReady) {
      setCatalogAttempt((value) => value + 1);
      return;
    }
    catalogRefresh.current?.controller.abort();
    const controller = new AbortController();
    catalogRefresh.current = { controller };
    const revision = workspaceRevision.current;
    try {
      const latest = await api<Workspace[]>("/workspaces", { signal: controller.signal });
      if (controller.signal.aborted || catalogRefresh.current?.controller !== controller || workspaceRevision.current !== revision) return;
      setWorkspaceState(latest);
    } catch {
      // 守护进程不可达或请求已被新请求替代时保留当前目录。
    } finally {
      if (catalogRefresh.current?.controller === controller) catalogRefresh.current = undefined;
    }
  });

  const onWorkspaceRoomsChanged = useEffectEvent((workspace: string, room: string, action?: string) => {
    if (action === "deleted" && room) {
      workspaceActivity.current.delete(room);
      if (workspace === workspaceId) {
        roomListRevision.current++;
        setRoomLists((current) => current?.workspaceId === workspace && current.rooms.some(({ id }) => id === room)
          ? { ...current, rooms: current.rooms.filter(({ id }) => id !== room) } : current);
      }
    }
    if (workspace !== workspaceId) return;
    setRoomsAttempt((value) => value + 1);
  });

  useEffect(() => {
    const controller = new AbortController();
    const revision = workspaceRevision.current;
    setCatalogError("");
    void Promise.all([
      api<Workspace[]>("/workspaces", { signal: controller.signal }),
      api<RoleProfile[]>("/roles", { signal: controller.signal }),
    ]).then(([spaces, profiles]) => {
      if (controller.signal.aborted) return;
      if (workspaceRevision.current === revision) setWorkspaceState(spaces);
      setRoles(profiles);
      setCatalogReady(true);
    }).catch((error: unknown) => { if (!controller.signal.aborted) setCatalogError(errorText(error)); });
    void api<RolePreset[]>("/roles/presets", { signal: controller.signal }).then(setPresets).catch(() => {});
    return () => controller.abort();
  }, [catalogAttempt]);

  useEffect(() => () => {
    catalogRefresh.current?.controller.abort();
    catalogRefresh.current = undefined;
  }, []);

  useEffect(() => {
    const restore = () => {
      if (document.visibilityState === "hidden") {
        roomListSync.current?.cancel();
        return;
      }
      void refreshWorkspaceCatalog();
      roomListSync.current?.reload();
    };
    document.addEventListener("visibilitychange", restore);
    return () => document.removeEventListener("visibilitychange", restore);
  }, []);

  useEffect(() => {
    setRoomsError("");
    if (!workspaceId) {
      roomListSync.current = undefined;
      return;
    }
    let request: AbortController | undefined;
    let pendingReload = false;
    function load() {
      if (document.visibilityState === "hidden" || request) {
        pendingReload = true;
        return;
      }
      pendingReload = false;
      const controller = new AbortController();
      const revision = roomListRevision.current;
      const activityAtStart = receivedActivity.current;
      request = controller;
      const path = workspaceRooms(workspaceId!) + (archivesOpen ? "?archive=all" : "");
      void api<RoomSummary[]>(path, { signal: controller.signal }).then((values) => {
        if (!controller.signal.aborted && roomListRevision.current === revision) {
          setRoomLists({ workspaceId: workspaceId!, includesArchive: archivesOpen,
            rooms: values.map((room) => mergeRoomActivity(room, workspaceActivity.current.get(room.id), activityAtStart)) });
          setRoomsError("");
        }
      }).catch((error: unknown) => {
        if (!controller.signal.aborted && roomListRevision.current === revision) setRoomsError(errorText(error));
      }).finally(() => {
        if (request === controller) request = undefined;
        if (pendingReload && !controller.signal.aborted) load();
      });
    }
    function reload() {
      pendingReload = true;
      load();
    }
    roomListSync.current = {
      reload,
      cancel() {
        pendingReload = false;
        request?.abort();
        request = undefined;
      },
    };
    reload();
    return () => {
      if (roomListSync.current?.reload === reload) roomListSync.current = undefined;
      request?.abort();
      pendingReload = false;
    };
  }, [workspaceId, archivesOpen, roomsAttempt]);

  function bumpRoomListRevision() { roomListRevision.current++; }
  function bumpRoomsAttempt() { setRoomsAttempt((value) => value + 1); }
  function bumpCatalogAttempt() { setCatalogAttempt((value) => value + 1); }
  function deleteRoomActivity(id: string) { workspaceActivity.current.delete(id); }

  return {
    selection, setSelection, setArchiveWorkspace,
    workspaces, setWorkspaces, removedWorkspaces, setRemovedWorkspaces,
    roles, setRoles, presets, setRoomLists,
    workspaceActivity, receivedActivity,
    catalogReady, catalogError, bumpCatalogAttempt,
    roomsError, bumpRoomsAttempt,
    workspace, missingWorkspace, workspaceId, archivesOpen,
    rooms, roomListReady, archivedSelectionLoading, selectedRoom,
    refreshWorkspaceCatalog, onWorkspaceRoomsChanged,
    bumpRoomListRevision, deleteRoomActivity,
  };
}

export function useBranchCheckout(workspaceId: string | undefined, root: string | undefined) {
  const [checkout, setCheckout] = useState<{ root: string; branch: string }>();
  useEffect(() => {
    if (!workspaceId || !root) return;
    const controller = new AbortController();
    const refreshBranch = () => {
      void api<{ current?: string }>(workspacePath(workspaceId) + "/branches?" + new URLSearchParams({ project: root }),
        { signal: controller.signal }).then((info) => {
          if (!controller.signal.aborted) setCheckout({ root, branch: info.current ?? "HEAD" });
        }).catch(() => { if (!controller.signal.aborted) setCheckout(undefined); });
    };
    refreshBranch();
    window.addEventListener("focus", refreshBranch);
    return () => { controller.abort(); window.removeEventListener("focus", refreshBranch); };
  }, [workspaceId, root]);
  return checkout;
}
