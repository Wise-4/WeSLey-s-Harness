import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUp, ChevronRight, Folder, FolderGit2, Plus, Type, X } from "lucide-react";
import type { DeliveryPreview, ManagedWorktree, PendingPlan, RoleProfile, SpeedTier, ToolPolicy,
  WorkspaceSettingsUpdate, WorkspaceToolGrant, WorktreePruneResult } from "@myharness/shared";
import { api, errorText, roomPath, workspacePath, workspaceToolGrants } from "./api.js";
import { avatarGlyph, avatarPresets, RoleAvatar } from "./Avatar.js";
import { currentPendingPlan, roleOptions, statusLabels, type ConfigOption, type DirectoryListing, type OverrideInput, type PlanInput,
  type RoleInput, type RolePreset, type RoomDetail, type RoomEvent, type RoomSummary, type Workspace } from "./types.js";
import "./navigation.css";
import "./delivery.css";

export type DialogRequest =
  | { kind: "workspace" | "room" }
  | { kind: "workspaceSettings" | "worktrees"; workspace: Workspace }
  | { kind: "delivery"; room: RoomSummary }
  | { kind: "roles"; roleId?: string }
  | { kind: "renameRoom" | "deleteRoom"; room: RoomSummary }
  | { kind: "toolSettings"; room: RoomSummary }
  | { kind: "override" | "deleteRole"; roleId: string }
  | { kind: "plan"; event: RoomEvent }
  | { kind: "pendingPlan"; draft: PendingPlan };

interface DialogsProps {
  dialog: DialogRequest;
  roles: RoleProfile[];
  presets: RolePreset[];
  workspaces: Workspace[];
  room?: RoomDetail;
  onClose(): void;
  onRegisterWorkspace(input: { name: string; repoRoot: string }): Promise<"created" | "existing">;
  onCreateRoom(title: string): Promise<void>;
  onRenameRoom(roomId: string, title: string): Promise<void>;
  onDeleteRoom(roomId: string): Promise<void>;
  onSaveToolPolicy(roomId: string, toolPolicy: ToolPolicy): Promise<void>;
  onSaveWorkspace(workspaceId: string, input: WorkspaceSettingsUpdate): Promise<void>;
  onOpenDirectory(workspaceId: string, worktreeId?: string): Promise<void>;
  onWorktreeRemoved(): void;
  onManageWorktrees(workspace: Workspace): void;
  onConfirmDelivery(roomId: string, preview: DeliveryPreview): Promise<void>;
  onSaveRole(input: RoleInput, id?: string): Promise<void>;
  onDeleteRole(roleId: string): Promise<void>;
  onRequestDeleteRole(roleId: string): void;
  onOverrideRole(roleId: string, input: OverrideInput): Promise<void>;
  onAdoptPlan(input: PlanInput): Promise<void>;
}

interface FormActions {
  pending: boolean;
  error: string;
  close(): void;
  clearError(): void;
  execute(action: () => Promise<void>, keepOpen?: boolean): void;
  submit(action: (data: FormData) => Promise<void>): (event: FormEvent<HTMLFormElement>) => void;
}

const speedLabel: Record<SpeedTier, string> = { standard: "标准", fast: "快速" };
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

function Footer({ actions, label, disabled, reset, destructive, onDelete }: {
  actions: FormActions; label: string; disabled?: boolean; reset?: () => Promise<void>; destructive?: boolean; onDelete?: () => void;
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
        {onDelete && <button className="button danger harness-reset" type="button" disabled={actions.pending} onClick={onDelete}>删除角色</button>}
        <button className="button secondary" type="button" disabled={actions.pending} onClick={actions.close}>取消</button>
        <button className={`button ${destructive ? "danger" : "primary"}`} type="submit" disabled={actions.pending || disabled}>
          {actions.pending ? "提交中…" : label}
        </button>
      </div>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="harness-form-section"><h3>{title}</h3>{children}</section>;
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

function WorkspacePicker({ actions, onSave, workspaces }: {
  actions: FormActions; onSave: DialogsProps["onRegisterWorkspace"]; workspaces: Workspace[];
}) {
  const [request, setRequest] = useState<{ path?: string }>({});
  const [directory, setDirectory] = useState<DirectoryListing>();
  const [loading, setLoading] = useState(true);
  const [browseError, setBrowseError] = useState("");
  const [name, setName] = useState("");
  const [batch, setBatch] = useState(false);
  const [selected, setSelected] = useState<Array<{ name: string; repoRoot: string }>>([]);
  const registered = new Set(workspaces.map(({ repoRoot }) => repoRoot));
  const selectedPaths = new Set(selected.map(({ repoRoot }) => repoRoot));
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
  const currentRegistered = !!directory && registered.has(directory.path);
  function choose(repoRoot: string, folder: string, checked: boolean) {
    actions.clearError();
    setSelected((previous) => checked
      ? previous.some((item) => item.repoRoot === repoRoot) ? previous : [...previous, { name: folder, repoRoot }]
      : previous.filter((item) => item.repoRoot !== repoRoot));
  }

  async function saveSelected() {
    let added = 0;
    let existing = 0;
    const failures: string[] = [];
    for (const item of selected) {
      try {
        if (await onSave(item) === "created") added++;
        else existing++;
        setSelected((previous) => previous.filter(({ repoRoot }) => repoRoot !== item.repoRoot));
      } catch (cause) {
        failures.push(item.name + "：" + errorText(cause));
      }
    }
    if (failures.length) {
      const already = existing ? `，${existing} 个已注册` : "";
      throw new Error(`本次添加 ${added} 个工作区${already}。失败项已保留，可重试。\n` + failures.join("\n"));
    }
  }

  return (
    <div className="harness-dialog-body harness-directory-picker">
      <label className="harness-folder-multiselect">
        <input type="checkbox" checked={batch} disabled={actions.pending} onChange={(event) => {
          setBatch(event.currentTarget.checked);
          actions.clearError();
        }} />
        多选仓库（可跨目录）
      </label>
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
                  {batch && isRepository && <input type="checkbox" aria-label={`选择仓库 ${folder}`} disabled={actions.pending || registered.has(path)}
                    checked={registered.has(path) || selectedPaths.has(path)}
                    onChange={(event) => choose(path, folder, event.currentTarget.checked)} />}
                  <button type="button" aria-label={folder} onClick={() => browse(path)} disabled={actions.pending}>
                    {isRepository ? <FolderGit2 size={17} aria-hidden="true" /> : <Folder size={17} aria-hidden="true" />}
                    <span>{folder}</span>
                    {isRepository && <small data-registered={registered.has(path) || undefined}>{registered.has(path) ? "已注册" : "Git 仓库"}</small>}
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
        if (batch && selected.length) actions.execute(saveSelected);
        else if (!batch && ready && directory) actions.execute(async () => {
          await onSave({ name: name.trim() || directory.name, repoRoot: directory.path });
        });
      }}>
        {batch && ready && directory && <label className="harness-folder-multiselect">
          <input type="checkbox" aria-label="选择当前仓库" disabled={actions.pending || currentRegistered}
            checked={currentRegistered || selectedPaths.has(directory.path)}
            onChange={(event) => choose(directory.path, name.trim() || directory.name, event.currentTarget.checked)} />
          {currentRegistered ? "当前仓库已注册" : `选择当前仓库 ${directory.name}`}
        </label>}
        {batch ? <ul className="harness-folder-selected" aria-label="已选择仓库">
          {selected.map((item) => <li key={item.repoRoot}>
            <span title={item.repoRoot}><strong>{item.name}</strong><small>{item.repoRoot}</small></span>
            <button type="button" className="icon-button" aria-label={`移除选择 ${item.name}`} disabled={actions.pending}
              onClick={() => choose(item.repoRoot, item.name, false)}><X size={14} aria-hidden="true" /></button>
          </li>)}
          {!selected.length && <li className="harness-dialog-hint">勾选 Git 仓库后批量添加；每个房间仍属于一个仓库。</li>}
        </ul> : <>
          {ready && directory ? (
            <div className="harness-folder-selection">
              <p title={directory.path}><FolderGit2 size={15} aria-hidden="true" /> <span>{name.trim() || directory.name}</span>
                {currentRegistered && <small data-registered>已注册</small>}
              </p>
              {!currentRegistered && <details className="harness-folder-details">
                <summary>更改名称</summary>
                <label className="harness-field">工作区名称<input value={name} disabled={actions.pending} onChange={(event) => setName(event.currentTarget.value)} /></label>
              </details>}
            </div>
          ) : <p className="harness-dialog-hint">请选择包含 Git 仓库的目录。</p>}
        </>}
        <Footer actions={actions} label={batch ? `添加 ${selected.length} 个工作区` : currentRegistered ? "打开已注册工作区" : "添加工作区"}
          disabled={batch ? !selected.length : !ready} />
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

function AvatarSelector({ value, displayName, handle, onChange }: {
  value?: string; displayName: string; handle: string; onChange(value?: string): void;
}) {
  const isPreset = avatarPresets.some(({ id }) => id === value);
  const [custom, setCustom] = useState(!!value && !isPreset);
  return <fieldset className="harness-avatar-selector">
    <legend>头像</legend>
    <RoleAvatar role={{ avatar: value, displayName, handle }} size="lg" />
    <div className="harness-avatar-controls">
      <div className="harness-avatar-options">
        <button type="button" className="harness-avatar-option harness-avatar-auto" aria-label="自动头像" aria-pressed={!value && !custom}
          title="自动头像" onClick={() => { setCustom(false); onChange(); }}>Aa</button>
        {avatarPresets.map(({ id, label, Icon, tone }) => <button key={id} type="button" className="harness-avatar-option" data-role-tone={tone}
          aria-label={label} aria-pressed={value === id && !custom} title={label}
          onClick={() => { setCustom(false); onChange(id); }}><Icon size={16} aria-hidden="true" /></button>)}
        <button type="button" className="harness-avatar-option" aria-label="输入自定义头像" aria-pressed={custom}
          title="输入自定义头像" onClick={() => { setCustom(true); if (isPreset) onChange(); }}><Type size={16} aria-hidden="true" /></button>
      </div>
      {custom && <label className="harness-field">自定义头像
        <input name="avatar" maxLength={24} value={isPreset ? "" : value ?? ""} placeholder="例如 审 或 ✨"
          onChange={(event) => onChange(avatarGlyph(event.currentTarget.value) || undefined)} />
      </label>}
    </div>
  </fieldset>;
}

function RoleEditor({ role, roles, presets, actions, onSave, onRequestDelete }: {
  role?: RoleProfile; roles: RoleProfile[]; presets: RolePreset[]; actions: FormActions; onSave: DialogsProps["onSaveRole"];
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
  const [isolateHostPlugins, setIsolateHostPlugins] = useState(!!role?.isolateHostPlugins);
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
  const isAgy = preset?.id === "agy" || /(?:^|[/\\])agy(?:\.exe)?$/iu.test(command.trim());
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
      ...(avatar !== role?.avatar && { avatar: avatar ?? null }),
      acpCommand: command.trim(),
      acpArgs: role && args === savedArgs ? role.acpArgs : argv(args),
      rolePrompt: prompt,
      ...(isAgy || role?.isolateHostPlugins ? { isolateHostPlugins: isAgy && isolateHostPlugins } : {}),
      model: values.model?.trim() || undefined,
      effort: values.effort?.trim() || undefined,
      speedTier: values.speedTier,
    }, role?.id))}>
      <Section title="角色身份">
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
        <AvatarSelector value={avatar} displayName={displayName} handle={handle} onChange={setAvatar} />
      </Section>
      <Section title="模型与行为">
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
        {isAgy && <label className="harness-fast-switch" title="AGY 启动时不加载宿主的默认插件和自定义项">
          <input type="checkbox" checked={isolateHostPlugins} onChange={(event) => setIsolateHostPlugins(event.currentTarget.checked)} />
          隔离 AGY 宿主插件
        </label>}
        {values.resetNotice && <p role="status" className="harness-dialog-hint">{values.resetNotice}</p>}
        <label className="harness-field">
          角色 Prompt
          <textarea name="rolePrompt" rows={4} value={prompt} onChange={(event) => setPrompt(event.currentTarget.value)}
            placeholder="可选。讨论/审计类角色建议留空或仅写 1-2 句风格偏好；编码角色可写执行红线" />
        </label>
      </Section>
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
      <Footer actions={actions} label={role ? "保存角色" : "添加角色"} disabled={!command.trim() || !displayName.trim() || loading}
        onDelete={role ? () => onRequestDelete(role.id) : undefined} />
    </form>
  );
}

function RoleManager({ roles, presets, roleId, actions, onSave, onRequestDelete }: {
  roles: RoleProfile[]; presets: RolePreset[]; roleId?: string; actions: FormActions; onSave: DialogsProps["onSaveRole"];
  onRequestDelete(roleId: string): void;
}) {
  const [selected, setSelected] = useState(roleId ?? roles[0]?.id ?? "");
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
            <RoleAvatar role={item} size="sm" />
            <span className="harness-role-item-name"><strong>{item.displayName}</strong><small>@{item.handle}</small></span>
          </button>
        ))}
      </nav>}
      <RoleEditor key={role?.id ?? "new"} role={role} roles={roles} presets={presets} actions={actions} onSave={onSave} onRequestDelete={onRequestDelete} />
    </div>
  );
}

function PlanForm({ sourceEventId, sourceText, draft, roles, room, actions, onSave }: {
  sourceEventId: number; sourceText?: string; draft?: PendingPlan; roles: RoleProfile[]; room?: RoomDetail;
  actions: FormActions; onSave: DialogsProps["onAdoptPlan"];
}) {
  const test = draft ? draft.test : room?.taskState.test;
  const [selectedWriter, setWriter] = useState(() => roles.find(({ id }) => id === room?.taskState.writerRoleId)?.handle ?? roles[0]?.handle ?? "");
  const [selectedAuditor, setAuditor] = useState(() => (
    roles.find(({ id, handle }) => id === room?.taskState.auditRoleId && handle !== selectedWriter) ?? roles.find(({ handle }) => handle !== selectedWriter)
  )?.handle ?? "");
  const writer = draft ? roles.find(({ id }) => id === draft.writerRoleId)?.handle ?? "" : selectedWriter;
  const auditor = draft ? roles.find(({ id }) => id === draft.auditRoleId)?.handle ?? "" : selectedAuditor;
  const ready = !!writer && !!auditor && writer !== auditor;
  return (
    <form className="harness-dialog-body" onSubmit={actions.submit((data) => {
      const command = field(data, "testCommand").trim();
      const timeoutMs = Number(field(data, "testTimeout"));
      const summary = field(data, "summary").trim();
      if (!summary) throw new Error("请输入方案内容。");
      return onSave({
        sourceEventId,
        summary,
        constraints: field(data, "constraints").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean),
        roleHandle: writer,
        auditHandle: auditor,
        test: command ? { command, args: argv(field(data, "testArgs")), timeoutMs: timeoutMs || undefined } : undefined,
        ...(draft?.experiment && { experiment: draft.experiment }),
      });
    })}>
      <label className="harness-field">方案内容<textarea name="summary" rows={5} defaultValue={draft?.summary ?? sourceText} required data-dialog-focus /></label>
      {sourceText && <details className="harness-command-panel harness-plan-origin">
        <summary>{draft ? "查看原始要求" : "查看来源消息"}</summary>
        <blockquote className="harness-plan-source" aria-label={draft ? "原始要求" : "来源消息"}>{sourceText}</blockquote>
      </details>}
      <label className="harness-field">补充约束<textarea name="constraints" rows={3} placeholder="每行一条，可留空" /></label>
      <div className="harness-dialog-grid">
        {[{ label: "执行角色", value: writer, setValue: setWriter }, { label: "审计角色", value: auditor, setValue: setAuditor }].map(({ label, value, setValue }) => (
          <label className="harness-field" key={label}>
            {label}
            <select aria-label={label} value={value} onChange={(event) => setValue(event.currentTarget.value)} disabled={!!draft} required>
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
      {!ready && <p role="status" className="harness-dialog-hint">{draft ? "草稿中的执行角色或审计角色已不可用。"
        : roles.length < 2 ? "先添加至少两个角色，以分别指派执行和审计。" : "请选择不同的角色执行和审计。"}</p>}
      <Footer actions={actions} label="采纳并开工" disabled={!ready} />
    </form>
  );
}

function ToolSettings({ room, actions, onSave }: { room: RoomSummary; actions: FormActions; onSave: DialogsProps["onSaveToolPolicy"] }) {
  const [policy, setPolicy] = useState<ToolPolicy>(room.taskState.toolPolicy ?? "full_auto");
  const [grants, setGrants] = useState<WorkspaceToolGrant[]>();
  const [grantError, setGrantError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [revoking, setRevoking] = useState<string>();
  const grantsPath = workspaceToolGrants(room.workspaceId);

  useEffect(() => {
    const controller = new AbortController();
    void api<WorkspaceToolGrant[]>(grantsPath, { signal: controller.signal }).then(setGrants).catch((cause: unknown) => {
      if (!controller.signal.aborted) setGrantError(errorText(cause));
    });
    return () => controller.abort();
  }, [grantsPath, attempt]);

  async function revoke(grantKey: string) {
    setRevoking(grantKey);
    setGrantError("");
    try {
      await api(`${grantsPath}?${new URLSearchParams({ grantKey })}`, { method: "DELETE" });
      setGrants((current) => current?.filter((item) => item.grantKey !== grantKey));
    } catch (cause) {
      setGrantError(errorText(cause));
    } finally {
      setRevoking(undefined);
    }
  }

  return <form className="harness-dialog-body" onSubmit={actions.submit(() => onSave(room.id, policy))}>
    <Section title="审批策略">
      <label className="harness-field">工具权限策略
        <select value={policy} onChange={(event) => {
          const value = event.currentTarget.value;
          setPolicy(value === "auto_deny" || value === "ask_unknown" ? value : "full_auto");
        }}>
          <option value="full_auto">个人全自主（拦截远端发布和 Git 元数据覆盖）</option>
          <option value="ask_unknown">未知工具询问我</option>
          <option value="auto_deny">未知工具自动拒绝</option>
        </select>
      </label>
      <section className="harness-tool-grants" aria-label="工作区工具信任">
        <strong>工作区工具信任</strong>
        {grantError && <p className="harness-dialog-error" role="alert">{grantError} <button className="button secondary" type="button"
          onClick={() => { setGrantError(""); setAttempt((current) => current + 1); }}>重新读取</button></p>}
        {!grants && !grantError && <p className="harness-dialog-hint" role="status">正在读取工具信任…</p>}
        {grants?.length === 0 && <p className="harness-dialog-hint">当前工作区没有持久信任的工具。</p>}
        {grants && grants.length > 0 && <ul>
          {grants.map(({ grantKey, label }) => <li key={grantKey}>
            <span>{label}</span>
            <button className="button secondary" type="button" disabled={!!revoking || actions.pending} onClick={() => { void revoke(grantKey); }}>
              {revoking === grantKey ? "撤销中" : "撤销"}
            </button>
          </li>)}
        </ul>}
      </section>
    </Section>
    <Footer actions={actions} label="保存房间策略" disabled={!!revoking} />
  </form>;
}

function WorkspaceSettingsForm({ workspace, actions, onSave, onOpen, onManage }: {
  workspace: Workspace; actions: FormActions; onSave: DialogsProps["onSaveWorkspace"];
  onOpen: DialogsProps["onOpenDirectory"]; onManage: DialogsProps["onManageWorktrees"];
}) {
  const settings = workspace.settings;
  const commonFiles = [".env", ".env.local"];
  const [command, setCommand] = useState(settings?.setupCommand?.command ?? "");
  const [args, setArgs] = useState(settings?.setupCommand?.args.join("\n") ?? "");
  return <form className="harness-dialog-body" onSubmit={actions.submit((data) => onSave(workspace.id, {
    symlinkFiles: [...new Set([...data.getAll("commonFiles"), ...field(data, "extraFiles").split(/\r?\n/u).map((path) => path.trim())]
      .filter((path): path is string => typeof path === "string" && !!path))],
    setupCommand: command.trim() ? { command: command.trim(), args: argv(args), timeoutMs: settings?.setupCommand?.timeoutMs } : null,
    opener: field(data, "opener") as WorkspaceSettingsUpdate["opener"],
  }))}>
    <fieldset className="p2-settings-group">
      <legend>复制到新 Worktree 的环境文件</legend>
      <div className="p2-inline-actions">{commonFiles.map((path) => <label key={path}>
        <input type="checkbox" name="commonFiles" value={path} defaultChecked={settings?.symlinkFiles?.includes(path)} /> <code>{path}</code>
      </label>)}</div>
      <label className="harness-field">其他仓库相对路径<textarea name="extraFiles" rows={2} placeholder="每行一个文件"
        defaultValue={settings?.symlinkFiles?.filter((path) => !commonFiles.includes(path)).join("\n")} /></label>
    </fieldset>
    <fieldset className="p2-settings-group">
      <legend>新任务初始化命令</legend>
      <div className="p2-inline-actions">
        <button type="button" className="button secondary" onClick={() => { setCommand("pnpm"); setArgs("install\n--offline"); }}>
          选用 pnpm 离线安装
        </button>
      </div>
      <label className="harness-field">可执行命令<input value={command} onChange={({ target }) => setCommand(target.value)} placeholder="留空则跳过" /></label>
      {command.trim() && <label className="harness-field">命令参数<textarea value={args} rows={2} onChange={({ target }) => setArgs(target.value)} placeholder="每行一个参数" /></label>}
    </fieldset>
    <label className="harness-field">目录打开方式<select className="field" name="opener" defaultValue={settings?.opener ?? "system"}>
      <option value="system">系统文件管理器</option><option value="code">VS Code</option><option value="agy">Antigravity</option>
    </select></label>
    <div className="p2-inline-actions">
      <button type="button" className="button secondary" disabled={actions.pending} onClick={() => actions.execute(() => onOpen(workspace.id), true)}>
        在本地打开目录
      </button>
      <button type="button" className="button secondary" disabled={actions.pending} onClick={() => onManage(workspace)}>Worktree 管理</button>
    </div>
    <Footer actions={actions} label="保存设置" />
  </form>;
}

const worktreeGroups = [
  { id: "active", title: "活跃" },
  { id: "merged", title: "已合入" },
  { id: "idle", title: "可回收" },
  { id: "undelivered", title: "未交付" },
] as const;

function worktreeGroup(tree: ManagedWorktree) {
  switch (tree.category) {
    case "active": case "merged": case "idle": return tree.category;
    default: return "undelivered";
  }
}

function WorktreeManager({ workspace, actions, onOpen, onRemoved }: {
  workspace: Workspace; actions: FormActions; onOpen: DialogsProps["onOpenDirectory"]; onRemoved: DialogsProps["onWorktreeRemoved"];
}) {
  const path = workspacePath(workspace.id) + "/worktrees";
  const [trees, setTrees] = useState<ManagedWorktree[]>();
  const [confirmation, setConfirmation] = useState<string>();
  const [archive, setArchive] = useState<string>();
  const [confirmPrune, setConfirmPrune] = useState(false);
  const [pruned, setPruned] = useState<WorktreePruneResult>();
  const eligible = trees?.filter(({ canPrune }) => canPrune).length ?? 0;
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api<ManagedWorktree[]>(path, { signal: controller.signal }).then(setTrees).catch((error: unknown) => {
      if (!controller.signal.aborted) setError(errorText(error));
    });
    return () => controller.abort();
  }, [path, revision]);

  function clean(tree: ManagedWorktree) {
    actions.execute(async () => {
      setConfirmation(undefined);
      try {
        const result = await api<{ archivePath?: string }>(path + "/" + encodeURIComponent(tree.id), {
          method: "DELETE", body: { expectedHead: tree.head, confirmDirty: tree.dirty },
        });
        setArchive(result.archivePath);
        setTrees((current) => current?.filter(({ id }) => id !== tree.id));
        onRemoved();
      } finally {
        setRevision((value) => value + 1);
      }
    }, true);
  }

  function prune() {
    actions.execute(async () => {
      setConfirmPrune(false);
      setPruned(undefined);
      try {
        const result = await api<WorktreePruneResult>(path + "/prune", { body: {} });
        setPruned(result);
        setTrees((current) => current?.filter(({ id }) => !result.removed.includes(id)));
        if (result.removed.length) onRemoved();
      } finally {
        setRevision((value) => value + 1);
      }
    }, true);
  }

  return <div className="harness-dialog-body">
    {error && <p className="harness-dialog-error" role="alert">{error}</p>}
    {actions.error && <p className="harness-dialog-error" role="alert">{actions.error}</p>}
    {archive && <p className="harness-dialog-hint" role="status">未提交改动已归档至 <code>{archive}</code></p>}
    {!trees ? !error && <p role="status">正在读取 Worktree…</p> : !trees.length && <p>当前工作区没有受管 Worktree。</p>}
    {pruned && <div role="status" className="harness-dialog-hint">
      已清理 {pruned.removed.length} 项{pruned.skipped.length > 0 ? `，跳过 ${pruned.skipped.length} 项。` : "。"}
      {pruned.skipped.map(({ id, reason }) => <p key={id}>{reason}</p>)}
    </div>}
    {worktreeGroups.map(({ id, title }) => {
      const group = trees?.filter((tree) => worktreeGroup(tree) === id);
      if (!group?.length) return null;
      return <section className="p2-worktree-group" key={id} aria-label={title}>
        <h3>{title} <span>{group.length}</span></h3>
        <ul className="p2-worktree-list">
          {group.map((tree) => <li key={tree.id}>
            <div className="p2-worktree-meta">
              <strong>{tree.branch}</strong>
              <span>{tree.roomTitle ?? "未关联当前任务"} · {tree.roomStatus ? statusLabels[tree.roomStatus] : "废弃"} · {tree.dirty ? "有未提交改动" : "干净"}</span>
              <code title={tree.path}>{tree.path}</code>
            </div>
            <div className="p2-inline-actions">
              <button type="button" className="button secondary" disabled={actions.pending}
                onClick={() => actions.execute(() => onOpen(workspace.id, tree.id), true)}>打开</button>
              <button type="button" className="button secondary" disabled={actions.pending || !tree.canClean}
                title={tree.canClean ? undefined : "任务尚未完成或工作树正在使用"}
                onClick={() => tree.dirty ? setConfirmation(tree.id) : clean(tree)}>清理</button>
            </div>
            {confirmation === tree.id && <div className="p2-worktree-confirm">
              <p>该 Worktree 含未提交改动。确认后会把完整现场移到本地归档。</p>
              <button type="button" className="button secondary" onClick={() => setConfirmation(undefined)}>取消</button>
              <button type="button" className="button danger" disabled={actions.pending} onClick={() => clean(tree)}>确认归档并清理</button>
            </div>}
          </li>)}
        </ul>
      </section>;
    })}
    {confirmPrune && <div className="p2-worktree-confirm">
      <p>清理已合入或闲置的干净工作树。保留本地分支与未交付改动。</p>
      <button type="button" className="button secondary" disabled={actions.pending} onClick={() => setConfirmPrune(false)}>取消</button>
      <button type="button" className="button danger" disabled={actions.pending} onClick={prune}>确认清理</button>
    </div>}
    <div className="harness-dialog-actions">
      <button type="button" className="button secondary" disabled={actions.pending || !eligible}
        onClick={() => { actions.clearError(); setConfirmPrune(true); }}>清理闲置工作树</button>
      <button type="button" className="button secondary" disabled={actions.pending} onClick={() => { setError(""); setRevision((value) => value + 1); }}>刷新列表</button>
      <button type="button" className="button secondary" disabled={actions.pending} onClick={actions.close}>关闭</button>
    </div>
  </div>;
}

const mergeLabels: Record<DeliveryPreview["mode"], string> = {
  fast_forward: "快进合并", merge_commit: "创建合并提交", already_merged: "已包含该提交", conflict: "有合并冲突",
};

function DeliveryForm({ roomId, actions, onConfirm }: {
  roomId: string; actions: FormActions; onConfirm: DialogsProps["onConfirmDelivery"];
}) {
  const [preview, setPreview] = useState<DeliveryPreview>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api<DeliveryPreview>(roomPath(roomId) + "/delivery/preflight", { signal: controller.signal }).then(setPreview)
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)); });
    return () => controller.abort();
  }, [roomId, revision]);
  return <form className="harness-dialog-body" onSubmit={(event) => {
    event.preventDefault();
    if (preview && preview.mode !== "conflict" && preview.mode !== "already_merged") actions.execute(() => onConfirm(roomId, preview));
  }}>
    {preview ? <>
      <dl className="p2-merge-summary">
        <div><dt>默认分支</dt><dd><code>{preview.defaultBranch} · {preview.defaultHead.slice(0, 12)}</code></dd></div>
        <div><dt>审计提交</dt><dd><code>{preview.taskBranch} · {preview.taskHead.slice(0, 12)}</code></dd></div>
        <div><dt>预检结果</dt><dd>{mergeLabels[preview.mode]}</dd></div>
      </dl>
      {preview.conflicts.length > 0 && <ul className="p2-conflict-list" aria-label="冲突文件">
        {preview.conflicts.map((path) => <li key={path}><code>{path}</code></li>)}
      </ul>}
      <p className="harness-dialog-hint">确认时会重新检查提交和默认分支工作区，只执行本地合并。</p>
    </> : error ? <p className="harness-dialog-error" role="alert">{error}</p> : <p role="status">正在预检合并…</p>}
    {(actions.error || error || preview?.mode === "conflict") && <button type="button" className="button secondary" disabled={actions.pending} onClick={() => {
      setPreview(undefined); setError(""); actions.clearError(); setRevision((value) => value + 1);
    }}>重新预检</button>}
    <Footer actions={actions} disabled={!preview || preview.mode === "conflict" || preview.mode === "already_merged"} label="确认合并" />
  </form>;
}

function DialogView({ dialog, roles, presets, workspaces, room, onClose, onRegisterWorkspace, onCreateRoom, onRenameRoom, onDeleteRoom, onSaveToolPolicy,
  onSaveWorkspace, onOpenDirectory, onWorktreeRemoved, onManageWorktrees, onConfirmDelivery,
  onSaveRole, onDeleteRole, onRequestDeleteRole, onOverrideRole, onAdoptPlan }: DialogsProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function execute(action: () => Promise<void>, keepOpen = false) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await action();
      if (!keepOpen) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  const actions: FormActions = {
    pending, error, close: onClose,
    clearError: () => setError(""),
    execute: (action, keepOpen) => { void execute(action, keepOpen); },
    submit: (action) => (event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void execute(() => action(data));
    },
  };

  if (dialog.kind === "workspace") {
    return (
      <Modal title="添加工作区" actions={actions} wide>
        <WorkspacePicker actions={actions} onSave={onRegisterWorkspace} workspaces={workspaces} />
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

  if (dialog.kind === "workspaceSettings") return <Modal title="工作区设置" context={dialog.workspace.name} actions={actions}>
    <WorkspaceSettingsForm workspace={dialog.workspace} actions={actions} onSave={onSaveWorkspace}
      onOpen={onOpenDirectory} onManage={onManageWorktrees} />
  </Modal>;

  if (dialog.kind === "worktrees") return <Modal title="Worktree 管理" context={dialog.workspace.name} actions={actions} wide>
    <WorktreeManager workspace={dialog.workspace} actions={actions} onOpen={onOpenDirectory} onRemoved={onWorktreeRemoved} />
  </Modal>;

  if (dialog.kind === "delivery") return <Modal title="合入默认分支" context={dialog.room.title} actions={actions}>
    <DeliveryForm roomId={dialog.room.id} actions={actions} onConfirm={onConfirmDelivery} />
  </Modal>;

  if (dialog.kind === "renameRoom") {
    return (
      <Modal title="重命名房间" actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit((data) => onRenameRoom(dialog.room.id, field(data, "title").trim()))}>
          <label className="harness-field">房间名称<input name="title" defaultValue={dialog.room.title} required data-dialog-focus /></label>
          <Footer actions={actions} label="保存名称" />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "deleteRoom") {
    return (
      <Modal title="删除房间" context={dialog.room.title} actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit(() => onDeleteRoom(dialog.room.id))}>
          <p className="harness-dialog-hint">此房间的消息、方案和记忆将永久删除。</p>
          <Footer actions={actions} label="删除房间" destructive />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "toolSettings") return <Modal title="工具权限设置" context={dialog.room.title} actions={actions}>
    <ToolSettings room={dialog.room} actions={actions} onSave={onSaveToolPolicy} />
  </Modal>;

  if (dialog.kind === "roles") {
    return (
      <Modal title="角色管理" context="角色配置在所有工作区共用。" actions={actions} wide={!!roles.length}>
        <RoleManager roles={roles} presets={presets} roleId={dialog.roleId} actions={actions} onSave={onSaveRole} onRequestDelete={onRequestDeleteRole} />
      </Modal>
    );
  }

  if (dialog.kind === "deleteRole") {
    const role = roles.find(({ id }) => id === dialog.roleId);
    return (
      <Modal title="删除角色" context={role && `${role.displayName} · @${role.handle}`} actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit(() => onDeleteRole(dialog.roleId))}>
          <p className="harness-dialog-hint">将移除角色配置及关联会话。</p>
          <Footer actions={actions} label="删除角色" destructive />
        </form>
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
        <PlanForm sourceEventId={dialog.event.id} sourceText={dialog.event.contentText} roles={roles} room={room} actions={actions} onSave={onAdoptPlan} />
      </Modal>
    );
  }

  if (dialog.kind === "pendingPlan") {
    const draft = currentPendingPlan(room);
    const current = draft?.epoch === dialog.draft.epoch && draft.sourceEventId === dialog.draft.sourceEventId;
    return <Modal title="审阅方案" actions={actions}>
      {current ? <PlanForm sourceEventId={draft.sourceEventId} sourceText={draft.request} draft={draft} roles={roles} room={room}
        actions={actions} onSave={onAdoptPlan} /> : <p className="harness-dialog-body harness-dialog-hint">该草稿已处理，请查看房间状态。</p>}
    </Modal>;
  }
}

export function Dialogs(props: DialogsProps) {
  const { dialog } = props;
  const key = "roleId" in dialog ? dialog.roleId : "room" in dialog ? dialog.room.id : "workspace" in dialog ? dialog.workspace.id : dialog.kind === "plan" ? dialog.event.id
    : dialog.kind === "pendingPlan" ? `${dialog.draft.sourceEventId}:${dialog.draft.epoch}` : undefined;
  return <DialogView key={`${dialog.kind}:${key ?? ""}`} {...props} />;
}
