import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcessSupervisor } from "../packages/server/src/process/process-supervisor.js";

const tests = [
  "probes/probe-memory", "probes/probe-git-proc", "git-process", "ux-command-policy",
  "v1-storage-git", "ux-room-management", "ux-folder-workspace", "ux-multi-project-workspace", "ux-multi-project-browser", "ux-multi-project-acp", "ux-diff-parser", "ux-v3-files", "ux-v3-markdown",
  "ux-room-notifications", "acp-turn-deadline", "v7-durable-message-queue",
  "p1-message-media", "p1-acp-pool", "p2-workspace-setup", "p2-git-delivery", "p2-diff-review",
  "p2-review-worktree", "ux-v4-prism", "v4-markdown-chunker", "v4-knowledge-memory", "v5-diff-decouple",
  "v6-auto-memory", "personal-room", "v7-parallel-chat-queue", "v7-workbench-tools",
  "wave2-agent-history", "wave2-navigator", "wave2-worker-recovery", "wave2-worker-feedback", "wave2-composer-browser",
  "wave3-steering", "wave3-decision", "wave3-diff-review", "wave3-worker-setup", "wave3-room-search", "wave3-primary-sessions",
  "v9-operator-messages",
  "room-command-queue", "v9-work-context", "v9-engineering-ownership", "v9-publication-recovery", "v9-work-plan", "v9-collaboration", "astra-delegation", "v9-conflict-recovery", "v9-memory-feedback", "v9-cutoff-replay",
  "v9-addressed-resume", "v9-conversation-browser", "v9-tool-continuation", "v9-operator-instructions",
  "v9-single-lead", "v9-team-editor-browser", "v9-acp-recovery", "v9-model-picker-browser",
  "v9-first-response", "astra-workbench-browser", "astra-memory-browser", "astra-recall",
  "astra-preferences", "astra-handoff", "astra-dialogue", "astra-handoff-browser", "astra-reading-browser", "ux-room-switch-browser", "ux-chat-timeline-browser",
  "directed-review",
  "acceptance-checklist", "phase3-acceptance-file", "phase3-csv", "phase3-workbench-browser",
  "phase3-reading", "phase3-attention", "phase3-activity-browser",
  "external-session",
  "operator-state", "room-sync", "live-diff-watch", "review-web-browser", "vector-single-writer",
];
const root = fileURLToPath(new URL("../", import.meta.url));
const tsx = import.meta.resolve("tsx");
const concurrent = process.argv.slice(2);
if (concurrent.length > 1 || concurrent.some((arg) => arg !== "--serial" && !/^--concurrency=[1-9]\d*$/u.test(arg))) {
  throw new Error("Usage: pnpm p2:accept [--serial | --concurrency=N]");
}
const workers = Math.min(tests.length, concurrent[0] === "--serial" ? 1 : Number(concurrent[0]?.split("=")[1] ?? 4));
const active = new Set<ProcessSupervisor>();
const failures = new Map<string, string>();
const pending = tests.values();
let stopping = false;
let passed = 0;
const started = performance.now();
const seconds = (since: number) => ((performance.now() - since) / 1000).toFixed(2) + "s";

const stop = () => {
  stopping = true;
  for (const child of active) void child.terminate().catch((error: unknown) => console.error(error));
};
process.once("SIGINT", stop);
if (process.platform !== "win32") process.once("SIGTERM", stop);

async function execute(name: string): Promise<void> {
  const timestamp = performance.now();
  const path = join(root, "scripts", ...(name.startsWith("probes/") ? name.split("/") : ["integration", name])) + ".ts";
  const chunks: Buffer[] = [];
  let scratch: string | undefined;
  let supervisor: ProcessSupervisor | undefined;
  let failure: string | undefined;
  try {
    scratch = await mkdtemp(join(tmpdir(), "myharness-integration-"));
    if (stopping) return;
    supervisor = new ProcessSupervisor(process.execPath, ["--import", tsx, path], {
      cwd: root, watchParent: true, env: { ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch },
    });
    active.add(supervisor);
    supervisor.child.stdin.end();
    const capture = (chunk: Buffer) => chunks.push(chunk);
    supervisor.child.stdout.on("data", capture);
    supervisor.child.stderr.on("data", capture);
    const { code, signal } = await supervisor.closed;
    if (code !== 0) throw new Error(signal ? "Signal " + signal : "Exit " + code);
  } catch (error) {
    failure = String(error);
  } finally {
    if (supervisor) active.delete(supervisor);
    if (scratch) {
      try {
        await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        failure = [failure, "Temporary directory cleanup failed: " + String(error)].filter(Boolean).join("\n");
      }
    }
  }
  if (failure) {
    failures.set(name, failure + "\n" + Buffer.concat(chunks).toString("utf8"));
    console.log("[FAIL] " + name + " " + seconds(timestamp));
  } else {
    passed++;
    console.log("[PASS] " + name + " " + seconds(timestamp));
  }
}

await Promise.all(Array.from({ length: workers }, async () => {
  while (!stopping) {
    const next = pending.next();
    if (next.done) return;
    await execute(next.value);
  }
}));
for (const [name, output] of failures) console.error("\n--- " + name + " ---\n" + output.trimEnd());
console.log(`Integration: ${passed}/${tests.length} passed, ${failures.size} failed, concurrency=${workers}, ${seconds(started)}`);
process.exitCode = stopping || failures.size ? 1 : 0;
