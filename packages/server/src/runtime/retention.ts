import { createHash } from "node:crypto";
import { dialogueText, requestsReadOnly, type MemoryEntryInput, type RoomEvent, type RoomRecord } from "@myharness/shared";
import type { MemoryProfiles } from "../storage/memory-profiles.js";
import type { Store } from "../storage/store.js";
import { explicitPreference, sensitive, temporaryInstruction } from "../storage/memory-safety.js";
import { HttpError } from "./inputs.js";

function preference(text: string) {
  if (text.length > 512 || /[\r\n？?]|吗/u.test(text) || sensitive(text) || requestsReadOnly(text) || temporaryInstruction.test(text)) return;
  const explicit = explicitPreference(text.split(/(?<=[。！？!?；;])|(?<=\.)\s+/u,1)[0]!);
  if (explicit) return { content: explicit, confirmed: true };
  // 重复表达仅产生建议，不把一次要求或普通复述变成个人设置。
  const repeated = /^(?:请)?(先(?:给|说)结论|先列风险|用中文(?:回答|回复)|简短(?:回答|回复)|先说重点)[，,。！!\s]?/u.exec(text)?.[1];
  if (repeated) return { content: repeated, confirmed: false };
}

function preferenceKey(content: string) {
  if (/(?:中文|英文|英语|汉语|日语|日文)(?:回复|回答|答复|表达|交流|输出|[，,。！!]|$)/u.test(content)) return "reply-language";
  if (/先(?:说|给|列|写|看|展示)(?:结论|重点|背景|风险|依据)/u.test(content)) return "reply-order";
  if (/(?:简短|详细|简洁|简明)(?:回答|回复|答复|表达|说明)/u.test(content)) return "reply-length";
  return "preference-" + createHash("sha256").update(content).digest("hex").slice(0,16);
}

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
    const { requestEventId, toolRecovery } = event.payload as {requestEventId?: number; toolRecovery?: unknown};
    if (!requestEventId || toolRecovery) return;
    const source = this.store.getEvent(room.workspaceId, requestEventId);
    if (source?.roomId !== room.id || source.kind !== "human_message" ||
      (source.payload as {directAccess?: string})?.directAccess !== "edit") return;
    const intent = preference(dialogueText(source.contentText!, this.store.getRole(event.actorId)!.handle));
    if (!intent) return;
    this.enqueue(source.id, () => {
      const current = this.store.getRoom(room.id);
      if (!current || current.archivedAt != null || this.store.memorySourceUsed(source.id) ||
          ![current.taskState.team?.astraRoleId,current.taskState.team?.neonRoleId].includes(event.actorId)) return;
      const { content, confirmed } = intent;
      const key = preferenceKey(content);
      if (!confirmed) {
        if (this.store.previousPreference(source, content)) this.store.proposeMemory(key, content, "多次提出相同的表达要求", source);
        return;
      }
      this.save(current, event.actorId, {
        key, action: "upsert", target: "preference", section: "偏好", content,
        reason: "用户明确表达的长期偏好", provenance: { kind:"explicit", sourceEventId:source.id, quote:content },
      });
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
      const current = this.store.getRoom(room.id);
      if (!current || current.archivedAt != null || current.taskState.finalCommitSha !== commit ||
          this.store.memorySourceUsed(event.id)) return;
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
      const suggestion = this.store.decideCandidate(id, room.workspaceId, action === "accept" ? "accepted" : "dismissed");
      if (!suggestion) throw new HttpError(409, "候选已处理或不属于当前项目");
      if (action === "dismiss") return;
      const content = (edit ?? suggestion.content).trim();
      if (!content || sensitive(content) || /[\r\n]/u.test(content)) throw new HttpError(400, "请核实内容，不能包含凭据或多行文本");
      const { target, key, sourceEventId } = suggestion;
      if (sourceEventId && this.store.withdrawnSource(sourceEventId)) throw new HttpError(409, "来源已撤销，请忽略此项");
      const profile = this.profiles.read(target,room.workspaceId);
      if (profile.markdown.includes("**[" + key + "]**")) throw new HttpError(409, "已有同名记录，请先核对现有记录");
      const source = this.store.appendEvent(room, { kind: "memory.confirmed", actorType: "human", actorId: "operator",
        contentText: content, payload: { candidateId: id, target, roomId: suggestion.roomId, sourceEventId } });
      const {event} = this.profiles.upsert(room, "operator", { target, key,
        section: target === "preference" ? "偏好" : "Pinned", action: "upsert", content,
        reason: "用户确认候选", provenance: {kind:"explicit",sourceEventId:source.id,quote:content} });
      events.push(source, event!);
      return event!.id;
    });
    for (const event of events) this.publish(event);
    this.store.onCandidatesChanged?.();
    return { changed: true, roomId: room.id, updateEventId: update };
  }
}
