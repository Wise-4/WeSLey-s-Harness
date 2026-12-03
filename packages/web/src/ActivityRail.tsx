import { ChevronDown, Sparkles, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import type { AgentToolActivity } from "@myharness/shared";

export interface ActivityData {
  thought?: string;
  tool: string[];
  toolActivity?: AgentToolActivity[];
}

const groups = ["查阅", "修改", "命令与工具", "其他"] as const;
const statusLabels: Record<NonNullable<AgentToolActivity["status"]>, string> = {
  pending: "待执行", in_progress: "执行中", completed: "已完成", failed: "失败",
};

function groupOf(kind: string | undefined): typeof groups[number] {
  if (kind === "read" || kind === "search" || kind === "fetch") return "查阅";
  if (kind === "edit" || kind === "move" || kind === "delete") return "修改";
  return kind === "execute" ? "命令与工具" : "其他";
}

const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

function compactDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function LiveElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{compactDuration(now - startedAt)}</>;
}

export function ActivityRail({ activity, live = false, durationMs, startedAt }: {
  activity: ActivityData;
  live?: boolean;
  durationMs?: number;
  startedAt?: number;
}) {
  const tools = activity.toolActivity ?? [];
  const legacy = tools.length ? [] : activity.tool;
  const total = tools.length + legacy.length;
  if (!activity.thought && !total) return null;

  const counts = {
    查阅: tools.filter(({ kind }) => groupOf(kind) === "查阅").length,
    修改: tools.filter(({ kind }) => groupOf(kind) === "修改").length,
    "命令与工具": tools.filter(({ kind }) => groupOf(kind) === "命令与工具").length,
    其他: tools.filter(({ kind }) => groupOf(kind) === "其他").length,
  };
  const summary: string[] = [];
  if (counts.查阅) summary.push(`读取 ${counts.查阅} 个文件`);
  if (counts.修改) summary.push(`修改 ${counts.修改} 个文件`);
  if (counts["命令与工具"]) summary.push(`运行 ${counts["命令与工具"]} 次命令`);
  if (counts.其他) summary.push(`${counts.其他} 项工具调用`);
  if (legacy.length) summary.push(`${legacy.length} 项工具调用`);
  if (!summary.length) summary.push("思考过程");

  const unfinished = tools.some(({ status }) => status === "pending" || status === "in_progress");
  const failed = tools.some(({ status }) => status === "failed");
  const state = live ? (unfinished ? "执行中" : "进行中") : failed ? "有失败" : "已完成";
  const duration = live ? (startedAt ? <LiveElapsed startedAt={startedAt} /> : undefined)
    : typeof durationMs === "number" ? compactDuration(durationMs) : undefined;

  return <details className="mh-activity-rail" data-live={live || undefined} data-state={failed ? "failed" : undefined}>
    <summary>
      <ChevronDown className="mh-rail-chevron" size={13} aria-hidden="true" />
      <span className="mh-rail-state"><i aria-hidden="true" />{state}</span>
      <span className="mh-rail-summary">{summary.join("、")}</span>
      {duration && <span className="mh-rail-duration">{duration}</span>}
    </summary>
    <div className="mh-rail-body">
      {activity.thought && <section className="mh-rail-thought" aria-label="思考过程">
        <h4><Sparkles size={12} aria-hidden="true" />思考</h4>
        <pre>{activity.thought}</pre>
      </section>}
      {groups.map((name) => {
        const group = tools.filter(({ kind }) => groupOf(kind) === name);
        if (!group.length) return null;
        return <section key={name} className="mh-rail-group" aria-label={name}>
          <h4>{name}</h4>
          <ul>{group.map(({ id, title, status, updatedAt, locations }) => {
            const unreported = !live && (status === "pending" || status === "in_progress");
            return <li key={id}>
              <div className="mh-rail-line">
                <Terminal size={12} aria-hidden="true" />
                <span className="mh-rail-tool" title={title}>{title || name}</span>
                {status && <span className="mh-rail-tool-status" data-status={unreported ? "unreported" : status}
                  title={unreported ? `最后报告：${statusLabels[status]}` : undefined}>
                  {unreported ? "未报告完成" : statusLabels[status]}
                </span>}
                <time dateTime={new Date(updatedAt).toISOString()}>{timeFormat.format(updatedAt)}</time>
              </div>
              {!!locations?.length && <div className="mh-rail-paths">
                {locations.slice(0, 3).map((path, index) => <code key={index} title={path}>{path}</code>)}
                {locations.length > 3 && <small>另有 {locations.length - 3} 个路径</small>}
              </div>}
            </li>;
          })}</ul>
        </section>;
      })}
      {!!legacy.length && <ul className="mh-rail-legacy">{legacy.map((line, index) => <li key={index}>{line}</li>)}</ul>}
    </div>
  </details>;
}
