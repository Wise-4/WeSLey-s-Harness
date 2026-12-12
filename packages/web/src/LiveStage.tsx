import { Check, ChevronDown, ChevronRight, GitBranch, X } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AgentHistoryDetail, AgentHistoryEntry, AgentHistoryPage, ExecutionNode, LiveTurn, OrganizationState, RoleProfile } from "@myharness/shared";
import { compactDuration } from "./ActivityRail.js";
import { api, errorText, roomPath } from "./api.js";
import { RoleAvatar } from "./Avatar.js";
import { MessageMarkdown } from "./Chat.js";
import type { RoomDetail } from "./types.js";

const tierLabels = { neon: "neon", astra: "astra", subagent: "subagent" };
const nodeStatuses: Record<ExecutionNode["status"], string> = {
  running: "执行中", waiting: "等待中", completed: "已完成", stopped: "已停止", failed: "失败",
};
const workerStages: Record<NonNullable<ExecutionNode["workerStage"]>, string> = {
  queued: "已排队", running: "执行中", committed: "已提交", merged: "已集成", conflict: "合并冲突", interrupted: "已中断", failed: "失败",
};
const nodeStatus = (node: ExecutionNode) => node.workerStage ? workerStages[node.workerStage] : nodeStatuses[node.status];

function useActiveClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function elapsed(node: ExecutionNode, now: number, updatedAt: number) {
  return compactDuration((node.endedAt ?? (node.status === "running" ? now : updatedAt)) - node.startedAt);
}

function NodeStatus({ node }: { node: ExecutionNode }) {
  return <span className="mh-node-status" data-status={node.workerStage ?? node.status}>
    <i aria-hidden="true" />{nodeStatus(node)}
  </span>;
}

export interface RoomParticipant {
  roleId: string;
  role?: RoleProfile;
  turns: number;
  lastAt: number;
  live: boolean;
}

export function roomParticipants(room: Pick<RoomDetail, "agentParticipants" | "liveTurns">, roles: RoleProfile[]): RoomParticipant[] {
  const roleById = new Map(roles.map((role) => [role.id, role]));
  const found = new Map((room.agentParticipants ?? []).map((entry) => [entry.roleId, { ...entry, live: false }]));
  for (const turn of room.liveTurns) {
    const entry = found.get(turn.roleId);
    found.set(turn.roleId, { roleId: turn.roleId, live: true, turns: entry?.turns ?? 0,
      lastAt: Math.max(entry?.lastAt ?? 0, turn.startedAt) });
  }
  return [...found.values()].map((entry) => ({ ...entry, role: roleById.get(entry.roleId) }))
    .sort((left, right) => right.lastAt - left.lastAt);
}

export function ExecutionTree({ nodes, roles, updatedAt, selectedId, onSelect, participants = [], selectedParticipantId, onSelectParticipant }: {
  nodes: ExecutionNode[]; roles: RoleProfile[]; updatedAt: number; selectedId?: string; onSelect(nodeId: string): void;
  participants?: RoomParticipant[]; selectedParticipantId?: string; onSelectParticipant?(roleId: string): void;
}) {
  const now = useActiveClock(nodes.some(({ status }) => status === "running"));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [participantsOpen, setParticipantsOpen] = useState(true);
  const handles = new Map(roles.map(({ id, handle }) => [id, handle]));
  const nodeIds = new Set(nodes.map(({ id }) => id));
  const children = new Map<string | undefined, ExecutionNode[]>();
  for (const node of nodes) {
    const parent = node.parentId && nodeIds.has(node.parentId) ? node.parentId : undefined;
    const siblings = children.get(parent);
    if (siblings) siblings.push(node);
    else children.set(parent, [node]);
  }

  function renderNodes(parent?: string): ReactNode {
    return <ul className="mh-stage-lane">
      {children.get(parent)?.map((node) => {
        const title = `${tierLabels[node.tier]} · @${handles.get(node.roleId) ?? node.roleId}`;
        const change = node.changes?.trim().split("\n").find((line) => /files? changed/u.test(line))?.trim();
        const goal = node.tier === "subagent" ? compactLine(node.goal) : undefined;
        const saved = node.workerStage === "committed" || node.workerStage === "merged";
        const detail = compactLine((saved && change) || node.progress || change || (!goal && node.summary) || undefined);
        const branch = children.has(node.id);
        const expanded = !collapsed.has(node.id);
        const Icon = expanded ? ChevronDown : ChevronRight;
        return <li key={node.id}>
          <div className="mh-stage-tree-row">
            {branch ? <button type="button" className="mh-stage-edge" aria-expanded={expanded} aria-label={`${expanded ? "收起" : "展开"} ${title}`}
              onClick={() => setCollapsed((previous) => {
                const next = new Set(previous);
                if (expanded) next.add(node.id);
                else next.delete(node.id);
                return next;
              })}><Icon size={14} aria-hidden="true" /></button> : <span className="mh-stage-edge" />}
            <button type="button" className="mh-stage-node" data-node-id={node.id} aria-pressed={selectedId === node.id}
              title={[title, goal, nodeStatus(node), detail].filter(Boolean).join(" · ")} onClick={() => onSelect(node.id)}>
              <span className="mh-stage-node-title">{title}{goal && " · " + goal}</span>
              <span className="mh-stage-node-meta"><NodeStatus node={node} /><span>{elapsed(node, now, updatedAt)}</span></span>
              {detail && <span className="mh-stage-node-caption">{detail}</span>}
            </button>
          </div>
          {branch && expanded && renderNodes(node.id)}
        </li>;
      })}
    </ul>;
  }

  if (!nodes.length && !participants.length) return null;
  return <section className="mh-stage-tree" aria-label="活体执行树">
    <header><GitBranch size={14} aria-hidden="true" /><h2>执行树</h2><span>{nodes.length || undefined}</span></header>
    <div className="mh-stage-tree-scroll">
      {!!nodes.length && renderNodes()}
      {!!participants.length && <div className="mh-participant-lane" aria-label="参与过本房间对话的角色">
        <button type="button" className="mh-participant-lane-label" aria-expanded={participantsOpen}
          onClick={() => setParticipantsOpen(!participantsOpen)}>
          {participantsOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          房间参与角色 <span>{participants.length}</span>
        </button>
        {participantsOpen && <ul className="mh-stage-lane">
        {participants.map((participant) => {
          const handle = participant.role?.handle ?? participant.roleId;
          return <li key={participant.roleId}>
            <button type="button" className="mh-participant-node" aria-pressed={selectedParticipantId === participant.roleId}
              title={`@${handle} · ${participant.live ? "正在回复" : "参与对话"} · ${participant.turns} 轮`}
              disabled={!onSelectParticipant} onClick={() => onSelectParticipant?.(participant.roleId)}>
              <RoleAvatar role={participant.role} size="sm" active={participant.live} />
              <span className="mh-participant-copy">
                <span className="mh-participant-name">{participant.role?.displayName ?? participant.roleId}</span>
                <span className="mh-participant-meta">
                  <code>@{handle}</code>
                  <i data-live={participant.live || undefined} aria-hidden="true" />
                  <span>{participant.live ? "回复中" : `${participant.turns} 轮`}</span>
                </span>
              </span>
            </button>
          </li>;
        })}
        </ul>}
      </div>}
    </div>
  </section>;
}

export function Verification({ evidence }: { evidence?: OrganizationState["evidence"] }) {
  if (!evidence) return null;
  const passed = evidence.exitCode === 0;
  const Icon = passed ? Check : X;
  return <details className="mh-stage-verification" data-result={passed ? "passed" : "failed"}>
    <summary>
      <Icon size={15} strokeWidth={2.5} aria-hidden="true" />
      <strong>{passed ? "回归验证通过" : "回归验证失败"}</strong>
      <span>退出 {evidence.exitCode}</span>
    </summary>
    <pre>{evidence.verification}</pre>
  </details>;
}

function DetailMarkdown({ label, text }: { label: string; text: string }) {
  const [expanded, setExpanded] = useState(false);
  const preview = text.split("\n", 6).slice(0, 5).join("\n").slice(0, 360);
  const long = preview !== text;
  return <div>
    <dt>{label}</dt>
    <dd>
      <MessageMarkdown text={long && !expanded ? preview.trimEnd() : text} />
      {long && <button type="button" className="mh-stage-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "收起" : "展开全部"}
      </button>}
    </dd>
  </div>;
}

export function NodeDetails({ node, role, organization, updatedAt, onModel }: {
  node: ExecutionNode; role?: RoleProfile; organization: OrganizationState; updatedAt: number; onModel(roleId: string): void;
}) {
  const now = useActiveClock(node.status === "running");
  const worker = node.tier === "subagent";
  const assignment = organization.assignment;
  const background = assignment?.background || organization.request;
  const summary = [node.goal, background, assignment?.goal, node.progress].includes(node.summary) ? undefined : node.summary;
  return <section className="mh-node-details" aria-label="执行节点详情">
    <header>
      <div><h2>{role?.displayName ?? node.roleId}</h2><small>{tierLabels[node.tier]} · @{role?.handle ?? node.roleId}</small></div>
      {role && <button type="button" className="button secondary" onClick={() => onModel(role.id)}>会话设置</button>}
    </header>
    <div className="mh-stage-node-meta">
      <NodeStatus node={node} /><span>耗时 {elapsed(node, now, updatedAt)}</span>
      {!worker && <span>返工 {organization.revisionCount} 轮</span>}
      {node.commit && <code title={node.commit}>{node.commit.slice(0, 12)}</code>}
      <code title={node.id}>实例 {node.id.slice(0, 8)}</code>
    </div>
    {!worker && <Verification evidence={organization.evidence} />}
    {node.changes && <dl><div><dt>改动统计</dt><dd><pre>{node.changes.trim()}</pre></dd></div></dl>}
    <dl>
      {worker ? <>
        {node.goal && <DetailMarkdown label="子任务目标" text={node.goal} />}
        {node.rationale && <DetailMarkdown label="分工依据" text={node.rationale} />}
        {!!node.writeScope?.length && <div><dt>写入范围</dt><dd>{node.writeScope.join("、")}</dd></div>}
        {!!node.dependsOn?.length && <div><dt>前置任务</dt><dd>{node.dependsOn.join("、")}</dd></div>}
      </> : <>
        <DetailMarkdown label="背景" text={background} />
        {assignment?.goal && <DetailMarkdown label="目标" text={assignment.goal} />}
        {!!assignment?.constraints.length && <div><dt>约束</dt><dd><ul>{assignment.constraints.map((item, index) =>
          <li key={index}>{item}</li>)}</ul></dd></div>}
        {assignment?.preferences && <div><dt>工程偏好</dt><dd>{assignment.preferences}</dd></div>}
      </>}
      {node.progress && <DetailMarkdown label="最近进展" text={node.progress} />}
      {summary && <DetailMarkdown label="摘要" text={summary} />}
    </dl>
  </section>;
}

export function ParticipantDetails({ participant, updatedAt, onModel }: {
  participant: RoomParticipant; updatedAt: number; onModel(roleId: string): void;
}) {
  const role = participant.role;
  const handle = role?.handle ?? participant.roleId;
  return <section className="mh-node-details mh-participant-details" aria-label="参与对话角色详情">
    <header>
      <div><h2>{role?.displayName ?? participant.roleId}</h2><small>参与对话 / 直聊 · @{handle}</small></div>
      {role && <button type="button" className="button secondary" onClick={() => onModel(role.id)}>会话设置</button>}
    </header>
    <div className="mh-stage-node-meta">
      <span className="mh-participant-status" data-live={participant.live || undefined}><i aria-hidden="true" />{participant.live ? "正在回复" : "已参与对话"}</span>
      <span>{participant.turns} 轮发言</span>
      <span>最近活跃 {compactDuration(Math.max(0, updatedAt - participant.lastAt))} 前</span>
    </div>
  </section>;
}

function compactLine(text?: string) {
  return text?.trim().match(/[^\r\n]+/u)?.[0].slice(0, 120);
}

const historyTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
const historyLabels: Record<AgentHistoryEntry["kind"], string> = {
  agent_assigned: "派单目标", agent_message: "回复", agent_silent: "静默提醒", tool_denied: "工具请求被拒",
  agent_artifact: "子任务产出", test_result: "任务验证",
};

function HistoryText({ text }: { text: string }) {
  // Huge replies keep a single, scrollable text node while retaining the exact Markdown source.
  return text.length > 24_000 ? <pre className="mh-history-text">{text}</pre> : <MessageMarkdown text={text} />;
}

function HistoryTools({ tools, toolCount }: AgentHistoryDetail) {
  if (!tools?.length) return null;
  return <details className="mh-history-tools">
    <summary>工具活动 · {tools.length === toolCount ? toolCount : `${tools.length} / ${toolCount}`}</summary>
    <ul>{tools.map(({ title, kind, status }, index) => <li key={index}>
      <span>{title || kind || "工具调用"}</span>{status && <small>{status}</small>}
    </li>)}</ul>
  </details>;
}

function HistoryDetail({ path }: { path: string }) {
  const [detail, setDetail] = useState<AgentHistoryDetail>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api<AgentHistoryDetail>(path, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setDetail(value);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(errorText(cause));
    });
    return () => controller.abort();
  }, [path, attempt]);
  if (error) return <p className="mh-inspector-error" role="alert">{error} <button type="button" className="mh-stage-expand"
    onClick={() => { setError(""); setAttempt(attempt + 1); }}>重试</button></p>;
  if (!detail) return <p className="mh-inspector-empty" role="status">正在读取记录…</p>;
  return <>
    {detail.text && <HistoryText text={detail.text} />}
    <HistoryTools {...detail} />
    {!detail.text && !detail.tools?.length && <p className="mh-inspector-empty">此回合没有公开回复。</p>}
  </>;
}

function LiveHistory({ turns }: { turns: LiveTurn[] }) {
  return turns.map(({ turnId, text, toolActivity, tool, toolCount }) => {
    const tools = toolActivity?.length ? toolActivity : tool.map((title) => ({ title }));
    return <details className="mh-live-history" key={turnId}>
      <summary>进行中{compactLine(text || tools.at(-1)?.title) && ` · ${compactLine(text || tools.at(-1)?.title)}`}</summary>
      {text && <HistoryText text={text} />}
      <HistoryTools tools={tools} toolCount={toolCount ?? tools.length} />
    </details>;
  });
}

export function AgentHistory({ room, roleId, node, onLocateEvent, renderDiff }: {
  room: RoomDetail; roleId: string; node?: ExecutionNode; onLocateEvent(id: number): void; renderDiff(path: string, label: string): ReactNode;
}) {
  const [requestedScope, setScope] = useState<"task" | "room">(node ? "task" : "room");
  const taskId = room.taskState.taskSourceEventId;
  const hasTask = !!node || !!taskId;
  const scope = hasTask ? requestedScope : "room";
  const nodeId = scope === "task" ? node?.id : undefined;
  const path = roomPath(room.id) + "/agent-history";
  const activityId = useMemo(() => room.events.findLast((event) => event.kind === "test_result" ||
    event.actorId === roleId && event.actorType !== "human" ||
    event.kind === "agent_silent" && (event.payload as { roleId?: string })?.roleId === roleId)?.id, [room.events, roleId]);
  const turns = room.liveTurns.filter((turn) => turn.roleId === roleId &&
    (scope === "room" || (nodeId ? turn.nodeId === nodeId : turn.requestEventId === taskId)));
  return <section className="mh-agent-history" aria-label="Agent 历史">
    <div className="mh-agent-history-header"><h3>历史</h3>
      <div className="mh-inspector-view-toggle" role="group" aria-label="历史范围">
        <button type="button" aria-pressed={scope === "task"} disabled={!hasTask} onClick={() => setScope("task")}>当前任务</button>
        <button type="button" aria-pressed={scope === "room"} onClick={() => setScope("room")}>本房间全部</button>
      </div>
    </div>
    <LiveHistory turns={turns} />
    <HistoryPages key={JSON.stringify([scope, nodeId, scope === "task" && taskId])}
      path={path} roleId={roleId} scope={scope} nodeId={nodeId} activityId={activityId} onLocateEvent={onLocateEvent} renderDiff={renderDiff} />
  </section>;
}

function HistoryPages({ path, roleId, scope, nodeId, activityId, onLocateEvent, renderDiff }: {
  path: string; roleId: string; scope: "task" | "room"; nodeId?: string; activityId?: number; onLocateEvent(id: number): void;
  renderDiff(path: string, label: string): ReactNode;
}) {
  const [cursors, setCursors] = useState<number[]>([]);
  const before = cursors.at(-1);
  const [page, setPage] = useState<AgentHistoryPage>();
  const [expanded, setExpanded] = useState<number>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const revision = before === undefined ? activityId : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ roleId, scope });
    if (nodeId) query.set("nodeId", nodeId);
    if (before) query.set("beforeId", String(before));
    setLoading(true);
    void api<AgentHistoryPage>(path + "?" + query, { signal: controller.signal }).then((value) => {
      if (controller.signal.aborted) return;
      setPage(value);
      setError("");
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(errorText(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [path, roleId, scope, nodeId, before, revision, attempt]);
  function changePage(next: number[]) {
    setExpanded(undefined);
    setPage(undefined);
    setError("");
    setLoading(true);
    setCursors(next);
  }
  return <>
    {error && <p className="mh-inspector-error" role="alert">{error} <button type="button" className="mh-stage-expand"
      onClick={() => setAttempt(attempt + 1)}>重试</button></p>}
    {!page && loading && <p className="mh-inspector-empty" role="status">正在读取历史…</p>}
    {page?.entries.length === 0 && <p className="mh-inspector-empty">此范围暂无历史。</p>}
    {!!page?.entries.length && <ul className="mh-history-list">{page.entries.map((entry) => {
      const opened = expanded === entry.id;
      const entryPath = path + "/" + entry.id;
      const label = historyLabels[entry.kind];
      return <li key={entry.id}>
        <button type="button" className="mh-history-entry" aria-expanded={opened} onClick={() => setExpanded(opened ? undefined : entry.id)}>
          {opened ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          <strong>{label}</strong>
          {entry.exitCode !== undefined && <small>退出 {entry.exitCode}</small>}
          {entry.stopReason && entry.stopReason !== "end_turn" && <small>{entry.stopReason}</small>}
          {scope === "room" && entry.nodeId && <small title={entry.nodeId}>实例 {entry.nodeId.slice(0, 8)}</small>}
          <time dateTime={new Date(entry.createdAt).toISOString()}>{historyTime.format(entry.createdAt)}</time>
          <span className="mh-history-preview">{compactLine(entry.preview) || entry.commit?.slice(0, 12)}</span>
        </button>
        {opened && <div className="mh-history-detail">
          {(entry.kind === "agent_message" || entry.kind === "test_result") && <button type="button" className="mh-stage-expand" onClick={() => onLocateEvent(entry.id)}>定位到对话</button>}
          {entry.kind !== "agent_artifact" && <HistoryDetail path={entryPath} />}
          {entry.hasDiff && renderDiff(entryPath + "/diff", entry.kind === "test_result" ? "验证 Diff" : "子任务 Diff")}
        </div>}
      </li>;
    })}</ul>}
    {!!(before || page?.beforeId) && <nav className="mh-history-pages" aria-label="历史分页">
      <button type="button" className="button secondary" disabled={loading || !before} onClick={() => changePage(cursors.slice(0, -1))}>较新</button>
      <button type="button" className="button secondary" disabled={loading || !page?.beforeId}
        onClick={() => changePage([...cursors, page!.beforeId!])}>较早</button>
    </nav>}
  </>;
}
