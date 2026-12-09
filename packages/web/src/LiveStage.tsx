import { Check, ChevronRight, GitBranch, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { ExecutionNode, OrganizationState, RoleProfile } from "@myharness/shared";
import { compactDuration } from "./ActivityRail.js";
import { RoleAvatar } from "./Avatar.js";
import { MessageMarkdown } from "./Chat.js";
import type { RoomDetail } from "./types.js";

const tierLabels = { neon: "neon", astra: "astra", subagent: "subagent" };
const nodeStatuses: Record<ExecutionNode["status"], string> = {
  running: "执行中", waiting: "等待中", completed: "已完成", stopped: "已停止", failed: "失败",
};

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
  return <span className="mh-node-status" data-status={node.status}>
    <i aria-hidden="true" />{nodeStatuses[node.status]}
  </span>;
}

export interface RoomParticipant {
  roleId: string;
  role?: RoleProfile;
  turns: number;
  lastAt: number;
  live: boolean;
  summary?: string;
}

/**
 * Agents that took part in this room outside the current task tree: direct
 * chats, earlier neon rounds, and live turns whose nodes are already gone.
 */
export function roomParticipants(room: Pick<RoomDetail, "events" | "liveTurns" | "taskState">, roles: RoleProfile[]): RoomParticipant[] {
  const taskRoles = new Set(room.taskState.organization?.nodes.map(({ roleId }) => roleId) ?? []);
  const roleById = new Map(roles.map((role) => [role.id, role]));
  const found = new Map<string, { turns: number; lastAt: number; live: boolean; summary?: string }>();
  const touch = (roleId: string, at: number) => {
    const entry = found.get(roleId) ?? { turns: 0, lastAt: 0, live: false };
    entry.lastAt = Math.max(entry.lastAt, at);
    found.set(roleId, entry);
    return entry;
  };
  for (const event of room.events) {
    if (event.kind !== "agent_message") continue;
    const entry = touch(event.actorId, event.createdAt);
    entry.turns += 1;
    const text = event.contentText?.trim();
    if (text) entry.summary = text;
  }
  for (const turn of room.liveTurns) {
    const entry = touch(turn.roleId, turn.startedAt);
    entry.turns += 1;
    entry.live = true;
    const text = turn.text.trim();
    if (text) entry.summary = text;
  }
  return [...found]
    .filter(([roleId]) => !taskRoles.has(roleId))
    .map(([roleId, entry]) => ({
      roleId, role: roleById.get(roleId), turns: entry.turns, lastAt: entry.lastAt, live: entry.live,
      ...(entry.summary && { summary: entry.summary.slice(0, 1200) }),
    }))
    .sort((left, right) => right.lastAt - left.lastAt);
}

export function ExecutionTree({ nodes, roles, updatedAt, selectedId, onSelect, participants = [], selectedParticipantId, onSelectParticipant }: {
  nodes: ExecutionNode[]; roles: RoleProfile[]; updatedAt: number; selectedId?: string; onSelect(nodeId: string): void;
  participants?: RoomParticipant[]; selectedParticipantId?: string; onSelectParticipant?(roleId: string): void;
}) {
  const now = useActiveClock(nodes.some(({ status }) => status === "running"));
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
        const detail = change || node.summary.split("\n").find((line) => line.trim())?.trim().slice(0, 120);
        return <li key={node.id}>
          <button type="button" className="mh-stage-node" aria-pressed={selectedId === node.id}
            title={[title, nodeStatuses[node.status], detail].filter(Boolean).join(" · ")} onClick={() => onSelect(node.id)}>
            <span className="mh-stage-node-title">{title}</span>
            <span className="mh-stage-node-meta"><NodeStatus node={node} /><span>{elapsed(node, now, updatedAt)}</span></span>
            {detail && <span className="mh-stage-node-caption">{detail}</span>}
          </button>
          {children.has(node.id) && <><ChevronRight className="mh-stage-edge" size={13} aria-hidden="true" />{renderNodes(node.id)}</>}
        </li>;
      })}
    </ul>;
  }

  if (!nodes.length && !participants.length) return null;
  return <section className="mh-stage-tree" aria-label="活体执行树">
    <header><GitBranch size={14} aria-hidden="true" /><h2>执行树</h2><span>{nodes.length + participants.length}</span></header>
    <div className="mh-stage-tree-scroll">{renderNodes()}</div>
    {!!participants.length && <div className="mh-participant-lane" aria-label="参与过本房间对话的角色">
      <span className="mh-participant-lane-label">参与对话 / 直聊</span>
      <ul className="mh-stage-lane">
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
      </ul>
    </div>}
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

export function NodeDetails({ node, role, organization, updatedAt, goal, onModel }: {
  node: ExecutionNode; role?: RoleProfile; organization: OrganizationState; updatedAt: number; goal?: string; onModel(roleId: string): void;
}) {
  const now = useActiveClock(node.status === "running");
  const worker = node.tier === "subagent";
  const assignment = organization.assignment;
  const parent = worker ? organization.nodes.find(({ id }) => id === node.parentId) : undefined;
  const small = organization.small;
  const smallGoal = parent?.tier === "neon" && small?.roleId === node.roleId && node.worktree ? small.task : undefined;
  const inProgress = node.status === "running" || node.status === "waiting";
  const subtaskGoal = worker ? goal || smallGoal || (inProgress ? node.summary : undefined) : undefined;
  const background = assignment?.background || organization.request;
  const summary = [subtaskGoal, background, assignment?.goal].includes(node.summary) ? undefined : node.summary;
  return <section className="mh-node-details" aria-label="执行节点详情">
    <header>
      <div><h2>{role?.displayName ?? node.roleId}</h2><small>{tierLabels[node.tier]} · @{role?.handle ?? node.roleId}</small></div>
      {role && <button type="button" className="button secondary" onClick={() => onModel(role.id)}>本房间切模</button>}
    </header>
    <div className="mh-stage-node-meta">
      <NodeStatus node={node} /><span>耗时 {elapsed(node, now, updatedAt)}</span>
      {!worker && <span>返工 {organization.revisionCount} 轮</span>}
      {node.commit && <code title={node.commit}>{node.commit.slice(0, 12)}</code>}
    </div>
    {!worker && <Verification evidence={organization.evidence} />}
    {node.changes && <dl><div><dt>改动统计</dt><dd><pre>{node.changes.trim()}</pre></dd></div></dl>}
    <dl>
      {worker ? <>
        {subtaskGoal && <DetailMarkdown label="子任务目标" text={subtaskGoal} />}
        {!subtaskGoal && parent?.tier === "astra" && assignment?.goal && <DetailMarkdown label="工程目标" text={assignment.goal} />}
      </> : <>
        <DetailMarkdown label="背景" text={background} />
        {assignment?.goal && <DetailMarkdown label="目标" text={assignment.goal} />}
        {!!assignment?.constraints.length && <div><dt>约束</dt><dd><ul>{assignment.constraints.map((item, index) =>
          <li key={index}>{item}</li>)}</ul></dd></div>}
        {assignment?.preferences && <div><dt>工程偏好</dt><dd>{assignment.preferences}</dd></div>}
      </>}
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
      {role && <button type="button" className="button secondary" onClick={() => onModel(role.id)}>本房间切模</button>}
    </header>
    <div className="mh-stage-node-meta">
      <span className="mh-participant-status" data-live={participant.live || undefined}><i aria-hidden="true" />{participant.live ? "正在回复" : "已参与对话"}</span>
      <span>{participant.turns} 轮发言</span>
      <span>最近活跃 {compactDuration(Math.max(0, updatedAt - participant.lastAt))} 前</span>
    </div>
    {participant.summary && <dl><div><dt>本房间参与摘要</dt><dd><MessageMarkdown text={participant.summary} /></dd></div></dl>}
  </section>;
}
