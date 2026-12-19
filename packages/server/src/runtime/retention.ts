import { dialogueText, type MemoryEntryInput, type RoomEvent, type RoomRecord } from "@myharness/shared";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import type { Store } from "../storage/store.js";
import { preferenceKind, preferenceStatements, repeatedPreference, sensitive } from "../storage/memory-safety.js";
import { HttpError } from "../errors.js";

export class Retention {
  private readonly queued = new Map<number, () => void>();
  private timer?: NodeJS.Immediate;

  constructor(private readonly store: Store, private readonly profiles: MemoryProfiles,
    private readonly publish: (event: RoomEvent) => void) {}

  private enqueue(source: number, action: () => void) {
    this.queued.set(source, action);
    this.timer ??= setImmediate(() => this.flush());
  }

  flush() {
    clearImmediate(this.timer);
    this.timer = undefined;
    for (const [id, apply] of this.queued) {
      this.queued.delete(id);
      try { apply(); }
      catch (error) {
        // 文件冲突、配额或磁盘错误只影响本次沉淀，不能让已完成的工程被重放。
        console.warn("Could not retain source event", id, error instanceof Error ? error.message : error);
      }
    }
  }

  onReply(room: RoomRecord, event: RoomEvent) {
    const reply = event.payload as { requestEventId?: number; toolRecovery?: unknown; stopReason?: string; instanceId?: string; audience?: string };
    if (!reply.requestEventId || reply.toolRecovery || reply.instanceId || reply.audience === "progress" || reply.stopReason !== "end_turn") return;
    const source = this.store.roomEvents.getEvent(room.workspaceId, reply.requestEventId);
    if (source?.roomId !== room.id || source.kind !== "human_message" ||
      (source.payload as {directAccess?: string})?.directAccess !== "edit") return;
    const text = dialogueText(source.contentText!, this.store.roles.getRole(event.actorId)!.handle);
    const statements = preferenceStatements(text);
    const repeated = !statements.length && repeatedPreference(text);
    if (!statements.length && !repeated) return;
    this.enqueue(source.id, () => {
      const current = this.store.rooms.getRoom(room.id);
      if (!current || current.archivedAt != null || this.store.memory.memorySourceUsed(source.id) ||
          ![current.taskState.team?.astraRoleId, current.taskState.team?.neonRoleId].includes(event.actorId)) return;
      if (repeated) {
        if (this.store.memory.previousPreference(source, repeated)) this.profiles.suggestPreference(source, repeated);
        return;
      }
      for (const content of statements) {
        const { key } = preferenceKind(content);
        if (this.store.memory.preferenceRevision(key) > source.id) continue;
        const { event: saved } = this.profiles.upsert(current, event.actorId, {
          key, action: "upsert", target: "preference", section: "偏好", content,
          reason: "用户明确表达的长期偏好", provenance: { kind:"explicit", sourceEventId:source.id, quote:content },
        });
        if (saved) this.publish(saved);
      }
    });
  }

  onVerifiedChange(room: RoomRecord, event: RoomEvent) {
    const org = room.taskState.organization!;
    const result = org.engineering?.result;
    const evidence = org.evidence;
    if (!result?.commit || !result.snapshot || !evidence || evidence.exitCode !== 0 ||
        evidence.tree !== result.snapshot.worktreeTree || org.engineering?.audit?.verdict !== "pass") return;
    const commit = result.commit;
    const command = [evidence.test.command, ...evidence.test.args].join(" ");
    if (sensitive(command) || command.length > 256 || /[\r\n]/u.test(command)) return;
    this.enqueue(event.id, () => {
      const current = this.store.rooms.getRoom(room.id);
      if (!current || current.archivedAt != null || current.taskState.finalCommitSha !== commit ||
          this.store.memory.memorySourceUsed(event.id)) return;
      this.save(current, room.taskState.team!.astraRoleId, {
        key: "last-verified", target: "facts", section: "Pinned", action: "upsert",
        reason: "验收与本地提交均已完成", provenance: { kind: "observed", sourceEventId: event.id },
      });
    });
  }

  private save(room: RoomRecord, roleId: string, input: MemoryEntryInput) {
    const profile = this.profiles.read(input.target, room.workspaceId);
    const previous = profile.evidence?.find(e => e.key === input.key);
    if (previous && (previous.provenance.sourceEventId >= input.provenance!.sourceEventId || previous.content === input.content)) return;
    if (!previous && profile.markdown.includes("**[" + input.key + "]**")) return;
    const {event} = this.profiles.upsert(room, roleId, input);
    if (event) this.publish(event);
  }

  resolve(room: RoomRecord, id: number, action: "accept" | "dismiss", edit?: string) {
    if (room.archivedAt != null) throw new HttpError(409, "请先恢复房间");
    const events: RoomEvent[] = [];
    const update = this.store.transaction(() => {
      const suggestion = this.store.memory.decideCandidate(id, room.workspaceId, action === "accept" ? "accepted" : "dismissed");
      if (!suggestion) throw new HttpError(409, "候选已处理或不属于当前项目");
      if (action === "dismiss") return;
      const content = (edit ?? suggestion.content).trim();
      if (!content || sensitive(content) || /[\r\n]/u.test(content)) throw new HttpError(400, "请核实内容，不能包含凭据或多行文本");
      const { target, key, sourceEventId } = suggestion;
      if (sourceEventId && this.store.memory.withdrawnSource(sourceEventId)) throw new HttpError(409, "来源已撤销，请忽略此项");
      const source = this.store.roomEvents.appendEvent(room, { kind: "memory.confirmed", actorType: "human", actorId: "operator",
        contentText: content, payload: { candidateId: id, target, roomId: suggestion.roomId, sourceEventId } });
      const {event} = this.profiles.upsert(room, "operator", { target, key,
        section: suggestion.previous?.section ?? (target === "preference" ? "偏好" : "Pinned"), action: "upsert", content,
        reason: "用户确认候选", provenance: {kind:"explicit",sourceEventId:source.id,quote:content} }, suggestion);
      events.push(source, event!);
      return event!.id;
    });
    for (const event of events) this.publish(event);
    this.store.onCandidatesChanged?.();
    return { changed: true, roomId: room.id, updateEventId: update };
  }
}
