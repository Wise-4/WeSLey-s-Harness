import { randomUUID } from "node:crypto";
import { findDiffAnchor, formatDiffReview, parsePatch, type DeleteResult, type DiffReviewNote } from "@myharness/shared";
import { HttpError } from "../errors.js";
import { isGitAncestor } from "../git/delivery.js";
import type { RoomEvent, RoomRecord } from "../storage/store.js";
import type { diffReviewCreateInput, diffReviewDispatchInput, diffReviewResolveInput, diffReviewUpdateInput } from "./inputs.js";
import { hasUnfinishedTask, messageContextChanged, requireUnarchived } from "./room-context.js";
import type { RoomCore } from "./room-core.js";
import { conflict } from "./room-state.js";

export class RoomReview {
  constructor(private readonly core: RoomCore) {}

  async createDiffReviewNote(roomId: string, input: ReturnType<typeof diffReviewCreateInput>): Promise<DiffReviewNote> {
    const opening = await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      requireUnarchived(room);
      this.core.available(room);
      return room;
    });
    const { source, review, current } = await this.currentReviewDiff(opening, input.version);
    const anchor = findDiffAnchor(parsePatch(source.patch, source.files), input.anchor);
    if (!anchor) throw new HttpError(400, "当前 Diff 没有这条行锚点");
    if (Buffer.byteLength(anchor.code) > 8192) throw new HttpError(400, "Diff 行超过 8 KiB");
    return this.core.queue.run(roomId, () => {
      const latest = this.core.getRoom(roomId);
      requireUnarchived(latest);
      this.core.available(latest);
      if (messageContextChanged(opening, latest) || latest.updatedAt !== current.updatedAt ||
          latest.taskState.taskBranch !== current.taskState.taskBranch || latest.taskState.mandateEpoch !== current.taskState.mandateEpoch ||
          latest.taskState.mainline?.revision !== current.taskState.mainline?.revision) {
        conflict("任务 Diff 已变化，请刷新并重新确认");
      }
      const note: DiffReviewNote = { id: randomUUID(), version: review.id, head: review.head,
        taskBranch: latest.taskState.taskBranch!, revision: 1, anchor, body: input.body };
      if (!this.core.store.diffReviews.addDiffReviewNote(roomId, note, review.tree)) conflict("此行已有批注，请刷新");
      return note;
    });
  }

  async updateDiffReviewNote(roomId: string, id: string, { body, revision }: ReturnType<typeof diffReviewUpdateInput>): Promise<DiffReviewNote> {
    return this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      requireUnarchived(room);
      this.core.available(room);
      const note = this.diffReviewNote(roomId, id, revision);
      if (!this.core.store.diffReviews.updateDiffReviewNote(roomId, id, revision, body)) conflict("批注已交办");
      return { ...note, body, revision: revision + 1 };
    });
  }

  async deleteDiffReviewNote(roomId: string, id: string, revision: number): Promise<DeleteResult> {
    return this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      requireUnarchived(room);
      this.core.available(room);
      this.diffReviewNote(roomId, id, revision);
      if (!this.core.store.diffReviews.deleteDiffReviewNote(roomId, id, revision)) conflict("批注已交办");
      return { id, deleted: true };
    });
  }

  async dispatchDiffReview(roomId: string, input: ReturnType<typeof diffReviewDispatchInput>): Promise<RoomEvent> {
    const opening = await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.requireDiffRemediationRoom(room);
      if (this.core.store.queue.hasQueuedMessage(roomId)) conflict("请等待已排队的消息处理完成");
      this.core.maintenance.add(roomId);
      return room;
    });
    try {
      const { review, current } = await this.currentReviewDiff(opening, input.version);
      return await this.core.queue.run(roomId, () => {
        if (this.core.isClosing()) conflict("守护进程正在关闭");
        const latest = this.core.getRoom(roomId);
        if (latest.archivedAt != null || latest.status !== "idle" || hasUnfinishedTask(latest.taskState) ||
            this.core.roomJobs(roomId).length || this.core.store.queue.hasQueuedMessage(roomId)) {
          conflict("请等待当前房间任务结束");
        }
        if (latest.updatedAt !== current.updatedAt || messageContextChanged(current, latest) ||
            latest.taskState.taskBranch !== current.taskState.taskBranch) {
          conflict("任务 Diff 已变化，请刷新并重新确认");
        }
        const state = latest.taskState;
        if (!review.dispatchable || state.finalCommitSha !== review.head || state.lastAuditedTreeSha !== review.tree) {
          conflict("交办需要当前任务已通过验收，且工作树和暂存区匹配该提交");
        }
        const team = state.team;
        if (!team) conflict("请先配置房间主脑");
        this.core.role(team.astraRoleId);
        const notes = input.notes.map(({ id, revision }) => this.diffReviewNote(roomId, id, revision));
        if (notes.some((note) => note.dispatchEventId || note.version !== review.id || note.taskBranch !== state.taskBranch)) {
          conflict("选中的批注已交办或属于旧 Diff");
        }
        const request = formatDiffReview(notes);
        const { next, event } = this.core.store.transaction(() => {
          const event = this.core.store.roomEvents.appendEvent(latest, { kind: "human_message", actorType: "human", actorId: "operator",
            contentText: request, payload: { diffReview: { noteIds: notes.map(({ id }) => id), version: review.id, head: review.head } } });
          for (const { id, revision } of notes) {
            if (!this.core.store.diffReviews.dispatchDiffReviewNote(roomId, id, revision, event.id)) conflict("批注已更新，请刷新");
          }
          const next = this.core.updatedRoom(latest, "coding", {
            ...state, mandateEpoch: state.mandateEpoch + 1, taskSourceEventId: event.id, conversation: null,
            pauseReason: undefined, stoppedSnapshot: undefined,
            organization: { request, phase: "astra", nodes: [], revisionCount: 0, target: state.organization?.target,
              flowVersion: 9, sourceEventIds: [event.id], engineering: { stage: "understand", acceptance: [], acceptanceRevision: 0 },
              diffReview: { eventId: event.id, opening: { head: review.head, indexTree: review.tree, worktreeTree: review.tree } },
              assignment: {
                background: state.organization?.request ?? latest.title, goal: request, preferences: state.organization?.assignment?.preferences ?? "",
                constraints: ["Use the current task worktree. Compare the original anchors and address the selected comments. Run verification before reporting."],
              } },
          });
          this.core.store.rooms.updateRoom(next);
          return { next, event };
        });
        this.core.emit(roomId, "event.appended", event);
        this.core.begin(next, (job) => this.core.organization.run(job), [team.astraRoleId], event.id);
        return event;
      });
    } finally {
      this.core.releaseMaintenance(roomId);
    }
  }

  async resolveDiffReviewNote(roomId: string, id: string, input: ReturnType<typeof diffReviewResolveInput>): Promise<DiffReviewNote> {
    const prepared = await this.core.queue.run(roomId, () => {
      const room = this.core.getRoom(roomId);
      this.requireDiffRemediationRoom(room);
      const note = this.diffReviewNote(roomId, id, input.revision);
      if (!note.remediationHead || note.resolvedHead || note.taskBranch !== room.taskState.taskBranch) {
        conflict("只有原任务中已产出验证提交的批注可核销");
      }
      const head = room.taskState.finalCommitSha;
      if (!head) conflict("当前提交未包含这条批注的整改产出");
      this.core.maintenance.add(roomId);
      return { room, note, head, remediationHead: note.remediationHead! };
    });
    try {
      const repo = this.core.project(prepared.room).repoRoot;
      if (prepared.head !== prepared.remediationHead && !await isGitAncestor(repo, prepared.remediationHead, prepared.head)) {
        conflict("当前提交未包含这条批注的整改产出");
      }
      const { review, current } = await this.currentReviewDiff(prepared.room, input.version);
      return await this.core.queue.run(roomId, () => {
        if (this.core.isClosing() || current.status !== "idle" || !review.dispatchable || review.head !== prepared.head ||
            current.taskState.finalCommitSha !== prepared.head) conflict("请刷新并检查当前已验收 Diff");
        const latest = this.core.getRoom(roomId);
        const latestNote = this.diffReviewNote(roomId, id, input.revision);
        if (latest.archivedAt != null || latest.status !== "idle" || hasUnfinishedTask(latest.taskState) || this.core.roomJobs(roomId).length ||
            latest.updatedAt !== current.updatedAt || messageContextChanged(current, latest) ||
            latest.taskState.taskBranch !== current.taskState.taskBranch || latest.taskState.finalCommitSha !== prepared.head ||
            latestNote.remediationHead !== prepared.remediationHead) {
          conflict("请刷新并检查当前已验收 Diff");
        }
        if (!this.core.store.diffReviews.resolveDiffReviewNote(roomId, id, input.revision, prepared.head)) conflict("批注已更新，请刷新");
        return { ...latestNote, resolvedHead: prepared.head, revision: latestNote.revision + 1 };
      });
    } finally {
      this.core.releaseMaintenance(roomId);
    }
  }

  private diffReviewNote(roomId: string, id: string, revision: number): DiffReviewNote {
    const note = this.core.store.diffReviews.getDiffReviewNote(roomId, id);
    if (!note) throw new HttpError(404, "批注不存在");
    if (note.revision !== revision) conflict("批注已更新，请刷新");
    return note;
  }

  private async currentReviewDiff(room: RoomRecord, version: string) {
    const source = await this.core.delivery.inspectDiff(room.id, "task").catch((error: unknown) => {
      if (error instanceof HttpError && [403, 404].includes(error.status)) conflict("原任务工作树已不可用，请刷新 Diff");
      throw error;
    });
    const current = this.core.getRoom(room.id);
    const review = source.review;
    if (review?.id !== version || messageContextChanged(room, current) || room.taskState.taskBranch !== current.taskState.taskBranch) {
      conflict("任务 Diff 已变化，请刷新并重新确认");
    }
    return { source, review, current };
  }

  private requireDiffRemediationRoom(room: RoomRecord): void {
    requireUnarchived(room);
    this.core.available(room);
    this.core.requireRoomIdle(room, "请等待当前房间任务结束");
    if (room.status !== "idle" || hasUnfinishedTask(room.taskState)) conflict("请先完成当前房间任务");
  }
}
