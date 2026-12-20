import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { DecisionInput, DeleteResult, DeliveryPreview, DeliveryResult, EndTaskInput, GitSnapshot, RoomResumeInput, StopTurnResult, TeamConfig } from "@myharness/shared";
import { api, ApiError, errorText, roomPath } from "../shared/api.js";
import type { AppAlert, Connection, RoomLists, Selection } from "./app-model.js";
import type { DialogRequest } from "../shared/dialog-types.js";
import { forgetRoomDraft } from "../chat/room-drafts.js";
import type { MessageDraft, OverrideInput, RoomDetail, RoomSummary } from "../shared/types.js";

interface RoomActionDependencies {
  roomId?: string;
  room?: RoomDetail;
  workspaceId?: string;
  archivesOpen: boolean;
  connection: Connection;
  planEventId?: number;
  refresh(): void;
  reloadPlan(): void;
  forgetRoom(id: string): void;
  clearNotification(id: string): void;
  setRoomLists: Dispatch<SetStateAction<RoomLists | undefined>>;
  selectRoom(selection: Selection): void;
  setDialog: Dispatch<SetStateAction<DialogRequest | undefined>>;
  setAlert: Dispatch<SetStateAction<AppAlert | undefined>>;
  bumpRoomListRevision(): void;
  bumpRoomsAttempt(): void;
  deleteRoomActivity(id: string): void;
}

export function useRoomActions(deps: RoomActionDependencies) {
  const { roomId, room, workspaceId, archivesOpen, connection, planEventId, refresh, reloadPlan, forgetRoom, clearNotification,
    setRoomLists, selectRoom, setDialog, setAlert, bumpRoomListRevision, bumpRoomsAttempt, deleteRoomActivity } = deps;
  const [busyRooms, setBusyRooms] = useState<ReadonlySet<string>>(() => new Set());
  const pendingRoomActions = useRef(new Set<string>());
  const pendingStops = useRef(new Set<string>());
  const stoppingById = useRef(new Set<string>());
  const [stoppingTurns, setStoppingTurns] = useState<ReadonlySet<string>>(() => new Set());
  const visibleRoom = useRef(roomId);
  const busy = !!room?.openingHistory || !!roomId && busyRooms.has(roomId);

  useLayoutEffect(() => { visibleRoom.current = roomId; }, [roomId]);

  function beginRoomAction(id: string) {
    if (pendingRoomActions.current.has(id) || pendingStops.current.has(id)) return false;
    pendingRoomActions.current.add(id);
    setBusyRooms(new Set([...pendingRoomActions.current, ...pendingStops.current]));
    return true;
  }

  function endRoomAction(id: string) {
    pendingRoomActions.current.delete(id);
    setBusyRooms(new Set([...pendingRoomActions.current, ...pendingStops.current]));
  }

  const roomAction = useCallback(async (path: string, body: unknown, success?: string, method?: "DELETE") => {
    if (!roomId || !beginRoomAction(roomId)) throw new Error("房间操作暂不可用");
    if (visibleRoom.current === roomId) setAlert(undefined);
    try {
      await api(roomPath(roomId) + path, { body, method });
      if (visibleRoom.current === roomId) {
        if (success) setAlert({ tone: "success", text: success });
        // The connected room has already received the accepted event and state over WS.
        // Refetching the whole history here would buffer incoming chunks behind another GET.
        if (path !== "/messages" || connection !== "online") refresh();
      }
    } catch (error) {
      const message = path === "/revert-turn" && error instanceof ApiError && error.status === 409
        ? "回退冲突：停止后工作树或暂存区发生变更，已保留现场。"
        : errorText(error);
      if (visibleRoom.current === roomId && path !== "/messages") {
        setAlert({ tone: "error", text: message });
        if ((path === "/decision" || path === "/resume") && error instanceof ApiError && error.status === 409) refresh();
      }
      throw error;
    } finally {
      endRoomAction(roomId);
    }
  }, [roomId, refresh, connection]);

  async function send(draft: MessageDraft) {
    try {
      await roomAction("/messages", draft);
    } catch (error) {
      if ((draft.proposal || draft.proposalRef) && visibleRoom.current === roomId && error instanceof ApiError && error.status === 409) {
        setAlert({ tone: "error", text: error.message, roomId });
        refresh();
        reloadPlan();
      }
      throw error;
    }
  }

  const cancelQueued = (id?: string) => {
    void roomAction(id === undefined ? "/queue" : "/queue/" + encodeURIComponent(id), undefined, undefined, "DELETE").catch(() => {});
  };
  const resume = (input?: RoomResumeInput) => { void roomAction("/resume", input ?? {}).catch(() => {}); };
  const dismissNotice = () => { void roomAction("/dismiss-notice", {}, "已忽略提示。").catch(() => {}); };
  // A pending message receipt must never prevent the operator from stopping live work.
  async function stop() {
    if (!roomId || pendingStops.current.has(roomId)) return;
    pendingStops.current.add(roomId);
    setBusyRooms(new Set([...pendingRoomActions.current, ...pendingStops.current]));
    setAlert(undefined);
    try {
      await api(roomPath(roomId) + "/stop", { body: {} });
      if (visibleRoom.current === roomId) refresh();
    } catch (error) {
      if (visibleRoom.current === roomId) setAlert({ tone: "error", roomId, text: "停止失败，请重试。" + errorText(error) });
    } finally {
      pendingStops.current.delete(roomId);
      setBusyRooms(new Set([...pendingRoomActions.current, ...pendingStops.current]));
    }
  }
  const revert = (expected: GitSnapshot) => { void roomAction("/revert-turn", { expected }, "已退回本轮修改前。").catch(() => {}); };
  const decide = useCallback((input: DecisionInput) => roomAction("/decision", input), [roomAction]);

  async function renameRoom(id: string, title: string) {
    const renamed = await api<RoomSummary>(roomPath(id), { method: "PATCH", body: { title } });
    setRoomLists((current) => current && ({ ...current, rooms: current.rooms.map((item) => item.id === id ? renamed : item) }));
    if (visibleRoom.current === id) refresh();
    bumpRoomsAttempt();
  }

  async function archiveRoom(item: RoomSummary, archiving = item.archivedAt == null) {
    if (!beginRoomAction(item.id)) return;
    try {
      const updated = await api<RoomSummary>(roomPath(item.id) + (archiving ? "/archive" : "/restore"), { method: "POST" });
      bumpRoomListRevision();
      setRoomLists((current) => current?.workspaceId === item.workspaceId ? {
        ...current, rooms: current.rooms.map((room) => room.id === item.id ? { ...room, ...updated } : room),
      } : current);
      if (visibleRoom.current === item.id) {
        if (archiving && !archivesOpen) selectRoom({ workspaceId: item.workspaceId });
        else refresh();
      }
      bumpRoomsAttempt();
    } catch (error) {
      setAlert({ tone: "error", text: errorText(error), roomId: visibleRoom.current });
    } finally {
      endRoomAction(item.id);
    }
  }

  async function saveTeam(id: string, team: TeamConfig) {
    await api<RoomSummary>(roomPath(id), { method: "PATCH", body: { team } });
    if (visibleRoom.current === id) refresh();
  }

  async function confirmDelivery(id: string, preview: DeliveryPreview) {
    const result = await api<DeliveryResult>(roomPath(id) + "/delivery/merge", {
      body: { expectedDefaultHead: preview.defaultHead, expectedTaskHead: preview.taskHead, expectedTargetVersion: preview.targetVersion },
    });
    if (visibleRoom.current === id) refresh();
    setAlert({ tone: "success", text: `已合入 ${result.defaultBranch} · ${result.commitSha.slice(0, 12)}`,
      action: { label: "开始新任务", run: () => { void resetTask(id); } } });
  }

  function openEndTask() {
    if (!room) return;
    const { taskSourceEventId, mandateEpoch: expectedEpoch, organization } = room.taskState;
    if (organization && organization.phase !== "done" && taskSourceEventId) {
      setDialog({ kind: "endTask", room, input: { expectedEpoch, taskSourceEventId } });
    } else if (planEventId) {
      setDialog({ kind: "endTask", room, input: { expectedEpoch, proposalEventId: planEventId } });
    }
  }

  async function endTask(id: string, input: EndTaskInput) {
    if (roomId !== id) throw new Error("会话已切换，请回到原会话核对。");
    await roomAction("/task/end", input, input.proposalEventId ? "方案已撤回，原文保留。" : "主任务已结束，聊天和改动已保留。");
    bumpRoomsAttempt();
  }

  async function resetTask(id: string) {
    if (!beginRoomAction(id)) return;
    setAlert(undefined);
    try {
      await api(roomPath(id) + "/task/reset", { method: "POST" });
      if (visibleRoom.current === id) {
        setAlert({ tone: "success", text: "已解绑当前任务，可以开始新任务。" });
        refresh();
      }
      bumpRoomsAttempt();
    } catch (error) {
      if (visibleRoom.current === id) setAlert({ tone: "error", text: errorText(error) });
    } finally {
      endRoomAction(id);
    }
  }

  async function deleteRoom(id: string) {
    await api<DeleteResult>(roomPath(id), { method: "DELETE" });
    bumpRoomListRevision();
    forgetRoom(id);
    forgetRoomDraft(id);
    clearNotification(id);
    deleteRoomActivity(id);
    setRoomLists((current) => current && ({ ...current, rooms: current.rooms.filter((item) => item.id !== id) }));
    if (visibleRoom.current === id) selectRoom({ workspaceId });
    bumpRoomsAttempt();
  }

  const stopTurn = useCallback(async (turnId: string) => {
    if (!roomId || stoppingById.current.has(turnId)) return;
    stoppingById.current.add(turnId);
    setStoppingTurns(new Set(stoppingById.current));
    try {
      await api<StopTurnResult>(roomPath(roomId) + "/turns/" + encodeURIComponent(turnId) + "/stop", { method: "POST" });
    } catch (error) {
      if (visibleRoom.current === roomId && !(error instanceof ApiError && error.status === 404)) {
        setAlert({ tone: "error", text: errorText(error) });
      }
    } finally {
      stoppingById.current.delete(turnId);
      setStoppingTurns(new Set(stoppingById.current));
      if (visibleRoom.current === roomId) refresh();
    }
  }, [roomId, refresh]);

  async function overrideRole(roleId: string, input: OverrideInput, resumeEpoch?: number) {
    await roomAction("/roles/" + encodeURIComponent(roleId) + "/override", input, "已更新当前聊天的模型设置。");
    if (resumeEpoch !== undefined) await roomAction("/resume", { target: "organization", expectedEpoch: resumeEpoch });
  }

  async function resetRoleSession(roleId: string) {
    await roomAction("/roles/" + encodeURIComponent(roleId) + "/reset-session", {}, "已重置当前房间的角色会话。");
  }

  return {
    busy, stoppingRoom: !!roomId && pendingStops.current.has(roomId), roomAction, send, cancelQueued, resume, dismissNotice, stop, revert, decide,
    stoppingTurns, stopTurn, renameRoom, archiveRoom, saveTeam, confirmDelivery,
    openEndTask, endTask, resetTask, deleteRoom, overrideRole, resetRoleSession,
    isRoomVisible(id: string) { return visibleRoom.current === id; },
  };
}
