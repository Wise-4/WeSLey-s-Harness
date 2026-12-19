import { ChevronDown, Sparkles, Terminal } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { toolCategory, type AgentToolActivity, type ToolCategory, type TurnActivity } from "@myharness/shared";

const labels: Record<ToolCategory, string> = { read: "查阅", edit: "修改", command: "命令", other: "工具" };
const statusLabels: Record<NonNullable<AgentToolActivity["status"]>, string> = {
  pending: "待执行", in_progress: "执行中", completed: "已完成", failed: "失败",
};
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

export function compactDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function LiveElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{compactDuration(now - startedAt)}</>;
}

const categoryOf = (tool: AgentToolActivity) => tool.category ?? toolCategory(tool);

function summaryCounts(tools: AgentToolActivity[], cumulative?: TurnActivity["toolCounts"]): string[] {
  const counts = cumulative ?? { read: 0, edit: 0, command: 0, other: 0 };
  if (!cumulative) for (const tool of tools) counts[categoryOf(tool)]++;
  return (Object.keys(labels) as ToolCategory[]).flatMap((key) => counts[key] ? [`${labels[key]} ${counts[key]}`] : []);
}

function ActivityDetails({ label, children, expanded }: { label: ReactNode; children: ReactNode; expanded?: boolean }) {
  return <details className="mh-activity-rail" open={expanded}>
    <summary><ChevronDown className="mh-rail-chevron" size={13} aria-hidden="true" />{label}</summary>
    <div className="mh-rail-body">{children}</div>
  </details>;
}

function ToolList({ tools, live }: { tools: AgentToolActivity[]; live?: boolean }) {
  return <section className="mh-rail-group" aria-label="工具明细"><ul>{tools.map((tool) => {
    const { id, title, status, updatedAt, locations } = tool;
    const unreported = !live && (status === "pending" || status === "in_progress");
    return <li key={id}>
      <div className="mh-rail-line">
        <Terminal size={12} aria-hidden="true" />
        <span className="mh-rail-tool" title={title}>{title || labels[categoryOf(tool)]}</span>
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
  })}</ul></section>;
}

export function ThoughtStep({ text, expanded }: { text: string; expanded: boolean }) {
  const summary = text.trim().split(/\r?\n/u, 1)[0]?.slice(0, 120);
  return <ActivityDetails expanded={expanded} label={<><Sparkles size={12} aria-hidden="true" />
    <strong>思考</strong><span className="mh-rail-summary">{summary}</span></>}>
    <section className="mh-rail-thought" aria-label="思考过程"><pre>{text}</pre></section>
  </ActivityDetails>;
}

export function ToolSteps({ tools, expanded, live }: { tools: AgentToolActivity[]; expanded: boolean; live?: boolean }) {
  return <ActivityDetails expanded={expanded} label={<span className="mh-rail-summary">{summaryCounts(tools).join(" · ")}</span>}>
    <ToolList tools={tools} live={live} />
  </ActivityDetails>;
}

export function ActivityRail({ activity, live, durationMs, startedAt, summaryOnly, expanded }: {
  activity?: TurnActivity;
  live?: boolean;
  durationMs?: number;
  startedAt?: number;
  summaryOnly?: boolean;
  expanded?: boolean;
}) {
  const tools = activity?.toolActivity ?? [];
  const legacy = tools.length ? [] : activity?.tool ?? [];
  const failed = tools.some(({ status }) => status === "failed");
  const current = live ? tools.reduce<AgentToolActivity | undefined>((latest, tool) =>
    (tool.status === "pending" || tool.status === "in_progress") && (!latest || tool.updatedAt >= latest.updatedAt) ? tool : latest, undefined) : undefined;
  const summary = summaryCounts(tools, activity?.toolCounts);
  if (legacy.length) summary.push(`工具 ${legacy.length}`);
  if (activity?.toolCount && activity.toolCount > tools.length) summary.push(`共 ${activity.toolCount} 次`);
  const duration = live && startedAt !== undefined ? <LiveElapsed startedAt={startedAt} />
    : typeof durationMs === "number" ? compactDuration(durationMs) : undefined;
  const hasActivity = !!(activity?.thought || tools.length || legacy.length);
  if (!hasActivity && !live) return duration && <span className="mh-turn-duration" title="本轮用时">{duration}</span>;
  if (current) {
    const category = categoryOf(current);
    const location = current.locations?.[0]?.split(/[\\/]/u).at(-1);
    summary.unshift((category === "other" ? "" : "正在" + (category === "command" ? "执行" : labels[category]) + " ") +
      (location || current.title || "工具"));
  }
  const label = <>
    <span className="mh-rail-state"><i aria-hidden="true" />{live ? "进行中" : failed ? "有失败" : "已完成"}</span>
    <span className="mh-rail-summary" title={summary.join(" · ")}>{summary.join(" · ") || (activity?.thought ? "思考" : "")}</span>
    {duration && <span className="mh-rail-duration">{duration}</span>}
  </>;
  if (summaryOnly || !hasActivity) return <div className="mh-activity-rail mh-activity-summary" data-live={live || undefined}
    data-state={failed ? "failed" : undefined}>{label}</div>;
  return <ActivityDetails label={label} expanded={expanded}>
    {activity?.thought && <section className="mh-rail-thought" aria-label="思考过程"><pre>{activity.thought}</pre></section>}
    {!!tools.length && <ToolList tools={tools} live={live} />}
    {!!legacy.length && <ul className="mh-rail-legacy">{legacy.map((line, index) => <li key={index}>{line}</li>)}</ul>}
  </ActivityDetails>;
}
