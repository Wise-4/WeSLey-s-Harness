import { ArrowLeft, ArrowUpRight, Check, CircleAlert, CircleCheck, CircleDashed, Download, FileSpreadsheet, GitBranch,
  GitCompareArrows, History, ListChecks, LoaderCircle, MessageSquare, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { acceptanceStageLabels, acceptanceStatusLabels, type AcceptanceFileView, type EngineeringAudit,
  type MainlineReview, type RoleProfile, type RoomAcceptanceView } from "@myharness/shared";
import { api, ApiError, errorText, roomPath } from "../shared/api.js";
import { RoleAvatar } from "../shared/Avatar.js";
import type { MessageDraft, RoomDetail } from "../shared/types.js";
import { AcceptanceChecklist } from "./AcceptanceChecklist.js";
import { Review } from "./Review.js";
import { CSV_PREVIEW_CELL_LIMIT, boundedTextPreview,
  buildCsvTableView, compareCsvHeaders, displayCsvHeader, parseCsv, safeCsvDownloadText,
  type CsvHeaderComparison } from "./delivery-csv.js";
import { MAX_VISIBLE_FILES, actorItems, coverageLabels, coverageStatusLabels, downloadName, eolLabel, fallbackTitles,
  fileEligibility, fileErrorText, firstLine, formatCommand, matchesFileRequest, overallStatus, pendingDecision,
  resolutionLabels, roleLabel, shortHash, sourceLinks, stageText, stageTone, verdictLabels, type FileLoadState } from "./delivery-view-model.js";
import "../styles/acceptance.css";
import "../styles/progress.css";
import "../styles/delivery-view.css";

type DeliveryViewProps = {
  room: RoomDetail;
  roles: RoleProfile[];
  archived: boolean;
  busy: boolean;
  connected: boolean;
  onBack(): void;
  onChat(): void;
  onProgress(): void;
  onDiff(): void;
  onLocateEvent(id: number): void;
  onStop(): void;
  onSend(draft: MessageDraft): Promise<void>;
};

function BoundedText({ text, limit = 600, className }: { text: string; limit?: number; className?: string }) {
  const [expanded, setExpanded] = useState(false);
  const truncated = text.length > limit;
  return <div className={className}>
    <p>{!truncated || expanded ? text : text.slice(0, limit) + "…"}</p>
    {truncated && <button type="button" className="mh-delivery-link" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开全文"}</button>}
  </div>;
}

function FilePreview({ view, onDiff, onLocateEvent }: {
  view: AcceptanceFileView; onDiff(): void; onLocateEvent(id: number): void;
}) {
  const [version, setVersion] = useState<"current" | "previous">("current");
  const unavailable = view.previousUnavailable;
  const previous = view.previous && view.previous.tree !== view.current.tree ? view.previous : undefined;
  const activeVersion = version === "previous" && previous ? "previous" : "current";
  const active = activeVersion === "previous" ? previous! : view.current;
  const parsedCurrent = useMemo(() => parseCsv(view.current.text), [view.current.text]);
  const parsedPrevious = useMemo(() => previous ? parseCsv(previous.text) : undefined, [previous]);
  const parsedActive = activeVersion === "previous" ? parsedPrevious! : parsedCurrent;
  const parsedOther = activeVersion === "previous" ? parsedCurrent : parsedPrevious;
  const comparison: CsvHeaderComparison | undefined = parsedCurrent.ok && parsedPrevious && parsedPrevious.ok &&
    parsedCurrent.data.rows.length > 0 && parsedPrevious.data.rows.length > 0
    ? compareCsvHeaders(parsedCurrent.data.rows[0]!, parsedPrevious.data.rows[0]!) : undefined;
  const table = parsedActive && parsedActive.ok ? buildCsvTableView(parsedActive.data,
    parsedOther && parsedOther.ok ? parsedOther.data : undefined, activeVersion) : undefined;
  const versionLabel = activeVersion === "previous" ? "历史" : "本次";


  function download() {
    if (!parsedActive.ok) return;
    const text = safeCsvDownloadText(parsedActive.data, active.text);
    const name = downloadName(view.path, active.tree, activeVersion);
    const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  return <div className="mh-delivery-file-panel">
    <div className="mh-delivery-file-head">
      <div className="mh-delivery-file-id">
        <span className="mh-delivery-file-icon"><FileSpreadsheet size={18} aria-hidden="true" /></span>
        <div className="mh-delivery-file-name"><strong title={view.path}>{view.path}</strong>
          <small>{activeVersion === "previous" ? "历史版本" : "当前版本"} · {shortHash(active.tree)}</small></div>
      </div>
      <div className="mh-delivery-actions">
        {previous && <div className="mh-delivery-version-tabs" role="group" aria-label="文件版本">
          <button type="button" aria-pressed={activeVersion === "current"} onClick={() => setVersion("current")} title={view.current.tree}>本次</button>
          <button type="button" aria-pressed={activeVersion === "previous"} onClick={() => setVersion("previous")}><History size={12} aria-hidden="true" />上次</button>
        </div>}
        {parsedActive.ok && <button type="button" className="mh-delivery-button" onClick={download}
          aria-label={`下载${versionLabel}版本 ${view.path}`} title={table?.hasFormulas ? "下载时会转义表格公式" : "下载" + versionLabel + "版本"}>
          <Download size={14} aria-hidden="true" />下载 CSV</button>}
      </div>
    </div>
    {activeVersion === "previous" && <p className="mh-delivery-history" role="status"><History size={14} aria-hidden="true" />历史版本，仅用于对照。当前验收仍为 {shortHash(view.current.tree)}。</p>}
    {!previous && <p className="mh-delivery-muted-note">{unavailable
      ? <>上次文件{{ missing: "不存在或已清理", restricted: "不可见", too_large: "超过 256 KiB", unsupported: "格式无法预览" }[unavailable.reason]}。
        <button className="mh-delivery-link" type="button" onClick={() => onLocateEvent(unavailable.eventId)}>上次来源 #{unavailable.eventId}</button></>
      : "同一验收修订下暂无上次验证记录。"}</p>}
    {previous && comparison && <div className="mh-delivery-diff-summary" aria-label="列变化">
      {comparison.same ? <span className="mh-delivery-diff-chip" data-kind="same"><Check size={12} aria-hidden="true" />列结构一致</span>
        : <>
          {!comparison.added.length && !comparison.missing.length && <span className="mh-delivery-diff-chip">列顺序已变化</span>}
          {comparison.added.slice(0, 4).map((change) => <span key={`added:${change.column}:${change.label}`} className="mh-delivery-diff-chip" data-kind="added">新增列 {displayCsvHeader(change.label, change.column)}（第 {change.column} 列）</span>)}
          {(comparison.added.length > 4 || comparison.missing.length > 4) && <span>共新增 {comparison.added.length} 列，缺失 {comparison.missing.length} 列</span>}
          {comparison.missing.slice(0, 4).map((change) => <span key={`missing:${change.column}:${change.label}`} className="mh-delivery-diff-chip" data-kind="missing">缺失列 {displayCsvHeader(change.label, change.column)}（第 {change.column} 列）</span>)}
        </>}
    </div>}
    {previous && !comparison && parsedCurrent && parsedCurrent.ok && parsedPrevious && !parsedPrevious.ok &&
      <p className="mh-delivery-warning-note">上次版本 CSV 解析异常，无法对照列变化。</p>}
    {!parsedActive.ok ? <div className="mh-delivery-state" role="alert">
      <strong>CSV 解析失败</strong><p>{parsedActive.error}</p>
      {active.text && <details><summary>查看原始文本片段</summary><pre className="mh-delivery-text">{boundedTextPreview(active.text, 4_000).text}</pre></details>}
    </div> : !table || (table.totalRows === 0 && table.fileColumns === 0) ? <div className="mh-delivery-state">
      <strong>CSV 为空</strong><p>没有可显示的表头或数据行。</p>
    </div> : <>
      <div className="mh-delivery-table-scroll" role="region" aria-label={`${versionLabel} CSV 表格预览`} tabIndex={0}>
        <table className="mh-delivery-table" aria-label={`${view.path} ${versionLabel}版本`}>
          <thead><tr>
            <th scope="col" className="mh-delivery-row-index">#</th>
            {table.columns.map((column) => <th key={column.key} scope="col" data-diff={column.diff}>
              <span>{column.label}</span>
              {column.diff && <small>{column.diff === "added" ? (activeVersion === "previous" ? "当前新增" : "新增") : (activeVersion === "previous" ? "当前缺失" : "缺失")}</small>}
            </th>)}
          </tr></thead>
          <tbody>{table.rows.map((row, rowIndex) => <tr key={rowIndex}>
            <th scope="row" className="mh-delivery-row-index">{rowIndex + 1}</th>
            {row.map((cell, cellIndex) => <td key={cellIndex} data-diff={cell.diff}>
              {cell.absent ? <span className="mh-delivery-empty" aria-label="该版本无此列">—</span>
                : cell.empty ? <span className="mh-delivery-empty" aria-label="空单元格">—</span>
                  : <span className="mh-delivery-cell" data-formula={cell.formula || undefined}>{cell.text}</span>}
              {cell.truncated && <small className="mh-delivery-cell-note">内容过长，仅显示前 {CSV_PREVIEW_CELL_LIMIT.toLocaleString("en-US")} 字符</small>}
            </td>)}
          </tr>)}</tbody>
        </table>
      </div>
      {table.rows.length === 0 && <p className="mh-delivery-muted-note">仅表头，没有数据行。</p>}
      <div className="mh-delivery-table-meta">
        <span>{table.totalRows} 行数据 · {table.fileColumns} 列</span>
        <span>Git 存档 · UTF-8{parsedActive.data.bom ? " · BOM" : ""} · {eolLabel(parsedActive.data.eol)}</span>
        {(table.truncatedRows || table.truncatedColumns) && <strong>仅显示前 {table.shownRows} 行 / 前 {table.shownColumns} 列{activeVersion === "current" && table.viewColumns !== table.fileColumns ? `（对照视图共 ${table.viewColumns} 列）` : ""}</strong>}
        {table.unevenRows > 0 && <strong>{table.unevenRows} 行与表头列数不同。预览按表头展示，请核对下载文件。</strong>}
        {table.hasFormulas && <strong>含表格公式。预览保留原文，下载副本会加前导单引号</strong>}
      </div>
    </>}
    <div className="mh-delivery-file-sources">
      <button type="button" className="mh-delivery-link" onClick={() => onLocateEvent(active.eventId)}>来源 #{active.eventId}<ArrowUpRight size={12} aria-hidden="true" /></button>
      {previous && activeVersion === "current" && <button type="button" className="mh-delivery-link" onClick={() => onLocateEvent(previous.eventId)}>上次来源 #{previous.eventId}</button>}
      <button type="button" className="mh-delivery-link" onClick={onDiff}>查看变更<GitCompareArrows size={12} aria-hidden="true" /></button>
    </div>
  </div>;
}

function AuditSection({ audit, acceptance, onLocateEvent }: {
  audit?: EngineeringAudit; acceptance: RoomAcceptanceView; onLocateEvent(id: number): void;
}) {
  const items = audit?.items ? new Map(audit.items.map((item) => [item.index, item])) : undefined;
  const auditEventId = audit?.eventId ?? acceptance.rows.find((row) => row.observationEventId !== undefined)?.observationEventId;
  return <div className="mh-delivery-audit">
    <div className="mh-delivery-audit-head">
      <ShieldCheck size={16} aria-hidden="true" />
      <h3>独立观测</h3>
      {audit ? <span className="mh-delivery-chip" data-tone={audit.verdict === "pass" ? "good" : "warning"}>
        {audit.verdict === "pass" ? <CircleCheck size={13} aria-hidden="true" /> : <CircleAlert size={13} aria-hidden="true" />}
        独立审查 · {audit.verdict === "pass" ? "通过" : "需修订"}
      </span> : <span className="mh-delivery-chip" data-tone="muted"><CircleDashed size={13} aria-hidden="true" />未绑定当前候选</span>}
      {auditEventId !== undefined && <button type="button" className="mh-delivery-link" onClick={() => onLocateEvent(auditEventId)}>审查原件 #{auditEventId}<ArrowUpRight size={12} aria-hidden="true" /></button>}
    </div>
    {audit ? <>
      {audit.summary && <BoundedText text={audit.summary} limit={520} className="mh-delivery-summary" />}
      <dl className="mh-delivery-coverage">
        {(["functional", "quality", "performance"] as const).map((key) => {
          const item = audit.coverage[key];
          return <div key={key}><dt>{coverageLabels[key]}</dt><dd data-status={item.status}>{coverageStatusLabels[item.status]}</dd><p>{item.detail}</p></div>;
        })}
      </dl>
      {audit.findings.length > 0 && <div className="mh-delivery-findings"><strong>审查发现</strong>
        <ul>{audit.findings.map((finding, index) => <li key={index}>{finding}</li>)}</ul>
      </div>}
      {audit.items?.length ? <ul className="mh-delivery-observations" aria-label="逐项独立观测">
        {acceptance.rows.map((row, index) => {
          const { observationEventId } = row;
          const observed = items?.get(index);
          const matched = observed && observed.item === row.item && observed.stage === row.stage ? observed : undefined;
          return <li key={index} className="mh-delivery-observation">
            <div className="mh-delivery-observation-head">
              <strong>{row.item}</strong>
              <span className="mh-delivery-chip" data-tone={row.status === "passed" ? "good" : row.status === "failed" ? "danger" : row.status === "shelved" ? "warning" : "muted"}>
                {acceptanceStageLabels[row.stage]} · {acceptanceStatusLabels[row.status]}
              </span>
            </div>
            {matched?.observation ? <p>{matched.observation}</p> : <p className="mh-delivery-muted-note">此事项没有逐项观测原文。</p>}
            {(row.evidenceEventIds.length > 0 || row.observationEventId !== undefined) && <div className="mh-delivery-sources">
              {row.evidenceEventIds.map((id) => <button key={id} type="button" className="mh-delivery-link" onClick={() => onLocateEvent(id)}>证据 #{id}<ArrowUpRight size={11} aria-hidden="true" /></button>)}
              {observationEventId !== undefined && <button type="button" className="mh-delivery-link" onClick={() => onLocateEvent(observationEventId)}>观测 #{observationEventId}</button>}
            </div>}
          </li>;
        })}
      </ul> : <p className="mh-delivery-muted-note">此版本没有逐项审查记录。</p>}
    </> : <p className="mh-delivery-muted-note">此版本还没有可核对的独立审查记录。</p>}
  </div>;
}

function ReadOnlyReviews({ reviews, roles, onLocateEvent }: {
  reviews: MainlineReview[]; roles: RoleProfile[]; onLocateEvent(id: number): void;
}) {
  return <ul className="mh-delivery-review-list">
    {reviews.map((review) => {
      const resolution = review.resolution;
      return <li key={review.eventId} className="mh-delivery-observation">
        <div className="mh-delivery-observation-head">
          <strong>{roleLabel(roles, review.roleId)} · {verdictLabels[review.verdict]}</strong>
          <button type="button" className="mh-delivery-link" onClick={() => onLocateEvent(review.eventId)}>查看原意见 #{review.eventId}<ArrowUpRight size={12} aria-hidden="true" /></button>
        </div>
        {review.differences.length > 0 && <p>{review.differences.join("；")}</p>}
        {review.impact && <small>影响：{review.impact}</small>}
        {review.evidenceEventIds.length > 0 && <div className="mh-delivery-sources">
          {review.evidenceEventIds.map((id) => <button key={id} type="button" className="mh-delivery-link" onClick={() => onLocateEvent(id)}>证据 #{id}<ArrowUpRight size={11} aria-hidden="true" /></button>)}
        </div>}
        {resolution && <>
          <p>Astra 核实：{resolutionLabels[resolution.verdict]} · {resolution.summary}</p>
          <div className="mh-delivery-sources">
            <button type="button" className="mh-delivery-link" onClick={() => onLocateEvent(resolution.eventId)}>核实结果 #{resolution.eventId}<ArrowUpRight size={11} aria-hidden="true" /></button>
            {resolution.evidenceEventIds.map((id) => <button key={id} type="button" className="mh-delivery-link" onClick={() => onLocateEvent(id)}>证据 #{id}</button>)}
          </div>
        </>}
      </li>;
    })}
  </ul>;
}

export default function DeliveryView(props: DeliveryViewProps) {
  const { room, roles, archived, busy, connected, onBack, onChat, onProgress, onDiff, onLocateEvent, onSend } = props;
  const org = room.taskState.organization;
  const engine = org?.engineering;
  const eligibility = fileEligibility(room);
  const stale = eligibility.state === "stale";
  const acceptance = stale ? undefined : room.mainlineView?.acceptance;
  const result = stale ? undefined : engine?.result;
  const evidence = stale ? undefined : org?.evidence;
  const mainline = room.taskState.mainline;
  const audit = engine?.audit;
  const candidate = acceptance?.candidate ?? result?.snapshot?.worktreeTree;
  const finalCommitSha = room.taskState.finalCommitSha;
  const auditMatches = !!audit && !!acceptance && !!candidate && audit.acceptanceRevision === acceptance.revision &&
    audit.snapshot.worktreeTree === candidate &&
    (!evidence || (audit.snapshot.worktreeTree === evidence.tree && audit.snapshot.head === evidence.head &&
      audit.snapshot.indexTree === evidence.indexTree)) &&
    (!result?.snapshot || (audit.snapshot.head === result.snapshot.head && audit.snapshot.indexTree === result.snapshot.indexTree &&
      audit.snapshot.worktreeTree === result.snapshot.worktreeTree));
  const currentAudit = auditMatches ? audit : undefined;
  const auditEventId = currentAudit?.eventId ?? acceptance?.rows.find((row) => row.observationEventId !== undefined)?.observationEventId;
  const overall = stale ? { tone: "warning", text: "已换版，需重新验收" } : overallStatus(acceptance, result, finalCommitSha);
  const decision = pendingDecision(room);
  const actors = actorItems(room, roles);
  const sources = sourceLinks(room, acceptance, auditEventId);
  const [selection, setSelection] = useState<{ candidateKey: string; path?: string }>({ candidateKey: "" });
  const [fileState, setFileState] = useState<FileLoadState>();
  const [reloadToken, setReloadToken] = useState(0);
  const requestIdRef = useRef(0);
  const candidateKey = eligibility.state === "eligible"
    ? JSON.stringify([room.id, eligibility.taskSourceEventId, eligibility.revision, eligibility.candidate]) : "";
  const csvFiles = eligibility.state === "eligible" ? eligibility.csvFiles : [];
  const visibleFiles = csvFiles.slice(0, MAX_VISIBLE_FILES);
  const moreFiles = csvFiles.length - visibleFiles.length;
  const defaultPath = eligibility.state === "eligible" ? eligibility.csvFiles[0] : undefined;
  const selectedPath = eligibility.state === "eligible" && selection.candidateKey === candidateKey &&
    selection.path && csvFiles.includes(selection.path) ? selection.path : defaultPath;
  const fileRequest = eligibility.state === "eligible" && selectedPath ? {
    key: JSON.stringify([room.id, eligibility.taskSourceEventId, eligibility.revision, eligibility.candidate, selectedPath]),
    url: roomPath(room.id) + "/acceptance-file?" + new URLSearchParams({
      taskSourceEventId: String(eligibility.taskSourceEventId), revision: String(eligibility.revision),
      candidate: eligibility.candidate, path: selectedPath,
    }),
    taskSourceEventId: eligibility.taskSourceEventId, revision: eligibility.revision,
    candidate: eligibility.candidate, path: selectedPath,
  } : undefined;
  const requestKey = fileRequest?.key ?? "";
  const fileRequestRef = useRef(fileRequest);
  fileRequestRef.current = fileRequest;

  useEffect(() => {
    const request = fileRequestRef.current;
    if (!connected || !request || request.key !== requestKey) return;
    const requestId = ++requestIdRef.current;
    const controller = new AbortController();
    setFileState({ key: request.key, status: "loading" });
    void api<AcceptanceFileView>(request.url, { signal: controller.signal }).then((view) => {
      if (controller.signal.aborted || requestIdRef.current !== requestId) return;
      if (!matchesFileRequest(view, request)) {
        setFileState({ key: request.key, status: "error", message: "服务器返回的文件版本与当前验收不一致，已忽略。" });
        return;
      }
      setFileState({ key: request.key, status: "loaded", view });
    }).catch((cause: unknown) => {
      if (controller.signal.aborted || requestIdRef.current !== requestId) return;
      setFileState({ key: request.key, status: "error", message: errorText(cause),
        ...(cause instanceof ApiError && { statusCode: cause.status }) });
    });
    return () => controller.abort();
  }, [requestKey, connected, reloadToken]);

  function retryFile() {
    if (!requestKey || !connected) return;
    setFileState({ key: requestKey, status: "loading" });
    setReloadToken((value) => value + 1);
  }

  const currentFileState = fileState?.key === requestKey ? fileState : undefined;
  const proposal = mainline?.proposal;
  const currentProposal = proposal && (proposal.status === "open" || proposal.status === "accepted" || proposal.status === "completed") ? proposal : undefined;
  const allReviews = mainline?.reviews.filter((review) => currentProposal ? review.proposalEventId === currentProposal.eventId : review.status === "open") ?? [];
  const reviews = allReviews.slice(-4);
  const readOnly = archived || room.archivedAt != null;
  const openReviewCount = room.mainlineView?.openReviewCount ?? 0;
  const title = firstLine(room.title, "交付验收");
  const context = firstLine(room.mainlineView?.goal ?? org?.assignment?.goal ?? org?.request ?? mainline?.goal?.title,
    "查看当前本轮进度与验收记录。");
  const resultSummary = result?.summary?.trim();
  const pendingMerge = !readOnly && !decision && finalCommitSha && finalCommitSha === result?.commit && finalCommitSha !== room.taskState.deliveredTaskSha;
  const limitations = result?.limitations ?? [];
  const command = evidence ? formatCommand(evidence.test) : undefined;
  const targetBranch = room.taskState.deliveryTarget?.defaultBranch ?? org?.target?.defaultBranch;

  return <div className="mh-delivery-view" aria-busy={busy || undefined}>
    <header className="mh-delivery-head">
      <div className="mh-delivery-heading">
        <div className="mh-delivery-kicker">DELIVERY / 修订 {acceptance?.revision ?? "—"} / 候选 {shortHash(candidate)}</div>
        <h1 className="mh-delivery-title">{title}</h1>
        <BoundedText className="mh-delivery-context" text={resultSummary || context} limit={145} />
      </div>
      <div className="mh-delivery-statuses" aria-label="验收状态">
        {readOnly && <span className="mh-delivery-chip" data-tone="muted"><History size={13} aria-hidden="true" />已归档 · 只读</span>}
        {overall.tone !== "good" && <span className="mh-delivery-chip" data-tone={overall.tone}>
          {overall.tone === "warning" ? <CircleAlert size={13} aria-hidden="true" /> : <CircleDashed size={13} aria-hidden="true" />}
          {overall.text}
        </span>}
        {acceptance && (["local", "staging", "prod"] as const).map((stage) => {
          const summary = acceptance.stages.find((item) => item.stage === stage);
          return summary
            ? <span key={stage} className="mh-delivery-chip" data-tone={stageTone(summary)}>{stageTone(summary) === "good" ? <CircleCheck size={13} aria-hidden="true" /> : <CircleDashed size={13} aria-hidden="true" />}{stageText(summary)}</span>
            : <span key={stage} className="mh-delivery-chip" data-tone="muted">{acceptanceStageLabels[stage]} 未纳入</span>;
        })}
        {busy && <span className="mh-delivery-chip" data-tone="muted"><LoaderCircle size={13} aria-hidden="true" />处理中</span>}
      </div>
    </header>

    {!connected && <p className="mh-delivery-notice" role="status">连接已断开，重连后将重新读取文件。</p>}
    {evidence && evidence.exitCode !== 0 && <p className="mh-delivery-notice" role="status">
      回归命令未通过 · 退出码 {evidence.exitCode}　{acceptance?.failedVerificationEventId !== undefined &&
        <button className="mh-delivery-link" type="button" onClick={() => onLocateEvent(acceptance.failedVerificationEventId!)}>
          查看失败原件 #{acceptance.failedVerificationEventId}</button>}
    </p>}
    {decision && <section className="mh-delivery-decision" aria-label={readOnly ? "历史待决" : "待决定"}>
      <span className="mh-delivery-decision-icon"><CircleAlert size={18} aria-hidden="true" /></span>
      <div className="mh-delivery-decision-copy"><strong>{readOnly ? "历史待决 · " : "待决定 · "}{decision.title}</strong>
        {decision.detail && <p>{decision.detail}</p>}</div>
      <div className="mh-delivery-decision-actions"><button type="button" className="button primary" onClick={onProgress}>{readOnly ? "查看原进展" : "处理决定"}</button></div>
    </section>}

    {pendingMerge && <section className="mh-delivery-decision" aria-label="待合入">
      <span className="mh-delivery-decision-icon"><GitBranch size={18} aria-hidden="true" /></span>
      <div className="mh-delivery-decision-copy"><strong>本地提交待合入{targetBranch && <> · {targetBranch}</>}</strong>
        <p>提交 {shortHash(finalCommitSha)} 尚未合入。{limitations.length > 0 && <>未验证 · {limitations[0]}</>}</p></div>
      <button type="button" className="button primary" onClick={onProgress}>查看交付 <ArrowUpRight size={14} aria-hidden="true" /></button>
    </section>}
    {(room.hasActiveJob || actors.length > 0) && <section className="mh-delivery-section">
      <div className="mh-delivery-people">
        <div className="mh-delivery-subhead"><h3>当前谁在做</h3>{busy && <span>房间请求处理中</span>}</div>
        {readOnly ? <p className="mh-delivery-muted-note">房间已归档，当前无人执行。</p>
          : actors.length > 0 ? <ul className="mh-delivery-people-list">{actors.slice(0, 4).map((actor) => <li key={actor.key} className="mh-delivery-person">
          <RoleAvatar role={roles.find((role) => role.id === actor.roleId)} size="sm" active={actor.key.startsWith("turn:")} />
          <div className="mh-delivery-person-copy"><strong>{actor.label}</strong><small>{actor.status}</small></div>
        </li>)}</ul> : <p className="mh-delivery-muted-note">{room.status === "stopping" ? "正在停止当前任务。" : room.status === "paused" || room.status === "interrupted_on_restart" ? "任务已暂停，等待恢复或决定。"
            : room.hasActiveJob ? "有任务正在处理，暂无实时回合。" : "当前没有运行中的角色。"}</p>}
        {!readOnly && actors.length > 4 && <p className="mh-delivery-muted-note">另有 {actors.length - 4} 项排队或等待中的工作。</p>}
      </div>
    </section>}
    <section className="mh-delivery-artifact" aria-label="验收文件">
      {eligibility.state !== "eligible" ? <div className="mh-delivery-state" data-tone="warning">
        <strong>{fallbackTitles[eligibility.state]}</strong><p>{eligibility.message}</p>
        <div className="mh-delivery-actions"><button type="button" className="mh-delivery-button" onClick={onProgress}>查看进展</button>
          <button type="button" className="mh-delivery-button" onClick={onDiff}>查看变更</button></div>
      </div> : <>
        {csvFiles.length > 1 && <div className="mh-delivery-files" role="group" aria-label="候选改动文件">
          {visibleFiles.map((path) => {
            const slash = path.lastIndexOf("/");
            const name = slash >= 0 ? path.slice(slash + 1) : path;
            const dir = slash >= 0 ? path.slice(0, slash) : "根目录";
            return <button key={path} type="button" className="mh-delivery-file" aria-pressed={selectedPath === path}
              aria-label={`查看验收文件 ${path}`} title={path} onClick={() => setSelection({ candidateKey, path })}>
              <FileSpreadsheet size={14} aria-hidden="true" /><span className="mh-delivery-file-copy"><strong>{name}</strong><small>{dir}</small></span>
            </button>;
          })}
          {moreFiles > 0 && <button type="button" className="mh-delivery-file mh-delivery-file-more" onClick={onDiff}>另有 {moreFiles} 个文件</button>}
        </div>}
        {!selectedPath ? <div className="mh-delivery-state"><strong>本次改动没有 CSV 文件</strong><p>可以在变更面板检查代码和文件。</p><button className="mh-delivery-button" onClick={onDiff}>查看变更</button></div>
          : !connected ? <div className="mh-delivery-state"><strong>连接已断开</strong><p>恢复连接后读取当前已验证版本。</p></div>
            : !currentFileState || currentFileState.status === "loading" ? <div className="mh-delivery-state" role="status">
              <strong><LoaderCircle size={15} aria-hidden="true" />正在读取已验证文件…</strong><p>{selectedPath}</p>
            </div> : currentFileState.status === "error" ? <div className="mh-delivery-state" role="alert" data-tone="danger">
              <strong>无法读取验收文件</strong><p>{fileErrorText(currentFileState.message, currentFileState.statusCode)}</p>
              {fileErrorText(currentFileState.message, currentFileState.statusCode) !== currentFileState.message && <small>{currentFileState.message}</small>}
              <div className="mh-delivery-actions"><button type="button" className="mh-delivery-button" disabled={!connected} onClick={retryFile}><RefreshCw size={14} aria-hidden="true" />重试</button>
                <button type="button" className="mh-delivery-button" onClick={onDiff}>查看变更</button></div>
            </div> : <FilePreview key={requestKey} view={currentFileState.view} onDiff={onDiff} onLocateEvent={onLocateEvent} />}
      </>}
    </section>

    <section className="mh-delivery-evidence" aria-label="交付结果">
      {sources.length > 0 && <div className="mh-delivery-sources" aria-label="证据来源">
        {sources.map((link) => <button key={link.id} type="button" className="mh-delivery-link" onClick={() => onLocateEvent(link.id)}>{link.label} #{link.id}<ArrowUpRight size={12} aria-hidden="true" /></button>)}
      </div>}
      <details><summary>任务与验证命令</summary>
      <BoundedText text={context} className="mh-delivery-summary" />
      <dl className="mh-delivery-facts">
        <div><dt>实际候选</dt><dd>{candidate ? <code title={candidate}>{shortHash(candidate)}</code> : <span>尚未绑定</span>}
          {acceptance && <span>验收修订 {acceptance.revision}</span>}</dd></div>
        <div><dt>本地提交</dt><dd>{result?.commit ? <><code title={result.commit}>{shortHash(result.commit)}</code>
          <span>{room.taskState.deliveredTaskSha === result.commit ? "已合入" : result.commit === finalCommitSha ? "本地提交，待合入" : "与当前最终提交不一致"}</span></> : <span>尚未记录</span>}</dd></div>
        <div><dt>交付目标</dt><dd>{targetBranch ? <code>{targetBranch}</code> : <span>未设置</span>}</dd></div>
        <div><dt>验证命令</dt><dd>{evidence ? <><code title={command}>{firstLine(command, "未记录")}</code>
          <span>{evidence.exitCode === 0 ? "退出码 0" : `退出码 ${evidence.exitCode}`} · 仅代表命令结果</span></> : <span>无当前验证记录</span>}</dd></div>
      </dl>
      </details>
      {limitations.length > (pendingMerge ? 1 : 0) && <div className="mh-delivery-warning-note"><strong>未验证</strong>
        <ul>{limitations.map((item, index) => <li key={index}>{item}</li>)}</ul></div>}
    </section>
    {acceptance && <section className="mh-delivery-section" aria-label="验收与独立观测">
      <div className="mh-delivery-section-head"><div><h2>验收记录</h2></div></div>
      {acceptance.summary.blocked && <p className="mh-delivery-warning-note" role="status">缺口：{acceptance.summary.gap ?? "验收尚未完成。"}</p>}
      <AcceptanceChecklist view={acceptance} onLocateEvent={onLocateEvent} />
      <AuditSection audit={currentAudit} acceptance={acceptance} onLocateEvent={onLocateEvent} />
    </section>}

    {(reviews.length > 0 || openReviewCount > 0) && <section className="mh-delivery-section mh-delivery-reviews" aria-label="复核意见">
      <div className="mh-delivery-section-head"><div><h2>复核意见</h2><p>原意见、核实结论与依据。</p></div>
        {openReviewCount > 0 && <span className="mh-delivery-chip" data-tone="warning">{openReviewCount} 条待处理</span>}</div>
      {reviews.length > 0 ? (readOnly || !connected || !currentProposal ? <ReadOnlyReviews reviews={reviews} roles={roles} onLocateEvent={onLocateEvent} />
        : <Review room={room} roles={roles} proposal={{ eventId: currentProposal.eventId, version: currentProposal.version,
          ...(currentProposal.selectedOptionId && { selectedOptionId: currentProposal.selectedOptionId }) }} reviews={reviews}
          onSend={onSend} onLocateEvent={onLocateEvent} />)
        : <div className="mh-delivery-state"><strong>有复核意见待处理</strong><p>请在原进展面板查看完整记录。</p>
          <div className="mh-delivery-actions"><button type="button" className="mh-delivery-button" onClick={onProgress}>查看进展</button></div></div>}
      {allReviews.length > reviews.length && <button type="button" className="mh-delivery-link" onClick={onProgress}>另有 {allReviews.length - reviews.length} 条复核意见</button>}
    </section>}

    <footer className="mh-delivery-footer" aria-label="交付操作">
      <button type="button" className="button secondary mh-delivery-back" onClick={onBack}><ArrowLeft size={14} aria-hidden="true" />返回</button>
      <button type="button" className="button primary" onClick={onChat}><MessageSquare size={14} aria-hidden="true" />追问本轮</button>
      <button type="button" className="button secondary" onClick={onProgress}><ListChecks size={14} aria-hidden="true" />{decision && !readOnly ? "处理决定" : "查看进展"}</button>
      <button type="button" className="button secondary" onClick={onDiff}><GitCompareArrows size={14} aria-hidden="true" />查看变更</button>
    </footer>
  </div>;
}
