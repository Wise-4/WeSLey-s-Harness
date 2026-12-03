# myHarness 核心接口与数据契约（CONTRACTS.md）

本文档锁定模块之间的硬边界。`packages/shared` 的 TypeScript 类型、`packages/server` 的实现与 `packages/web` 的界面必须与本文档保持一致。

---

## 1. 核心领域类型（对应 `packages/shared`）

```ts
export type EffortLevel = string;  // 适配器返回的非空选项 ID，例如 low、xhigh、ultra
export type SpeedTier = "standard" | "fast";
export type RoleAccess = "discuss" | "code" | "audit";

export interface RoleProfile {
  id: string;                     // 全局稳定 ID，如 "astra-backend"
  handle: string;                 // 聊天中 @ 名称（唯一，不含 @），如 "astra"、"审计员"
  displayName: string;
  avatar?: string;                // 头像预设 ID 或短字符
  isolateHostPlugins?: boolean;   // 默认 false。仅 agy ACP 支持隔离本机自定义插件
  acpCommand: string;             // ACP 可执行命令或入口路径
  acpArgs: string[];              // 启动参数
  model?: string;                 // 默认模型
  effort?: EffortLevel;           // 默认思考深度
  speedTier?: SpeedTier;          // 默认速度档位
  rolePrompt: string;             // 角色定位与行事习惯（append 注入）；可为空字符串
  profileVersion: number;         // rolePrompt 变更时 +1，触发新开 ACP 会话
  defaultAccess: RoleAccess;      // 兼容旧配置，作为自动分派的偏好；实际权限由当前回合决定
}

export interface RoomRoleOverride {
  roomId: string;
  roleId: string;
  model?: string;                 // 仅对当前 Room 生效，不修改全局 RoleProfile
  effort?: EffortLevel;
  speedTier?: SpeedTier;
}

export type RoomStatus =
  | "idle"
  | "discussing"                  // 一个或多个只读/实验角色运行中
  | "coding"                      // 单个受控写者在任务 worktree 编码/测试中
  | "auditing"                    // 审计角色基于只读快照检查 diff
  | "awaiting_approval"           // 等待方案确认，或兼容保留的额度、返工暂停状态
  | "paused"                      // 人类质疑插话或主动暂停，保留现场等说“继续”
  | "interrupted_on_restart"      // 守护进程异常重启后，汇报现场等人类说“继续”
  | "stopping"                    // 正在执行 L1/L2 停止
  | "needs_check";                // 极端情况下子进程退出状态无法确认，锁定写权

export interface GitSnapshot {
  head: string;
  worktreeTree: string;
  indexTree: string;
}

export interface CommandSpec {
  command: string;
  args: string[];
  timeoutMs?: number;
}

// P2 工作区设置在注册后由操作者显式保存。
export interface WorkspaceSettings {
  symlinkFiles?: string[];
  setupCommand?: CommandSpec;
  opener?: "system" | "code" | "agy";
}

export interface TaskState {
  roomId: string;
  mandateEpoch: number;           // 每次 Stop / 暂停插话 / 修改方案 +1
  activePlanVersion: number;      // 0 表示直接口头开工（如“修这个 bug”）
  activePlanSummary: string;      // 当前生效方案与人类补充硬约束
  pendingPlan?: PendingPlan;      // 当前 epoch 的牵头方案草稿
  planApproval?: "confirm" | "delegated";
  toolPolicy?: "full_auto" | "ask_unknown" | "auto_deny"; // 缺省 full_auto，个人全自主仅守越界写/推送/只读改文件底线
  taskBranch?: string;            // 如 "feat/fix-empty-export"
  worktreePath?: string;          // 独立任务工作目录路径（基于 HEAD 创建）
  baseCommitSha?: string;         // 拉出任务分支时的 HEAD commit
  lastShadowTreeSha?: string;     // 本轮编码前的零侵入无损快照 tree sha
  lastTestCommand?: string;
  lastTestExitCode?: number;
  lastAuditedTreeSha?: string;    // DD 最近一次通过审计时对应的代码树 sha
  finalCommitSha?: string;        // DD 验收通过后 CC 打出的本地 commit
  consecutiveStallCount: number;  // 连续无新进展返工计数（>=2 触发熔断）
  activeWriterRoleId?: string;
  pauseReason?: string;
  writerRoleId?: string;
  auditRoleId?: string;
  taskSourceEventId?: number;     // 任务续写时复用原始图片与路径引用
  setup?: { status: "running" | "passed" | "failed" | "interrupted"; exitCode?: number; detail?: string };
  discussionResume?: { sourceEventId: number; roleIds: string[] };
  test?: CommandSpec;
  experiment?: CommandSpec;
  turnSnapshot?: GitSnapshot;
  stoppedSnapshot?: GitSnapshot;
  ownedProcessIds?: number[];
}
```

M1 将任务的作者、审核者、验证命令以及回退所需的 `turnSnapshot` 和 `stoppedSnapshot` 持久化到 `task_state_json`。快照为 `{ head, worktreeTree, indexTree }`，分别记录开工时提交、工作目录 Git tree 和真实暂存区 Git tree。停止后记录现场快照，回退请求须提交该快照，且回退前再次核对 HEAD、工作区与暂存区。现场变化返回 `409`，保留现状。审计通过后按被审核的 tree 创建本地提交并以旧 HEAD 为条件更新任务分支。服务在启动 ACP 或验证命令前持久化它拥有的进程组 ID，守护进程异常退出时由 IPC 断连触发子级清理。重启后只探测已记录进程组的存活状态，确认退出前拒绝继续。

---

## 2. SQLite 存储契约（使用 Node 内置 `node:sqlite`）

数据目录默认位于用户主目录 `~/.myharness/data.sqlite`（支持环境变量 `MYHARNESS_DATA_DIR` 覆盖，方便测试隔离）。

### 核心表结构
1. **`workspaces`**：`(id PK, name, repo_root UNIQUE, default_branch, created_at, settings_json)`。旧库增加可空 JSON 列，缺省未配置映射和初始化命令。
2. **`roles`**：全局角色配置表（对应 `RoleProfile` 字段 + `updated_at`）。旧库缺少字段时增补可空 `avatar TEXT` 与 `isolate_host_plugins INTEGER` 列。
3. **`rooms`**：`(id PK, workspace_id FK, title, status, mandate_epoch, active_plan_version, task_branch, worktree_path, base_commit_sha, task_state_json, created_at, updated_at)`
4. **`room_role_sessions`**：`(room_id, role_id, acp_session_id, cwd, profile_version, override_json, last_seen_event_id, session_status, updated_at, PRIMARY KEY(room_id, role_id))`，其中 `cwd` 用于识别可恢复的 ACP 会话。
5. **`events`**（Append-only 真相源）：
   `(id INTEGER PK AUTOINCREMENT, room_id FK, workspace_id FK, seq, kind, actor_type, actor_id, mandate_epoch, content_text, payload_json, created_at)`
   - `kind` 枚举：`human_message` | `agent_message` | `attachment_notice` | `plan_proposed` | `plan_adopted` | `tool_denied` | `direct_start` | `experiment_result` | `handoff_queued` | `code_snapshot` | `test_result` | `audit_verdict` | `commit_created` | `approval_requested` | `approval_resolved` | `paused` | `stopped` | `quota_exhausted` | `model_switched` | `restart_detected` | `worktree_missing` | `memory.updated` | `memory.undone` | `agent_silent` | `checkpoint.created`
6. **`plans`**：`(id PK, room_id FK, version, source_event_id, summary_md, constraints_json, status, created_at)`
   - `status`: `draft` | `active` | `superseded`
7. **`memory_items`** + **`memory_fts`**（跨聊天与文档检索）：
   - `memory_items`: `(id INTEGER PK AUTOINCREMENT, workspace_id FK, room_id, source_event_id, source_kind, title, raw_text, indexed_text, file_refs_json, created_at, scope, doc_id, section_path, section_order, summary)`。
   - 原表增量迁移，已有行保留 ID、来源和 FTS 条目，`scope` 默认 `workspace`。全局记忆使用保留工作区 ID `__global__` 满足外键，此工作区不暴露于工作区 API。
   - `knowledge_docs` 保存文档 ID、作用域、所属工作区/房间、标题、摘要、标签、可选规范化源路径和导入根、内容身份及更新时间。源文件在同一作用域和工作区内按规范化路径识别。删除文档级联删除切片并触发现有 FTS5 删除触发器。
     - `source_kind`: `plan` | `experiment` | `audit` | `conclusion` | `imported`
   - `memory_fts`: `CREATE VIRTUAL TABLE memory_fts USING fts5(indexed_text, content='memory_items', content_rowid='id', tokenize='unicode61');`
   - **中文检索强制规则（已实测）**：写入 `indexed_text` 与构造查询词前，必须经过统一的 `tokenizeForMemory(text)` 函数：
     - 保留所有 ASCII 标识符/报错词（转小写）；
     - 对连续 CJK 汉字串同时输出 **1-gram（单字）与 2-gram（双字滑动窗口）**（例如 `"导出空表时会报错"` → 含 `"导出 出空 空表 表时 时会 会报 报错"`）；
     - 单字按单字匹配，两字及以上按顺序匹配相邻 bigram。三字词 `"出空表"` 用 FTS5 短语 `"出空 空表"`，避免把正文中分散出现的双字词拼成命中；
     - 检索时严格带上 `workspace_id = ?` 过滤，返回命中的 `memory_items` 连同 `room_id` 与 `source_event_id` 供 UI 点击跳回原话。
   - M3 按 `(workspace_id, source_event_id, source_kind)` 幂等写入已发生的审计、成功交付和实质性讨论结论。审计与交付的来源分别为 `audit_verdict` 和 `commit_created`，讨论结论的来源为已结束的 `agent_message`。
8. **`workspace_tool_grants`**：`(workspace_id FK, grant_key, label, created_at, PRIMARY KEY(workspace_id, grant_key))`。MCP 信任按服务名（如 `mcp:agy-fast_fast`），命令信任按复查过的字面量前缀。每次调用先检查硬拒规则，再查信任。

---

## 3. 房间状态机与关键硬规则

### 状态流转不变量
1. **Epoch 防诈尸**：任何派单、权限响应、子角色完成回调均携带发起时的 `mandateEpoch`。回调到达时若 `callbackEpoch !== room.mandateEpoch`，**只写入 `events` 归档，严禁修改 `room.status` 或触发下一棒**。
2. **单写者互斥**：同一 `worktreePath` 同一时刻最多 1 个角色处于可写 `coding` 状态；多个 `discuss` 角色可并发只读或各自在独立的临时实验 worktree 运行。
3. **两种开工授权**：
   - 路径 A：人类点气泡 `[采纳为方案]` 或明确批复方案 → 生成 `Plan vN` 并置为 `active`，解锁 `coding`。
   - 路径 B：人类直接下达明确修复指令（如 `@CC 修掉导出空表报错，补个测试`）→ 写入 `direct_start` 事件，直接创建任务分支与 worktree 解锁 `coding`。
4. **精准暂停**：处于 `coding` 时，明确停止写手或显式提交 `interrupt` 才递增 `mandateEpoch` 并取消写手。显式 `interrupt` 可在停止后安排只读复核，默认等待操作者说“继续”。普通 `@其他角色` 走 V7 并行旁聊。
5. **交付闭环**：`DD` 审计时控制面强制把真实 `git diff --stat`、文件清单、测试命令与退出码注入 `DD`；`DD` 标明“存在既定要求漏项”时自动交回 `CC` 补齐再复审（连续 2 轮同一问题无进展则熔断停在 `awaiting_approval`）；`DD` 通过后校验当前树哈希与 `lastAuditedTreeSha` 一致，再由 `CC` 在任务分支打本地 `git commit`，默认不执行 `git push`。
6. **关网页与重启**：WebSocket 断开不改变 `RoomStatus`（后台照常运行）；进程重启启动时将所有处于 `discussing / coding / auditing / stopping` 的房间批量置为 `interrupted_on_restart`，写入 `restart_detected` 现场核对摘要，等待人类发“继续”。
7. **牵头与熔断**：以 `@aa 拉着 @bb…`、`@aa 牵头…` 或 `@aa 可以，你指挥 @bb 去做吧` 发起接力。直接指挥句只咨询其明确点名的目标，后文的其他点名不会自动加入咨询。`@aa @bb 各自独立分析` 仍并行。写入须由人类在同一条消息明确安排不同的作者和审计者，例如 `安排 @cc 改、@dd 查`。指挥官可兼任只读审计，例如 `@aa 你负责审计，指挥@bb 去落地实现`。指挥官须通过交棒派出下一位咨询角色或已授权的作者。咨询结束后回到指挥官，交付通过后由指挥官汇总。ACP 工具调用只登记当轮实例的下一棒，调度器在该回合结束后重新核对 epoch 再执行。房间事件记录已解析的交棒与写入授权；若开工前暂停，继续时从指挥官和新 epoch 起步。审计以 `AUDIT_MISSING: 问题标识 | 详情` 标明可返工缺项。相同问题连续两轮工作树无变化，或收到第五轮未通过审计时进入待确认。不能识别的结论也等待确认。
8. **停止单回合**：按当前任务的 turnId 停止目标 ACP 回合，撤销该回合的审批和交棒，归档 `stopReason: "cancelled"`。并行讨论其他回合继续。停止写手后保留工作树并进入暂停，可人工继续。全部停止仍撤销当前房间的 epoch。

---

## 4. ACP 统一适配器接口（`packages/server/src/acp`）

```ts
export interface AcpCapabilitiesNormalized {
  supportsLoadSession: boolean;
  systemPromptStrategy: "standard_session" | "antigravity_meta" | "first_turn_block";
  supportsModes: boolean;
  supportedConfigKeys: string[]; // 如 ["model", "effort", "speed"]
  supportsMcpHttp: boolean;
  supportsImages: boolean;          // initialize.agentCapabilities.promptCapabilities.image
}

export interface AcpConfigOptionView {
  id: string;
  key?: "model" | "effort" | "speed" | "mode";
  name: string;
  category?: string;
  currentValue: string | boolean;
  options: Array<{ value: string | boolean; name: string }>;
}

export interface AcpAdapter {
  readonly pid: number | undefined;
  start(): Promise<AcpCapabilitiesNormalized>;
  createOrLoadSession(opts: {
    sessionId?: string;
    cwd: string;
    rolePrompt: string;
    mode?: "readonly" | "edit";
    model?: string;
    effort?: EffortLevel;
    speedTier?: SpeedTier;
    mcpServers?: Array<
      | { name: string; command: string; args: string[]; env?: Record<string, string> }
      | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> }
    >;
  }): Promise<{ sessionId: string; configOptions: AcpConfigOptionView[] }>;
  configure(sessionId: string, settings: {
    mode?: "readonly" | "edit";
    model?: string;
    effort?: EffortLevel;
    speedTier?: SpeedTier;
  }): Promise<AcpConfigOptionView[]>;
  prompt(opts: {
    sessionId: string;
    text: string;
    images?: Array<{ mimeType: ImageMimeType; data: string }>; // ACP image content blocks
    onEvent: (ev: AcpStreamEvent) => void;
    onPermissionRequest: (req: AcpPermissionRequest) => Promise<"allow" | "deny">;
  }): Promise<{ stopReason: string; finalText: string }>;
  cancel(sessionId: string): Promise<void>;
  forceKillTree(): Promise<{ verifiedExited: boolean }>;
}
```

### M0 实测的 ACP v1 字段

探针用 SDK 2.12.0 的 v1 客户端直连 stdio。`supportsLoadSession` 读自 `agentCapabilities.loadSession`。`agentCapabilities.sessionCapabilities.systemPrompt` 为对象（包括 `{}`）时支持标准追加，`session/new` 和 `session/load` 发送 `systemPrompt: { mode: "append", content: [{ type: "text", text: rolePrompt }] }`。两种追加能力都未声明时使用首轮 `<role_profile>`，实测的三个适配器都声明了追加能力。

| 适配器 | 角色 Prompt 与配置 | macOS 真机结果 |
| --- | --- | --- |
| `agy acp` 1.5.21 | 握手声明 `_meta.antigravity.systemPrompt.append: true`，会话请求用同路径的字符串填入角色内容。配置 ID 为 `model`、`thought_level`。`_meta.antigravity.tier` 是订阅档位，当前会话未公布速度选项。 | 模型返回只在角色 Prompt 内提供的随机口令。流式输出期间取消返回 `cancelled`。重启适配器后 `session/load` 重放历史并续聊。 |
| `codex-acp` 2.13.0 | 标准文本 `append`。配置 ID 为 `model`、`reasoning_effort`、`fast-mode`。速度为布尔项，探针在 `clientCapabilities.session.configOptions.boolean: {}` 下验证。 | 三项配置可写，模型切换会刷新默认思考档位。角色口令、流式取消、重启后 `session/load` 并续聊均通过。 |
| `claude-agent-acp` 0.114.0 | 标准文本 `append`，额外声明 `mode.override`。配置 ID 为 `model`、`effort`、`fast`，速度为布尔项。 | 握手、携带追加 Prompt 的 `session/new` 和三项配置写入通过。模型请求返回 `-32000 Authentication required`，独立 CLI 同样出现 OAuth 错误。角色回复、流式取消和实际加载续聊待 Claude 登录可用于模型请求后验证。 |

配置以 `session/new` 或 `session/load` 返回的 `configOptions` 为入口，`session/set_config_option` 用实际 `configId` 和选项值。布尔值请求带 `type: "boolean"`，用响应中的 `configOptions` 替换旧列表。M1 在切模后校验并应用该模型公布的思考档位，保留适配器原始选项 ID（例如 Codex 的 `ultra`）。`speedTier` 映射到适配器公开的值。声明了不支持的选项时报告错误，保留人工切模入口。协议形状和供应商扩展可参见 [ACP v1 会话设置](https://agentclientprotocol.com/protocol/v1/session-setup)及 [Antigravity CLI 变更记录](https://prod-20251121t222213-dot-gweb-jetski.appspot.com/docs/changelog)。

Codex 的关联 MCP 审批可能只发送调用 ID、类型和状态。客户端用同一回合、同一调用 ID 的早先工具事件补齐描述，操作员授权只选择一次性允许选项。

权限按当前回合与实际工作目录判断。已绑定的内置 MCP、可确认范围的读取、持锁编辑、已校验的只读 Git / rg 和本地验证直接放行。只读回合的命令执行须通过 Git / rg 检查，操作者已授权的实验通过独立沙箱 MCP 执行。越界、`.git`、只读变更和远端外发请求硬拒并记 `tool_denied`。`ask_unknown` 和 `auto_deny` 还校验命令白名单，并自动放行参数受控的测试，以及与 `HEAD` 的 `package.json` 一致的项目脚本。ACP 权限请求可携带同回合的变更文件和类型。

`pnpm --filter` 在工作树根精确选择一个无歧义的包，接受已知脚本简写或 `run <knownScript>`。目录从当前 `pnpm-workspace.yaml` 的相对路径和单层 `目录/*` 解析，目标包、本地依赖和已安装依赖的链接都须留在工作树内。受信任的脚本及其前后置 hook 与目标包的 `HEAD` 清单核对。

角色启用 `isolateHostPlugins` 时，`agy acp` 启动参数使用 `--include-default-customizations=false`，并将 `--gemini-dir` 指向 daemon 数据目录下该角色的独立配置目录。实测 `agy` 1.5.21 仅关闭默认自定义项时仍会加载宿主的 `agy-fast` 插件。该适配器的扁平只读 ACP 工具名 `mcp_agy-fast_fast_batch_search`、`mcp_agy-fast_fast_quick_outline` 与 `mcp_agy-fast_fast_read_slices`（`kind: "other" | "search" | "read"` 且匹配工作目录作用域）会映射至 `mcp:agy-fast_fast`，编辑或命令执行类工具（如 `apply_edits` / `run_checks`）仍按未信任处理且在只读模式下硬拒。改变开关会更新 `profileVersion`，使旧会话失效。工具被拒或已报告的工具全部失败后，如果 ACP 以 `end_turn` 返回空白正文，`agent_message.payload.emptyFailure` 记录 `{reason: "tool_denied" | "tools_failed", deniedTools: [{label, grantKey?}]}`，该回合按失败结束，不继续自动派单或形成结论。

AGY 只读信任校验显式 `cwd`，并核查 `queries[].path`、`paths`、`outlines`、`slices[].path` 和 `lineRanges` 中的路径。批量搜索支持文本、正则、glob 和模糊搜索；Git 查询模式、未声明的参数形状与伪装成读操作的变更工具直接拒绝。

只有通过 session/load 复用已保存的 ACP 会话时，房间上下文才从角色上次已读事件继续。新建会话从零游标构造同一长度上限的房间历史窗口，包含该角色自己之前的回复。

同一房间的 HEAD 和工作区快照一致时，讨论复用其只读副本。角色在该副本上且 profileVersion 一致时使用 session/load。写入和审计交付继续按各自工作目录与快照启动。角色追加指令声明 myHarness 房间内的角色身份、授权和 MCP 协作范围。

P1 ACP 池按房间、角色、真实 cwd、角色版本及有效模型/effort/速度复用进程，读写模式作为额外隔离维度。池默认最多 6 个进程，优先淘汰最久未使用的空闲项，全部忙时等待可用槽位。空闲 10 分钟后回收。可通过 `MYHARNESS_ACP_POOL_MAX` 和 `MYHARNESS_ACP_POOL_IDLE_MS` 配置，两者均为正整数，空闲毫秒数上限为 2147483647。成功回合仅在适配器声明 `session/load` 且工作目录可复用时保留进程。停止、改配置与工作目录切换使对应进程失效，异常退出和 daemon 关闭同样进行进程树核查。热会话通过 `session/load` 绑定新 MCP 令牌及当轮 epoch 和权限，轮外请求拒绝。进程未确认退出时维持 `needs_check` 和现有写保护。角色正在运行时，修改影响 ACP 的角色配置会返回 409。清除有效显式设置并恢复适配器默认值时，使用新会话并重新注入房间历史窗口，避免旧会话沿用该设置。

### 内置 MCP 工具（`myharness-mcp`，通过 ACP `mcpServers` 注入）

AGY 热加载时可能保留旧 MCP 工具并生成冲突别名。myHarness 为每个 AGY 回合绑定唯一服务名和令牌，提示词指定当前服务。权限只接受当前服务的精确名称和内置工具名，支持单下划线、Claude 的双下划线和结构化 MCP 标识。旧名称与冲突别名直接拒绝。委派工具仅允许已授权的 Leader 回合使用，各房间权限策略均执行此门禁。
- `propose_handoff({ target_handle, task_summary, check_requirements? })` → **非阻塞返回 `{ queued: true, handoffId }`**，调用方随即结束本轮 Turn，由顶层状态机拉起目标角色。入队事件记录来源、目标与 epoch，一轮最多接受一棒。
- `delegate_readonly_batch({ tasks: [{target_handle, task_summary}] })` → `{queued: true, count}`。每批 1–4 个不同的非 Leader 角色，Leader 回合结束后并发只读调查。所有回合结算后向 Leader 返回带状态的结论。
- `delegate_execution({ writer_handle, auditor_handle, plan_summary, check_requirements? })` → `{queued: true}`。两角色必须存在且彼此不同。回合结束后记录 `plan_proposed`，按确认或放权门禁进入同一单写者和审计提交链路。审计通过后交回 Leader 汇总。

V5 编排工具只在有权进行编排的 Leader 回合公布和放行，每回合只接受一次。子回合与最终汇总不能派发。花名册使用 `<team_roster>` 提供其他角色的 handle、名称、模型和最多 120 字角色说明。每次请求最多六波，排队及回收均核对当前 epoch，达到上限仍需下一波时进入 `awaiting_approval`。同一房间同一 `(repoRoot, head, tree)` 复用只读副本。每份子回合报告保留换行与 Markdown，最多 4000 字。批次入队用 `handoff_queued` 记录目标、摘要和波次。单回合 Stop 只结束目标只读子任务，全局 Stop 作废所有待执行工作。
- `search_project_memory({ query, limit? })` → 转发到 `search_memory` 的工作区作用域，返回原有字段 `{ id, roomId, sourceEventId, sourceKind, title, snippet, createdAt }[]`。
- `get_memory_source({ event_id })` → 返回对应原始消息上下文。
- `list_knowledge_index({ scope?, limit? })` → 返回 `KnowledgeDocIndex[]`，只含 `docId`、`scope`、`title`、`sectionCount`、`summary`、`tags` 和 `updatedAt`。
- `search_memory({ query, scope?, limit? })` → 返回 `ScopedMemoryHit[]`，包含来源定位、作用域、文档和章节 ID、标题路径及片段。
- `read_memory_section({ item_id?, doc_id?, section_path? })` → 返回 `MemorySectionResult`。`item_id` 读取单项，`doc_id` 返回目录，`doc_id` 加 `section_path` 返回匹配的首个切片。每次返回的序列化结果最多 32 KiB，截断用 `truncated` 标记。重复标题或长章节的其他切片可通过 `sectionId` 单独读取。

V4 MCP 的作用域过滤支持 `all`（默认）、`room`、`workspace`、`global`，默认 20 项，最多 50 项。工作区及房间从真实 ACP 回合绑定。工作区记忆仅对本工作区可见，房间记忆仅对本房间可见，全局记忆对各房间可见。未知或越权 ID 使用相同的未找到响应。旧工具 `search_project_memory` 和 `get_memory_source` 保留参数、响应及原工作区权限。
- `run_experiment_in_sandbox({ description, command })` → 在隔离临时 `git worktree` 中执行并返回退出码与截断输出，结束后自动清理副本并写入 `experiment_result` 事件与项目记忆库。只读回合可自主运行可验证的本地 Git 静态检查，例如 `git show HEAD:relative/path`、`git ls-files`、`git diff --stat`。自主检查使用 Git 对象和暂存快照，可执行项目脚本仍需人类预授权的确切 argv。

---

## 5. 前后端通信契约（HTTP + WebSocket）

### REST API（前缀 `/api`）
- `GET/POST /api/workspaces`：列出/注册本地 Git 仓库工作区
- `PATCH /api/workspaces/:wsId`：更新 `WorkspaceSettings`，省略字段保留，`setupCommand: null` 清除命令。
- `POST /api/workspaces/:wsId/open`：接收 `{worktreeId?}`，只打开该工作区的注册仓库或已验证的任务工作树，按工作区的 `opener` 选择系统打开器、`code` 或 `agy`。无需传入客户端路径或命令。
- `GET /api/workspaces/:wsId/worktrees`：返回 `ManagedWorktree[]`，包含 ID、路径、分支、HEAD、状态与关联房间。只纳入 Git 注册、所有权和目录均一致的持久任务工作树。
- `GET /api/workspaces/:wsId/branches`：只读列出主仓库本地分支，返回 `{defaultBranch, current?, branches: string[]}`。`current` 是当前检出的本地分支；命令使用隔离 Git 环境变量，不经过 shell。
- `DELETE /api/workspaces/:wsId/worktrees/:id`：接收 `{expectedHead, confirmDirty?}`，清理已完成或废弃且无活跃进程的工作树，保留分支与记录。脏工作树二次确认后移至 daemon 同卷归档，返回 `{id, removed, archivePath?}`。
- `GET /api/workspaces/directories?path=<绝对路径>`：工作区选择器列出当前目录的可见子目录和 Git 标识，默认浏览用户主目录。返回 `{path, name, parent?, isRepository, entries:[{name,path,isRepository}], shortcuts:[{label,path}]}`，选择结果仍由注册接口验证。
- `GET/POST/PUT /api/roles`：全局角色增删改查（含 Agent、模型、effort、速度、Prompt）
- `DELETE /api/roles/:roleId`：删除未被运行任务或待续写任务使用的角色及其会话配置。历史事件保留原 actorId。
- `GET /api/roles/presets`：返回本机角色预设 `[{id, label, acpCommand, acpArgs}]`。可用 ID 为 `agy`、`codex-acp`、`claude-agent-acp`，npm 适配器使用已安装的 Node 入口。
- `GET /api/roles/presets/:presetId/options?model=<模型 ID>`：返回 `{configOptions}`，通过所选预设的临时 ACP 会话读取模型、思考深度和速度选项。传模型 ID 时先切换该屏选中的模型，再返回其可用选项。探测只连接预设，不发送模型消息或接触项目目录。成功结果按预设和模型短期缓存，`refresh=1` 强制重拉。
- `GET/POST /api/workspaces/:wsId/rooms`：列出/新建任务房间
- `GET /api/rooms/:roomId`：获取房间状态（`TaskState`、活跃方案、最近 60 条事件和分页标记、角色会话状态、当前任务 Diff 摘要）
- `GET /api/rooms/:roomId/diffs?source=task|working_tree|branch&ref=<本地分支>`：只读对比源。`task` 返回当前房间任务 Worktree 相对 `baseCommitSha` 的 Diff，支持行内批注；`working_tree` 返回主仓库工作目录（暂存与未暂存）相对 `HEAD` 的 Diff；`branch` 返回主仓库默认分支（或 `HEAD`）与所选本地分支的三点 Diff。响应为 `DiffSourceResult`：`{source, base, target, stat, files, patch, reviewable}`。`ref` 仅用于 `branch`，先经 `check-ref-format --branch` 与 `--end-of-options` 校验，只接受本地分支名，拒绝选项注入与任意 rev 表达式。非 `task` 源 `reviewable: false`。
- `POST /api/rooms/:roomId/task/reset`：无活跃任务时清空任务上下文并回到 `idle`。保留房间设置、聊天历史和记忆，递增 `mandateEpoch` 并广播空 `diff.updated`。若现存任务工作树包含未交付改动，返回 `409`。目录已从磁盘删除时允许解绑。
- `GET /api/rooms/:roomId/delivery/preflight`：对已审计的 `finalCommitSha` 和工作区默认分支执行 `git merge-tree` 预检，返回 `DeliveryPreview`（两端提交、合并方式、冲突路径）。
- `POST /api/rooms/:roomId/delivery/merge`：接收 `{expectedDefaultHead, expectedTaskHead}`，重复预检并核对两端 ref、索引、默认分支检出状态与主目录现场，只在条件仍满足时执行本地快进或普通合并。冲突或现场变化返回 `409`，保留未提交改动。
- `GET /api/rooms/:roomId/files?source=repo|task&path=<相对目录>&root=<预期根目录>` 与 `/files/content`：只读目录与源码预览，返回共享 `RoomFileDirectory` 或 `RoomFileContent`。根只能是已注册仓库或受管任务 worktree。拒绝越界、Git 元数据、嵌套仓库、符号链接、硬链接和忽略路径。源码只读 UTF-8 文本，限制 256 KiB。
- `GET /api/rooms/:roomId/files?source=repo|task&query=<子串>`：返回 `RoomFileSearch`，用同样的可见性边界查找仓库相对文件路径，结果有界。文件引用的 `{source, path}` 在发送时重新校验。
- `PATCH /api/rooms/:roomId`：用 `{title?, toolPolicy?, leaderRoleId?, leaderAutoApprove?}` 修改房间设置。Leader ID 须对应现有角色，`null` 清除，`leaderAutoApprove` 默认关闭。更换 Leader 时须显式重新开启自动采纳。执行中或有待确认方案时变更 Leader 设置返回 `409`。
- `DELETE /api/rooms/:roomId`：删除房间及关联事件、记忆与会话。运行中、清理状态无法确认或存在未提交工作区变更时拒绝，已提交分支仍可访问。
- `POST /api/rooms/:roomId/messages`：发送人类消息（支持 `@handle`、直接开工、暂停质疑或回复“继续”）
- `GET /api/rooms/:roomId/attachments/:attachmentId`：返回该房间已登记的附件原图。使用同源门禁、服务端确定的 MIME 和不可猜测的 ID。
- `POST /api/rooms/:roomId/plans/adopt`：采纳某条消息为 `Plan vN`。请求可传非空 Markdown `summary` 和补充硬约束。省略 `summary` 时使用原话。采纳后的摘要写入方案、置顶任务状态和项目记忆，`sourceEventId` 仍指向原话。
- `POST /api/rooms/:roomId/stop`：触发 0ms 撤权 + 三段式停止
- `POST /api/rooms/:roomId/turns/:turnId/stop`：请求停止单个运行回合。成功返回 `{turnId, stopReason: "cancelled"}`，目标不存在或已结束时返回 404。
- `POST /api/rooms/:roomId/revert-turn`：将当前任务目录安全退回至本轮编码前影子快照（先校验是否有人类手改冲突）
- `POST /api/rooms/:roomId/roles/:roleId/override`：本聊天临时切换模型/effort/速度（不改全局默认）
- `POST /api/rooms/:roomId/approvals/:approvalId`：接收 `{decision: "allow" | "deny", scope?: "once" | "workspace"}`。`workspaceScopeAvailable: true` 表示待批请求可持久化工作区信任。
- `GET /api/workspaces/:wsId/tool-grants`：返回当前工作区的 `[{workspaceId, grantKey, label, createdAt}]`。
- `DELETE /api/workspaces/:wsId/tool-grants?grantKey=…`：撤销当前工作区指定的信任，返回 `{grantKey, deleted}`。
- `POST /api/rooms/:roomId/turns/:turnId/retry`：接收 `{trustGrantKey?}`，重试已清理子进程的失败回合，成功返回 `202 {turnId}`。信任键必须来自该回合的合规拒绝记录。重试以原角色、原提示和现行 epoch 继续，重试前不运行后续步骤。Stop 或守护进程重启作废待重试回合。房间快照包含 `retryableTurnIds`。
- `POST /api/workspaces/:wsId/memory/import`：手动导入外部旧对话片段
- `GET /api/memory?scope=…&workspaceId=…&roomId=…&query=…&limit=…&offset=…`：无查询时返回 `{docs: KnowledgeDoc[]}`，搜索时返回 `{hits: ScopedMemoryHit[]}`。可选分页参数，默认 20 条，最多 100 条。
- `GET /api/memory/section`：接受相同的工作区/房间上下文和 `itemId` 或 `docId`（可加 `sectionPath`），返回受限的 `MemorySectionResult`。
- `POST /api/memory/notes`：接收 `{scope,workspaceId?,roomId?,title,text,tags?}`，返回创建的 `KnowledgeDoc`。工作区和房间层须提供对应上下文，房间须归属于给定工作区。
- `POST /api/memory/import-path`：接收 `{scope,workspaceId?,path,tags?}`，作用域限 `workspace` 或 `global`。`path` 为用户选定的绝对路径，返回 `{imported,updated,unchanged,deleted}`。支持 `.md`、`.markdown`、`.txt` 和递归目录。
- `POST /api/memory/docs/:docId/resync`：通过查询参数传上下文，从原路径重读文档，返回相同的导入计数。源文件已删除时清除文档及切片。
- `DELETE /api/memory/docs/:docId` 和 `DELETE /api/memory/items/:id`：通过查询参数传上下文，删除相应文档或单个切片/条目。成功返回 `{deleted: true}`，所有删除同步更新 FTS5。

目录递归最多 16 层、检查 4096 项、导入 256 个文件。单文件或粘贴内容最多 512 KiB，一次目录最多 8 MiB。拒绝 Git 元数据、越出已选根的路径、符号链接及硬链接文件、非 UTF-8 和二进制。扫描成功才核对该导入根内已删除的源文件，路径未变且内容未变时保留切片 ID。Markdown 在标题边界切节，超长段落二次切分，目录只返回摘要。HTTP 路由沿用 Host 与 Origin 门禁，未绑定房间的请求无法读写房间层。

M1 在回环地址提供 JSON API。工作区注册接收 `{name, repoRoot}`，角色创建和更新接收 `RoleProfile`（`id` 与 `profileVersion` 由服务决定，更新路径为 `/api/roles/:roleId`）。`rolePrompt` 必须为不含 `\0` 的字符串，允许为空；为空时只注入房间协作说明，不保留前导空行。新房间接收 `{title}`。消息接收 `{text, intent?, roleHandle?, auditHandle?, test?, experiment?, coordinatorHandle?, targetHandles?}`，其中 `intent` 可为 `discuss`、`start`、`interrupt`、`continue`、`coordinate`。省略时从正文与当前房间状态识别常见称呼和指令。计划采纳接收 `{sourceEventId, summary?, constraints?, roleHandle?, auditHandle?, test?, experiment?}`。命令形状为 `{command, args, timeoutMs?}`，直接传递 argv。覆盖路径接收 `{model?, effort?, speedTier?}`，暂停或等待批准后由人工发送「继续」。回退接收 `{expected: {head, worktreeTree, indexTree}}`。批准接口接收 `{decision: "allow" | "deny", scope?}`。记忆导入接收 `{title, text}`，`GET /api/workspaces/:wsId/memory?query=…` 可检索，`GET /api/workspaces/:wsId/events/:eventId` 返回命中记录的原话。

M2 的房间详情包含 `streamSeq` 和 `liveTurns`。前者是此次快照所包含的房间 WebSocket 游标，后者提供执行中的角色发言、思考和最近工具进度的有界缓冲。浏览器连接或重连时拉取快照，只追加游标之后的推送。已完成的正文由持久化事件提供，事件可附最近的 `activity: {thought, tool}` 供时间线展开。Vite 仅在确认请求来自本机前端同源后，才将 Origin 改写为 daemon 的回环源。

P1 消息可带 `attachments?: [{name, mimeType, data}]` 和 `fileReferences?: [{source, path}]`。`data` 是标准 base64。每条至多 3 张图片，每张最多 5 MiB，仅 PNG、JPEG、WebP、GIF，校验文件签名。原图写入 daemon 数据目录的 `attachments/<roomId>/<id>.<ext>`，人类事件只记录 `{id,name,mimeType,size}`。空正文和至少一张图片可发送为房间记录。每条至多 12 个文件引用，作为路径上下文注入实际回合。任务续写可从 `taskSourceEventId` 找回启动消息的附件与引用。适配器声明图片能力时原图随 ACP `session/prompt` 发送。缺少能力时，发送文字 prompt 前写入 `attachment_notice` 供界面展示，并向模型注明本次图片不可用。

V3 批量注册由 Web 对每个选中仓库调用现有注册接口。已注册项显示标记并可直接打开，部分失败时保留未成功项供重试。自然牵头在同一语句判定写入和审计授权。条件式、引用式与本轮明确只读的请求保持只读。先前语句中的写入提及不能与后文审计提及拼成开工授权。

P2 在新建任务工作树和操作者授权的物化实验中复制显式配置的仓库相对文件。跳过不存在项，拒绝 Git 元数据、越界和联接路径，不覆盖版本化文件。工作树私有 Git 元数据保存受保护路径清单，文件只读，快照、差异、审计提交、文件浏览与洁净工作树清理（`cleanOwnedWorktree` / `removeRoomWorktrees` / 实验工作树清理）排除这些受保护副本，删除前先恢复可写权限并安全移除副本，避免假脏态与 Windows `EPERM`。强制暂存受保护文件会阻止快照、清理或提交。只读讨论与审计副本以及索引级实验不复制这些文件。任务初始化命令仅在新建任务工作树时按显式 argv 运行一次，经进程监管、超时与 Stop 机制。只记录退出状态及安全摘要。命令失败暂停，修正后显式继续不会重跑初始化。工作区文件无法安全复制时，工作树进入待核对状态。

交付要求注册目录是已检出登记默认分支的完整主工作树。暂存区、已跟踪修改或可能被覆盖的未跟踪及忽略文件会阻止操作。无冲突的分叉生成双父提交。交付和清理拒绝会执行外部命令的本地 Git 过滤器或合并驱动配置。

清理只忽略登记后仍匹配文件身份与内容的原始只读副本。旧版仅保存路径的清单仍保护快照和预览，这些路径上的现有文件需要按脏态归档。不可信替换、已修改副本和其他用户文件继续按脏态处理。

Agent 完成事件可带 `payload.durationMs`。行级批注草稿含文件、变更侧、行号、代码和正文，操作者选择角色并发送，草稿栏提供「清空全部」一键清空当前房间批注。已交付且仍有工作树的批注草稿可携带 `reviewTaskHead`，请求在该已审计提交上继续修改。非直接开工意图（如自动模式下改为只读讨论）携带 `reviewTaskHead` 返回 `400` 并提示取消沿用提交。提交不符或工作树已清理时返回 `409`。接受后作废旧审计结果，保留同一任务分支并重新审计。浏览器后台且通知已授权时，当前房间的实时事件触发系统通知，顶栏支持静音。

M2 新创建的本地提交事件在 `payload.branch` 记录提交发生的任务分支，`contentText` 仍为完整 commit SHA。

没有写入任务的房间在暂停、重启中断或切模后发送「继续」时，用原先的讨论指令和角色继续只读讨论。

角色创建和更新可省略 `defaultAccess`，新角色缺省为 `discuss`，更新保留旧值。明确开工、采纳方案和只读复核可点名任意角色，自动分派仍参考旧角色偏好。讨论与审计回合按只读启动，编码回合在既有开工授权与单写者门禁下取得写权限。作者与审核者仍须分别指定或由系统选取不同角色。

V1 消息可显式传入 `intent: "coordinate"`、`coordinatorHandle` 和有序的 `targetHandles`。需在本次接力中写入时，须用 `roleHandle` 指定目标名单中的作者，并用 `auditHandle` 指定另一位角色。审计者可以是指挥官或名单中的其他目标。识别支持「可以，@aa 你指挥 @bb」「@aa 交给 @bb 做」「@aa 好的，让 @bb 负责」和「@aa 你负责代码审计，指挥@bb 去落地实现」。角色 handle 允许汉字、英文字母、数字、下划线和连字符，首字符为汉字、字母或数字。点名跳过邮箱和代码区域。

角色更新省略 `avatar` 或 `isolateHostPlugins` 时保留原值。传 `avatar: null` 清除头像。工具审批默认 `once`，也可选择可用的工作区信任。

V2 的 `agent.chunk` 可附 `toolUpdate`，包含 ACP 工具调用 `id`、`updatedAt`，以及适配器给出的 `title`、`kind`、`status` 和 `locations` 路径。以 ID 合并更新，状态可为 `pending`、`in_progress`、`completed` 或 `failed`。活跃回合的 `toolActivity` 和终态消息的 `activity.toolActivity` 保存最近 30 项工具记录。旧的 `activity.tool` 纯文本记录继续可读。工具展示字段不含 ACP 原始命令输入或输出。

牵头交付在开启写权限前用指挥官交棒的摘要生成 `plan_proposed`。默认在 `TaskState.pendingPlan` 记录草稿、原始请求、作者、审计者和 epoch，等待采纳。普通「继续」无法打开写权限。消息可显式给出 `planApproval: "delegated"` 或由操作员在同一条指令中说「可放权」，让本次已授权的牵头交付自动采纳方案。对正在等待的方案，可回复「可放权」，也可同时补充「但不许……」等限制，补充内容写入方案约束。显式直接开工沿用已有入口。放权仍要求作者与审计者分别明确，原始人类要求保留在方案和角色上下文中。停止或替换任务作废待确认方案。执行中 `TaskState.planApproval` 表示方案确认方式。

新房间默认使用 `full_auto`，按当前回合自动放行未触碰只读、目录范围、Git 元数据或远端外发边界的工具。`ask_unknown` 先查工作区信任，再询问操作者。`auto_deny` 直接拒绝无信任的未知请求。工作区信任不会覆盖硬拒规则，也不会随方案放权自动授予。

房间快照提供当前可继续的 `continueTarget: {roleIds, action: "code" | "discuss"}`。单独的挂起编码任务由现有作者和任务分支标识。只读讨论启动时用可选 `task_state_json.discussionResume: {sourceEventId, roleIds}` 记录原始人类请求和当次角色。讨论成功完成后清除该指针，保留已挂起编码任务。明确的 `{intent: "continue", roleHandle}` 指定要恢复的角色。同一角色同时有编码和只读讨论待恢复时，可用 `continueAction: "code" | "discuss"` 指定恢复范围。前端发送前和控制面接收时使用共享 `resolveMessageRoutePreview`，同样的消息、房间状态与角色表产生同一意图、执行者和校验结果。

设有 `TaskState.leaderRoleId` 的房间可由共享路由返回 `{kind: "leader", leaderRoleId, planApproval}`。显式点名其他角色、用户选择的消息模式、继续、放权与暂停质疑沿用原有路由。首条消息的「可放权」或房间 `leaderAutoApprove` 可自动采纳方案。明确的只读要求阻止执行，明确要求先确认时优先使用人工确认。Leader 默认先形成待确认草稿。没有派发时以正文结束。已有未完成写任务时可调查，原写手的任务仍保留。

### WebSocket 推送事件（`/ws?roomId=...`）
统一包络：`{ type: string, roomId: string, seq: number, ts: number, payload: unknown }`
- `room.state_changed`：`TaskState`、`RoomStatus`、`hasActiveJob` 和可选 `continueTarget` 快照更新。
- `event.appended`：新增持久化事件（聊天消息、采纳方案、实验结果、commit 等）
- `agent.chunk`：流式增量输出（`{ roleId, turnId, channel: "text" | "thought" | "tool", delta, startedAt?, configOptions? }`），首个分片携带回合开始时间与实际配置。
- `diff.updated`：任务工作区最新变更文件列表与统计，任务重置时推送空结果。
- `event.appended` 内的 `worktree_missing`：任务目录缺失时记录一次系统提示。只读对话从已注册仓库的 HEAD 获取快照。
- `turn.retries_changed`：`{retryableTurnIds}`，可重试的空回复失败回合。
- `approval.requested` / `approval.resolved`：工具确认事件。

## 6. V6 自主维护长期记忆

- 全局偏好保存在 `<dataDir>/memory/preference.md`，工作区事实保存在 `<dataDir>/memory/workspaces/<workspaceId>/facts.md`。Markdown 是内容真源。使用二级标题组织条目，以 `- **[key]** 内容` 保存单行条目。键在单份文件内唯一，由 ASCII 字母、数字、下划线或连字符组成，最多 64 字符。通过现有知识文档和 FTS5 读取索引。服务在读取时核对磁盘版本，文件失效则移除旧索引。专用档案 API 管理这些文档，通用导入和删除接口不给它们另建副本或删减索引。
- `upsert_memory_entry({target, section, key, content?, action, reason})` 仅对当前有效 ACP 回合开放。目标为 `preference` 或 `facts`，操作为 `upsert` 或 `remove`，写入须提供 `content`，两种操作都须说明依据。使用当前房间绑定的工作区，所有工具策略下自动放行，适用于只读回合。重复写入相同条目或删除不存在的键返回 `{changed:false}`。
- 每轮 prompt 注入最多 2 KiB 的个人偏好，以及当前工作区最多 2 KiB 的 `Pinned` 节或事实标题目录。系统提示要求事实基于已验证证据，偏好源于用户明确的长期要求或纠正。记忆作为参考数据，当前用户指令和回合权限优先。Agent 写入的偏好文件最多 2 KiB，人工可编辑最多 64 KiB 的 Markdown，注入超出预算时带截断提示。
- `GET /api/memory/profile?target=preference|facts&workspaceId=...` 返回 `{target,workspaceId?,markdown,revision,docId?}`。只有 `facts` 需要工作区。相同地址用 `PUT` 提交 `{markdown,expectedRevision}`，旧版本返回 `409`。
- 有效的 Agent 写入通过 `event.appended` 推送 `memory.updated`，事件包含目标、工作区、节名、键、操作、理由、条目标识和回滚快照。`POST /api/memory/undo` 接收 `{roomId,eventId}`，成功后返回 `{undone:true}` 并推送含原事件 ID 的 `memory.undone`。整份档案仍处于写入后的版本时原样恢复，否则只回滚对应条目并保留其他编辑。当前条目已变更、已有同键后续有效写入或该事件已撤销时返回 `409`。

## 7. V7 并行群聊与工作台工具

- 写入任务独占任务工作树。活跃任务期间，点名空闲角色默认走 `side_discuss`，沿用当前写手纪元，在独立只读场景运行。明确停止写手或显式 `interrupt` 才撤销写任务。房间详情和 `room.state_changed` 公开 `activeRoleIds`，各回合独立推送 `agent.chunk`。ACP 冷启动请求超时为 45 秒。提示期间连续 180 秒无正文、思考或工具活动时记录一次 `agent_silent`，回合继续运行。
- `POST /api/rooms/:roomId/messages` 在排队时返回 `202 {queued:true,item}`，其中 `item` 为 `{id,text,roleIds,createdAt}`。队列按顺序派发，每房间最多 16 项。`DELETE /api/rooms/:roomId/queue/:id` 取消单条，`DELETE /api/rooms/:roomId/queue` 清空队列，均返回 `{queue}`。房间快照和 `room.queue_changed` 带队列状态。全局停止或重置清空未派发项。队列保存在守护进程内存中。
- 房间详情返回最近 60 条事件和 `hasMoreEvents`。`GET /api/rooms/:roomId/events?beforeId=<id>&limit=50` 返回 `{events,hasMoreEvents}`，严格早于游标并按事件 ID 正序排列。页长为 1–100。房间列表包含 `lastActivityId`，`/ws?workspaceId=<id>` 单独推送 `workspace.room_activity`，浏览器保存每间房的已读水位。
- `POST /api/rooms/:roomId/terminal/run` 接受单行 `{command}`，在房间已验证的任务工作树或主仓库启动操作者命令并返回 202。`GET /api/rooms/:roomId/terminal/state` 和 `POST /api/rooms/:roomId/terminal/stop` 返回最近输出和执行状态，未启动过时返回 `null`。`terminal.updated` 推送最近 200 KiB 的 stdout、stderr 与退出状态。终端使用普通 stdio 与进程树监管，适合在当前目录运行单条命令。
- `GET /api/rooms/:roomId/checkpoints` 列出当前任务分支的快照。`POST /api/rooms/:roomId/checkpoints/:id/restore` 按记录恢复工作目录与暂存区，广播 `diff.updated`。发生实际回滚时作废当前交付结论。Git 分支 HEAD 保持原位置。活跃写入和变更冲突返回 409。
- `POST /api/workspaces/:workspaceId/worktrees/prune` 返回 `{removed,skipped}`。只回收已合入或闲置干净的受管工作树，保留活动、脏态和未合入提交的工作树及本地分支。
- `pnpm p2:accept` 默认用四个独立子进程并发跑批。用 `--serial` 串行，或用 `--concurrency=N` 设置并发。各脚本使用独立临时目录，输出耗时、通过数和失败日志。
