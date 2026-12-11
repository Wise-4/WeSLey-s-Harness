import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { MemoryEntryInput, MemoryEntryProvenance, MemoryProfile, MemoryProfileTarget, MemoryScope, MemoryUndonePayload, MemoryUpdatedPayload } from "@myharness/shared";
import type { MemoryProfileEvidence } from "../../../shared/src/memory-evidence.js";
import { HttpError } from "../runtime/inputs.js";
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
type MemoryUpdateRecord = MemoryUpdatedPayload & { before?: Entry; after?: Entry; inverse?: ChangeSpan; provenance?: MemoryEntryProvenance };
type SourcedMemoryProfile = MemoryProfile & { evidence?: MemoryProfileEvidence[] };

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

function changeEntry(markdown: string, key: string, replacement?: Entry): string {
  let parsed = parse(markdown);
  if (parsed.malformed) throw new HttpError(409, "Repair malformed or duplicate keyed entries before changing this memory");
  const previous = parsed.entries.get(key);
  const row = replacement ? `- **[${key}]** ${replacement.content}` : "";
  if (replacement && previous?.section === replacement.section) {
    const ending = parsed.lines[previous.line]!.endsWith("\r") ? "\r" : "";
    parsed.lines[previous.line] = row + ending;
    return parsed.lines.join("\n");
  }
  if (previous) {
    parsed.lines.splice(previous.line, 1);
    if (!replacement) return parsed.lines.join("\n");
    parsed = parse(parsed.lines.join("\n"));
  }
  if (!replacement) return markdown;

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

  read(target: MemoryProfileTarget, workspaceId?: string): SourcedMemoryProfile {
    const location = this.location(target, workspaceId);
    let disk: DiskProfile;
    try {
      disk = this.disk(location);
    } catch (error) {
      if (error instanceof HttpError && [400, 409, 413].includes(error.status) && this.store.memoryProfileRevision(location.docId)) {
        this.store.putMemoryProfile(location.docId);
      }
      throw error;
    }
    return this.syncIndex(location, disk);
  }

  save(target: MemoryProfileTarget, workspaceId: string | undefined, markdown: string, expectedRevision: string): MemoryProfile {
    bounded(markdown);
    if (parse(markdown).malformed) throw new HttpError(400, "Memory keys must be unique and appear as keyed list entries below a section");
    const location = this.location(target, workspaceId);
    const current = this.disk(location);
    if (current.revision !== expectedRevision) throw new HttpError(409, "The memory profile has changed. Reopen it before saving");
    if (current.markdown === markdown) return this.syncIndex(location, current);
    return this.commit(location, current, markdown, (profile) => profile);
  }

  upsert(room: RoomRecord, roleId: string, input: MemoryEntryInput & { provenance?: MemoryEntryProvenance }): { changed: boolean; event?: RoomEvent } {
    const section = input.section.trim();
    const reason = input.reason.trim();
    const { target, key, action } = input;
    const content = input.content?.trim();
    if (!section || /[\r\n]|[ \t]+#+$/u.test(section) || control.test(section) || !keyPattern.test(key) ||
        !reason || /[\r\n]/u.test(reason) || control.test(reason) ||
        action === "upsert" && (!content || /[\r\n]/u.test(content) || control.test(content))) {
      throw new HttpError(400, "Provide a valid memory section, key, single-line content for an upsert, and reason");
    }
    const location = this.location(target, target === "facts" ? room.workspaceId : undefined);
    const provenance = action === "upsert" ? this.validateProvenance(room, input) : undefined;
    const current = this.disk(location);
    const parsed = parse(current.markdown);
    if (parsed.malformed) throw new HttpError(409, "Repair malformed or duplicate keyed entries before changing this memory");
    const before = entryValue(parsed.entries.get(key));
    const retained = provenance?.kind === "inferred" && !content!.startsWith("[待验证推断] ") ? "[待验证推断] " + content : content;
    const after = action === "upsert" ? { section, content: retained! } : undefined;
    const oldEvidence = this.store.memoryProfileEvidence(location.docId).find(entry => entry.key === key &&
      entry.content === before?.content && entry.section === before?.section)?.provenance;
    if (equalEntry(before, after) && JSON.stringify(oldEvidence) === JSON.stringify(provenance)) {
      this.syncIndex(location, current);
      return { changed: false };
    }
    const markdown = changeEntry(current.markdown, key, after);
    if (target === "preference" && action === "upsert" && Buffer.byteLength(markdown) > preferenceAgentBytes) {
      throw new HttpError(413, "Agent-maintained preferences are limited to 2 KiB; remove an existing entry or use the profile editor");
    }
    const payload: MemoryUpdateRecord = {
      target, workspaceId: location.workspaceId, key, action, section: after?.section ?? before!.section, reason,
      entryId: location.docId + ":" + key, before, after, inverse: changeSpan(current, markdown),
      ...(provenance && { provenance }),
    };
    return this.commit(location, current, markdown, () => ({
      changed: true,
      event: this.store.appendEvent(room, { kind: "memory.updated", actorType: "agent", actorId: roleId, payload }),
    }));
  }

  private validateProvenance(room: RoomRecord, input: MemoryEntryInput & { provenance?: MemoryEntryProvenance }): MemoryEntryProvenance | undefined {
    const provenance = input.provenance;
    const v9 = (room.taskState.organization as { flowVersion?: number } | undefined)?.flowVersion === 9;
    if (!provenance) {
      if (v9) throw new HttpError(400, "Memory writes require a public source event and its evidence kind");
      return;
    }
    if (!["explicit", "observed", "inferred"].includes(provenance.kind) ||
      !Number.isSafeInteger(provenance.sourceEventId) || provenance.sourceEventId <= 0) {
      throw new HttpError(400, "Provide a valid memory evidence kind and source event");
    }
    const source = this.store.getEvent(room.workspaceId, provenance.sourceEventId);
    if (!source || source.roomId !== room.id ||
      !["human_message", "agent_message", "test_result", "commit_created", "briefing", "technical_result"].includes(source.kind)) {
      throw new HttpError(400, "Memory evidence must reference a public event from this room");
    }
    if (provenance.kind === "explicit") {
      if (source.kind !== "human_message" || !provenance.quote?.trim() ||
        !source.contentText?.includes(provenance.quote) || input.content?.trim() !== provenance.quote.trim()) {
        throw new HttpError(400, "Explicit memory must retain an exact excerpt of the operator's source message");
      }
    }
    if (input.target === "preference" && provenance.kind !== "explicit") {
      throw new HttpError(400, "Global preferences require the operator's explicit statement; retain inferred routing advice as project knowledge");
    }
    if (provenance.kind === "observed") {
      const payload = source.payload as { code?: number; timedOut?: boolean; testExitCode?: number } | undefined;
      const verified = source.kind === "test_result" && payload?.code === 0 && !payload.timedOut ||
        source.kind === "commit_created" && payload?.testExitCode === 0;
      if (!verified) throw new HttpError(400, "Observed memory requires a successful independent verification or verified commit event");
    }
    return { kind: provenance.kind, sourceEventId: provenance.sourceEventId,
      ...(provenance.quote && { quote: provenance.quote }) };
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
    const source = this.store.getEvent(room.workspaceId, eventId);
    if (source?.roomId !== room.id || source.kind !== "memory.updated") throw new HttpError(404, "Memory update event not found in this room");
    if (this.store.hasMemoryUndo(room.id, eventId)) throw new HttpError(409, "This memory update has already been undone");
    const { target, workspaceId, key, entryId, before, after, inverse } = source.payload as MemoryUpdateRecord;
    if (target === "facts" && workspaceId !== room.workspaceId) throw new HttpError(404, "Memory update event not found in this room");
    if (this.store.hasNewerMemoryUpdate(entryId, eventId)) {
      throw new HttpError(409, "This memory entry has a newer update that must be undone first");
    }
    const location = this.location(target, workspaceId);
    const current = this.disk(location);
    const actual = parse(current.markdown).entries.get(key);
    if (!equalEntry(actual, after)) throw new HttpError(409, "This memory entry changed after the update and cannot be undone");
    const exact = current.exists && inverse?.afterRevision === current.revision ? inverse : undefined;
    const markdown = exact ? current.markdown.slice(0, exact.start) + exact.previousText + current.markdown.slice(exact.end)
      : changeEntry(current.markdown, key, before);
    const payload: MemoryUndonePayload = { eventId, target, workspaceId, entryId };
    return this.commit(location, current, markdown, () =>
      this.store.appendEvent(room, { kind: "memory.undone", actorType: "human", actorId: "operator", payload }),
    !exact || exact.previouslyExisted);
  }

  private location(target: MemoryProfileTarget, workspaceId?: string): ProfileLocation {
    if (target === "preference") return {
      target, path: join(this.root, "preference.md"), directories: [this.root],
      docId: memoryProfileDocPrefix + target, scope: "global", title: "个人偏好",
    };
    if (!workspaceId || !/^[A-Za-z0-9_-]+$/u.test(workspaceId) || !this.store.getWorkspace(workspaceId)) {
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

  private syncIndex(location: ProfileLocation, { markdown, revision }: DiskProfile): SourcedMemoryProfile {
    const { target, workspaceId, docId, scope, title } = location;
    const prior = this.store.memoryProfileRevision(docId);
    const haveText = !!markdown.trim();
    if (haveText && prior !== revision) {
      this.store.putMemoryProfile(docId, {
        scope, workspaceId, title, summary: knowledgeSummary(markdown, true), tags: [], contentHash: revision,
        sections: chunkKnowledge(markdown, true).sections,
      });
    } else if (!haveText && prior) this.store.putMemoryProfile(docId);
    const entries = parse(markdown).entries;
    const evidence = this.store.memoryProfileEvidence(docId).filter(entry => {
      const current = entries.get(entry.key);
      return current?.content === entry.content && current.section === entry.section;
    });
    return { target, workspaceId, markdown, revision, ...(haveText && { docId }), ...(evidence.length && { evidence }) };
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
