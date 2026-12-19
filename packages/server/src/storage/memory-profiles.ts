import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandSpec, MemoryCandidate, MemoryEntryInput, MemoryProfile, MemoryProfileTarget, MemoryScope, MemoryUndonePayload, MemoryUpdatedPayload } from "@myharness/shared";
import { HttpError } from "../errors.js";
import { matchesStatement, preferenceKind, preferenceStatements, samePreference, sensitive } from "./memory-safety.js";
import { memoryProfileDocPrefix } from "./knowledge.js";
import { chunkKnowledge, knowledgeSummary } from "./markdown-chunker.js";
import type { RoomEvent, RoomRecord, Store } from "./store.js";

const profileBytes = 64 * 1024;
const preferenceAgentBytes = 2 * 1024;
const keyPattern = /^[A-Za-z0-9_-]{1,64}$/u;
const control = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]/u;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const hash = (markdown: string) => createHash("sha256").update(markdown).digest("hex");
const emptyDisk = { markdown: "", revision: hash(""), exists: false };

type ProfileLocation = Pick<MemoryProfile, "target" | "workspaceId"> & {
  path: string;
  directories: string[];
  docId: string;
  scope: MemoryScope;
  title: string;
};
type DiskProfile = typeof emptyDisk;
type Entry = { section: string; content: string };
type ChangeSpan = { start: number; end: number; previousText: string; afterRevision: string; previouslyExisted: boolean };
type MemoryUpdateRecord = MemoryUpdatedPayload & { before?: Entry; beforeUpdateId?: number; after?: Entry; inverse?: ChangeSpan };

function changeSpan(previous: DiskProfile, markdown: string): ChangeSpan {
  const before = previous.markdown;
  let start = 0;
  let previousEnd = before.length;
  let end = markdown.length;
  while (start < previousEnd && start < end && before[start] === markdown[start]) start++;
  while (previousEnd > start && end > start && before[previousEnd - 1] === markdown[end - 1]) {
    previousEnd--;
    end--;
  }
  return { start, end, previousText: before.slice(start, previousEnd), afterRevision: hash(markdown), previouslyExisted: previous.exists };
}

function parse(markdown: string) {
  const lines = markdown.split("\n");
  const sections = new Map<string, number>();
  const entries = new Map<string, Entry & { line: number }>();
  let section: string | undefined;
  let fence: string | undefined;
  let malformed = false;
  for (const [line, raw] of lines.entries()) {
    const text = (line === 0 ? raw.replace(/^\uFEFF/u, "") : raw).replace(/\r$/u, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const heading = /^ {0,3}##[ \t]+(.+)$/u.exec(text);
    if (heading) {
      section = heading[1]!.replace(/[ \t]+#+[ \t]*$/u, "").trim();
      if (!sections.has(section)) sections.set(section, line);
      continue;
    }
    if (/^ {0,3}#[ \t]+/u.test(text)) section = undefined;
    if (!text.startsWith("- **[")) continue;
    const entry = /^- \*\*\[([A-Za-z0-9_-]+)\]\*\*[ \t]+(.+)$/u.exec(text);
    if (!section || !entry || !keyPattern.test(entry[1]!) || !entry[2]!.trim() || entries.has(entry[1]!)) {
      malformed = true;
      continue;
    }
    entries.set(entry[1]!, { section, content: entry[2]!, line });
  }
  return { lines, sections, entries, fence, malformed, cr: markdown.includes("\r\n") ? "\r" : "" };
}

function changeEntry(parsed: ReturnType<typeof parse>, key: string, replacement?: Entry): string {
  if (parsed.malformed) throw new HttpError(409, "Repair malformed or duplicate keyed entries before changing this memory");
  const previous = parsed.entries.get(key);
  const row = replacement ? `- **[${key}]** ${replacement.content}` : "";
  if (replacement && previous?.section === replacement.section) {
    const ending = parsed.lines[previous.line]!.endsWith("\r") ? "\r" : "";
    parsed.lines[previous.line] = row + ending;
    return parsed.lines.join("\n");
  }
  if (previous) parsed.lines.splice(previous.line, 1);
  if (!replacement) return parsed.lines.join("\n");
  if (previous) parsed = parse(parsed.lines.join("\n"));

  const heading = parsed.sections.get(replacement.section);
  const eol = parsed.cr + "\n";
  if (heading === undefined) {
    if (parsed.fence) throw new HttpError(409, "Close the Markdown code fence before adding a memory section");
    const prior = parsed.lines.join("\n");
    const separator = !prior ? "" : prior.endsWith(eol + eol) ? "" : prior.endsWith("\n") ? eol : eol + eol;
    return prior + separator + `## ${replacement.section}` + eol + eol + row + eol;
  }
  if (heading === parsed.lines.length - 1) {
    parsed.lines[heading] += parsed.cr;
    parsed.lines.push(parsed.cr, row + parsed.cr, "");
  } else {
    let position = heading + 1;
    while (position < parsed.lines.length - 1 && !parsed.lines[position]!.trim()) position++;
    const next = parsed.lines[position]!.trim();
    const separate = !!next && !next.startsWith("- **[");
    parsed.lines.splice(position, 0, ...(separate && position === heading + 1 ? [parsed.cr] : []),
      row + parsed.cr, ...(separate ? [parsed.cr] : []));
  }
  return parsed.lines.join("\n");
}

function bounded(markdown: string): void {
  if (Buffer.byteLength(markdown) > profileBytes) throw new HttpError(413, "Managed memory profiles are limited to 64 KiB");
  if (control.test(markdown)) throw new HttpError(400, "Managed memory must be UTF-8 Markdown");
}

function entryValue(entry: Entry | undefined): Entry | undefined {
  if (entry) return { section: entry.section, content: entry.content };
}

const equalEntry = (left: Entry | undefined, right: Entry | undefined) =>
  left?.section === right?.section && left?.content === right?.content;

// 回执能证明的范围由服务端生成。不能把一条命令成功解释为整个功能已经验收。
function observation(source: RoomEvent): string {
  const result = source.payload as { code?: number; timedOut?: boolean; testExitCode?: number; tree?: string;
    command?: CommandSpec; audit?: string; limitations?: string[] } | undefined;
  const commit = source.kind === "commit_created" && result?.testExitCode === 0 && result.tree && result.audit === "pass";
  if (!result?.command || !(commit || source.kind === "test_result" && result.code === 0 && !result.timedOut)) {
    throw new HttpError(400, "Observed memory requires a successful independent verification or verified commit event");
  }
  const command = [result.command.command, ...result.command.args].join(" ");
  const version = [commit && "提交 " + source.contentText!.slice(0,12), result.tree && "树 " + result.tree.slice(0,12)].filter(Boolean).join("，");
  const basis = version || "事件 #" + source.id;
  const note = result.limitations?.length ? "另有 " + result.limitations.length + " 项未验证，见原始验收记录。" : "";
  return "仅适用于" + basis + "。" + command + " 退出码为 0。" + (commit ? "独立审查通过。" : "") + note;
}

export class MemoryProfiles {
  private readonly root: string;

  constructor(private readonly store: Store, dataDir: string) {
    this.root = join(realpathSync(dataDir), "memory");
  }

  isManagedPath(path?: string): boolean {
    if (!path || !isAbsolute(path)) return false;
    const inside = relative(this.root, resolve(path));
    return !isAbsolute(inside) && inside !== ".." && !inside.startsWith(".." + sep);
  }

  read(target: MemoryProfileTarget, workspaceId?: string): MemoryProfile {
    const location = this.location(target, workspaceId);
    let disk: DiskProfile;
    try {
      disk = this.disk(location);
    } catch (error) {
      if (error instanceof HttpError && [400, 409, 413].includes(error.status) && this.store.memory.memoryProfileRevision(location.docId)) {
        this.store.memory.putMemoryProfile(location.docId);
      }
      throw error;
    }
    return this.syncIndex(location, disk);
  }

  save(target: MemoryProfileTarget, workspaceId: string | undefined, markdown: string, expectedRevision: string): MemoryProfile {
    bounded(markdown);
    const updated = parse(markdown);
    if (updated.malformed) throw new HttpError(400, "Memory keys must be unique and appear as keyed list entries below a section");
    const location = this.location(target, workspaceId);
    const current = this.disk(location);
    if (current.revision !== expectedRevision) throw new HttpError(409, "The memory profile has changed. Reopen it before saving");
    if (current.markdown === markdown) return this.syncIndex(location, current);
    return this.commit(location, current, markdown, profile => {
      if (target === "facts") {
        const prior = parse(current.markdown).entries;
        for (const item of this.store.memory.candidates(workspaceId!)) {
          if (item.target === target && !equalEntry(prior.get(item.key), updated.entries.get(item.key))) {
            this.store.memory.retireCandidates(target, workspaceId, item.key);
          }
        }
      }
      return profile;
    });
  }

  suggestPreference(source: RoomEvent, content: string) {
    const { key, value } = preferenceKind(content);
    const profile = this.read("preference");
    const before = entryValue(parse(profile.markdown).entries.get(key));
    if (before && (sensitive(before.section + " " + before.content) || preferenceKind(before.content).value === value)) return;
    const updateEventId = profile.evidence?.find(entry => entry.key === key)?.updateEventId;
    this.store.memory.proposeMemory(key, content, "多次提出相同的表达要求", source, "preference", before && { ...before, updateEventId });
  }

  upsert(room: RoomRecord, roleId: string, input: MemoryEntryInput, candidate?: MemoryCandidate):
    { changed: boolean; event?: RoomEvent; pending?: boolean } {
    const section = input.section.trim();
    const reason = input.reason.trim();
    const { target, action } = input;
    const { source, provenance } = this.validateProvenance(room, input);
    const content = provenance.kind === "observed" ? observation(source) : input.content?.trim();
    if (sensitive([content, section, reason].join(" "))) throw new HttpError(400, "Sensitive information cannot be retained");
    if (!section || /[\r\n]|[ \t]+#+$/u.test(section) || control.test(section) || !keyPattern.test(input.key) ||
        !reason || /[\r\n]/u.test(reason) || control.test(reason) ||
        action === "upsert" && (!content || /[\r\n]/u.test(content) || control.test(content))) {
      throw new HttpError(400, "Provide a valid memory section, key, single-line content for an upsert, and reason");
    }
    const location = this.location(target, target === "facts" ? room.workspaceId : undefined);
    const direct = target === "preference" && action === "upsert" && source.kind === "human_message" &&
      (source.payload as {directAccess?:string})?.directAccess === "edit";
    const kind = direct ? preferenceKind(content!) : undefined;
    const key = kind?.key.startsWith("reply-") ? kind.key : input.key;
    const current = this.disk(location);
    const parsed = parse(current.markdown);
    const before = entryValue(parsed.entries.get(key));
    const previous = before && this.syncIndex(location,current).evidence?.find(entry => entry.key === key);
    const after = action === "upsert" ? { section, content: content! } : undefined;
    // 确认只授权覆盖用户看到的那一版。检查与写盘共用同一次读取，其他键的编辑不影响确认。
    if (candidate && (!equalEntry(candidate.previous, before) || candidate.previous?.updateEventId !== previous?.updateEventId)) {
      throw new HttpError(409, "同名条目已更改，请重新核对最新内容");
    }
    const suggest = (why: string) => {
      if (before && sensitive(before.section + " " + before.content)) throw new HttpError(400, "Sensitive information cannot be retained");
      const pending = this.store.memory.proposeMemory(key, content!, why, source, target, before && { ...before, updateEventId: previous?.updateEventId });
      return { changed: false, pending };
    };
    if (provenance.kind === "inferred") return suggest(reason);
    if (kind) {
      if (/或|也许|可能|考虑|视情况|有时|偶尔|尽量/u.test(content!)) return suggest("这条偏好的适用范围或含义需要确认");
      if (before && samePreference(before.content, content!)) return { changed: false };
      const conflicting = preferenceStatements(source.contentText!).some(statement => {
        const other = preferenceKind(statement);
        return other.key === key && (other.value !== kind.value || other.next !== kind.next);
      });
      if (conflicting) return suggest("这条消息提出了不同的偏好，请选择要保留的内容");
      if (before) {
        const original = previous && this.store.roomEvents.getEvent(previous.sourceWorkspaceId, previous.provenance.sourceEventId);
        const correction = /改成|改为|改用|换成|更正|纠正/u.test(content!) ||
          original?.kind === "human_message" && /^(?:以后|今后)所有项目/u.test(before.content) && /^(?:以后|今后)所有项目/u.test(content!);
        if (!previous || !correction) return suggest("与已有偏好不同，请选择要保留的内容");
      }
    }
    if (!parsed.malformed && equalEntry(before, after)) {
      if (action === "remove") return { changed: false };
      if (JSON.stringify(previous?.provenance) === JSON.stringify(provenance)) return { changed: false };
    }
    const markdown = changeEntry(parsed, key, after);
    if (target === "preference" && action === "upsert" && Buffer.byteLength(markdown) > preferenceAgentBytes) {
      throw new HttpError(413, "Agent-maintained preferences are limited to 2 KiB; remove an existing entry or use the profile editor");
    }
    const payload: MemoryUpdateRecord = {
      target, workspaceId: location.workspaceId, key, action, section: after?.section ?? before!.section, reason,
      entryId: location.docId + ":" + key, before, after, inverse: changeSpan(current, markdown),
      beforeUpdateId: previous?.updateEventId, provenance,
    };
    return this.commit(location, current, markdown, () => {
      const event = this.store.roomEvents.appendEvent(room, { kind: "memory.updated", actorType: roleId === "operator" ? "human" : "agent", actorId: roleId, payload });
      this.store.memory.retireCandidates(target, location.workspaceId, key);
      return { changed: true, event };
    });
  }

  private validateProvenance(room: RoomRecord, input: MemoryEntryInput) {
    const provenance = input.provenance;
    if (!provenance) throw new HttpError(400, "Memory writes require a public source event and its evidence kind");
    if (!["explicit", "observed", "inferred"].includes(provenance.kind) ||
      !Number.isSafeInteger(provenance.sourceEventId) || provenance.sourceEventId <= 0) {
      throw new HttpError(400, "Provide a valid memory evidence kind and source event");
    }
    const source = this.store.roomEvents.getEvent(room.workspaceId, provenance.sourceEventId);
    const meta = source?.payload as { externalHistory?: boolean; instanceId?: string; directAccess?: string; taskSourceEventId?: number; audience?: string } | undefined;
    if (!source || source.roomId !== room.id || meta?.externalHistory || meta?.instanceId || source.kind === "agent_message" && meta?.audience === "progress" ||
      !["human_message", "memory.confirmed", "agent_message", "test_result", "commit_created", "briefing", "technical_result"].includes(source.kind)) {
      throw new HttpError(400, "Memory evidence must reference a public event from this room");
    }
    if (this.store.memory.withdrawnSource(source.id) || meta?.directAccess === "readonly" ||
        meta?.taskSourceEventId !== undefined && meta.taskSourceEventId !== room.taskState.taskSourceEventId) {
      throw new HttpError(409, "Memory evidence is no longer applicable to this request");
    }
    if (provenance.kind === "explicit") {
      if ((source.kind !== "human_message" && source.kind !== "memory.confirmed") || !provenance.quote?.trim() ||
        !source.contentText?.includes(provenance.quote) || input.action === "upsert" && input.content?.trim() !== provenance.quote.trim()) {
        throw new HttpError(400, "Explicit memory must retain an exact excerpt of the operator's source message");
      }
      if (source.kind === "human_message" && !matchesStatement(source.contentText, provenance.quote, input.action === "remove", input.target === "preference", input.key)) {
        throw new HttpError(400, "Cite a complete operator statement with an explicit and durable intent");
      }
    }
    if (input.action === "remove" && (provenance.kind !== "explicit" || source.kind !== "human_message")) {
      throw new HttpError(400, "Removing memory requires the operator's explicit instruction");
    }
    if (input.target === "preference" && provenance.kind !== "explicit") {
      throw new HttpError(400, "Global preferences require the operator's explicit statement; retain inferred routing advice as project knowledge");
    }
    return { source, provenance: { kind: provenance.kind, sourceEventId: provenance.sourceEventId,
      ...(provenance.kind === "explicit" && { quote: provenance.quote }) } };
  }

  /** 删除来源时只移除仍与原件完全相同的托管条目，手工修订保留。 */
  deleteRoom(room: RoomRecord): void {
    const remove = (target: MemoryProfileTarget, next: () => void) => {
      const location = this.location(target,room.workspaceId);
      const entries = this.store.memory.memoryProfileEvidence(location.docId).filter(entry => entry.sourceRoomId === room.id);
      if (!entries.length) return next();
      const current = this.disk(location);
      let markdown = current.markdown;
      for (const entry of entries) {
        const parsed = parse(markdown);
        if (equalEntry(parsed.entries.get(entry.key),entry)) markdown = changeEntry(parsed,entry.key);
      }
      if (markdown === current.markdown) return next();
      this.commit(location,current,markdown, () => {
        for (const entry of entries) this.store.memory.retireCandidates(target, location.workspaceId, entry.key);
        next();
      });
    };
    remove("preference", () => remove("facts", () => this.store.rooms.deleteRoom(room.id)));
  }

  contextMarkdown(target: MemoryProfileTarget, workspaceId?: string): string {
    const profile = this.read(target, workspaceId);
    if (!profile.evidence?.length) return profile.markdown;
    const parsed = parse(profile.markdown);
    const names = { explicit: "operator excerpt", observed: "verified observation", inferred: "unverified inference" };
    for (const entry of profile.evidence) {
      const row = parsed.entries.get(entry.key)!;
      parsed.lines[row.line] += ` [${names[entry.provenance.kind]}, source event ${entry.provenance.sourceEventId}]`;
    }
    return parsed.lines.join("\n");
  }

  undo(room: RoomRecord, eventId: number): RoomEvent {
    const source = this.store.roomEvents.getEvent(room.workspaceId, eventId);
    if (source?.roomId !== room.id || source.kind !== "memory.updated") throw new HttpError(404, "Memory update event not found in this room");
    if (this.store.memory.hasMemoryUndo(room.id, eventId)) throw new HttpError(409, "This memory update has already been undone");
    const { target, workspaceId, key, entryId, before, beforeUpdateId, after, inverse } = source.payload as MemoryUpdateRecord;
    if (target === "facts" && workspaceId !== room.workspaceId) throw new HttpError(404, "Memory update event not found in this room");
    if (this.store.memory.hasNewerMemoryUpdate(entryId, eventId)) {
      throw new HttpError(409, "This memory entry has a newer update that must be undone first");
    }
    const location = this.location(target, workspaceId);
    const current = this.disk(location);
    const parsed = parse(current.markdown);
    const actual = parsed.entries.get(key);
    if (!equalEntry(actual, after)) throw new HttpError(409, "This memory entry changed after the update and cannot be undone");
    // 同键上一个版本的来源房间可能已经删除。此时只移除本版，不能用逆向补丁复活它。
    const canRestore = !beforeUpdateId || this.store.memory.hasMemoryUpdate(beforeUpdateId,entryId);
    const exact = canRestore && current.exists && inverse?.afterRevision === current.revision ? inverse : undefined;
    const markdown = exact ? current.markdown.slice(0, exact.start) + exact.previousText + current.markdown.slice(exact.end)
      : changeEntry(parsed, key, canRestore ? before : undefined);
    const payload: MemoryUndonePayload = { eventId, target, workspaceId, entryId };
    return this.commit(location, current, markdown, () => {
      const event = this.store.roomEvents.appendEvent(room, { kind: "memory.undone", actorType: "human", actorId: "operator", payload });
      this.store.memory.retireCandidates(target, workspaceId, key);
      return event;
    }, !exact || exact.previouslyExisted);
  }

  private location(target: MemoryProfileTarget, workspaceId?: string): ProfileLocation {
    if (target === "preference") return {
      target, path: join(this.root, "preference.md"), directories: [this.root],
      docId: memoryProfileDocPrefix + target, scope: "global", title: "个人偏好",
    };
    if (!workspaceId || !/^[A-Za-z0-9_-]+$/u.test(workspaceId) || !this.store.workspaces.getWorkspace(workspaceId)) {
      throw new HttpError(404, "Workspace not found");
    }
    const workspaces = join(this.root, "workspaces");
    const workspace = join(workspaces, workspaceId);
    return { target, workspaceId, path: join(workspace, "facts.md"), directories: [this.root, workspaces, workspace],
      docId: memoryProfileDocPrefix + target + ":" + workspaceId, scope: "workspace", title: "工作区事实" };
  }

  private directories(location: ProfileLocation, create: boolean): boolean {
    for (const path of location.directories) {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) {
        if (!create) return false;
        mkdirSync(path, { mode: 0o700 });
      } else if (!info.isDirectory()) throw new HttpError(409, "Managed memory path is not a regular directory");
    }
    return true;
  }

  private disk(location: ProfileLocation): DiskProfile {
    if (!this.directories(location, false)) return emptyDisk;
    const info = lstatSync(location.path, { throwIfNoEntry: false });
    if (!info) return emptyDisk;
    if (!info.isFile() || info.nlink !== 1) throw new HttpError(409, "Managed memory must be a regular file");
    if (info.size > profileBytes) throw new HttpError(413, "Managed memory profiles are limited to 64 KiB");
    const fd = openSync(location.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let markdown: string;
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino) {
        throw new HttpError(409, "Managed memory file changed while opening");
      }
      if (opened.size > profileBytes) throw new HttpError(413, "Managed memory profiles are limited to 64 KiB");
      const bytes = Buffer.allocUnsafe(opened.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const count = readSync(fd, bytes, size, bytes.length - size, size);
        if (!count) break;
        size += count;
      }
      if (size > profileBytes) throw new HttpError(413, "Managed memory profiles are limited to 64 KiB");
      if (size !== opened.size) throw new HttpError(409, "Managed memory file changed while reading");
      try { markdown = decoder.decode(bytes.subarray(0, size)); }
      catch { throw new HttpError(400, "Managed memory must be UTF-8 Markdown"); }
    } finally { closeSync(fd); }
    bounded(markdown);
    return { markdown, revision: hash(markdown), exists: true };
  }

  private syncIndex(location: ProfileLocation, { markdown, revision }: DiskProfile): MemoryProfile {
    const { target, workspaceId, docId, scope, title } = location;
    const prior = this.store.memory.memoryProfileRevision(docId);
    if (!markdown.trim()) {
      if (prior) this.store.memory.putMemoryProfile(docId);
      return { target, workspaceId, markdown, revision };
    }
    if (prior !== revision) {
      this.store.memory.putMemoryProfile(docId, {
        scope, workspaceId, title, summary: knowledgeSummary(markdown, true), tags: [], contentHash: revision,
        sections: chunkKnowledge(markdown, true).sections,
      });
    }
    const entries = parse(markdown).entries;
    const evidence = this.store.memory.memoryProfileEvidence(docId).filter(entry => {
      const current = entries.get(entry.key);
      return current?.content === entry.content && current.section === entry.section;
    });
    return { target, workspaceId, markdown, revision, docId, ...(evidence.length && { evidence }) };
  }

  private replace(path: string, markdown: string): void {
    const temp = join(dirname(path), `.memory-${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, markdown, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private commit<T>(location: ProfileLocation, previous: DiskProfile, markdown: string, complete: (profile: MemoryProfile) => T, exists = true): T {
    bounded(markdown);
    const revision = hash(markdown);
    let written = false;
    try {
      return this.store.transaction(() => {
        const current = this.disk(location);
        if (current.revision !== previous.revision || current.exists !== previous.exists) {
          throw new HttpError(409, "The memory profile changed before it could be written");
        }
        this.directories(location, true);
        if (exists) this.replace(location.path, markdown);
        else rmSync(location.path);
        written = true;
        return complete(this.syncIndex(location, { markdown, revision, exists }));
      });
    } catch (error) {
      if (written) {
        try {
          const installed = this.disk(location);
          if (installed.exists === exists && installed.revision === revision) {
            if (previous.exists) this.replace(location.path, previous.markdown);
            else rmSync(location.path);
          }
        } catch (restoreError) {
          throw new AggregateError([error, restoreError], "Could not restore memory after an index transaction failed");
        }
      }
      throw error;
    }
  }
}
