import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Plus, Type } from "lucide-react";
import { implementationAdvice, routingCapabilityLimit, speedTierValues, suggestedTeam, summarizeWorkerAttempts,
  workerExperienceLimit, workerFeedbackSampleSize, type RoleProfile, type RoleRouting, type SpeedTier, type TeamConfig,
  type WorkerCombinationSummary, type WorkerExperience, type WorkerFailure, type WorkerFeedback,
  type WorkerOutcome } from "@myharness/shared";
import { api, ApiError, errorText, workspacePath } from "../shared/api.js";
import { avatarGlyph, avatarPresets, RoleAvatar } from "../shared/Avatar.js";
import { roleOptions, type ConfigOption, type OverrideInput, type RolePreset, type RoomDetail, type RoomSummary,
  type Workspace } from "../shared/types.js";
import type { DialogsProps } from "../shared/dialog-types.js";
import { type FormActions, Section, argv, settings, Footer } from "./DialogFrame.js";

const speedLabel: Record<SpeedTier, string> = { standard: "标准", fast: "快速" };
const presetHandles: Record<RolePreset["id"], string> = { agy: "agy", "codex-acp": "codex", "claude-agent-acp": "claude" };

function optionsFor(options: ConfigOption[], key: "model" | "effort" | "speed") {
  return options.find((option) => option.key === key)?.options ?? [];
}

function speedTier(value: string | boolean): SpeedTier | undefined {
  if (speedTierValues.fast.includes(value)) return "fast";
  if (speedTierValues.standard.includes(value)) return "standard";
}

function availableHandle(name: string, preset: RolePreset | undefined, roles: RoleProfile[]): string {
  const handles = new Set(roles.map(({ handle }) => handle));
  const slug = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9\p{Script=Han}]+/gu, "-").replace(/^-|-$/gu, "");
  const base = slug || (preset ? presetHandles[preset.id] : "agent");
  let next = base;
  for (let suffix = 2; handles.has(next); suffix++) next = base + suffix;
  return next;
}

function textChoices(options: ConfigOption[], key: "model" | "effort") {
  const values = optionsFor(options, key).filter((option): option is { value: string; name: string } => typeof option.value === "string");
  return [...new Map(values.map((option) => [option.value, option])).values()];
}

export function matchingPreset(role: RoleProfile, presets: RolePreset[]) {
  return presets.find(item => item.acpCommand === role.acpCommand &&
    item.acpArgs.length === role.acpArgs.length && item.acpArgs.every((arg, i) => arg === role.acpArgs[i]));
}

// The catalog belongs to the adapter; effort and speed belong to the exact model.
type Catalog = { models?: ReturnType<typeof textChoices>; profiles: Map<string, ConfigOption[]>; rejected: Set<string> };
const modelCatalogs = new WeakMap<RolePreset, Catalog>();

function rememberModels(preset: RolePreset, selected: string | undefined, options?: ConfigOption[]) {
  const cache: Catalog = modelCatalogs.get(preset) ?? { profiles: new Map(), rejected: new Set() };
  if (options) {
    cache.profiles.set(selected ?? "", options);
    cache.models = textChoices(options, "model");
    if (selected) cache.rejected.delete(selected);
  } else if (selected) {
    cache.profiles.delete(selected);
    cache.rejected.add(selected);
  }
  modelCatalogs.set(preset, cache);
}

export function ModelFields({ preset, roles, initial, inherit, history, onLoading }: {
  preset?: RolePreset; roles: RoleProfile[]; initial?: OverrideInput; inherit?: RoleProfile; history?(model?: string): ConfigOption[]; onLoading(busy: boolean): void;
}) {
  const [selection, setSelection] = useState<{ model: string; source: "initial" | "change" | "refresh" }>({
    model: initial?.model ?? "", source: "initial",
  });
  const { model } = selection;
  const [effort, setEffort] = useState(initial?.effort ?? "");
  const [speed, setSpeed] = useState<string>(initial?.speedTier ?? "");
  const fallback = history?.() ?? [];
  const [manual, setManual] = useState(!preset && !fallback.length);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const edited = useRef({ effort: false, speed: false });
  const selected = model || inherit?.model;
  const catalog = preset && modelCatalogs.get(preset);
  const fallbackModel = fallback.find(o => o.key === "model")?.currentValue;
  const options = catalog?.profiles.get(selected ?? "") ??
    (!preset || fallbackModel === selected ? fallback : selected && history ? history(selected) : []);
  const previous = textChoices(fallback, "model");
  const models = catalog?.models ?? previous;
  // Some hosts return a partial cold catalog. Keep prior IDs selectable for a new, exact probe.
  const known = new Map(models.map(item => [item.value, item.name]));
  if (preset) {
    for (const item of previous) if (!known.has(item.value)) known.set(item.value, item.name + "（历史）");
    for (const role of roles) {
      if (role.model && !known.has(role.model) && matchingPreset(role, [preset])) known.set(role.model, role.model + "（已注册）");
    }
  }
  const candidates = [...known].map(([value, name]) => ({ value, name }));
  const efforts = textChoices(options, "effort");
  const speeds = optionsFor(options, "speed").map(item => speedTier(item.value));
  const [settled, setSettled] = useState<typeof selection>();
  const loading = !!preset && !manual && settled !== selection;
  const invalid = effort && !efforts.some(item => item.value === effort) || speed && !speeds.includes(speed as SpeedTier);
  const unconfirmed = !!preset && !manual && (!!invalid || !!selected &&
    (catalog?.rejected.has(selected) || !models.some(item => item.value === selected)));
  useLayoutEffect(() => onLoading(unconfirmed || loading && !models.length), [unconfirmed, loading, models.length, onLoading]);
  useEffect(() => {
    if (!preset || manual) return;
    const controller = new AbortController();
    const request = (name?: string) => {
      const query = new URLSearchParams();
      if (name) query.set("model", name);
      if (selection.source === "refresh") query.set("refresh", "1");
      // Cold ACP initialization can take up to 45 seconds.
      return api<{ configOptions: ConfigOption[] }>("/roles/presets/" + preset.id + "/options?" + query,
        { signal: controller.signal, timeoutMs: 50_000 });
    };
    setError("");
    void request(selected).then(({ configOptions }) => {
      if (controller.signal.aborted) return;
      rememberModels(preset, selected, configOptions);
      if (selection.source !== "change") return;
      const resetEffort = !edited.current.effort && effort && !optionsFor(configOptions, "effort").some(item => item.value === effort);
      const resetSpeed = !edited.current.speed && speed && !optionsFor(configOptions, "speed").some(item => speedTier(item.value) === speed);
      if (resetEffort) setEffort("");
      if (resetSpeed) setSpeed("");
      const reset = [resetEffort && "思考档位", resetSpeed && "速度"].filter(Boolean).join("、");
      setNotice(reset ? reset + "已恢复为默认设置。" : "");
    }).catch(async (cause: unknown) => {
      if (controller.signal.aborted) return;
      // A removed model must not lock its owner out of the current catalog.
      setError(errorText(cause));
      if (selected && cause instanceof ApiError && cause.status === 422) {
        rememberModels(preset, selected);
        const latest = await request().catch(() => undefined);
        if (latest && !controller.signal.aborted) rememberModels(preset, undefined, latest.configOptions);
      }
    }).finally(() => {
      if (!controller.signal.aborted) setSettled(selection);
    });
    return () => controller.abort();
  }, [preset, selected, selection, manual]);

  const choice = (label: string, name: string, value: string, update: (next: string) => void,
    choices: Array<{ value: string; name: string }>, inherited?: string) => {
    const compatible = name === "model" || manual || choices.some(option => option.value === inherited);
    const placeholder = inherited && compatible ? "沿用全局（" + (name === "speedTier" ? speedLabel[inherited as SpeedTier] : inherited) + "）" : "使用默认设置";
    const field = manual && name !== "speedTier";
    return <label className="mh-field">{label}
      {field ? <input name={name} className="mh-mono" aria-label={label} value={value} placeholder={placeholder}
        onChange={event => update(event.currentTarget.value)} /> :
        <select name={name} aria-label={label} value={value} disabled={!choices.length && !value}
          onChange={event => { setNotice(""); update(event.currentTarget.value); }}>
          <option value="">{loading && !choices.length && !value ? "读取中…" : placeholder}</option>
          {value && !choices.some(item => item.value === value) && <option value={value}>{value}（已保存）</option>}
          {choices.map(item => <option key={item.value} value={item.value}>{item.name}</option>)}
        </select>}
    </label>;
  };
  const available = (Object.keys(speedLabel) as SpeedTier[]).filter(tier => manual || speeds.includes(tier));
  return <>
    <div className="mh-dialog-grid">
      {choice("模型", "model", model, value => {
        edited.current = { effort: false, speed: false };
        setSelection({ model: value, source: "change" });
      }, candidates, inherit?.model)}
      {choice("思考深度（effort）", "effort", effort, value => { edited.current.effort = true; setEffort(value); }, efforts, inherit?.effort)}
      {(available.length > 0 || speed) && choice("速度", "speedTier", speed, value => { edited.current.speed = true; setSpeed(value); },
        available.map(value => ({ value, name: speedLabel[value] })), inherit?.speedTier)}
    </div>
    {preset && <div className="mh-probe-actions">
      <button type="button" className="button secondary" disabled={loading} onClick={() => {
        setManual(false);
        setSelection({ model, source: "refresh" });
      }}>{loading ? (candidates.length ? "后台更新模型…" : "正在读取模型…") : "刷新模型"}</button>
      {error && <button type="button" className="button secondary" aria-pressed={manual}
        onClick={() => { setSettled(undefined); setManual(!manual); }}>手动输入</button>}
    </div>}
    {!loading && error && <p role="alert" className="mh-dialog-error">{error}</p>}
    {unconfirmed && <p role="status" className="mh-dialog-hint">{loading
      ? "正在核对所选型号与档位，可以继续选择模型。"
      : "当前模型或档位未得到宿主确认，请刷新或重新选择。"}</p>}
    {notice && <p role="status" className="mh-dialog-hint">{notice}</p>}
  </>;
}

function AvatarSelector({ value, displayName, handle, onChange }: {
  value?: string; displayName: string; handle: string; onChange(value?: string): void;
}) {
  const isPreset = avatarPresets.some(({ id }) => id === value);
  const [custom, setCustom] = useState(!!value && !isPreset);
  return <fieldset className="mh-avatar-selector">
    <legend>头像</legend>
    <RoleAvatar role={{ avatar: value, displayName, handle }} size="lg" />
    <div className="mh-avatar-controls">
      <div className="mh-avatar-options">
        <button type="button" className="mh-avatar-option" aria-label="自动头像" aria-pressed={!value && !custom}
          title="自动头像" onClick={() => { setCustom(false); onChange(); }}>Aa</button>
        {avatarPresets.map(({ id, label, Icon, tone }) => <button key={id} type="button" className="mh-avatar-option" data-role-tone={tone}
          aria-label={label} aria-pressed={value === id && !custom} title={label}
          onClick={() => { setCustom(false); onChange(id); }}><Icon size={16} aria-hidden="true" /></button>)}
        <button type="button" className="mh-avatar-option" aria-label="输入自定义头像" aria-pressed={custom}
          title="输入自定义头像" onClick={() => { setCustom(true); if (isPreset) onChange(); }}><Type size={16} aria-hidden="true" /></button>
      </div>
      {custom && <label className="mh-field">自定义头像
        <input name="avatar" maxLength={24} value={isPreset ? "" : value ?? ""} placeholder="例如 审 或 ✨"
          onChange={(event) => onChange(avatarGlyph(event.currentTarget.value) || undefined)} />
      </label>}
    </div>
  </fieldset>;
}

const workerOutcomeLabels: Record<WorkerOutcome, string> = {
  completed: "回合完成", failed: "执行失败", empty_reply: "空回", timeout: "超时", cancelled: "已取消",
};

const workerTasks = { implementation: "实现", review: "审查", investigation: "调查", unknown: "任务类别未知" };
const workerFailures: Record<WorkerFailure, string> = {
  auth_required: "需要登录", quota_exhausted: "额度不足", provider_error: "宿主或服务错误",
  configuration: "配置不兼容", tool_denied: "工具被拒绝", tools_failed: "工具调用失败",
};

function WorkerCombination({ group }: { group: WorkerCombinationSummary }) {
  const { execution, tests } = group;
  const speed = execution?.speed;
  const tier = speed == null ? undefined : speedTier(speed);
  const advice = execution?.taskKind === "implementation" && execution.model && execution.effort && implementationAdvice(group);
  return <li>
    {execution ? <>
      <strong>{workerTasks[execution.taskKind]} · {execution.host} · {execution.model ?? "模型未知"}</strong>
      <span>角色配置 v{execution.profileVersion} · 思考 {execution.effort ?? "未知"} · 速度 {tier ? speedLabel[tier] : speed ?? "未知"}</span>
      <span>启动程序 {execution.executable} · 适配器 {execution.adapter ?? "未知"} {execution.adapterVersion}</span>
    </> : <strong>历史配置未知，无法比较</strong>}
    <span>{group.nodes} 个子任务，{group.turns} 回合。返工 {group.reworks ?? "未知"}，冲突 {group.conflicts}。</span>
    <span>独立测试通过 {tests.passed}，失败 {tests.failed}，未知 {tests.unknown}。</span>
    {advice && <span>该配置参考 · {advice}</span>}
    <span>失败或空回 {group.failedTurns}，回合超时 {group.timeoutTurns}，测试超时 {group.testTimeouts ?? "未知"}。</span>
  </li>;
}

const WorkerHistory = memo(function WorkerHistory({ feedback }: { feedback: WorkerFeedback }) {
  const { attempts, combinations } = feedback;
  if (!attempts.length) return <p className="mh-dialog-hint">当前工作区暂无派单记录。</p>;
  const { nodes, turns, timedAttempts, averageDurationMs, tests, conflicts, reworks, outcomes } = summarizeWorkerAttempts(attempts);
  return <>
    <p className="mh-dialog-hint">最近 {nodes} 个子任务，共 {turns} 回合。独立测试通过 {tests.passed}，失败 {tests.failed}，未知 {tests.unknown}。
      <small className="mh-worker-note">跨版本合计仅供回顾，不作派工评分。</small>
    </p>
    {combinations?.length ? <details className="mh-command-panel">
      <summary>按运行配置和任务查看（{combinations.length} 组）</summary>
      <p className="mh-worker-note">配置或任务类别未知时无法比较。每组按子任务最后一回合统计测试结果，跨组重试的子任务会重复出现。</p>
      <ul className="mh-worker-groups">{combinations.map((group, index) =>
        <WorkerCombination key={index} group={group} />)}</ul>
    </details> : <p className="mh-dialog-hint">历史配置未知，无法比较。</p>}
    <details className="mh-command-panel">
      <summary>执行证据</summary>
      <p className="mh-worker-note">取最近 {workerFeedbackSampleSize} 个子任务。平均耗时 {averageDurationMs === null ? "未知" : `${(averageDurationMs / 1000).toFixed(1)} 秒（${timedAttempts} 次计时）`}。
        空回 {outcomes.empty_reply}，超时 {outcomes.timeout}，其他失败 {outcomes.failed}，冲突 {conflicts}，返工 {reworks}。</p>
      <ul>{attempts.map((attempt) => <li key={attempt.turnId}>
        {new Date(attempt.startedAt).toLocaleString()} · {attempt.outcome ? workerOutcomeLabels[attempt.outcome] : "未记录结果"}
        {attempt.failure && " · " + workerFailures[attempt.failure]}
        {" · "}{attempt.test ? <span title={JSON.stringify([attempt.test.command.command, ...attempt.test.command.args])}>
          {attempt.test.timedOut ? "测试超时" : `测试 exit=${attempt.test.exitCode}`}
        </span> : "独立测试未知"}
        <div style={{ overflowWrap: "anywhere" }} title={`回合 ${attempt.turnId}`}>节点 <code>{attempt.nodeId}</code></div>
      </li>)}</ul>
    </details>
  </>;
});

function WorkerExperienceEditor({ roleId, workspace, actions }: { roleId: string; workspace: Workspace; actions: FormActions }) {
  const path = workspacePath(workspace.id) + "/worker-feedback/" + encodeURIComponent(roleId);
  const [feedback, setFeedback] = useState<WorkerFeedback>();
  const [note, setNote] = useState("");
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    void api<WorkerFeedback>(path, { signal: abort.signal }).then((value) => {
      if (abort.signal.aborted) return;
      setFeedback(value);
      setNote(value.experience.note);
    }).catch((cause: unknown) => {
      if (!abort.signal.aborted) setLoadError(errorText(cause));
    });
    return () => abort.abort();
  }, [path]);

  function save(value: string) {
    actions.execute(async () => {
      const experience = await api<WorkerExperience>(path, {
        method: "PUT", body: { note: value, expectedRevision: feedback!.experience.revision },
      });
      setFeedback((current) => ({ ...current!, experience }));
      setNote(experience.note);
    }, true);
  }

  if (!feedback) return <Section title={`派单档案 · ${workspace.name}`}>
    {loadError ? <p role="alert" className="mh-dialog-error">{loadError}</p> : <p role="status">正在读取派单档案…</p>}
  </Section>;
  return <Section title={`派单档案 · ${workspace.name}`}>
    <WorkerHistory feedback={feedback} />
    <label className="mh-field">Astra 经验（可选）
      <input name="workerExperience" maxLength={workerExperienceLimit} value={note} disabled={actions.pending}
        onChange={(event) => setNote(event.currentTarget.value)} />
    </label>
    {feedback.experience.updatedAt !== undefined && <p className="mh-dialog-hint" style={{ overflowWrap: "anywhere" }}>
      {feedback.experience.source ? `Astra 更新 · 节点 ${feedback.experience.source.nodeId}` : "操作者更新"}
    </p>}
    <div className="mh-probe-actions">
      <button className="button secondary" type="button" disabled={actions.pending || !note.trim() || note.trim() === feedback.experience.note}
        onClick={() => save(note)}>保存经验</button>
      <button className="button secondary" type="button" disabled={actions.pending || !feedback.experience.note} onClick={() => save("")}>清空经验</button>
    </div>
  </Section>;
}

function RoleEditor({ role, roles, presets, workspace, room, actions, onSave, onRequestDelete }: {
  room?: RoomDetail;
  role?: RoleProfile; roles: RoleProfile[]; presets: RolePreset[]; actions: FormActions; onSave: DialogsProps["onSaveRole"];
  workspace?: Workspace;
  onRequestDelete(roleId: string): void;
}) {
  const savedArgs = role?.acpArgs.join("\n") ?? "";
  const [presetId, setPresetId] = useState<string>();
  const [customCommand, setCommand] = useState<string>();
  const [customArgs, setArgs] = useState<string>();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [nameOverride, setName] = useState(role?.displayName);
  const [avatar, setAvatar] = useState(role?.avatar);
  const [prompt, setPrompt] = useState(role?.rolePrompt ?? "");
  const [capabilityLabel, setCapabilityLabel] = useState(role?.routing?.capabilityLabel ?? "");
  const [routingCost, setRoutingCost] = useState<RoleRouting["cost"]>(role?.routing?.cost);
  const [isolateHostPlugins, setIsolateHostPlugins] = useState(!!role?.isolateHostPlugins);
  const [loading, setLoading] = useState(false);
  const defaultPreset = role ? matchingPreset(role, presets) : presets.find(({ id }) => id === "codex-acp") ?? presets[0];
  const selectedId = presetId ?? defaultPreset?.id ?? "";
  const preset = presets.find(({ id }) => id === selectedId);
  const command = customCommand ?? preset?.acpCommand ?? role?.acpCommand ?? "";
  const isAgy = preset?.id === "agy" || /(?:^|[/\\])agy(?:\.exe)?$/iu.test(command.trim());
  const args = customArgs ?? preset?.acpArgs.join("\n") ?? savedArgs;
  const displayName = nameOverride ?? preset?.label ?? "";
  const handle = role?.handle ?? availableHandle(displayName.trim(), preset, roles);

  function selectPreset(id: string) {
    setPresetId(id);
    actions.clearError();
    if (!id) {
      setCommand(command);
      setArgs(args);
      setAdvancedOpen(true);
      return;
    }
    setCommand(undefined);
    setArgs(undefined);
  }

  return (
    <form className="mh-dialog-body" onSubmit={actions.submit(data => onSave({
      handle,
      displayName: displayName.trim(),
      ...(avatar !== role?.avatar && { avatar: avatar ?? null }),
      acpCommand: command.trim(),
      acpArgs: role && args === savedArgs ? role.acpArgs : argv(args),
      rolePrompt: prompt,
      routing: capabilityLabel.trim() || routingCost ? { capabilityLabel: capabilityLabel.trim() || undefined, cost: routingCost } : null,
      ...(isAgy || role?.isolateHostPlugins ? { isolateHostPlugins: isAgy && isolateHostPlugins } : {}),
      ...settings(data),
    }, role?.id))}>
      <Section title="角色身份">
        <div className="mh-dialog-grid">
          <label className="mh-field">
            Agent 预设
            <select aria-label="Agent 预设" value={selectedId} data-dialog-focus onChange={(event) => selectPreset(event.currentTarget.value)}>
              {presets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              <option value="">自定义启动</option>
            </select>
          </label>
          <label className="mh-field">
            显示名称
            <input name="displayName" value={displayName} onChange={(event) => setName(event.currentTarget.value)} required />
          </label>
        </div>
        <p className="mh-dialog-hint mh-role-handle">聊天中输入 <code>@{handle}</code> 点名</p>
        <AvatarSelector value={avatar} displayName={displayName} handle={handle} onChange={setAvatar} />
      </Section>
      <Section title="模型与行为">
        <ModelFields key={selectedId} preset={preset} roles={roles} initial={preset === defaultPreset || !preset ? role : undefined}
          history={role && preset && preset === defaultPreset ? model => roleOptions(room, role, preset, model) : undefined} onLoading={setLoading} />
        {isAgy && <label className="mh-fast-switch" title="AGY 启动时不加载宿主的默认插件和自定义项">
          <input type="checkbox" checked={isolateHostPlugins} onChange={(event) => setIsolateHostPlugins(event.currentTarget.checked)} />
          隔离 AGY 宿主插件
        </label>}
        <label className="mh-field">
          角色 Prompt
          <textarea name="rolePrompt" rows={4} value={prompt} onChange={(event) => setPrompt(event.currentTarget.value)}
            placeholder="可选，填写角色的工作方式或表达偏好。" />
        </label>
      </Section>
      <details className="mh-command-panel">
        <summary>Astra 派单偏好（可选）</summary>
        <div className="mh-dialog-grid">
          <label className="mh-field">能力标签
            <input name="capabilityLabel" maxLength={routingCapabilityLimit} value={capabilityLabel}
              onChange={(event) => setCapabilityLabel(event.currentTarget.value)} />
          </label>
          <label className="mh-field">路由成本
            <select value={routingCost ?? ""} onChange={(event) => setRoutingCost((event.currentTarget.value || undefined) as RoleRouting["cost"])}>
              <option value="">未配置</option>
              <option value="included">额度内</option>
              <option value="metered">按量计费</option>
            </select>
          </label>
        </div>
      </details>
      {role && workspace && <WorkerExperienceEditor key={workspace.id} roleId={role.id} workspace={workspace} actions={actions} />}
      {!preset && <details className="mh-command-panel" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
        <summary>高级设置</summary>
        <div>
          <label className="mh-field">
            ACP 启动命令
            <input name="acpCommand" value={command} placeholder="可执行文件名或路径" className="mh-mono"
              onChange={(event) => setCommand(event.currentTarget.value)} />
          </label>
          <label className="mh-field">
            启动参数（每行一个）
            <textarea name="acpArgs" value={args} rows={2} wrap="off" placeholder="acp" className="mh-mono"
              onChange={(event) => setArgs(event.currentTarget.value)} />
          </label>
        </div>
      </details>}
      <Footer actions={actions} label={role ? "保存角色" : "添加角色"} disabled={!command.trim() || !displayName.trim() || loading}
        onDelete={role ? () => onRequestDelete(role.id) : undefined} />
    </form>
  );
}

export function RoleManager({ roles, presets, roleId, workspace, room, actions, onSave, onRequestDelete }: {
  room?: RoomDetail;
  roles: RoleProfile[]; presets: RolePreset[]; roleId?: string; actions: FormActions; onSave: DialogsProps["onSaveRole"];
  workspace?: Workspace;
  onRequestDelete(roleId: string): void;
}) {
  const [selected, setSelected] = useState(roleId ?? roles[0]?.id ?? "");
  const role = roles.find(({ id }) => id === selected);

  function select(id: string) {
    actions.clearError();
    setSelected(id);
  }

  return (
    <div className={roles.length ? "mh-role-manager" : undefined}>
      {!!roles.length && <nav className="mh-role-list" aria-label="全局角色列表">
        <button className="button secondary" type="button" onClick={() => select("")} disabled={actions.pending}>
          <Plus size={15} aria-hidden="true" /> 新建角色
        </button>
        {roles.map((item) => (
          <button className="mh-role-item" key={item.id} type="button" aria-pressed={item.id === selected}
            onClick={() => select(item.id)} disabled={actions.pending}>
            <RoleAvatar role={item} size="sm" />
            <span className="mh-role-item-name"><strong>{item.displayName}</strong><small>@{item.handle}</small></span>
          </button>
        ))}
      </nav>}
      <RoleEditor key={role?.id ?? "new"} role={role} roles={roles} presets={presets} workspace={workspace} room={room}
        actions={actions} onSave={onSave} onRequestDelete={onRequestDelete} />
    </div>
  );
}

export function TeamSettings({ room, roles, actions, onSave, defaultTeam = null, teamRevision = 0,
  operatorStateReady = true, onSaveDefaultTeam }: {
  room?: RoomSummary & Pick<RoomDetail, "hasActiveJob" | "queue">;
  roles: RoleProfile[]; actions: FormActions; onSave: DialogsProps["onSaveTeam"];
  defaultTeam?: TeamConfig | null; teamRevision?: number; operatorStateReady?: boolean;
  onSaveDefaultTeam?(team: TeamConfig, expectedTeamRevision: number): Promise<void>;
}) {
  const [scope, setScope] = useState(room ? "room" : "default");
  const target = scope === "room" ? room : undefined;
  const saved = useMemo(() => target?.taskState.team ?? defaultTeam ?? suggestedTeam(roles),
    [target?.taskState.team, defaultTeam, roles]);
  const org = target?.taskState.organization;
  const locked = target?.hasActiveJob || target?.queue?.length || org && org.phase !== "done";
  return <>
    {room && <div className="mh-team-scope" role="group" aria-label="团队配置范围">
      <button type="button" aria-pressed={scope === "room"} disabled={actions.pending}
        onClick={() => { setScope("room"); actions.clearError(); }}>当前房间</button>
      <button type="button" aria-pressed={scope === "default"} disabled={actions.pending}
        onClick={() => { setScope("default"); actions.clearError(); }}>新房间默认</button>
    </div>}
    {!target && !operatorStateReady
      ? <p className="mh-dialog-body mh-dialog-hint">正在加载默认团队…</p>
      : <TeamForm key={target ? `room:${target.id}` : "default"}
      saved={saved} roles={roles} actions={actions} locked={!!locked} isDefault={!target} revision={target ? 0 : teamRevision}
      onSave={async (team, expectedRevision) => {
        if (target) await onSave(target.id, team);
        else if (onSaveDefaultTeam) await onSaveDefaultTeam(team, expectedRevision);
        else throw new Error("默认团队保存不可用。");
      }} />}
  </>;
}

type TeamDraft = { astra: string; neon: string; pool: string[]; maxConcurrency: string };

function teamDraft(team: TeamConfig, roles: RoleProfile[]): TeamDraft {
  const existing = (id?: string) => roles.find(role => role.id === id)?.id ?? "";
  const astra = roles.length === 1 ? roles[0]!.id : existing(team.astraRoleId);
  return { astra, neon: team.neonRoleId === astra ? "" : existing(team.neonRoleId),
    pool: roles.filter(({ id }) => team.subagentRoleIds.includes(id)).map(({ id }) => id),
    maxConcurrency: String(team.maxConcurrency) };
}

function teamConfig(draft: TeamDraft, roles: RoleProfile[]): TeamConfig {
  return { ...(draft.neon && { neonRoleId: draft.neon }), astraRoleId: draft.astra,
    subagentRoleIds: roles.filter(({ id }) => draft.pool.includes(id)).map(({ id }) => id),
    maxConcurrency: Number(draft.maxConcurrency) };
}

function sameTeam(left: TeamConfig, right: TeamConfig) {
  return left.astraRoleId === right.astraRoleId && (left.neonRoleId ?? "") === (right.neonRoleId ?? "") &&
    left.maxConcurrency === right.maxConcurrency && left.subagentRoleIds.length === right.subagentRoleIds.length &&
    left.subagentRoleIds.every((id, index) => id === right.subagentRoleIds[index]);
}

function sameDraft(left: TeamDraft, right: TeamDraft) {
  return left.astra === right.astra && left.neon === right.neon && left.maxConcurrency === right.maxConcurrency &&
    left.pool.length === right.pool.length && left.pool.every((id, index) => id === right.pool[index]);
}

function TeamForm({ saved, roles, actions, isDefault, locked, revision, onSave }: {
  saved: TeamConfig; roles: RoleProfile[]; actions: FormActions; isDefault: boolean; locked: boolean; revision: number;
  onSave(team: TeamConfig, expectedRevision: number): Promise<void>;
}) {
  const [base, setBase] = useState(() => teamConfig(teamDraft(saved, roles), roles));
  const [baseRevision, setBaseRevision] = useState(revision);
  const [draft, setDraft] = useState(() => teamDraft(saved, roles));
  const remote = teamConfig(teamDraft(saved, roles), roles);
  const draftConfig = teamConfig(draft, roles);
  const dirty = !sameTeam(draftConfig, base);
  const conflict = dirty && !sameTeam(remote, base);
  const maxConcurrency = Number(draft.maxConcurrency);
  const valid = !!draft.astra && draft.neon !== draft.astra && Number.isSafeInteger(maxConcurrency) && maxConcurrency > 0;
  const update = (changes: Partial<TeamDraft>) => setDraft((current) => ({ ...current, ...changes }));
  const save = (expectedRevision: number) => onSave(draftConfig, expectedRevision);
  const submit = actions.submit(() => save(baseRevision));

  // 未编辑时跟随远端；编辑期间保留基线与草稿，远端变化显式提示冲突。
  useEffect(() => {
    const nextDraft = teamDraft(saved, roles);
    const nextBase = teamConfig(nextDraft, roles);
    if (!dirty) {
      if (!sameTeam(nextBase, base)) setBase(nextBase);
      if (revision !== baseRevision) setBaseRevision(revision);
      if (!sameDraft(nextDraft, draft)) setDraft(nextDraft);
    } else if (sameTeam(nextBase, base) && revision !== baseRevision) {
      setBaseRevision(revision);
    }
  }, [saved, revision, roles, dirty, base, baseRevision, draft]);

  const owner = { label: "负责人 Astra", value: draft.astra, set: (astra: string) => update({ astra }), other: draft.neon, required: true };
  const reception = { label: "解说与复检 Neon（可选）", value: draft.neon, set: (neon: string) => update({ neon }), other: draft.astra, required: false };
  return <form className="mh-dialog-body" onSubmit={(event) => { if (conflict) { event.preventDefault(); return; } submit(event); }}>
    {isDefault && <p className="mh-dialog-hint">应用于之后新建的房间。</p>}
    {locked && <p className="mh-dialog-hint">当前任务和排队消息处理完后可更改房间团队。</p>}
    {conflict && <>
      <p role="alert" className="mh-dialog-error">远端团队配置已更新；当前编辑仍基于打开时的基线，未覆盖远端。</p>
      <div className="mh-inline-actions">
        <button type="button" className="button secondary" disabled={actions.pending} onClick={() => {
          const next = teamDraft(saved, roles);
          setBase(teamConfig(next, roles)); setBaseRevision(revision); setDraft(next); actions.clearError();
        }}>重新载入远端</button>
        <button type="button" className="button primary" disabled={actions.pending || locked || !valid}
          onClick={() => actions.execute(() => save(revision))}>确认覆盖并保存</button>
      </div>
    </>}
    {[owner, reception].map(({ label, value, set, other, required }) =>
      <label className="mh-field" key={label}>{label}
        <select required={required} value={value} onChange={(event) => set(event.currentTarget.value)} disabled={actions.pending || locked}>
          <option value="">{required ? "选择角色" : "不设置，直接与 Astra 对话"}</option>
          {roles.map(({ id, handle, displayName }) => <option key={id} value={id} disabled={id === other}>
            @{handle} · {displayName}
          </option>)}
        </select>
      </label>)}
    <label className="mh-field">并发实例上限
      <input name="maxConcurrency" type="number" min={1} max={Number.MAX_SAFE_INTEGER} step={1}
        value={draft.maxConcurrency} onChange={(event) => update({ maxConcurrency: event.currentTarget.value })}
        required disabled={actions.pending || locked} />
    </label>
    <Section title="执行池（可选）">
      <p className="mh-dialog-hint">留空 = 由 astra 从全部角色中自主选择，可勾选角色限定范围。</p>
      {roles.map(({ id, handle, displayName }) => <label key={id} className="mh-checkbox">
        <input type="checkbox" disabled={actions.pending || locked} checked={draft.pool.includes(id)} onChange={(event) => {
          const checked = event.currentTarget.checked;
          update({ pool: checked ? (draft.pool.includes(id) ? draft.pool : [...draft.pool, id]) : draft.pool.filter((item) => item !== id) });
        }} /> @{handle} · {displayName}
      </label>)}
    </Section>
    <Footer actions={actions} label={isDefault ? "保存默认团队" : "保存团队"} disabled={locked || conflict || !valid} />
  </form>;
}
