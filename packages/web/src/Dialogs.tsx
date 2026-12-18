import { memo, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUp, ChevronRight, Folder, FolderGit2, Plus, RotateCcw, Type, X } from "lucide-react";
import { implementationAdvice, routingCapabilityLimit, speedTierValues, suggestedTeam, summarizeWorkerAttempts, workerExperienceLimit, workerFeedbackSampleSize,
  type DeliveryPreview, type ManagedWorktree, type PreviousProcessAcknowledgement, type RoleProfile, type RoleRouting, type SpeedTier, type TeamConfig,
  type WorkerCombinationSummary, type WorkerExperience, type WorkerFailure, type WorkerFeedback, type WorkerOutcome, type WorkspaceSettingsUpdate, type WorktreePruneResult } from "@myharness/shared";
import { api, ApiError, errorText, roomPath, workspacePath } from "./api.js";
import { avatarGlyph, avatarPresets, RoleAvatar } from "./Avatar.js";
import { readDefaultTeam, saveDefaultTeam } from "./preferences.js";
import { applyReading, readingKeys, readingOptions, readingPreferences, type Reading } from "./themes.js";
import { roleOptions, statusLabels, type ConfigOption, type DirectoryListing, type OverrideInput,
  type RoleInput, type RolePreset, type RoomDetail, type RoomSummary, type Workspace } from "./types.js";
import "./navigation.css";
import "./delivery.css";

export type DialogRequest =
  | { kind: "workspace" | "room" | "reading" }
  | { kind: "detachProcesses"; roomId: string; title: string; acknowledgement: PreviousProcessAcknowledgement }
  | { kind: "workspaceSettings" | "worktrees"; workspace: Workspace }
  | { kind: "deleteWorkspace"; workspace: Workspace }
  | { kind: "removedWorkspaces" }
  | { kind: "delivery"; room: RoomSummary }
  | { kind: "endTask"; room: RoomSummary; input: import("@myharness/shared").EndTaskInput }
  | { kind: "roles"; roleId?: string }
  | { kind: "renameRoom" | "deleteRoom"; room: RoomSummary }
  | { kind: "team"; room?: RoomSummary; takeoverProposalId?: number }
  | { kind: "override" | "deleteRole"; roleId: string };

type WorkspaceUpdateInput = WorkspaceSettingsUpdate & { name?: string; projectRoots?: string[]; primaryProjectRoot?: string };

interface DialogsProps {
  dialog: DialogRequest;
  roles: RoleProfile[];
  presets: RolePreset[];
  workspaces: Workspace[];
  workspace?: Workspace;
  room?: RoomDetail;
  onClose(): void;
  onRegisterWorkspace(input: { name: string; projectRoots: string[]; primaryProjectRoot: string }): Promise<void>;
  onCreateRoom(title: string, projectRoot?: string): Promise<void>;
  onRenameRoom(roomId: string, title: string): Promise<void>;
  onDeleteRoom(roomId: string): Promise<void>;
  onDetachProcesses(roomId: string, acknowledgement: PreviousProcessAcknowledgement): Promise<void>;
  onSaveTeam(roomId: string, team: TeamConfig, takeoverProposalId?: number): Promise<void>;
  onSaveWorkspace(workspaceId: string, input: WorkspaceUpdateInput): Promise<void>;
  onHistoryArchived(): void;
  onDeleteWorkspace(workspace: Workspace): Promise<void>;
  onRestoreWorkspace(workspaceId: string): Promise<void>;
  onLoadRemovedWorkspaces(): Promise<void>;
  removedWorkspaces: Workspace[];
  onOpenDirectory(workspaceId: string, worktreeId?: string): Promise<void>;
  onWorktreeRemoved(): void;
  onManageWorktrees(workspace: Workspace): void;
  onConfirmDelivery(roomId: string, preview: DeliveryPreview): Promise<void>;
  onEndTask(roomId: string, input: import("@myharness/shared").EndTaskInput): Promise<void>;
  onSaveRole(input: RoleInput, id?: string): Promise<void>;
  onDeleteRole(roleId: string): Promise<void>;
  onRequestDeleteRole(roleId: string): void;
  onOverrideRole(roleId: string, input: OverrideInput, resumeEpoch?: number): Promise<void>;
  onResetRoleSession(roleId: string): Promise<void>;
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

function ReadingSettings({ close }: { close(): void }) {
  const [settings, setSettings] = useState(() => readingPreferences());
  function choose(next: Reading) {
    setSettings(next);
    applyReading(next, true);
  }
  return <div className="harness-dialog-body harness-reading">
    <div className="harness-type-sample">
      <strong>从上次的进度继续</strong>
      <p>已核对 60 条记录。时间相同时，按 <code>record_id</code> 排序。</p>
    </div>
    {readingKeys.map(key => {
      const { label, choices } = readingOptions[key];
      return <div className="harness-type-choice" role="group" aria-label={label} key={key}>
        <span aria-hidden="true">{label}</span>
        <div className="mh-display-switch">
          {Object.entries(choices).map(([id, text]) => <button key={id} type="button" aria-pressed={settings[key] === id}
            data-dialog-focus={key === "face" && settings[key] === id || undefined}
            onClick={() => choose({ ...settings, [key]: id })}>{text}</button>)}
        </div>
      </div>;
    })}
    <footer>
      <button className="button secondary" type="button" onClick={() => choose(readingPreferences({}))}>恢复默认</button>
      <button className="button primary" type="button" onClick={close}>完成</button>
    </footer>
  </div>;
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

function projectPathTail(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  if (parts.length <= 4) return path;
  return "…/" + parts.slice(-3).join("/");
}

function WorkspacePicker({ actions, onSave, workspaces }: {
  actions: FormActions; onSave: DialogsProps["onRegisterWorkspace"]; workspaces: Workspace[];
}) {
  const [request, setRequest] = useState<{ path?: string }>({});
  const [directory, setDirectory] = useState<DirectoryListing>();
  const [loading, setLoading] = useState(true);
  const [browseError, setBrowseError] = useState("");
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<Array<{ repoRoot: string; name: string }>>([]);
  const [primary, setPrimary] = useState("");
  const selectedPaths = new Set(selected.map(({ repoRoot }) => repoRoot));
  const pathNav = useRef<HTMLElement>(null);
  const known = new Map<string, { repoRoot: string; name: string; workspaces: string[] }>();
  for (const workspace of workspaces) for (const project of workspace.projects ?? []) {
    const entry = known.get(project.repoRoot) ?? { repoRoot: project.repoRoot, name: project.name, workspaces: [] };
    entry.workspaces.push(workspace.name);
    known.set(project.repoRoot, entry);
  }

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
      setName((current) => current || listing.name);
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

  function toggle(repoRoot: string, folder: string, checked: boolean) {
    actions.clearError();
    setSelected((previous) => {
      const next = checked ? previous.some((item) => item.repoRoot === repoRoot) ? previous : [...previous, { repoRoot, name: folder }]
        : previous.filter((item) => item.repoRoot !== repoRoot);
      setPrimary((current) => next.some((item) => item.repoRoot === current) ? current : next[0]?.repoRoot ?? "");
      return next;
    });
  }

  const ready = directory?.isRepository && !loading && !browseError;
  return (
    <div className="harness-dialog-body harness-directory-picker">
      <p className="harness-dialog-hint">一个工作区可以包含多个 Git 项目。勾选可跨目录保留，保存时一次提交。</p>
      {known.size > 0 && <section className="harness-folder-selected" aria-label="已注册项目">
        <h3>复用已注册项目</h3>
        <ul>{[...known.values()].map((project) => <li key={project.repoRoot}>
          <label>
            <input type="checkbox" checked={selectedPaths.has(project.repoRoot)} disabled={actions.pending}
              onChange={(event) => toggle(project.repoRoot, project.name, event.currentTarget.checked)} />
            <span title={project.repoRoot}><strong>{project.name}</strong><small title={project.repoRoot}>{projectPathTail(project.repoRoot)} · 已在 {project.workspaces.join("、")}</small></span>
          </label>
        </li>)}</ul>
      </section>}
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
                  {isRepository && <input type="checkbox" aria-label={`选择仓库 ${folder}`} disabled={actions.pending}
                    checked={selectedPaths.has(path)} onChange={(event) => toggle(path, folder, event.currentTarget.checked)} />}
                  <button type="button" aria-label={folder} onClick={() => browse(path)} disabled={actions.pending}>
                    {isRepository ? <FolderGit2 size={17} aria-hidden="true" /> : <Folder size={17} aria-hidden="true" />}
                    <span>{folder}</span>
                    {isRepository && <small data-registered={known.has(path) || undefined}>{known.has(path) ? "已注册 · 可复用" : "Git 仓库"}</small>}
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
        if (!selected.length) return;
        actions.execute(async () => {
          await onSave({ name: name.trim() || "项目工作区", projectRoots: selected.map(({ repoRoot }) => repoRoot),
            primaryProjectRoot: primary || selected[0]!.repoRoot });
        });
      }}>
        {ready && directory && <label className="harness-folder-multiselect">
          <input type="checkbox" aria-label="选择当前仓库" disabled={actions.pending}
            checked={selectedPaths.has(directory.path)}
            onChange={(event) => toggle(directory.path, directory.name, event.currentTarget.checked)} />
          {known.has(directory.path) ? "复用当前仓库" : "选择当前仓库"} {directory.name}
        </label>}
        <label className="harness-field">工作区名称<input value={name} disabled={actions.pending} onChange={(event) => setName(event.currentTarget.value)} /></label>
        <ul className="harness-folder-selected" aria-label="工作区项目">
          {selected.map((item) => <li key={item.repoRoot}>
            <label>
              <input type="radio" name="primary" aria-label={`设为主项目 ${item.name}`} checked={primary === item.repoRoot}
                disabled={actions.pending} onChange={() => setPrimary(item.repoRoot)} />
              <span title={item.repoRoot}><strong>{item.name}{primary === item.repoRoot ? " · 主项目" : ""}</strong><small title={item.repoRoot}>{projectPathTail(item.repoRoot)}</small></span>
            </label>
            <button type="button" className="icon-button" aria-label={`移除选择 ${item.name}`} disabled={actions.pending}
              onClick={() => toggle(item.repoRoot, item.name, false)}><X size={14} aria-hidden="true" /></button>
          </li>)}
          {!selected.length && <li className="harness-dialog-hint">勾选一个或多个 Git 项目。主项目负责工作树与 Git 交付。</li>}
        </ul>
        <Footer actions={actions} label={selected.length > 1 ? `创建 ${selected.length} 项目工作区` : "创建工作区"}
          disabled={!selected.length || !name.trim()} />
      </form>
    </div>
  );
}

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

function matchingPreset(role: RoleProfile, presets: RolePreset[]) {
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

function ModelFields({ preset, roles, initial, inherit, history, onLoading }: {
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
    return <label className="harness-field">{label}
      {field ? <input name={name} className="harness-mono" aria-label={label} value={value} placeholder={placeholder}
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
    <div className="harness-dialog-grid">
      {choice("模型", "model", model, value => {
        edited.current = { effort: false, speed: false };
        setSelection({ model: value, source: "change" });
      }, candidates, inherit?.model)}
      {choice("思考深度（effort）", "effort", effort, value => { edited.current.effort = true; setEffort(value); }, efforts, inherit?.effort)}
      {(available.length > 0 || speed) && choice("速度", "speedTier", speed, value => { edited.current.speed = true; setSpeed(value); },
        available.map(value => ({ value, name: speedLabel[value] })), inherit?.speedTier)}
    </div>
    {preset && <div className="harness-probe-actions">
      <button type="button" className="button secondary" disabled={loading} onClick={() => {
        setManual(false);
        setSelection({ model, source: "refresh" });
      }}>{loading ? (candidates.length ? "后台更新模型…" : "正在读取模型…") : "刷新模型"}</button>
      {error && <button type="button" className="button secondary" aria-pressed={manual}
        onClick={() => { setSettled(undefined); setManual(!manual); }}>手动输入</button>}
    </div>}
    {!loading && error && <p role="alert" className="harness-dialog-error">{error}</p>}
    {unconfirmed && <p role="status" className="harness-dialog-hint">{loading
      ? "正在核对所选型号与档位，可以继续选择模型。"
      : "当前模型或档位未得到宿主确认，请刷新或重新选择。"}</p>}
    {notice && <p role="status" className="harness-dialog-hint">{notice}</p>}
  </>;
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
        <button type="button" className="harness-avatar-option" aria-label="自动头像" aria-pressed={!value && !custom}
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
  if (!attempts.length) return <p className="harness-dialog-hint">当前工作区暂无派单记录。</p>;
  const { nodes, turns, timedAttempts, averageDurationMs, tests, conflicts, reworks, outcomes } = summarizeWorkerAttempts(attempts);
  return <>
    <p className="harness-dialog-hint">最近 {nodes} 个子任务，共 {turns} 回合。独立测试通过 {tests.passed}，失败 {tests.failed}，未知 {tests.unknown}。
      <small className="harness-worker-note">跨版本合计仅供回顾，不作派工评分。</small>
    </p>
    {combinations?.length ? <details className="harness-command-panel">
      <summary>按运行配置和任务查看（{combinations.length} 组）</summary>
      <p className="harness-worker-note">配置或任务类别未知时无法比较。每组按子任务最后一回合统计测试结果，跨组重试的子任务会重复出现。</p>
      <ul className="harness-worker-groups">{combinations.map((group, index) =>
        <WorkerCombination key={index} group={group} />)}</ul>
    </details> : <p className="harness-dialog-hint">历史配置未知，无法比较。</p>}
    <details className="harness-command-panel">
      <summary>执行证据</summary>
      <p className="harness-worker-note">取最近 {workerFeedbackSampleSize} 个子任务。平均耗时 {averageDurationMs === null ? "未知" : `${(averageDurationMs / 1000).toFixed(1)} 秒（${timedAttempts} 次计时）`}。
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
    {loadError ? <p role="alert" className="harness-dialog-error">{loadError}</p> : <p role="status">正在读取派单档案…</p>}
  </Section>;
  return <Section title={`派单档案 · ${workspace.name}`}>
    <WorkerHistory feedback={feedback} />
    <label className="harness-field">Astra 经验（可选）
      <input name="workerExperience" maxLength={workerExperienceLimit} value={note} disabled={actions.pending}
        onChange={(event) => setNote(event.currentTarget.value)} />
    </label>
    {feedback.experience.updatedAt !== undefined && <p className="harness-dialog-hint" style={{ overflowWrap: "anywhere" }}>
      {feedback.experience.source ? `Astra 更新 · 节点 ${feedback.experience.source.nodeId}` : "操作者更新"}
    </p>}
    <div className="harness-probe-actions">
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
    <form className="harness-dialog-body" onSubmit={actions.submit(data => onSave({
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
        <ModelFields key={selectedId} preset={preset} roles={roles} initial={preset === defaultPreset || !preset ? role : undefined}
          history={role && preset && preset === defaultPreset ? model => roleOptions(room, role, preset, model) : undefined} onLoading={setLoading} />
        {isAgy && <label className="harness-fast-switch" title="AGY 启动时不加载宿主的默认插件和自定义项">
          <input type="checkbox" checked={isolateHostPlugins} onChange={(event) => setIsolateHostPlugins(event.currentTarget.checked)} />
          隔离 AGY 宿主插件
        </label>}
        <label className="harness-field">
          角色 Prompt
          <textarea name="rolePrompt" rows={4} value={prompt} onChange={(event) => setPrompt(event.currentTarget.value)}
            placeholder="可选，填写角色的工作方式或表达偏好。" />
        </label>
      </Section>
      <details className="harness-command-panel">
        <summary>Astra 派单偏好（可选）</summary>
        <div className="harness-dialog-grid">
          <label className="harness-field">能力标签
            <input name="capabilityLabel" maxLength={routingCapabilityLimit} value={capabilityLabel}
              onChange={(event) => setCapabilityLabel(event.currentTarget.value)} />
          </label>
          <label className="harness-field">路由成本
            <select value={routingCost ?? ""} onChange={(event) => setRoutingCost((event.currentTarget.value || undefined) as RoleRouting["cost"])}>
              <option value="">未配置</option>
              <option value="included">额度内</option>
              <option value="metered">按量计费</option>
            </select>
          </label>
        </div>
      </details>
      {role && workspace && <WorkerExperienceEditor key={workspace.id} roleId={role.id} workspace={workspace} actions={actions} />}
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

function RoleManager({ roles, presets, roleId, workspace, room, actions, onSave, onRequestDelete }: {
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
      <RoleEditor key={role?.id ?? "new"} role={role} roles={roles} presets={presets} workspace={workspace} room={room}
        actions={actions} onSave={onSave} onRequestDelete={onRequestDelete} />
    </div>
  );
}

function TeamSettings({ room, roles, actions, onSave, takeoverProposalId }: {
  takeoverProposalId?: number;
  room?: RoomSummary & Pick<RoomDetail, "hasActiveJob" | "queue">;
  roles: RoleProfile[]; actions: FormActions; onSave: DialogsProps["onSaveTeam"];
}) {
  const [scope, setScope] = useState(room ? "room" : "default");
  const target = scope === "room" ? room : undefined;
  const saved = target?.taskState.team ?? readDefaultTeam() ?? suggestedTeam(roles);
  const org = target?.taskState.organization;
  const locked = target?.hasActiveJob || target?.queue?.length || org && org.phase !== "done";
  return <>
    {room && <div className="harness-team-scope" role="group" aria-label="团队配置范围">
      <button type="button" aria-pressed={scope === "room"} disabled={actions.pending}
        onClick={() => { setScope("room"); actions.clearError(); }}>当前房间</button>
      <button type="button" aria-pressed={scope === "default"} disabled={actions.pending}
        onClick={() => { setScope("default"); actions.clearError(); }}>新房间默认</button>
    </div>}
    {target && takeoverProposalId && org?.phase === "neon" && !target.hasActiveJob && !target.queue?.length
      ? <form className="harness-dialog-body" onSubmit={actions.submit(() =>
        onSave(target.id, { ...saved, neonRoleId: undefined }, takeoverProposalId))}>
        <Section title="上次接待已中断">
          <p>将结束上次接待，让 Astra 直接接收问题、负责工程和汇总结论。仍可点名其他角色。</p>
          <p className="harness-dialog-hint">保留本房间的对话、草稿、待执行方案和执行池。切换后需要你另行授权才会开工。</p>
        </Section>
        <Footer actions={actions} label="保留方案，改由 Astra 负责" />
      </form>
      : <TeamForm key={scope} saved={saved} roles={roles} actions={actions} locked={!!locked} isDefault={!target}
      onSave={async (team) => {
        if (target) await onSave(target.id, team);
        else saveDefaultTeam(team);
      }} />}
  </>;
}

function TeamForm({ saved, roles, actions, isDefault, locked, onSave }: {
  saved: TeamConfig; roles: RoleProfile[]; actions: FormActions; isDefault: boolean; locked: boolean;
  onSave(team: TeamConfig): Promise<void>;
}) {
  const existing = (id?: string) => roles.find(role => role.id === id)?.id ?? "";
  const [astra, setAstra] = useState(() => roles.length === 1 ? roles[0]!.id : existing(saved.astraRoleId));
  const [neon, setNeon] = useState(() => saved.neonRoleId === astra ? "" : existing(saved.neonRoleId));
  const [pool, setPool] = useState(saved.subagentRoleIds);
  const subagentRoleIds = roles.filter(({ id }) => pool.includes(id)).map(({ id }) => id);
  const owner = { label: "负责人 Astra", value: astra, set: setAstra, other: neon, required: true };
  const reception = { label: "接待与说明 Neon（可选）", value: neon, set: setNeon, other: astra, required: false };
  return <form className="harness-dialog-body" onSubmit={actions.submit((data) => onSave({
    ...(neon && { neonRoleId: neon }), astraRoleId: astra, subagentRoleIds, maxConcurrency: Number(field(data, "maxConcurrency")),
  }))}>
    {isDefault && <p className="harness-dialog-hint">应用于此浏览器创建的新房间。</p>}
    {locked && <p className="harness-dialog-hint">当前任务和排队消息处理完后可更改房间团队。</p>}
    {[owner, reception].map(({ label, value, set, other, required }) =>
      <label className="harness-field" key={label}>{label}
        <select required={required} value={value} onChange={(event) => set(event.currentTarget.value)} disabled={actions.pending || locked}>
          <option value="">{required ? "选择角色" : "不设置，直接与 Astra 对话"}</option>
          {roles.map(({ id, handle, displayName }) => <option key={id} value={id} disabled={id === other}>
            @{handle} · {displayName}
          </option>)}
        </select>
      </label>)}
    <label className="harness-field">并发实例上限
      <input name="maxConcurrency" type="number" min={1} max={Number.MAX_SAFE_INTEGER} step={1}
        defaultValue={saved.maxConcurrency} required disabled={actions.pending || locked} />
    </label>
    <Section title="执行池（可选）">
      <p className="harness-dialog-hint">留空 = 由 astra 从全部角色中自主选择，可勾选角色限定范围。</p>
      {roles.map(({ id, handle, displayName }) => <label key={id} className="harness-checkbox">
        <input type="checkbox" disabled={actions.pending || locked} checked={pool.includes(id)} onChange={(event) => {
          const checked = event.currentTarget.checked;
          setPool((ids) => checked ? [...ids, id] : ids.filter((item) => item !== id));
        }} /> @{handle} · {displayName}
      </label>)}
    </Section>
    <Footer actions={actions} label={isDefault ? "保存默认团队" : "保存团队"} disabled={locked || !astra || neon === astra} />
  </form>;
}

type ArchivePreview = {
  before: number;
  rooms: { eligible: number; busy: number; alreadyArchived: number };
  docs: { eligible: number };
};

function WorkspaceSettingsForm({ workspace, actions, onSave, onOpen, onManage, onHistoryArchived }: {
  workspace: Workspace; actions: FormActions; onSave: DialogsProps["onSaveWorkspace"];
  onOpen: DialogsProps["onOpenDirectory"]; onManage: DialogsProps["onManageWorktrees"]; onHistoryArchived(): void;
}) {
  const settings = workspace.settings;
  const originalPrimary = workspace.projects?.[0]?.repoRoot ?? workspace.repoRoot;
  const commonFiles = [".env", ".env.local"];
  const [command, setCommand] = useState(settings?.setupCommand?.command ?? "");
  const [args, setArgs] = useState(settings?.setupCommand?.args.join("\n") ?? "");
  const [members, setMembers] = useState(() => workspace.projects?.length ? workspace.projects : [{
    repoRoot: workspace.repoRoot, name: workspace.name, defaultBranch: workspace.defaultBranch, createdAt: workspace.createdAt, position: 0,
  }]);
  const [primary, setPrimary] = useState(members[0]?.repoRoot ?? workspace.repoRoot);
  const switchingPrimary = primary !== originalPrimary;
  const [addedPath, setAddedPath] = useState("");
  const [archiveBefore, setArchiveBefore] = useState(() => {
    const date = new Date();
    date.setDate(date.getDate() - 90);
    return date.toISOString().slice(0, 10);
  });
  const [archivePreview, setArchivePreview] = useState<ArchivePreview>();
  const [archiveNotice, setArchiveNotice] = useState("");
  const [archiveError, setArchiveError] = useState("");
  const archiveBoundary = () => new Date(archiveBefore + "T23:59:59").toISOString();
  function addMember() {
    const path = addedPath.trim();
    if (!path || members.some(({ repoRoot }) => repoRoot === path)) return;
    const name = path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
    setMembers([...members, { repoRoot: path, name, defaultBranch: "", createdAt: Date.now(), position: members.length }]);
    setPrimary((current) => current || path);
    setAddedPath("");
  }
  function removeMember(path: string) {
    if (members.length <= 1) return;
    const next = members.filter(({ repoRoot }) => repoRoot !== path);
    setMembers(next);
    if (primary === path) setPrimary(next[0]!.repoRoot);
  }
  async function previewArchive() {
    setArchiveError(""); setArchiveNotice(""); setArchivePreview(undefined);
    try {
      const preview = await api<ArchivePreview>("/maintenance/archive-preview?" + new URLSearchParams({
        before: archiveBoundary(), workspaceId: workspace.id,
      }));
      setArchivePreview(preview);
    } catch (cause) { setArchiveError(errorText(cause)); }
  }
  async function confirmArchive() {
    if (!archivePreview) return;
    setArchiveError(""); setArchiveNotice("");
    try {
      const result = await api<{ archivedRooms: number; archivedDocs: number }>("/maintenance/archive", {
        body: { before: archiveBoundary(), workspaceId: workspace.id, confirm: true },
      });
      setArchiveNotice(`已归档 ${result.archivedRooms} 个会话、${result.archivedDocs} 份历史资料。可在会话归档与记忆的「已归档资料」中恢复。`);
      setArchivePreview(undefined);
      onHistoryArchived();
    } catch (cause) { setArchiveError(errorText(cause)); }
  }
  return <form className="harness-dialog-body" onSubmit={actions.submit((data) => onSave(workspace.id, {
    name: field(data, "workspaceName").trim(),
    projectRoots: members.map(({ repoRoot }) => repoRoot),
    primaryProjectRoot: primary,
    ...(switchingPrimary ? {} : {
      symlinkFiles: [...new Set([...data.getAll("commonFiles"), ...field(data, "extraFiles").split(/\r?\n/u).map((path) => path.trim())]
        .filter((path): path is string => typeof path === "string" && !!path))],
      setupCommand: command.trim() ? { command: command.trim(), args: argv(args), timeoutMs: settings?.setupCommand?.timeoutMs } : null,
      opener: field(data, "opener") as WorkspaceSettingsUpdate["opener"],
    }),
  }))}>
    <label className="harness-field">工作区名称<input name="workspaceName" defaultValue={workspace.name} required /></label>
    <fieldset className="p2-settings-group">
      <legend>项目成员与主项目</legend>
      <p className="harness-dialog-hint">主项目负责任务工作树、预检、合并与提交。成员项目可在同一会话中检索、引用、编辑并查看 Diff。已有会话的 Git 落点保持不变。</p>
      <ul className="harness-folder-selected" aria-label="项目成员">
        {members.map((project) => <li key={project.repoRoot}>
          <label>
            <input type="radio" name="primaryProject" aria-label={`设为主项目 ${project.name}`} checked={primary === project.repoRoot}
              disabled={actions.pending} onChange={() => setPrimary(project.repoRoot)} />
            <span title={project.repoRoot}><strong>{project.name}{primary === project.repoRoot ? " · 主项目" : ""}</strong>
              <small title={project.repoRoot}>{projectPathTail(project.repoRoot)}{project.defaultBranch ? " · " + project.defaultBranch : ""}</small></span>
          </label>
          <button type="button" className="icon-button" aria-label={`移除项目 ${project.name}`} disabled={actions.pending || members.length <= 1}
            onClick={() => removeMember(project.repoRoot)}><X size={14} aria-hidden="true" /></button>
        </li>)}
      </ul>
      <div className="p2-inline-actions">
        <input className="field harness-mono" aria-label="添加项目路径" placeholder="Git 项目绝对路径" value={addedPath}
          disabled={actions.pending} onChange={(event) => setAddedPath(event.currentTarget.value)} />
        <button type="button" className="button secondary" disabled={actions.pending || !addedPath.trim()} onClick={addMember}>添加项目</button>
      </div>
    </fieldset>
    {switchingPrimary ? <p className="harness-dialog-hint" role="status">默认主项目已切换。保存后重新打开设置，再编辑新主项目的初始化命令和环境文件；原主项目配置保持不变。</p> : <>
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
    </>}
    <fieldset className="p2-settings-group">
      <legend>一次性归档历史</legend>
      <p className="harness-dialog-hint">只归档此工作区中早于截止日、尚未归档且没有执行、队列或终端的会话，以及知识库笔记和导入文档。偏好与项目事实不受影响。重复执行不会改动已归档项。</p>
      <label className="harness-field">早于<input type="date" value={archiveBefore} onChange={(event) => { setArchiveBefore(event.currentTarget.value); setArchivePreview(undefined); }} /></label>
      {archivePreview && <p className="mh-memory-status">会话 {archivePreview.rooms.eligible} 个可归档 · {archivePreview.rooms.busy} 个正在使用而跳过 · 资料 {archivePreview.docs.eligible} 份；已归档会话 {archivePreview.rooms.alreadyArchived} 个保持不变。</p>}
      {archiveNotice && <p className="mh-memory-status" role="status">{archiveNotice}</p>}
      {archiveError && <p className="harness-dialog-error" role="alert">{archiveError}</p>}
      <div className="p2-inline-actions">
        <button type="button" className="button secondary" disabled={actions.pending} onClick={() => void previewArchive()}>预览归档范围</button>
        <button type="button" className="button danger" disabled={actions.pending || !archivePreview || archivePreview.rooms.eligible + archivePreview.docs.eligible === 0}
          onClick={() => void confirmArchive()}>确认归档预览范围</button>
      </div>
    </fieldset>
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
  const [other, setOther] = useState("");
  const [changing, setChanging] = useState(false);
  const staleBase = !!preview?.targetVersion && preview.mode!=="already_merged" && preview.baseHead!==preview.defaultHead;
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
    if (preview && !staleBase && !changing && !other && preview.mode !== "conflict" && preview.mode !== "already_merged") actions.execute(() => onConfirm(roomId, preview));
  }}>
    {preview ? <>
      <dl className="p2-merge-summary">
        {preview.baseHead && <div><dt>任务起点</dt><dd><code>{preview.baseBranch ?? preview.originalBranch} · {preview.baseHead.slice(0,12)}</code></dd></div>}
        {preview.originalBranch && preview.originalBranch!==preview.defaultBranch && <div><dt>原交付目标</dt><dd><code>{preview.originalBranch}</code></dd></div>}
        {preview.proposedBranch && preview.proposedBranch!==preview.defaultBranch && <div><dt>方案中的分支</dt><dd><code>{preview.proposedBranch}</code></dd></div>}
        <div><dt>目标分支</dt><dd><code>{preview.defaultBranch} · {preview.defaultHead.slice(0, 12)}</code></dd></div>
        <div><dt>验收提交</dt><dd><code title={preview.taskBranch + " · " + preview.taskHead}>{preview.taskHead.slice(0, 12)}</code></dd></div>
        <div><dt>预检结果</dt><dd>{mergeLabels[preview.mode]}</dd></div>
      </dl>
      {preview.proposedBranch && preview.proposedBranch!==preview.defaultBranch &&
        <p className="harness-dialog-error" role="status">当前交付目标与方案中的分支不同，请核对实际要更新的分支。</p>}
      {!!preview.alternatives?.length && <div className="mh-delivery-choice">
        <label className="harness-field">调整交付目标
          <select value={other} disabled={actions.pending || changing} onChange={e=>{setOther(e.target.value);actions.clearError()}}>
            <option value="">保留 {preview.defaultBranch}</option>
            {preview.alternatives.map(b=><option key={b.branch} value={b.branch}>{b.branch}{b.checkedOut ? "" : " · 创建独立检出"}</option>)}
          </select>
        </label>
        {other && <>
          <p className="harness-dialog-hint">将交给 <code>{other}</code>。这一步只调整目标，保留原目录和分支。</p>
          <button type="button" className="button secondary" disabled={changing || actions.pending} onClick={async()=>{
            setChanging(true);
            try {
              const next = await api<DeliveryPreview>(roomPath(roomId)+"/delivery/target",{body:{
                branch:other,expectedBranch:preview.defaultBranch,expectedTargetVersion:preview.targetVersion,
                expectedDefaultHead:preview.defaultHead,expectedTaskHead:preview.taskHead,
              }});
              setPreview(next); setOther(""); setError(""); actions.clearError();
            } catch(cause) { setError(errorText(cause));setPreview(undefined);setOther(""); }
            finally {setChanging(false)}
          }}>{changing ? "正在核对…" : "更改目标并重新预检"}</button>
        </>}
      </div>}
      {staleBase ? <p role="alert" className="harness-dialog-error">目标分支已偏离任务起点，请重新验证，不会直接合入。</p> : preview.targetVersion && <p role="status" className="harness-dialog-hint">目标已调整并完成预检，确认合并仅更新 {preview.defaultBranch}。</p>}
      {preview.conflicts.length > 0 && <ul className="p2-conflict-list" aria-label="冲突文件">
        {preview.conflicts.map((path) => <li key={path}><code>{path}</code></li>)}
      </ul>}
      <p className="harness-dialog-hint">确认时会重新检查提交和目标工作树，只执行本地合并。</p>
    </> : error ? <p className="harness-dialog-error" role="alert">{error}</p> : <p role="status">正在预检合并…</p>}
    {(actions.error || error || staleBase || preview?.mode === "conflict") && <button type="button" className="button secondary" disabled={actions.pending} onClick={() => {
      setPreview(undefined); setOther(""); setError(""); actions.clearError(); setRevision((value) => value + 1);
    }}>重新预检</button>}
    <Footer actions={actions} disabled={staleBase || changing || !!other || !preview || preview.mode === "conflict" || preview.mode === "already_merged"} label="确认合并" />
  </form>;
}

function DialogView({ dialog, roles, presets, workspaces, workspace, room, onClose, onRegisterWorkspace, onCreateRoom, onRenameRoom, onDeleteRoom, onDetachProcesses, onSaveTeam,
  onSaveWorkspace, onOpenDirectory, onWorktreeRemoved, onManageWorktrees, onConfirmDelivery, onEndTask,
  onSaveRole, onDeleteRole, onRequestDeleteRole, onOverrideRole, onResetRoleSession, onHistoryArchived,
  onDeleteWorkspace, onRestoreWorkspace, onLoadRemovedWorkspaces, removedWorkspaces }: DialogsProps) {
  const [modelLoading, setModelLoading] = useState(false);
  const [retryEpoch, setRetryEpoch] = useState<number>();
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

  if (dialog.kind === "endTask") {
    const withdraw = dialog.input.proposalEventId !== undefined;
    const title = withdraw ? "撤回方案" : "结束任务";
    const task = dialog.room.taskState;
    return <Modal title={title} context={dialog.room.title} actions={actions}>
      <form className="harness-dialog-body" onSubmit={actions.submit(()=>onEndTask(dialog.room.id,dialog.input))}>
        <p>{withdraw ? "保留方案原文，撤回后回复 go 不会执行这份方案。" :
          "结束主任务和它的子任务，保留当前对话、分支和所有文件改动。原任务不能再继续，需要重新委托。"}</p>
        {!withdraw && task.organization?.target && <p className="harness-dialog-hint">
          保留分支 · <code>{task.organization.target.defaultBranch}</code></p>}
        {!withdraw && task.worktreePath && <p className="harness-dialog-hint">保留的工作树可从「变更 → Worktree」打开。</p>}
        {!withdraw && task.finalCommitSha && task.finalCommitSha !== task.deliveredTaskSha &&
          <p className="harness-dialog-hint">已验收的待合入提交会继续保留。</p>}
        <Footer actions={actions} label={withdraw ? "确认撤回" : "确认结束"} destructive />
      </form>
    </Modal>;
  }

  if (dialog.kind === "reading") return <Modal title="字体与阅读" context="即时预览，仅保存在当前浏览器。" actions={actions}>
    <ReadingSettings close={actions.close} />
  </Modal>;

  if (dialog.kind === "workspace") {
    return (
      <Modal title="添加工作区" actions={actions} wide>
        <WorkspacePicker actions={actions} onSave={onRegisterWorkspace} workspaces={workspaces} />
      </Modal>
    );
  }

  if (dialog.kind === "room") {
    const projects = workspace?.projects ?? [];
    return (
      <Modal title="新建房间" actions={actions}>
        <form className="harness-dialog-body" onSubmit={actions.submit((data) => onCreateRoom(field(data, "title").trim(),
          field(data, "projectRoot") || undefined))}>
          <label className="harness-field">房间名称<input name="title" placeholder="例如 导出空表修复" required data-dialog-focus /></label>
          {projects.length > 1 && <label className="harness-field">主项目<select className="field" name="projectRoot" defaultValue={projects[0]!.repoRoot}>
            {projects.map((project) => <option key={project.repoRoot} value={project.repoRoot}>{project.name} · {project.repoRoot}</option>)}
          </select><small>主项目负责任务工作树与 Git 交付；其他成员项目可在同一会话中检索、引用和编辑。</small></label>}
          <Footer actions={actions} label="创建房间" />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "deleteWorkspace") {
    return <Modal title="移除工作区" context={dialog.workspace.name} actions={actions}>
      <div className="harness-dialog-body">
        <p>从侧栏移除「{dialog.workspace.name}」。不会删除本地项目目录、Git 数据、未提交文件、会话或记忆。</p>
        <ul className="harness-folder-selected" aria-label="工作区成员">
          {(dialog.workspace.projects ?? []).map((project) => <li key={project.repoRoot}>
            <span><strong>{project.name}</strong><small>{project.repoRoot}</small></span>
          </li>)}
        </ul>
        <p className="harness-dialog-hint">执行、队列或终端仍在运行时会被阻止。移除后可从「恢复已移除工作区」找回。</p>
        <div className="p2-inline-actions">
          <button type="button" className="button secondary" disabled={actions.pending} onClick={actions.close}>取消</button>
          <button type="button" className="button danger" disabled={actions.pending}
            onClick={() => actions.execute(() => onDeleteWorkspace(dialog.workspace))}>移除工作区</button>
        </div>
      </div>
    </Modal>;
  }

  if (dialog.kind === "removedWorkspaces") {
    return <Modal title="恢复已移除工作区" actions={actions}>
      <div className="harness-dialog-body">
        {removedWorkspaces.length ? <ul className="harness-folder-selected" aria-label="已移除工作区">
          {removedWorkspaces.map((item) => <li key={item.id}>
            <span title={item.repoRoot}><strong>{item.name}</strong><small>{item.repoRoot} · {item.projects?.length ?? 1} 个项目</small></span>
            <button type="button" className="button secondary" disabled={actions.pending}
              onClick={() => actions.execute(() => onRestoreWorkspace(item.id))}>恢复</button>
          </li>)}
        </ul> : <p className="harness-dialog-hint">没有已移除的工作区。</p>}
        <div className="p2-inline-actions">
          <button type="button" className="button secondary" disabled={actions.pending}
            onClick={() => actions.execute(onLoadRemovedWorkspaces, true)}>刷新列表</button>
          <button type="button" className="button secondary" disabled={actions.pending} onClick={actions.close}>关闭</button>
        </div>
      </div>
    </Modal>;
  }

  if (dialog.kind === "workspaceSettings") return <Modal title="工作区设置" context={dialog.workspace.name} actions={actions}>
    <WorkspaceSettingsForm workspace={dialog.workspace} actions={actions} onSave={onSaveWorkspace}
      onOpen={onOpenDirectory} onManage={onManageWorktrees} onHistoryArchived={onHistoryArchived} />
  </Modal>;

  if (dialog.kind === "worktrees") return <Modal title="Worktree 管理" context={dialog.workspace.name} actions={actions} wide>
    <WorktreeManager workspace={dialog.workspace} actions={actions} onOpen={onOpenDirectory} onRemoved={onWorktreeRemoved} />
  </Modal>;

  if (dialog.kind === "detachProcesses") return <Modal title="解除旧进程关联？" context={dialog.title} actions={actions}>
    <form className="harness-dialog-body" onSubmit={actions.submit(() => onDetachProcesses(dialog.roomId, dialog.acknowledgement))}>
      <p>请核对 PID <code>{dialog.acknowledgement.pids.join(", ")}</code> 的归属。解绑后这些进程会继续运行，房间将恢复原状态。</p>
      <p className="harness-dialog-hint">如果旧任务仍在写文件，继续执行或消费排队消息可能造成并发写入。</p>
      <Footer actions={actions} label="已核对，确认解绑" destructive />
    </form>
  </Modal>;

  if (dialog.kind === "delivery") return <Modal title="本地合入预检" context={dialog.room.title} actions={actions}>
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
          <p className="harness-dialog-hint">此房间的消息、方案、记忆和检查点将永久删除。已合入的任务分支会一并清理，未合入的提交会保留在本地分支上。</p>
          <Footer actions={actions} label="删除房间" destructive />
        </form>
      </Modal>
    );
  }

  if (dialog.kind === "team") return <Modal title="团队配置" context={dialog.room?.title} actions={actions}>
    <TeamSettings room={room?.id === dialog.room?.id ? room : dialog.room} roles={roles} actions={actions} onSave={onSaveTeam}
      takeoverProposalId={dialog.takeoverProposalId} />
  </Modal>;

  if (dialog.kind === "roles") {
    return (
      <Modal title="角色管理" context="角色配置在所有工作区共用。" actions={actions} wide={!!roles.length}>
        <RoleManager roles={roles} presets={presets} roleId={dialog.roleId} workspace={workspace} room={room}
          actions={actions} onSave={onSaveRole} onRequestDelete={onRequestDeleteRole} />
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
    const failed = room && !room.hasActiveJob && (room.status === "paused" || room.status === "awaiting_approval") &&
      room.taskState.organization?.nodes.some(node=>node.roleId === dialog.roleId && (node.workerStage === "failed" || node.status === "failed"));
    const preset = role && matchingPreset(role, presets);
    return (
      <Modal title={role ? `@${role.handle} 的会话设置` : "角色会话设置"} context={room ? `仅应用于当前房间 · ${room.title}` : "仅应用于当前房间"}
        actions={actions}>
        {role && room ? (
          <form className="harness-dialog-body" onSubmit={actions.submit((data) => onOverrideRole(role.id, settings(data), failed ? retryEpoch : undefined))}>
            <ModelFields key={role.id} preset={preset} roles={roles} initial={override} inherit={role}
              history={model => roleOptions(room, role, preset, model)} onLoading={setModelLoading} />
            <details className="harness-command-panel">
              <summary>重置角色会话</summary>
              <p className="harness-dialog-hint">此角色下次使用持久会话时会新建会话。房间聊天记录、模型设置和任务都会保留。</p>
              <button type="button" className="button secondary" disabled={actions.pending || room.hasActiveJob || room.status === "needs_check" || room.status === "stopping"}
                onClick={() => actions.execute(() => onResetRoleSession(role.id))}><RotateCcw size={14} aria-hidden="true" />确认重置会话</button>
            </details>
            {failed && <label className="mh-target-warning">
              <input type="checkbox" checked={retryEpoch!==undefined} onChange={e=>setRetryEpoch(e.target.checked ? room.taskState.mandateEpoch : undefined)}/>
              保存后恢复原任务，保留已完成的分工和交付目标
            </label>}
            <Footer actions={actions} label={failed && retryEpoch!==undefined ? "保存并恢复原任务" : "保存覆盖"} disabled={modelLoading} reset={override ? () => onOverrideRole(role.id, {}) : undefined} />
          </form>
        ) : <p className="harness-dialog-body harness-dialog-hint">当前房间或角色不可用。</p>}
      </Modal>
    );
  }

}

export function Dialogs(props: DialogsProps) {
  const { dialog } = props;
  const key = "roleId" in dialog ? dialog.roleId : "room" in dialog ? dialog.room?.id : "workspace" in dialog ? dialog.workspace.id : undefined;
  return <DialogView key={`${dialog.kind}:${key ?? ""}`} {...props} />;
}
