import { AtSign, ArrowRight, ArrowUp, ChevronDown, Code2, FileCode2, X } from "lucide-react";
import { lazy, Suspense, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type FormEvent, type Ref } from "react";
import type { EditorView } from "@codemirror/view";
import { delegationIntent, parseWorkIntent, findRoleMentions, hasExplicitRecipient,
  maskRoleMentionCode, normalizeRoleHandle, resolveMessageRoutePreview, roleHandlePattern, type DecisionInput, type RoleProfile,
  type RoomFileReference } from "@myharness/shared";
import { RoleAvatar, roleTone } from "./Avatar.js";
import { ApiError, errorText } from "./api.js";
import { AddImagesButton, DraftMedia, encodeDraftImages, fileSourceLabel, projectRefLabel, useComposerMedia,
  useFileSuggestions } from "./MessageMedia.js";
import { roomDraft, type DraftQuote } from "./room-drafts.js";
import type { ProposalView } from "./use-proposal.js";
import type { MessageDraft, RoomDetail } from "./types.js";
import "./chat.css";

interface Mention {
  start: number;
  end: number;
  query: string;
}

const mentionPrefix = /(?<![A-Za-z0-9._%+@-])@([^\s@`"'，。；、：！？,;:!?]*)$/u;
const mentionSuffix = /^[^\s@`"'，。；、：！？,;:!?]*/u;
const roleQuery = new RegExp(`^(?:${roleHandlePattern})?$`, "u");
const MarkdownComposer = lazy(() => import("./MarkdownComposer.js").then(({ MarkdownComposer }) => ({ default: MarkdownComposer })));

function mentionAt(text: string, caret: number): Mention | undefined {
  const masked = maskRoleMentionCode(text);
  const match = mentionPrefix.exec(masked.slice(0, caret));
  if (!match) return;
  return { start: match.index, end: caret + (mentionSuffix.exec(masked.slice(caret))?.[0].length ?? 0), query: match[1]! };
}

export interface ComposerHandle {
  quoteReply(quote: DraftQuote, explainWith?: string): void;
  insertReviewDraft(text: string, taskHead?: string): void;
  focus(): void;
}

interface ComposerProps {
  onModel?(roleId: string): void;
  plan?: ProposalView;
  onShowPlan?(): void;
  showPlanLink?: boolean;
  room: RoomDetail;
  roles: RoleProfile[];
  sending: boolean;
  onSend: (draft: MessageDraft) => Promise<void>;
  ref?: Ref<ComposerHandle>;
}

export function Composer(props: ComposerProps) {
  return <RoomComposer key={props.room.id} {...props} />;
}

function RoomComposer({ room, roles, sending, onSend, ref, plan, showPlanLink, onShowPlan, onModel }: ComposerProps) {
  const [draftStore] = useState(() => roomDraft(room.id));
  const retry = useRef<{ signature: string; draft: MessageDraft } | undefined>(undefined);
  const { content: { text, reviewTaskHead, recipient: draftRecipient, recipientRoleId, quote }, images, references, phase, error } =
    useSyncExternalStore(draftStore.subscribe, draftStore.read, draftStore.read);
  const [caret, setCaret] = useState<number | undefined>(0);
  const [index, setIndex] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [composing, setComposing] = useState(false);
  const [source, setSource] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [mentionLeft, setMentionLeft] = useState(0);
  const editor = useRef<EditorView>(null);
  const media = useComposerMedia(draftStore);
  const encoding = phase === "encoding";
  const listId = useId();
  const currentMention = !dismissed && !composing && focused && caret !== undefined ? mentionAt(text, caret) : undefined;
  const query = currentMention?.query ?? "";
  const normalizedQuery = normalizeRoleHandle(query);
  const matches = currentMention && roleQuery.test(query) ? roles.filter(({ handle, displayName }) =>
    normalizeRoleHandle(handle).includes(normalizedQuery) || normalizeRoleHandle(displayName).includes(normalizedQuery)) : [];
  const fileOptions = useFileSuggestions(room.id, query, room.taskState.worktreePath);
  const optionCount = matches.length + fileOptions.files.length;
  const highlight = Math.min(index, Math.max(0, optionCount - 1));
  const expanded = !!currentMention;
  const activeOptionId = expanded && optionCount ? `${listId}-${highlight}` : undefined;
  const hasContent = !!text.trim() || images.length > 0;
  const { team, organization: org } = room.taskState;
  const address = reviewTaskHead || draftRecipient === "team" ? { recipient: "team" as const } : { recipientRoleId };
  const route = resolveMessageRoutePreview({ text: composing ? "" : text, ...address }, roles, room,
    { conversationRoleId: room.conversationRoleId });
  const explicitRecipient = !composing && hasExplicitRecipient(text);
  const leads = useMemo(() => [team?.astraRoleId, team?.neonRoleId]
    .map(id => roles.find(role => role.id === id)).filter(role => role !== undefined), [roles, team]);
  const others = useMemo(() => roles.filter(role => !leads.includes(role)), [roles, leads]);
  const staleReview = !!reviewTaskHead && reviewTaskHead !== room.taskState.finalCommitSha;
  const soloReview = !!reviewTaskHead && !!team && !team.neonRoleId && !explicitRecipient;
  const directReview = !!reviewTaskHead && route.kind === "direct" && !soloReview;
  const invalidRoute = staleReview || directReview || route.kind === "invalid";
  const astraRole = leads.find(({ id }) => id === team?.astraRoleId);
  const workTarget = astraRole && !reviewTaskHead && route.kind !== "invalid" &&
    (!(explicitRecipient || recipientRoleId) || route.roleId === astraRole.id);
  const canStartWork = !!workTarget && (!org || org.phase === "done") &&
    !room.taskState.processCheck && !room.hasActiveJob && room.status === "idle";
  const activeWork = org && room.hasActiveJob && org.phase !== "done" && !org.decision &&
    !org.engineering?.publishing && !org.engineering?.result && !reviewTaskHead &&
    ["discussing", "coding", "auditing"].includes(room.status);
  const canSupplement = activeWork && hasContent && (route.kind === "neon" || route.kind === "direct" &&
    [team?.neonRoleId, team?.astraRoleId].includes(route.roleId));
  const canSteer = activeWork && (route.kind === "neon" || !explicitRecipient && !recipientRoleId || hasContent && route.kind === "direct" && route.roleId === astraRole?.id) &&
    !org.nodes.some(node => node.workerSetup?.status === "running") && room.taskState.setup?.status !== "running";
  const sendDisabled = sending || !!phase || composing || !hasContent || invalidRoute || room.status === "stopping";
  const recipient = route.kind !== "invalid" ? roles.find(({ id }) => id === route.roleId) : undefined;
  const model = recipient && (room.sessions.find(item => item.roleId === recipient.id)?.override?.model ?? recipient.model);
  const intent = recipient && team && !reviewTaskHead && !composing && !room.hasActiveJob && delegationIntent(text,roles,recipient);
  const mention = (id: string) => "@" + roles.find(role => role.id === id)?.handle;
  const assignment = intent && intent.delegation;
  const candidate = plan?.preview ?? plan?.proposal;
  const lead = recipient && (recipient.id === astraRole?.id || recipient.id === team?.neonRoleId);
  const work = !composing && !reviewTaskHead && recipient ? parseWorkIntent(text, {
    roleHandle: recipient.handle, proposal: candidate, hasActiveWork: !!activeWork,
    newerConversation: !!candidate && Math.max(room.taskState.conversation?.requestEventId ?? 0, room.taskState.taskSourceEventId ?? 0) > candidate.eventId &&
      !(recipient.id === team?.astraRoleId && explicitRecipient),
  }) : undefined;
  const approving = work?.kind === "authorize" && (lead || recipient?.id === plan?.proposal?.roleId);
  const reviewOriginal = approving && plan?.proposal?.requireExplicitReview;
  const approval = approving && !reviewOriginal ? candidate : undefined;
  const binding = approval ?? (work?.kind === "conditional" && lead && !plan?.proposal?.requireExplicitReview ? candidate : undefined);
  const destination = binding && !work?.worktree && plan?.manual ? plan.selected : undefined;
  const update = work?.kind === "revise" && canSteer ? "steer" : work?.kind === "supplement" && canSupplement ? "supplement" : undefined;
  const queueSend = room.hasActiveJob && route.kind === "neon" && !org?.decision &&
    !approval && !update && work?.kind !== "stop" && work?.kind !== "conditional" && !work?.readOnly;
  const routeLabel = approval ? (work?.optionUnresolved ? "需要指明方案" : "执行方案 · @" + astraRole?.handle)
    : work?.readOnly ? "只读 · @" + recipient?.handle
    : work?.kind === "conditional" ? "先核对条件"
    : work?.kind === "stop" ? "停止当前任务"
    : update ? update === "steer" ? "调整当前任务" : "补充给任务"
    : assignment ? "派给 " + assignment.workerRoleIds.map(mention).join("、") +
      (assignment.reviewerRoleId ? " · " + mention(assignment.reviewerRoleId) + " 审查" : "") +
      (intent.newBranch !== undefined ? " · 新建分支" : "")
    : soloReview && recipient ? `修订任务 · @${recipient.handle}`
    : route.kind === "direct" && recipient ? `直聊 @${recipient.handle}`
    : recipient ? `团队 · @${recipient.handle}` : "未选择接收方";
  const hint = staleReview ? "批注所基于的提交已变更，请核对后重新选择。"
    : directReview ? "任务批注由团队接收。请移除收件人点名，或取消沿用原提交。"
    : route.kind === "invalid" ? route.message
    : reviewOriginal ? "本房间的原方案需在「进展」中核对后手动执行。" : "";
  const lastHumanText = useMemo(() =>
    room.events.findLast((event) => event.kind === "human_message" && !(event.payload as DecisionInput | undefined)?.cardId && !!event.contentText?.trim())?.contentText ?? "", [room.events]);

  function positionMentions() {
    const view = editor.current;
    if (!expanded || !view) return;
    const { left, width } = view.dom.getBoundingClientRect();
    const position = view.coordsAtPos(view.state.selection.main.head, -1);
    const limit = Math.max(8, width - 328);
    setMentionLeft(Math.max(8, Math.min(position ? position.left - left - 12 : 8, limit)));
  }

  useLayoutEffect(() => {
    if (expanded) positionMentions();
  }, [expanded, text, caret, source]);

  useLayoutEffect(() => {
    if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId]);

  function updateText(value: string, taskHead = draftStore.read().content.reviewTaskHead) {
    const { content } = draftStore.read();
    if (!value.trim()) taskHead = undefined;
    if (value !== content.text || taskHead !== content.reviewTaskHead) {
      draftStore.update({ content: { ...content, text: value, reviewTaskHead: taskHead }, error: undefined });
    }
  }

  function trackSelection(position: number | undefined) {
    setCaret(position);
    setIndex(0);
    setDismissed(false);
  }

  function edit(view: EditorView, from: number, to: number, insert: string) {
    const content = view.state.toText(insert);
    view.focus();
    view.dispatch({ changes: { from, to, insert: content }, selection: { anchor: from + content.length }, scrollIntoView: true,
      userEvent: "input.complete" });
  }

  function insertAtCaret(value: string, replace?: Mention) {
    const view = editor.current;
    if (!view || view.compositionStarted) return;
    const start = replace?.start ?? view.state.selection.main.from;
    const end = replace?.end ?? view.state.selection.main.to;
    const prefix = /[A-Za-z0-9._%+@-]$/u.test(view.state.sliceDoc(Math.max(0, start - 1), start)) ? " " : "";
    edit(view, start, end, prefix + value);
  }

  function selectRole(role: RoleProfile) {
    if (!currentMention || caret === undefined) return;
    const token = findRoleMentions(text).find(({ start, end }) => start === currentMention.start && end >= caret);
    insertAtCaret(`@${role.handle} `, { ...currentMention, end: token?.end ?? caret });
  }

  function selectFile(file: RoomFileReference) {
    const view = editor.current;
    if (!view || view.compositionStarted || !currentMention || !media.addReference(file)) return;
    const { start, end } = currentMention;
    edit(view, start, end, "");
  }

  function insertReviewDraft(value: string, taskHead?: string) {
    const { content } = draftStore.read();
    const next = content.text.startsWith(value) ? content.text : content.text.trim() ? `${value}\n\n---\n\n${content.text}` : value;
    if (next !== content.text || taskHead !== content.reviewTaskHead) {
      draftStore.update({ content: { ...content, text: next, reviewTaskHead: taskHead }, error: undefined });
    }
    requestAnimationFrame(() => {
      const view = editor.current;
      if (!view || !view.state.doc.eq(view.state.toText(next))) return;
      view.focus();
      view.dispatch({ selection: { anchor: view.state.toText(value).length }, scrollIntoView: true });
    });
  }

  function quoteReply(next: DraftQuote, explainWith?: string) {
    const { content } = draftStore.read();
    if (explainWith && (content.reviewTaskHead || hasExplicitRecipient(content.text))) {
      draftStore.update({ error: "草稿已指定收件人或任务批注。请先处理草稿，再请 Neon 解释。" });
      return;
    }
    draftStore.update({ content: { ...content, quote: next, ...(explainWith && {
      recipient: undefined, recipientRoleId: explainWith,
      text: content.text || "请用通俗的话解释这条答复，说明依据和还没验证的地方。",
    }) }, error: undefined });
    editor.current?.focus();
  }

  useImperativeHandle(ref, () => ({ insertReviewDraft, quoteReply, focus: () => editor.current?.focus() }));

  function cancelReviewBase() {
    draftStore.update({ content: { text, recipient: draftRecipient, recipientRoleId, quote } });
  }

  function selectRecipient(roleId?: string) {
    draftStore.update({ content: { ...draftStore.read().content, recipient: roleId ? undefined : "team", recipientRoleId: roleId }, error: undefined });
    editor.current?.focus();
  }

  async function submit(explicit?: "steer" | "work" | "supplement") {
    const mode = explicit ?? update;
    const submitted = draftStore.read();
    if (sendDisabled || editor.current?.compositionStarted || submitted.phase ||
        (mode === "steer" && !canSteer) || (mode === "work" && !canStartWork) || (mode === "supplement" && !canSupplement)) return;
    const signature = JSON.stringify([explicit, submitted.content, submitted.references, submitted.images.map(i => i.id)]);
    const replay = retry.current?.signature === signature ? retry.current.draft : undefined;
    if (!replay && binding && plan?.manual && !work?.worktree && !destination) {
      plan.setDetails(true);
      onShowPlan?.();
      return;
    }
    const reference = binding && !mode ? { eventId: binding.eventId, version: binding.version,
      ...(work?.optionId && { selectedOptionId: work.optionId }) } : undefined;
    const draft: MessageDraft = replay ? { ...replay } : {
      text: submitted.content.text, reviewTaskHead, ...address,
      ...(quote && { sourceEventIds: [quote.id] }),
      ...(reference && destination && !work?.optionUnresolved ? { mode: "work" as const, proposal: { ...reference, ...destination } }
        : reference ? { proposalRef: reference }
        : mode === "steer" || mode === "supplement" ? { mode, expectedEpoch: room.taskState.mandateEpoch }
        : mode === "work" || soloReview ? { mode: "work" as const }
        : queueSend ? { mode: "queue" } : {}),
      ...(submitted.references.length > 0 && { fileReferences: submitted.references }),
    };
    if (!replay && (reference || assignment || mode === "steer" || mode === "supplement" || work?.kind === "conditional")) {
      draft.requestId = crypto.randomUUID();
      retry.current = { signature, draft: { ...draft } };
    }
    if (!draftStore.update({ phase: submitted.images.length ? "encoding" : "sending", error: undefined })) return;
    try {
      if (submitted.images.length) {
        draft.attachments = await encodeDraftImages(submitted.images);
        if (!draftStore.update({ phase: "sending" })) return;
      }
      await onSend(draft);
      retry.current = undefined;
      const latest = draftStore.read();
      const unchanged = latest.content === submitted.content && !editor.current?.compositionStarted;
      draftStore.update({
        content: unchanged ? { text: "" } : latest.content,
        images: latest.images.filter((image) => !submitted.images.includes(image)),
        references: latest.references.filter((reference) => !submitted.references.includes(reference)),
      });
      if (unchanged) setCaret(0);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) retry.current = undefined;
      draftStore.update({ error: errorText(cause) });
    } finally {
      draftStore.update({ phase: undefined });
    }
  }

  function handleKey(event: KeyboardEvent, view: EditorView) {
    if (composing) return false;
    const mod = event.ctrlKey || event.metaKey;
    if (!expanded && !view.state.doc.length && lastHumanText && event.key === "ArrowUp" && !event.shiftKey && !event.altKey && !mod) {
      edit(view, 0, 0, lastHumanText);
      return true;
    }
    if (expanded) {
      if (optionCount > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        setIndex((highlight + (event.key === "ArrowDown" ? 1 : optionCount - 1)) % optionCount);
        return true;
      }
      if (optionCount > 0 && !event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
        if (highlight < matches.length) selectRole(matches[highlight]!);
        else selectFile(fileOptions.files[highlight - matches.length]!);
        return true;
      }
      if (fileOptions.loading && !event.shiftKey && event.key === "Enter") {
        return true;
      }
      if (event.key === "Escape") {
        setDismissed(true);
        return true;
      }
    }
    return false;
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit();
  }

  return <div className="mh-composer-wrap">
    <form className="mh-composer" onSubmit={handleSubmit} data-image-drag={dragging || undefined}
      onPasteCapture={(event) => {
        const { clipboardData } = event;
        const files = Array.from(clipboardData.files).filter(({ type }) => type.startsWith("image/"));
        if (!files.length) for (const item of clipboardData.items) {
          if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
          const file = item.getAsFile();
          if (file) files.push(file);
        }
        if (!files.length) return;
        if (!clipboardData.getData("text/plain")) event.preventDefault();
        media.addImages(files);
      }} onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }} onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }} onDropCapture={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(false);
        media.addImages(Array.from(event.dataTransfer.files));
      }}>
      {quote && <div className="mh-draft-quote">
        <span title={quote.label}>引用 #{quote.id} · {quote.label}</span>
        <button type="button" className="icon-button" aria-label="移除引用" onClick={() =>
          draftStore.update({ content: { ...draftStore.read().content, quote: undefined } })}><X size={14} /></button>
      </div>}
      {reviewTaskHead && <div className="mh-review-base" data-stale={staleReview || undefined}>
        <span>{staleReview ? "原批注提交 " : "基于本任务提交 "}<code title={reviewTaskHead}>{reviewTaskHead.slice(0, 12)}</code>{staleReview ? " 已失效" : " 修订"}</span>
        <div className="mh-review-base-actions">
          <button type="button" className="icon-button" aria-label="取消沿用当前任务提交" title="取消沿用当前任务提交"
            onClick={cancelReviewBase}><X size={13} aria-hidden="true" /></button>
        </div>
      </div>}
      {hint && <p className="mh-composer-error" role="status">{hint}</p>}
      <div className="mh-composer-field" data-composing={composing || undefined} onScrollCapture={positionMentions}>
        <Suspense fallback={<div className="mh-composer-input" aria-busy="true" />}>
          <MarkdownComposer editor={editor} text={text} source={source} listId={activeOptionId ? listId : undefined}
            activeOptionId={activeOptionId} onChange={updateText} onSelection={trackSelection}
            onFocus={setFocused} onComposition={setComposing} onKeyDown={handleKey} onSubmit={() => { void submit(); }} />
        </Suspense>
        {expanded && <div className="mh-mentions" style={{ left: mentionLeft }}>
          {optionCount > 0 && <div role="listbox" id={listId} aria-label="角色与文件">
            {matches.map((role, position) => <button type="button" role="option" key={role.id} id={`${listId}-${position}`}
              aria-selected={position === highlight} className="mh-mention-option" data-role-tone={roleTone(role)}
              onMouseDown={(event) => event.preventDefault()} onClick={() => selectRole(role)}>
              <RoleAvatar role={role} size="sm" />
              <span><strong>@{role.handle}</strong><small>{role.displayName}</small></span>
            </button>)}
            {fileOptions.files.map((file, offset) => {
              const position = matches.length + offset;
              return <button type="button" role="option" key={`${file.source}:${file.project ?? ""}:${file.path}`} id={`${listId}-${position}`}
                aria-selected={position === highlight} className="mh-mention-option"
                onMouseDown={(event) => event.preventDefault()} onClick={() => selectFile(file)}>
                <span className="mh-file-suggestion-icon"><FileCode2 size={16} aria-hidden="true" /></span>
                <span><strong className="mh-file-suggestion-path" title={file.path}>{file.path}</strong>
                  <small>{fileSourceLabel(file.source)} · {projectRefLabel(file.project)}</small></span>
              </button>;
            })}
          </div>}
          {!query && <p className="mh-file-suggestion-status" role="status">输入文件名或相对路径以搜索</p>}
          {fileOptions.loading && <p className="mh-file-suggestion-status" role="status">正在搜索文件…</p>}
          {fileOptions.error && <p className="mh-file-suggestion-status" role="status">文件搜索失败：{fileOptions.error}</p>}
          {query && !fileOptions.loading && !fileOptions.error && !fileOptions.files.length &&
            <p className="mh-file-suggestion-status" role="status">没有匹配的文件</p>}
          {fileOptions.truncated && <p className="mh-file-suggestion-status" role="status">输入更具体的路径以缩小结果</p>}
        </div>}
      </div>
      <DraftMedia images={images} references={references} warning={[error, media.warning].filter(Boolean).join("\n")}
        onRemoveImage={media.removeImage} onRemoveReference={media.removeReference} />
      <div className="mh-composer-bar">
        <div className="mh-composer-address">
          <span className="mh-composer-route" role="status" aria-label="消息接收方" title={routeLabel}>
            <ArrowRight size={13} aria-hidden="true" /><span>{routeLabel}</span>
          </span>
          {assignment ? <small>由 Astra 调度</small> : approval ? <small>{destination ? `${destination.newBranch ? destination.branch + " → " + destination.newBranch : destination.branch} · ${destination.head.slice(0, 8)}`
              : work?.optionId ? "方案 " + work.optionId : work?.worktree ?? "沿用当前方案"}</small>
            : explicitRecipient ? <small>正文点名优先</small>
            : !reviewTaskHead && <div className="mh-composer-recipients" role="group" aria-label="选择下一条消息的接收方">
              {team && route.kind !== "neon" && (team.neonRoleId || recipient?.id !== team.astraRoleId) &&
                <button type="button" disabled={sending || !!phase || composing} onClick={() => selectRecipient()}>切回团队</button>}
              {leads.map(role => route.kind === "direct" && role.id === route.roleId ? null :
                <button type="button" key={role.id} disabled={sending || !!phase || composing}
                  title={`与 ${role.displayName} 直聊`} aria-label={`${role.id === room.conversationRoleId ? "切回" : "发给"} @${role.handle}`}
                  onClick={() => selectRecipient(role.id)}>@{role.handle}</button>)}
              {others.length > 0 && <select aria-label="其他直聊角色" value="" disabled={sending || !!phase || composing}
                onChange={event => selectRecipient(event.target.value)}>
                <option value="" disabled>{leads.length ? "其他角色" : "选择角色"}</option>
                {others.map(role => <option key={role.id} value={role.id}>@{role.handle}</option>)}
              </select>}
            </div>}
          {model && recipient && !assignment && !approval && !reviewTaskHead && onModel && <button type="button" className="mh-recipient-model"
            aria-label={`设置 @${recipient.handle} 的房间模型`} title={`房间配置 · ${model}`} onClick={() => onModel(recipient.id)}>
            <span>{model}</span><ChevronDown size={13} />
          </button>}
        </div>
        <div className="mh-composer-controls">
          <AddImagesButton onAdd={media.addImages} />
          <button type="button" className="icon-button" onClick={() => insertAtCaret("@")}
            aria-label={roles.length ? "点名角色" : "引用文件"} title="点名角色或查找文件">
            <AtSign size={16} aria-hidden="true" />
          </button>
          <button type="button" className="icon-button mh-source-toggle" aria-pressed={source} disabled={composing}
            onClick={() => { setSource(!source); editor.current?.focus(); }}
            aria-label={source ? "返回 Markdown 排版" : "Markdown 源码"} title={source ? "返回 Markdown 排版" : "Markdown 源码"}>
            <Code2 size={16} aria-hidden="true" />
          </button>
          <div className="mh-composer-actions">
            {canSupplement && <button type="button" className="button" disabled={sendDisabled} aria-label="补充给任务"
              title="把补充信息交给当前主任务，正在运行的工作继续" onClick={() => { void submit("supplement"); }}>
              补充给任务<small>不中断执行</small>
            </button>}
            {canSteer && <button type="button" className="button mh-steer" aria-label="立即纠偏" title="中断当前执行并按新要求调整，保留已有产出"
              disabled={sendDisabled} onClick={() => { void submit("steer"); }}>
              立即纠偏<small>中断后调整</small>
            </button>}
            {showPlanLink && candidate && !approval && <button type="button" className="button"
              onClick={onShowPlan}>查看方案</button>}
            {workTarget && !assignment && !candidate && !work?.readOnly && work?.kind !== "conditional" && work?.kind !== "stop" && (!org || org.phase === "done") && <button type="button" className="button"
              title="从当前工作区发起工程委托，Astra 可派发子任务并组织验收"
              disabled={sendDisabled || !canStartWork} onClick={() => { void submit("work"); }}>
              交给 Astra 执行
            </button>}
            <button type="submit" className="button primary mh-send" disabled={sendDisabled}
              aria-keyshortcuts="Control+Enter Meta+Enter" title="⌘ / Ctrl + Enter 发送">
              {encoding ? "读取图片中" : sending || phase ? "发送中" : approval && !work?.optionUnresolved ? "执行" : queueSend ? "排在当前轮后" : <span className="mh-send-label">{assignment ? "派工" : "发送"}</span>} <ArrowUp size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </form>
  </div>;
}
