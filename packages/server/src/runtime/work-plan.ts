import { randomUUID } from "node:crypto";
import type { CommandSpec, ExecutionNode } from "@myharness/shared";

interface Assignment {
  roleId: string; task: string; planItemKey?: string; writeScope?: string[]; dependsOn?: string[];
  rationale?: string; reworkOf?: string; test?: CommandSpec;
}
const ordered = (items: string[] = []) => [...new Set(items.map(x => x.trim()))].sort();
const fingerprint = (n: ExecutionNode) => JSON.stringify([n.roleId, n.goal, n.writeScope, n.dependsOn, n.rationale,
  n.reworkOf ?? null, n.workerTest ? [n.workerTest.command, n.workerTest.args, n.workerTest.timeoutMs ?? null] : null]);

/** Only a new operator mandate creates a new key space. The issuer and its retry count do not. */
export function registerAssignments(prior: ExecutionNode[], parentId: string, tasks: Assignment[]): ExecutionNode[] {
  const keyed = new Map(prior.filter(n => n.planItemKey).map(n => [n.planItemKey!, n]));
  const added: ExecutionNode[] = [];
  for (const a of tasks) {
    const key = a.planItemKey;
    if (!key || !a.writeScope?.length || !a.rationale?.trim()) throw new Error("V9 editing requires planItemKey, writeScope and rationale");
    // Conservative ownership on the two supported platforms, including case-insensitive volumes.
    const scope = ordered(a.writeScope.map(s => s.normalize("NFC").toLowerCase()));
    if (scope.some(s => !s || s.includes("\\") || (s !== "*" && /[*?\[\]]/u.test(s)) || s.startsWith("/") || /^[A-Za-z]:/u.test(s) || s.split("/").some(p => !p || p === ".." || p === "."))) {
      throw new Error("writeScope must contain relative paths or named ownership units");
    }
    const n: ExecutionNode = { id: randomUUID(), parentId, tier: "subagent", roleId: a.roleId, goal: a.task, summary: a.task,
      planItemKey: key, writeScope: scope, dependsOn: ordered(a.dependsOn), rationale: a.rationale,
      workerTest: a.test, reworkOf: a.reworkOf, startedAt: Date.now(), status: "waiting", workerStage: "queued" };
    const seen = keyed.get(key);
    if (seen) {
      if (fingerprint(seen) !== fingerprint(n)) throw new Error("Plan item already exists with different parameters: " + key);
      continue;
    }
    keyed.set(key, n); added.push(n);
  }
  const visiting = new Set<string>(), done = new Set<string>();
  function visit(key: string) {
    if (done.has(key)) return;
    if (visiting.has(key)) throw new Error("Cyclic plan dependency: " + key);
    const n = keyed.get(key);
    if (!n) throw new Error("Unknown plan dependency: " + key);
    visiting.add(key);
    for (const dep of n.dependsOn!) {
      visit(dep);
      if (!keyed.get(dep)!.workerTest) throw new Error("A dependency producer needs an independent test: " + dep);
    }
    visiting.delete(key); done.add(key);
  }
  for (const n of added) visit(n.planItemKey!);
  return added;
}

const overlaps = (a: string, b: string) => a === "*" || b === "*" || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");

/** Select a non-overlapping write wave; only integrated producer commits are usable. */
export function readyAssignments(nodes: ExecutionNode[]) {
  const keyed = new Map(nodes.filter(n => n.planItemKey).map(n => [n.planItemKey!, n]));
  const scopes: string[] = [];
  const ready = new Map<string, NonNullable<ExecutionNode["inputs"]>>();
  for (const n of nodes) {
    if (!n.planItemKey || n.workerStage !== "queued") continue;
    const producers = n.dependsOn!.map(k => keyed.get(k)!);
    if (producers.some(p => p.workerStage !== "merged" || !p.commit) || n.writeScope!.some(s => scopes.some(t => overlaps(s,t)))) continue;
    ready.set(n.id, producers.map(p => ({ planItemKey: p.planItemKey!, nodeId: p.id, commit: p.resolution?.commit ?? p.commit! })));
    scopes.push(...n.writeScope!);
  }
  return ready;
}
