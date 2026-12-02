import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUp, ChevronRight, Folder, FolderGit2, Plus, X } from "lucide-react";
import type { RoleProfile, SpeedTier } from "@myharness/shared";
import { api, errorText } from "./api.js";
import { roleOptions, type ConfigOption, type DirectoryListing, type OverrideInput, type PlanInput, type RoleInput, type RolePreset, type RoomDetail,
  type RoomEvent } from "./types.js";
import "./navigation.css";

export type DialogRequest =
  | { kind: "workspace" | "room" | "roles" }
  | { kind: "override"; roleId: string }
  | { kind: "plan"; event: RoomEvent };

interface DialogsProps {
  dialog: DialogRequest;
  roles: RoleProfile[];
  presets: RolePreset[];
  room?: RoomDetail;
  onClose(): void;
  onRegisterWorkspace(input: { name: string; repoRoot: string }): Promise<void>;
  onCreateRoom(title: string): Promise<void>;
  onSaveRole(input: RoleInput, id?: string): Promise<void>;
  onOverrideRole(roleId: string, input: OverrideInput): Promise<void>;
  onAdoptPlan(input: PlanInput): Promise<void>;
}

interface FormActions {
  pending: boolean;
  error: string;
  close(): void;
  clearError(): void;
  execute(action: () => Promise<void>): void;
  submit(action: (data: FormData) => Promise<void>): (event: FormEvent<HTMLFormElement>) => void;
}

const speedLabel: Record<SpeedTier, string> = { standard: "标准", fast: "快速" };
const defaultRolePrompt = "理解当前任务与约束，按房间中的安排协作，用代码、实验或测试证据说明结论。";
const presetHandles: Record<RolePreset["id"], string> = { agy: "agy", "codex-acp": "codex", "claude-agent-acp": "claude" };

function field(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === "string" ? value : "";
}

function argv(value: string): string[] {
  return value ? value.split(/\r?\n/u) : [];
}

function settings(data: FormData): OverrideInput {
  return {
    model: field(data, "model").trim() || undefined,
    effort: field(data, "effort").trim() || undefined,
    speedTier: (field(data, "speedTier") as SpeedTier) || undefined,
  };
}

function Modal({ title, context, actions, wide, children }: {
  title: string; context?: string; actions: FormActions; wide?: boolean; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-dialog-focus]:not(:disabled)")?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      className={wide ? "harness-dialog harness-dialog-wide" : "harness-dialog"}
      aria-labelledby="harness-dialog-title"
      aria-describedby={context ? "harness-dialog-context" : undefined}
      onCancel={(event) => { event.preventDefault(); if (!actions.pending) actions.close(); }}
    >
      <header className="harness-dialog-head">
        <div>
          <h2 id="harness-dialog-title">{title}</h2>
          {context && <p id="harness-dialog-context">{context}</p>}
        </div>
        <button className="icon-button" type="button" aria-label="关闭弹窗" title="关闭弹窗" disabled={actions.pending} onClick={actions.close}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
  );
}

function Footer({ actions, label, disabled, reset }: {
  actions: FormActions; label: string; disabled?: boolean; reset?: () => Promise<void>;
}) {
  return (
    <>
      {actions.error && <p role="alert" className="harness-dialog-error">{actions.error}</p>}
      <div className="harness-dialog-actions">
        {reset && (
          <button className="button secondary harness-reset" type="button" disabled={actions.pending} onClick={() => actions.execute(reset)}>
            清除覆盖
          </button>
        )}
        <button className="button secondary" type="button" disabled={actions.pending} onClick={actions.close}>取消</button>
        <button className="button primary" type="submit" disabled={actions.pending || disabled}>
          {actions.pending ? "提交中…" : label}
        </button>
      </div>
    </>
  );
}

function breadcrumbs(path: string) {
  const root = /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\?|\/)/u.exec(path)?.[0] ?? "";
  const separator = root.includes("\\") ? "\\" : "/";
  const parts = path.slice(root.length).split(separator).filter(Boolean);
  const trail = root ? [{ name: root, path: root }] : [];
  let current = root;
  for (const name of parts) {
    current += (current && !current.endsWith(separator) ? separator : "") + name;
    trail.push({ name, path: current });
  }
  return trail;
}

function WorkspacePicker({ actions, onSave }: { actions: FormActions; onSave: DialogsProps["onRegisterWorkspace"] }) {
  const [request, setRequest] = useState<{ path?: string }>({});
  const [directory, setDirectory] = useState<DirectoryListing>();
  const [loading, setLoading] = useState(true);
  const [browseError, setBrowseError] = useState("");
  const [name, setName] = useState("");
  const pathNav = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const nav = pathNav.current!;
    nav.scrollLeft = nav.scrollWidth;
  }, [directory?.path]);

  useEffect(() => {
    const controller = new AbortController();
    const query = request.path ? "?" + new URLSearchParams({ path: request.path }) : "";
    void api<DirectoryListing>("/workspaces/directories" + query, { signal: controller.signal }).then((listing) => {
      if (controller.signal.aborted) return;
      setDirectory(listing);
      setName(listing.name);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setBrowseError(errorText(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [request]);

  function browse(path?: string) {
    actions.clearError();
    setBrowseError("");
    setLoading(true);
    setRequest({ path });
  }

  const ready = directory?.isRepository && !loading && !browseError;
  return (
    <div className="harness-dialog-body harness-directory-picker">
      {directory && directory.shortcuts.length > 0 && (
        <nav className="harness-folder-shortcuts" aria-label="快捷位置">
          {directory.shortcuts.map(({ label, path }) => (
            <button key={label} className="button secondary" type="button" aria-pressed={directory.path === path}
              onClick={() => browse(path)} disabled={actions.pending}>
              <Folder size={14} aria-hidden="true" /> {label}
            </button>
          ))}
        </nav>
      )}
      <div className="harness-folder-toolbar">
        <button className="icon-button harness-folder-up" type="button" aria-label="上一级" title="上一级"
          disabled={!directory?.parent || actions.pending} onClick={() => browse(directory?.parent)}>
          <ArrowUp size={17} aria-hidden="true" />
        </button>
        <nav ref={pathNav} className="harness-breadcrumb" aria-label="目录路径">
          {directory && breadcrumbs(directory.path).map(({ name: part, path }, index) => (
            <span key={path} className="harness-breadcrumb-segment">
              {index > 0 && <ChevronRight size={12} aria-hidden="true" />}
              {path === directory.path ? <span aria-current="location" title={path}>{part}</span>
                : <button type="button" title={path} disabled={actions.pending} onClick={() => browse(path)}>{part}</button>}
            </span>
          ))}
        </nav>
      </div>
      <section className="harness-folder-list" aria-label="目录列表" aria-busy={loading}>
        {loading ? <p role="status">读取目录中…</p> : !browseError && directory ? (
          directory.entries.length ? (
            <ul>
              {directory.entries.map(({ name: folder, path, isRepository }) => (
                <li key={path}>
                  <button type="button" aria-label={folder} onClick={() => browse(path)} disabled={actions.pending}>
                    {isRepository ? <FolderGit2 size={17} aria-hidden="true" /> : <Folder size={17} aria-hidden="true" />}
                    <span>{folder}</span>
                    {isRepository && <small>Git 仓库</small>}
                    <ChevronRight size={14} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          ) : <p>此目录没有可浏览的子文件夹。</p>
        ) : browseError && (
          <div className="harness-folder-error">
            <p role="alert" className="harness-dialog-error">{browseError}</p>
            <button className="button secondary" type="button" onClick={() => browse(request.path)}>重试</button>
          </div>
        )}
      </section>
      <details className="harness-folder-details">
        <summary>输入路径</summary>
        <form onSubmit={(event) => {
          event.preventDefault();
          const next = field(new FormData(event.currentTarget), "directoryPath").trim();
          if (next) browse(next);
        }}>
          <label className="harness-field">
            目录绝对路径
            <input name="directoryPath" className="harness-mono" required />
          </label>
          <button type="submit" className="button secondary" disabled={actions.pending}>前往</button>
        </form>
      </details>
      <form className="harness-folder-confirm" onSubmit={(event) => {
        event.preventDefault();
        if (ready && directory) actions.execute(() => onSave({ name: name.trim() || directory.name, repoRoot: directory.path }));
      }}>
        {ready && directory ? (
          <div className="harness-folder-selection">
            <p title={directory.path}><FolderGit2 size={15} aria-hidden="true" /> <span>{name.trim() || directory.name}</span></p>
            <details className="harness-folder-details">
              <summary>更改名称</summary>
              <label className="harness-field">工作区名称<input value={name} onChange={(event) => setName(event.currentTarget.value)} /></label>
            </details>
          </div>
        ) : <p className="harness-dialog-hint">请选择包含 Git 仓库的目录。</p>}
        <Footer actions={actions} label="添加工作区" disabled={!ready} />
      </form>
    </div>
  );
}

function optionsFor(options: ConfigOption[], key: "model" | "effort" | "speed") {
  return options.find((option) => option.key === key)?.options ?? [];
}

function speedTier(value: string | boolean): SpeedTier | undefined {
  if (value === true || value === "fast" || value === "on") return "fast";
  if (value === false || value === "standard" || value === "normal" || value === "default" || value === "off") return "standard";
}

function SettingSelect({ name, label, choices, value, placeholder, unavailable }: {
  name: string; label: string; choices: { value: string; name: string }[]; value?: string; placeholder: string; unavailable?: boolean;
}) {
  return (
    <label className="harness-field">
      {label}
      <select name={name} aria-label={label} defaultValue={value ?? ""} disabled={unavailable && !value}
        data-dialog-focus={name === "model" || undefined}>
        <option value="">{unavailable ? "适配器未公开" : placeholder}</option>
        {value && !choices.some((choice) => choice.value === value) && <option value={value}>{value}（已保存）</option>}
        {choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
      </select>
    </label>
  );
}

function SettingFields({ values, options, inherit }: { values?: OverrideInput; options: ConfigOption[]; inherit?: RoleProfile }) {
  const modelLabel = inherit?.model ? `沿用全局（${inherit.model}）` : "使用默认模型";
  const effortLabel = inherit?.effort ? `沿用全局（${inherit.effort}）` : "使用默认档位";
  const speedDefault = inherit?.speedTier ? `沿用全局（${speedLabel[inherit.speedTier]}）` : "使用默认速度";
  const speedOptions = optionsFor(options, "speed").map(({ value }) => speedTier(value));
  const availableSpeeds: SpeedTier[] = ["standard", "fast"];
  return (
    <>
      <div className="harness-dialog-grid">
        {(["model", "effort"] as const).map((name) => {
          const label = name === "model" ? "模型" : "思考深度（effort）";
          const placeholder = name === "model" ? modelLabel : effortLabel;
          const choices = optionsFor(options, name).filter((option): option is { value: string; name: string } => typeof option.value === "string");
          return options.length ? (
            <SettingSelect key={name} name={name} label={label} choices={choices} placeholder={placeholder} value={values?.[name]} unavailable={!choices.length} />
          ) : (
            <label className="harness-field" key={name}>
              {label}
              <input name={name} defaultValue={values?.[name]} placeholder={placeholder} className="harness-mono"
                data-dialog-focus={name === "model" || undefined} />
            </label>
          );
        })}
      </div>
      <SettingSelect
        name="speedTier"
        label="速度"
        choices={availableSpeeds.filter((tier) => !options.length || speedOptions.includes(tier)).map((value) => ({ value, name: speedLabel[value] }))}
        placeholder={speedDefault}
        value={values?.speedTier}
        unavailable={!!options.length && !speedOptions.some(Boolean)}
      />
    </>
  );
}

function availableHandle(name: string, preset: RolePreset | undefined, roles: RoleProfile[]): string {
  const handles = new Set(roles.map(({ handle }) => handle));
  const slug = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
  const base = slug || (preset ? presetHandles[preset.id] : "agent");
  let next = base;
  for (let suffix = 2; handles.has(next); suffix++) next = base + suffix;
  return next;
}

function textChoices(options: ConfigOption[], key: "model" | "effort") {
  const values = optionsFor(options, key).filter((option): option is { value: string; name: string } => typeof option.value === "string");
  return [...new Map(values.map((option) => [option.value, option])).values()];
}

function RoleChoice({ label, choices, value, placeholder, disabled, onChange }: {
  label: string; choices: Array<{ value: string; name: string }>; value?: string; placeholder: string;
  disabled: boolean; onChange(value: string): void;
}) {
  return (
    <label className="harness-field">
      {label}
      <select aria-label={label} value={value ?? ""} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value)}>
        <option value="">{placeholder}</option>
        {value && !choices.some((choice) => choice.value === value) && <option value={value}>{value}（当前值）</option>}
        {choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
      </select>
    </label>
  );
}

function initialSettings(role?: RoleProfile): OverrideInput {
  return { model: role?.model, effort: role?.effort, speedTier: role?.speedTier };
}

interface RoleChoicesResult {
  preset: string;
  requestId: string;
  options: ConfigOption[];
  error?: string;
}

function RoleEditor({ role, roles, presets, actions, onSave }: {
  role?: RoleProfile; roles: RoleProfile[]; presets: RolePreset[]; actions: FormActions; onSave: DialogsProps["onSaveRole"];
}) {
  const savedArgs = role?.acpArgs.join("\n") ?? "";
  const [presetId, setPresetId] = useState<string>();
  const [customCommand, setCommand] = useState<string>();
  const [customArgs, setArgs] = useState<string>();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [nameOverride, setName] = useState(role?.displayName);
  const [prompt, setPrompt] = useState(role?.rolePrompt ?? defaultRolePrompt);
  const [manual, setManual] = useState(false);
  const [choicesResult, setChoicesResult] = useState<RoleChoicesResult>();
  const [values, setValues] = useState(() => ({ ...initialSettings(role), resetNotice: "" }));
  const [probe, setProbe] = useState({ model: role?.model ?? "", version: 0, resetIncompatible: false });

  const defaultPreset = role
    ? presets.find((item) => item.acpCommand === role.acpCommand && item.acpArgs.join("\n") === savedArgs)
    : presets.find(({ id }) => id === "codex-acp") ?? presets[0];
  const selectedId = presetId ?? defaultPreset?.id ?? "";
  const preset = presets.find(({ id }) => id === selectedId);
  const command = customCommand ?? preset?.acpCommand ?? role?.acpCommand ?? "";
  const args = customArgs ?? preset?.acpArgs.join("\n") ?? savedArgs;
  const displayName = nameOverride ?? preset?.label ?? "";
  const handle = role?.handle ?? availableHandle(displayName.trim(), preset, roles);
  const probeKey = preset?.id;
  const requestId = `${probeKey ?? ""}:${probe.version}:${probe.model}`;
  const options = choicesResult?.preset === probeKey ? choicesResult?.options ?? [] : [];
  const loading = !!probeKey && requestId !== choicesResult?.requestId;
  const probeError = !loading && probeKey ? choicesResult?.error : undefined;
  const editingManually = !preset || !!probeError && manual;
  const models = textChoices(options, "model");
  const efforts = textChoices(options, "effort");
  const showFast = !loading && !probeError && optionsFor(options, "speed").some(({ value }) => speedTier(value) === "fast");
  const activeSpeed = options.find(({ key }) => key === "speed")?.currentValue;
  const fast = (values.speedTier ?? (activeSpeed === undefined ? undefined : speedTier(activeSpeed))) === "fast";

  useEffect(() => {
    if (!probeKey) return;
    const abort = new AbortController();
    const query = probe.model ? `?${new URLSearchParams({ model: probe.model })}` : "";
    void api<{ configOptions: ConfigOption[] }>(`/roles/presets/${encodeURIComponent(probeKey)}/options${query}`, { signal: abort.signal })
      .then(({ configOptions }) => {
        if (abort.signal.aborted) return;
        setChoicesResult({ requestId, preset: probeKey, options: configOptions });
        if (!probe.resetIncompatible) return;
        setValues((current) => {
          if ((current.model ?? "") !== probe.model) return current;
          const resetEffort = !!current.effort && !textChoices(configOptions, "effort").some(({ value }) => value === current.effort);
          const resetSpeed = !!current.speedTier && !optionsFor(configOptions, "speed").some(({ value }) => speedTier(value) === current.speedTier);
          const reset = [resetEffort && "思考档位", resetSpeed && "Fast 模式"].filter(Boolean).join("、");
          return reset ? { ...current, effort: resetEffort ? undefined : current.effort, speedTier: resetSpeed ? undefined : current.speedTier,
            resetNotice: `${reset}已恢复为所选模型的默认设置。` } : current;
        });
      }).catch((cause: unknown) => {
        if (abort.signal.aborted) return;
        setChoicesResult((previous) => ({ requestId, preset: probeKey,
          options: previous?.preset === probeKey ? previous.options : [], error: errorText(cause) }));
      });
    return () => abort.abort();
  }, [probe, probeKey, requestId]);

  function selectPreset(id: string) {
    setPresetId(id);
    setManual(false);
    actions.clearError();
    if (!id) {
      setCommand(command);
      setArgs(args);
      setAdvancedOpen(true);
      return;
    }
    setCommand(undefined);
    setArgs(undefined);
    const defaults = initialSettings(id === defaultPreset?.id ? role : undefined);
    setValues({ ...defaults, resetNotice: "" });
    setProbe((current) => ({ model: defaults.model ?? "", version: current.version + 1, resetIncompatible: false }));
  }

  function requestModel(model: string) {
    setValues((current) => ({ ...current, model: model || undefined, resetNotice: "" }));
    setProbe((current) => ({ model, version: current.version + 1, resetIncompatible: current.resetIncompatible || model !== current.model }));
  }

  return (
    <form className="harness-dialog-body" onSubmit={actions.submit(() => onSave({
      handle,
      displayName: displayName.trim(),
      acpCommand: command.trim(),
      acpArgs: role && args === savedArgs ? role.acpArgs : argv(args),
      rolePrompt: prompt.trim() ? prompt : defaultRolePrompt,
      model: values.model?.trim() || undefined,
      effort: values.effort?.trim() || undefined,
      speedTier: values.speedTier,
    }, role?.id))}>
      <div className="harness-dialog-grid">
        <label className="harness-field">
          Agent 预设
          <select aria-label="Agent 预设" value={selectedId} data-dialog-focus onChange={(event) => selectPreset(event.currentTarget.value)}>
            {presets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            <option value="">自定义启动</option>
          </select>
        </label>
        <label className="harness-field">
          显示名称
          <input name="displayName" value={displayName} onChange={(event) => setName(event.currentTarget.value)} required />
        </label>
      </div>
      <p className="harness-dialog-hint harness-role-handle">聊天中输入 <code>@{handle}</code> 点名</p>
      <div className="harness-dialog-grid">
        {editingManually ? (
          <>
            <label className="harness-field">模型<input className="harness-mono" value={values.model ?? ""} placeholder="使用默认模型"
              onChange={(event) => { const model = event.currentTarget.value; setValues((current) => ({ ...current, model })); }} /></label>
            <label className="harness-field">思考深度（effort）<input className="harness-mono" value={values.effort ?? ""} placeholder="使用默认档位"
              onChange={(event) => { const effort = event.currentTarget.value; setValues((current) => ({ ...current, effort })); }} /></label>
          </>
        ) : (
          <>
            <RoleChoice label="模型" choices={models} value={values.model} onChange={requestModel}
              placeholder={models.length ? "使用默认模型" : loading ? "读取中…" : "使用适配器默认模型"}
              disabled={!models.length && (!probeError || !values.model)} />
            <RoleChoice label="思考深度（effort）" choices={efforts} value={values.effort}
              placeholder={efforts.length ? "使用默认档位" : loading ? "读取中…" : "使用适配器默认档位"}
              disabled={loading || !!probeError || !efforts.length}
              onChange={(effort) => setValues((current) => ({ ...current, effort: effort || undefined, resetNotice: "" }))} />
          </>
        )}
      </div>
      {loading && <p role="status" className="harness-dialog-hint">正在读取 Agent 选项…</p>}
      {probeError && <div className="harness-probe-error">
        <p role="alert" className="harness-dialog-error">无法读取 Agent 选项。{probeError}</p>
        <div className="harness-probe-actions">
          <button className="button secondary" type="button" onClick={() => requestModel(values.model?.trim() ?? "")}>重试</button>
          <button className="button secondary" type="button" aria-pressed={manual} onClick={() => setManual(!manual)}>手动输入</button>
        </div>
      </div>}
      {showFast && <label className="harness-fast-switch">
        <input type="checkbox" role="switch" checked={fast} onChange={(event) => {
          const speedTier = event.currentTarget.checked ? "fast" : "standard";
          setValues((current) => ({ ...current, speedTier, resetNotice: "" }));
        }} />
        Fast 模式
      </label>}
      {values.resetNotice && <p role="status" className="harness-dialog-hint">{values.resetNotice}</p>}
      <label className="harness-field">
        角色 Prompt
        <textarea name="rolePrompt" rows={4} value={prompt} onChange={(event) => setPrompt(event.currentTarget.value)} />
      </label>
      {!preset && <details className="harness-command-panel" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
        <summary>高级设置</summary>
        <div>
          <label className="harness-field">
            ACP 启动命令
            <input name="acpCommand" value={command} placeholder="可执行文件名或路径" className="harness-mono"
              onChange={(event) => setCommand(event.currentTarget.value)} />
          </label>
          <label className="harness-field">
            启动参数（每行一个）
            <textarea name="acpArgs" value={args} rows={2} wrap="off" placeholder="acp" className="harness-mono"
              onChange={(event) => setArgs(event.currentTarget.value)} />
          </label>
        </div>
      </details>}
      <Footer actions={actions} label={role ? "保存角色" : "添加角色"} disabled={!command.trim() || !displayName.trim() || loading} />
    </form>
  );
}

function RoleManager({ roles, presets, actions, onSave }: {
  roles: RoleProfile[]; presets: RolePreset[]; actions: FormActions; onSave: DialogsProps["onSaveRole"];
}) {
  const [selected, setSelected] = useState(roles[0]?.id ?? "");
  const role = roles.find(({ id }) => id === selected);

  function select(id: string) {
    actions.clearError();
    setSelected(id);
  }

  return (
    <div className={roles.length ? "harness-role-manager" : undefined}>
      {!!roles.length && <nav className="harness-role-list" aria-label="全局角色列表">
        <button className="button secondary" type="button" onClick={() => select("")} disabled={actions.pending}>
          <Plus size={15} aria-hidden="true" /> 新建角色
        </button>
        {roles.map((item) => (
          <button className="harness-role-item" key={item.id} type="button" aria-pressed={item.id === selected}
            onClick={() => select(item.id)} disabled={actions.pending}>
            <span>{item.displayName}</span>
            <small>@{item.handle}</small>
          </button>
        ))}
      </nav>}
      <RoleEditor key={role?.id ?? "new"} role={role} roles={roles} presets={presets} actions={actions} onSave={onSave} />
    </div>
  );
}

function PlanForm({ source, roles, room, actions, onSave }: {
  source: RoomEvent; roles: RoleProfile[]; room?: RoomDetail; actions: FormActions; onSave: DialogsProps["onAdoptPlan"];
}) {
  const test = room?.taskState.test;
  const [writer, setWriter] = useState(() => roles.find(({ id }) => id === room?.taskState.writerRoleId)?.handle ?? roles[0]?.handle ?? "");
  const [auditor, setAuditor] = useState(() => (
    roles.find(({ id, handle }) => id === room?.taskState.auditRoleId && handle !== writer) ?? roles.find(({ handle }) => handle !== writer)
  )?.handle ?? "");
  const ready = !!writer && !!auditor && writer !== auditor;
  return (
    <form className="harness-dialog-body" onSubmit={actions.submit((data) => {
      const command = field(data, "testCommand").trim();
      const timeoutMs = Number(field(data, "testTimeout"));
      return onSave({
        sourceEventId: source.id,
        constraints: field(data, "constraints").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean),
        roleHandle: writer,
        auditHandle: auditor,
        test: command ? { command, args: argv(field(data, "testArgs")), timeoutMs: timeoutMs || undefined } : undefined,
      });
    })}>
      {source.contentText && <blockquote className="harness-plan-source" aria-label="来源消息">{source.contentText}</blockquote>}
      <label className="harness-field">补充约束<textarea name="constraints" rows={3} placeholder="每行一条，可留空" data-dialog-focus /></label>
      <div className="harness-dialog-grid">
        {[{ label: "执行角色", value: writer, setValue: setWriter }, { label: "审计角色", value: auditor, setValue: setAuditor }].map(({ label, value, setValue }) => (
          <label className="harness-field" key={label}>
            {label}
            <select aria-label={label} value={value} onChange={(event) => setValue(event.currentTarget.value)} required>
              <option value="" disabled>选择角色</option>
              {roles.map(({ id, handle, displayName }) => <option key={id} value={handle}>{displayName}（@{handle}）</option>)}
            </select>
          </label>
        ))}
      </div>
      <details className="harness-command-panel" open={!!test}>
        <summary>测试命令（选填）</summary>
        <div>
          <label className="harness-field">命令<input name="testCommand" defaultValue={test?.command} placeholder="例如 node" className="harness-mono" /></label>
          <label className="harness-field">参数（每行一个）<textarea name="testArgs" rows={2} defaultValue={test?.args.join("\n")} placeholder={"--test\ntest.mjs"} className="harness-mono" /></label>
          <label className="harness-field">超时（毫秒）<input name="testTimeout" type="number" min="1" step="1" defaultValue={test?.timeoutMs} /></label>
        </div>
      </details>
      {roles.length < 2 ? <p className="harness-dialog-hint">先添加至少两个角色，以分别指派执行和审计。</p>
        : !ready && <p role="status" className="harness-dialog-hint">请选择不同的角色执行和审计。</p>}
      <Footer actions={actions} label="采纳并开工" disabled={!ready} />
    </form>
  );
}

function DialogView({ dialog, roles, presets, room, onClose, onRegisterWorkspace, onCreateRoom, onSaveRole, onOverrideRole, onAdoptPlan }: DialogsProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function execute(action: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await action();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  const actions: FormActions = {
    pending, error, close: onClose,
    clearError: () => setError(""),
    execute: (action) => { void execute(action); },
    submit: (action) => (event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void execute(() => action(data));
    },
  };

  if (dialog.kind === "workspace") {
    return (
      <Modal title="添加工作区" actions={actions} wide>
        <WorkspacePicker actions={actions} onSave={onRegisterWorkspace} />
      </Modal>
    );
  }

  if (dialog.kind === "room") {
    return (
      <Modal title="新建房间" actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit((data) => onCreateRoom(field(data, "title").trim()))}>
          <label className="harness-field">房间名称<input name="title" placeholder="例如 导出空表修复" required data-dialog-focus /></label>
          <Footer actions={actions} label="创建房间" />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "roles") {
    return (
      <Modal title="角色管理" context="角色配置在所有工作区共用。" actions={actions} wide={!!roles.length}>
        <RoleManager roles={roles} presets={presets} actions={actions} onSave={onSaveRole} />
      </Modal>
    );
  }

  if (dialog.kind === "override") {
    const role = roles.find(({ id }) => id === dialog.roleId);
    const override = room?.sessions.find(({ roleId }) => roleId === dialog.roleId)?.override;
    return (
      <Modal title={role ? `切换 @${role.handle} 的模型` : "切换模型"} context={room ? `仅应用于当前房间 · ${room.title}` : "仅应用于当前房间"}
        actions={actions}>
        {role && room ? (
          <form className="harness-dialog-body" onSubmit={actions.submit((data) => onOverrideRole(role.id, settings(data)))}>
            <SettingFields values={override} options={roleOptions(room, role.id)} inherit={role} />
            <Footer actions={actions} label="保存覆盖" reset={override ? () => onOverrideRole(role.id, {}) : undefined} />
          </form>
        ) : <p className="harness-dialog-body harness-dialog-hint">当前房间或角色不可用。</p>}
      </Modal>
    );
  }

  if (dialog.kind === "plan") {
    return (
      <Modal title="采纳为当前方案" actions={actions}>
        <PlanForm source={dialog.event} roles={roles} room={room} actions={actions} onSave={onAdoptPlan} />
      </Modal>
    );
  }
}

export function Dialogs(props: DialogsProps) {
  const { dialog } = props;
  const key = dialog.kind === "override" ? dialog.roleId : dialog.kind === "plan" ? dialog.event.id : dialog.kind;
  return <DialogView key={`${dialog.kind}:${key}`} {...props} />;
}
