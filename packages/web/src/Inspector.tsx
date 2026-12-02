import { CheckCircle2, ChevronDown, FileCode2, GitBranch, GitCommitHorizontal, PanelRightClose, ShieldCheck, Terminal, Undo2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { GitSnapshot } from "@myharness/shared";
import { MemorySourceBadges, memorySources } from "./Memory.js";
import type { MemoryHit, RoomDetail } from "./types.js";

function patchTone(line: string) {
  if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("---") || line.startsWith("+++")) return "diff-meta";
  if (line.startsWith("@@")) return "diff-hunk";
  if (line.startsWith("+")) return "diff-add";
  if (line.startsWith("-")) return "diff-remove";
  return "";
}

function testSummary(command: string) {
  try {
    const parts: unknown = JSON.parse(command);
    if (Array.isArray(parts)) return parts.map((part) => typeof part === "string" && /\s/.test(part) ? JSON.stringify(part) : String(part)).join(" ");
  } catch { /* Existing text commands use their stored display value. */ }
  return command;
}

export function Inspector({ room, onClose, onRevert, onOpenSource, busy }: {
  room: RoomDetail;
  onClose(): void;
  onRevert(expected: GitSnapshot): void;
  onOpenSource(hit: MemoryHit): void;
  busy: boolean;
}) {
  const { taskState: task, plan, diff } = room;
  const lastAudit = room.events.findLast((event) => event.kind === "audit_verdict");
  const lastOpen = room.events.findLast((event) => event.kind === "code_snapshot");
  const audit = room.status === "auditing" ? "审计中" : task.lastAuditedTreeSha ? "已通过" :
    lastAudit && lastAudit.seq > (lastOpen?.seq ?? 0) ? "待复审" : "待审计";
  const changes = diff && "files" in diff ? diff : undefined;
  const diffError = diff && "error" in diff ? diff.error : undefined;
  const stopped = room.status === "paused" ? task.stoppedSnapshot : undefined;
  const sources = room.events.flatMap(memorySources);

  return (
    <aside className="inspector" aria-label="真相面板">
      <div className="inspector-heading">
        <ShieldCheck size={17} aria-hidden="true" />
        <h2>真相面板</h2>
        <button type="button" aria-label="收起真相面板" className="icon-button" onClick={onClose}><PanelRightClose size={17} /></button>
      </div>
      <div className="inspector-scroll">
        <section className="inspector-section">
          <div className="inspector-label">当前方案</div>
          {plan ? <div className="plan-box">
            <strong>Plan v{plan.version}</strong>
            <div className="plan-copy">
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ img: ({ alt }) => alt ?? null }}>{plan.summaryMd}</ReactMarkdown>
            </div>
            {plan.constraints.length > 0 && <div className="plan-constraints">
              <b>补充约束</b><ul>{plan.constraints.map((constraint, index) => <li key={index}>{constraint}</li>)}</ul>
            </div>}
          </div> : <p className="inspector-empty">{task.activePlanSummary ? "直接开工" : "尚未采纳方案"}</p>}
        </section>
        <section className="inspector-section">
          <div className="inspector-label">任务状态</div>
          <dl className="task-details">
            <div><dt><GitBranch size={14} /> 分支</dt><dd title={task.taskBranch}>{task.taskBranch ?? "—"}</dd></div>
            <div><dt><Terminal size={14} /> 测试</dt><dd data-tone={task.lastTestExitCode === 0 ? "ok" : task.lastTestExitCode === undefined ? undefined : "error"}>
              {task.lastTestExitCode === undefined ? "尚无结果" : "退出 " + task.lastTestExitCode}
            </dd></div>
            {task.lastTestCommand && <div className="task-command"><code>{testSummary(task.lastTestCommand)}</code></div>}
            <div><dt><CheckCircle2 size={14} /> 审计</dt><dd data-tone={audit === "已通过" ? "ok" : undefined}>{audit}</dd></div>
            <div><dt><GitCommitHorizontal size={14} /> 提交</dt><dd title={task.finalCommitSha}>{task.finalCommitSha?.slice(0, 12) ?? "—"}</dd></div>
          </dl>
        </section>
        {sources.some(({ sourceEventId }) => sourceEventId !== undefined) && <section className="inspector-section">
          <div className="inspector-label">房间引用</div>
          <MemorySourceBadges hits={sources} onOpen={onOpenSource} />
        </section>}
        <section className="inspector-section diff-section">
          <div className="inspector-label diff-heading"><span>Git diff</span>{changes && <span className="diff-count">{changes.files.length} 个文件</span>}</div>
          {diffError && <p className="inspector-error" role="status">{diffError}</p>}
          {!diffError && !changes?.files.length && <p className="inspector-empty">{task.worktreePath ? "任务工作区暂无改动" : "等待任务工作区"}</p>}
          {changes && changes.files.length > 0 && <>
            <ul className="diff-files" aria-label="Git diff 文件">
              {changes.files.map((file) => <li key={file}><FileCode2 size={15} aria-hidden="true" /><code title={file}>{file}</code></li>)}
            </ul>
            <details className="patch-details" open>
              <summary><ChevronDown size={14} aria-hidden="true" /> Patch</summary>
              <pre className="patch-view" aria-label="Git patch">
                {changes.patch.trimEnd().split("\n").map((line, index) => <span className={patchTone(line)} key={index}>{line || " "}</span>)}
              </pre>
            </details>
          </>}
        </section>
        {stopped && <section className="inspector-section revert-section">
          <button type="button" className="button secondary" onClick={() => onRevert(stopped)} disabled={busy}><Undo2 size={16} />退回本轮修改前</button>
        </section>}
      </div>
    </aside>
  );
}
