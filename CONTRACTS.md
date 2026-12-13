# V8 / V9 共享契约

跨端类型在 `packages/shared/src/index.ts`，运行时入口校验在 `runtime/inputs.ts` 和 `transport/mcp-bridge.ts`。以下路径均以 `/api` 为前缀，WS 与当轮 MCP 除外。

## 消息与团队配置

`PATCH /rooms/:id` 接受 `{title?, team?}`。team 整体替换并持久化在 TaskState 中，以下示例将执行池容量设为 20。

```json
{"team":{"neonRoleId":"role-n","astraRoleId":"role-a","subagentRoleIds":["role-w"],"maxConcurrency":20}}
```

ID 对应已注册角色。V8 需要两个不同的负责人。V9 的 `neonRoleId` 可省略，指定时须与 `astraRoleId` 不同。`subagentRoleIds: []` 表示向 neon 的小任务和 astra 的工程派单开放全部已注册角色。非空数组限定池内角色，允许包含主脑，ID 不重复。Neon 的花名册提供每个角色的 `id, handle, displayName, model, effort, rolePrompt` 和派单资格，未配置的模型或 effort 为 `null`。astra 可亲自实现，也可多次实例化同一角色。并发上限须为正安全整数，省略为 10。显式设置的进程级 `MYHARNESS_ACP_POOL_MAX` 仍约束所有房间。新房间按现有 neon、astra 句柄初始化开放执行池。未配团队时仍支持单角色直聊。

`POST /rooms/:id/messages` 接受 `{text, attachments?, fileReferences?, test?, reviewTaskHead?, mode?, expectedEpoch?}`，返回 202 和已记录的事件或排队项。V8 只将开头的单个 `@handle` 送入直聊，正文提及、自然语言指令和模型回复均不触发转派。其余 V8 请求交给 neon；V9 见下文。neon 主对话和直聊以注册仓库为工作目录，可执行本地编辑与命令。Diff 批注通过 `reviewTaskHead` 核对原审阅提交。用户提供的 `test` 优先于角色提出的回归命令，命令形状为 `{command,args,timeoutMs?}`。

运行中显式传 `mode: "queue"` 将消息排在当前工作之后，按 FIFO 消费。普通组织消息传 `mode: "steer"` 时同时提交当前 `expectedEpoch`。服务端在同一事务保存操作者事件、媒体引用、验证命令与新的授权纪元，再撤销旧回合、核验进程退出并续跑。续跑从 `organization.steeringEventIds` 按顺序恢复纠偏内容，保留原任务来源、子任务产出、旁聊和队列。工作树初始化、待拍板、受管进程待核查、正在发布提交或纪元过期时，纠偏返回 409。

## 当轮 MCP

每个 ACP 回合绑定独立、可撤销的 MCP 令牌。服务按节点身份和阶段注册工具；每轮最多接受一项组织动作。执行者可并行运行的实例数由当次房间配置约束。

| 动作 | 授权回合 | 参数 |
| --- | --- | --- |
| explore | neon 调查 | `{tasks:[{roleId,task}]}`，每项创建只读实例 |
| assign_small | neon 派单 | `{roleId,task,test}`，单个池角色编辑主任务树 |
| assign_astra | neon 派单 | `{background,goal,constraints:string[],preferences:string}` |
| assign_workers | astra 实现 | `{tasks:[{roleId,task}]}`，每项可携带独立 `test` 与历史节点 ID `reworkOf`，从同一冻结基线创建子工作树 |
| report | astra 验收 | `{summary,test}`，daemon 在整合后的主任务树运行命令 |
| review | neon 终审 | `{verdict:"approve" \| "revise_non_functional",summary}` |
| escalate_functional | astra 上报或 neon 裁决 | `{question,options:[{id,label}]}`，至少两个不同选项 |

Astra 名册包含 `id,handle,model,eligibleForAssignment,routing?`，可派角色另带 `performance,experience`。角色管理可设置 `routing.capabilityLabel`（最多 120 字符）及 `routing.cost`（included / metered）。交接中的 preferences 继续传给 Astra。角色自身的执行指令通过其 ACP 回合加载。

Astra 实现回合可调用 `save_worker_experience {nodeId,note,expectedRevision}`，依据本工程任务下已有结束记录的子节点写入工作区角色经验。同一回合仍能报告验收。经验为最多 400 字符的单行文本。操作者通过 `GET /workspaces/:wsId/worker-feedback/:roleId` 读取经验与该角色最近 20 个节点的尝试；`PUT` 接受 `{note,expectedRevision}`，空字符串清空笔记，版本冲突返回 409。独立测试按回合、命令、树与退出码归因，缺少独立测试记为 unknown。

astra 的功能性问题先回到 neon。neon 可签发 `functional` 待决策卡。两次非功能返工后仍需修改时签发 `revision_limit` 卡。卡片带 `id,kind,question,options`。`POST /rooms/:id/decision` 接受 `{cardId,optionId}`、`{cardId,optionId,text}` 或 `{cardId,text}`。非空白答复最多 4,000 个 UTF-16 码元。答复事件与卡片消费在同一事务提交，重复提交、过期卡和无效选项返回 409。完整选项与原文进入续跑上下文。返工上限卡仅在显式选择 `revise` 时进入 Astra，其他答复进入 Neon 只读复审。复审中纠偏沿用此权限，新指定的验证命令须重新执行。显式恢复其他中断任务使用 `POST /rooms/:id/resume`。

`list_knowledge_index`、`search_memory`、`read_memory_section` 和 `get_memory_source` 在本轮可见的知识范围内读取。`upsert_memory_entry` 以 `{target,section,key,action,content?,reason}` 写入或移除条目。V8 全局偏好写入限定为房间的 neon 主脑回合。neon 自动读取 preference.md；派 astra 时通过 preferences 提供与工程相关的摘要。写入项目事实限于允许记忆写入的回合。

## 房间快照和推送

`GET /rooms/:id` 返回 `status, taskState, events, hasMoreEvents, liveTurns, activeRoleIds, queue, streamSeq` 等字段。列表和快照直接暴露 `taskState.inboxGroup`。

| inboxGroup | 含义 |
| --- | --- |
| decision | 待操作者拍板、恢复或核查 |
| running | 正在调查、执行、验证或终审 |
| merge | 有已通过终审且尚待合入的本地提交 |
| idle | 空闲 |

`taskState.organization` 可选。它包含 `phase, request, revisionCount, nodes` 及当前 `assignment, evidence, briefing, decision` 等阶段数据。`nodes` 为带父指针的树，每个节点有 `id,parentId?,tier,roleId,status,startedAt,endedAt?,summary,changes?,worktree?,commit?`。阶段为 neon / small / astra / review / decision / done，节点状态为 running / waiting / completed / stopped / failed。已完成节点以时间戳差计算耗时。终审证据包括验证对应的 Git head、工作树、暂存区、文件、stat、实际命令与退出码。简报为 `{summary,files,verification}`，`briefing` 和 `decision_requested` 事件保留于时间线。

房间 WS 包络为 `{type,roomId,seq,ts,payload}`。初始连接及 `room.state_changed` 带 `status,taskState`，变更推送附 `activeRoleIds` 与 `activeTurnIds`。客户端先读快照，以 seq 去重，按 turnId 跟踪 `agent.chunk`。`event.appended` 推送落盘事件，`room.queue_changed` / `turn.retries_changed` / `diff.updated` / `terminal.updated` 分别更新队列、重试、Diff 和终端。工作区 WS 可按 `/ws?workspaceId=<id>` 订阅，或通过 `/ws?workspaceActivity=all` 订阅所有工作区。两者推送相同的 `workspace.room_activity`，携带 `workspaceId,title,status,inboxGroup,updatedAt,lastActivityId?,notice?`。可选的 `notice` 为 `approval`、`completed`、`delivery`、`failure`、`reply` 或 `reply_failed`，由对应事件触发。客户端用 `lastActivityId` 去重；重新连接从此刻接收新活动。

### Web 客户端

第二波 A 的执行树按节点 ID 区分同一角色的并行实例。新派单保留不可变的 `goal`。隔离编辑子任务的 `workerStage`、最近公开活动 `progress` 和产出 `commit` 随房间任务状态持久化；旧记录缺少字段时仍可读取。阶段包括 queued、running、committed、merged、conflict、interrupted 和 failed。committed 表示已有可核验的子任务产出，merged 表示改动已应用于主任务工作树。重连到同一数据目录时读取原房间；独立数据目录各自管理房间。

工作台使用 `taskState.inboxGroup` 分组，在 Diff & 交付按 `organization.nodes[].parentId` 投影执行树。房间快照的 `agentParticipants` 按角色汇总发言数和最近活动时间，包含已翻出消息窗口的参与者。Web 结合实时回合与当前节点展示参与角色。节点详情渲染 Markdown 并折叠长文本。独立子任务 Diff 复用 `GET /rooms/:id/nodes/:nodeId/diff`。文件页复用目录、搜索和预览 API，支持主仓库与任务工作区切换及独立预览。当前拍板卡以快照为准，已选项从成功决策生成的 `human_message` 事件的 `cardId`、可选的 `optionId` 与 `text` 恢复。浏览器保存的新房间默认团队在创建成功后通过现有 `PATCH /rooms/:id` 应用。

- `GET /rooms/:id/agent-history?roleId=…&scope=task|room&nodeId=…&beforeId=…&limit=…` 返回按事件 ID 倒序的 `{entries,beforeId?}`，默认 12 条，上限 30。nodeId 只用于当前任务，区分同角色并行实例。taskSourceEventId 将同一任务的多次恢复连在一起。旧记录缺少归属时仍可按角色查看。
- `GET /rooms/:id/agent-history/:eventId` 返回公开正文及已记录的工具摘要，`/diff` 按房间解析保留的子任务或验证引用。新事件 `agent_assigned`、`agent_artifact` 和对应节点状态在同一事务落库。`test_result` 记录可归属的节点。实时回合和首个增量帧可携带 nodeId、requestEventId。
- `GET /rooms/:id/milestones?afterId=…` 返回 `{milestones,throughId}`，条目只含 id、kind、createdAt 和短摘要。目录按游标增量更新，选中旧消息时按事件 ID 补页、挂载和定位。

热切房先显示标签页内缓存（最多 8 间，每间最近 120 条事件），新连接用 HTTP 快照重建序号基线，再合并 WS 帧。阅读位置按房间保留事件 ID 与相对偏移，回到更早的记录时可按游标补页。文本草稿和批注绑定的提交保存在本地浏览器，同标签内保留图片、文件引用和发送状态。

V9 房间 WS 在取得执行槽后发送 `turn.progress`。其载荷为 `LiveTurn`，`phase` 为 `connecting`、`opening`、`restoring` 或 `waiting`。快照 `liveTurns` 使用相同的临时状态，`startedAt` 从取得执行槽起计。热进程可跳过连接，首个 `agent.chunk` 清除准备阶段。正常结束由 `agent_message` 收尾，准备失败或重试前发送 `{turnId,phase:"ended"}`。这些临时帧不增加历史事件和通知。已联网的发消息操作跟随序号应用推送，断连时通过快照重新对齐。

V9 的 `agent_message.payload.timing` 记录本次角色尝试开始后的累计毫秒数，按顺序为 `acquiredMs`、`initializedMs`、`configuredMs`、`submittedMs`、`firstActivityMs?` 和 `firstTextMs?`。最后两项分别取首个有效 ACP 活动、首个非空正文，缺失时省略。布尔值 `hot` 指复用进程，`resumed` 指加载原会话。原 `durationMs` 仍从提交提示词起计。以上均为服务端时间，排队等待被调度和浏览器绘制另计。

## ACP 会话

统一通过 `@agentclientprotocol/sdk` 的 stdio 会话执行。初始化读取 `agentCapabilities`，配置采用适配器实际返回的 configOptions 和选项值。支持标准追加 systemPrompt、Antigravity 的追加扩展以及首轮角色上下文。角色记录保留 acpCommand、acpArgs、模型、effort、速度、头像和配置版本；房间 override 独立于全局配置。

池的复用键包含房间、角色、节点身份、工作目录、配置版本、读写模式和模型设置。每次 prompt 使用本轮新的 MCP 绑定。Agent 的流式事件带 turnId，工具信息保留最近 500 条明细与全量计数。静默提醒写入 `agent_silent`。取得池槽位后开始计算空闲时限 `MYHARNESS_ACP_TURN_IDLE_TIMEOUT_MS`（默认 600000 ms）和总上限 `MYHARNESS_ACP_TURN_TIMEOUT_MS`（默认 14400000 ms）。限值为 1 至 2147483647 的整数。仅当前 prompt 的有效活动续期，工具处于 `in_progress` 时只计算总时限。工具结束后恢复空闲计时。超时立即撤销本轮令牌，给 ACP 有界取消时间，再由 ProcessSupervisor 核验退出。池保留等待退出核验的槽位，确认退出后唤醒等待者。

正常 `end_turn` 须有正文或已接受的正式组织动作。生成期间中止时，事件的 `payload.stopReason` 区分 `timeout`、操作者 `cancelled`、`adapter_cancelled` 与 `empty_reply`。生成期间发生超时另带 `timeoutKind: "idle" | "total"`。握手或会话配置失败直接写入房间或直聊诊断。适配器要求的计划审批不会代替操作者拍板。工具失败后的显式重试入口仍可用。

`POST /rooms/:id/roles/:roleId/reset-session` 在房间无活跃任务和维护操作时回收此角色的进程，清空其持久会话 ID、工作目录、路由上下文及历史游标，并写入 `role_session_reset`。成功返回 `{roomId,roleId}`；角色覆盖、聊天历史和任务工作树保留。

同房间的 Neon 主对话绑定主仓，Astra 主对话绑定主任务树。复用要求适配器支持加载、角色配置版本、目录和路由上下文匹配。终审只读快照、子实例和对 Astra 的主仓直聊均使用独立会话。每次续接仍需新的 MCP 绑定。

## Git、权限与恢复

- 主任务稳定目录为 `<dataDir>/worktrees/<roomId>`。新任务使用新的 epoch 分支和仓库 HEAD。复用前核验工作树注册及所属分支、提交可达性、暂存区与未交付修改，Git 安全切换保留忽略文件。旧 epoch 目录按原绑定继续。并行子任务对同一主任务快照独立修改，收回本地 Git 对象后合并。冲突版本及 Diff 交回 astra 处理。`GET /rooms/:id/nodes/:nodeId/diff` 按房间和执行节点读取子任务 Diff。
- 工作树执行验证，前后快照必须匹配；终审提交再次核对受审的 HEAD、工作树及索引。自动提交仅更新本地任务分支。默认分支交付须经预检并提供预期两端 SHA。
- ACP 工具请求按个人工作台直通策略执行：可写回合（`neon`、`astra`、`subagent` 与 `@直聊`）默认放行本地编辑与常规命令（含 `git push` / `gh` / `curl` / 包发布等，由提示词约束未获操作者要求前不主动远端推送）；文件和命令执行遵循三类结构保护：只读回合（`explore` / `review`）禁止写文件与非只读命令、禁止直接覆写 `.git/` 元数据、禁止绕过 `upsert_memory_entry` 直接写 `<dataDir>/memory/`。适配器自身工具和外部程序的操作系统权限由运行环境提供。
- Stop 撤销当轮令牌并核验进程树。重启后，无未完成任务的房间可回到空闲，中断的组织任务等待恢复，待拍板卡继续有效。若旧 PID 仍存活，房间进入 `needs_check`；`taskState.processCheck` 保存复检通过后恢复的 `status,pauseReason?`。若启动检查时发现仍存活的旧 PID，同时签发 `recoveryId`；每次 daemon 重启重新签发。
- `POST /rooms/:id/recheck-processes` 在房间无活跃回合时返回复检后的房间记录。当前 daemon 的受管进程树核验退出、且重启前记录的 PID 已消失后，恢复原任务、拍板或空闲入口。旧 PID 所有权未知时只查存活。Windows 使用 taskkill 回收受管进程树，POSIX 使用独立进程组。
- `POST /rooms/:id/acknowledge-processes` 接受 `{recoveryId,pids}`。操作者在「人工核对并解绑」弹窗核对具体 PID 后确认。服务端核对恢复批次与全部 PID，并复查存活和本房间托管状态。字段非法返回 400；批次或 PID 集合变化、房间忙碌、仍有本 daemon 托管的房间进程、重复确认均返回 409。成功返回 200 和恢复后的房间，将操作者事件 `previous_processes_detached`（`recoveryId,pids,restoredStatus`）与状态变更一并提交到 SQLite。原进程继续运行。可运行的队列按恢复后的状态调度，中断任务仍需显式继续。
- `POST /rooms/:id/dismiss-notice` 清除普通暂停提示。仍有可续跑任务时保留继续入口；有待拍板卡或待核查进程时返回 409。旁聊可与中断的组织任务并存。

## 存储与知识

`workspaces,roles,rooms,events,room_role_sessions` 保存工作区、角色、房间和消息。`rooms.task_state_json` 保存团队槽位、组织阶段、节点、验证证据、Git 绑定及卡片。隔离子工作树沿用工作区的 `symlinkFiles` 副本和 `setupCommand`。节点可选 `workerSetup` 记录初始化状态、退出码及诊断。已完成初始化的节点沿原树恢复。重试未完成的初始化前核对冻结基线和暂存区。新波次复用目录时从主仓更新已核验的受保护副本。同一任务内，子树从主任务树复制这些文件，主仓其后的变化随下一波生效。子实例拥有独立 ACP 会话，避免覆盖同角色持久会话的游标。V7 数据原位迁移，保留事件、Git 绑定、角色覆盖、附件、已采纳方案的历史事件与记忆来源；旧工具信任和方案工作流表退役。

`rooms.task_state_json` 中的 `organization.workerBatch` 保存冻结基线、派单节点 ID、父树起始快照及可选应用计划。批次和全部节点先于 MCP 派单回执持久化。隔离子提交与所属引用原子发布，恢复时核对引用、父提交与父树快照。若父树现场已变化，保留修改、标记冲突并交回 Astra。旧版派单缺少批次证据时沿用原有恢复入口。`worker_attempts` 以 turnId 去重，`worker_experience` 按 workspaceId 和 roleId 保存笔记与版本。

`room_message_queue` 按房间和插入序号保存 FIFO。队列预览只返回 `id,text,roleIds,createdAt`，完整输入（含图片、文件引用、审阅提交与验证命令）留在 SQLite。每间上限 16 项，图片 Base64 累计上限 24 MiB。出队、写入 `human_message` 和更新房间任务状态在同一事务中完成。恢复检查结束并建立 MCP 入口后，可运行的队列继续消费；暂停、待拍板和进程复检中的房间等待恢复。显式房间 Stop 清空队列，单回合 Stop 和 daemon 关停保留队列。

`knowledge_docs,memory_items,memory_fts` 保存可见域和 FTS5 检索索引。中文检索沿用一元、相邻二元词与英文标识符。个人偏好在 `<dataDir>/memory/preference.md`，项目事实在 `<dataDir>/memory/workspaces/<id>/facts.md`。读取档案使用 `GET /memory/profile`，facts 手动编辑要求 `expectedRevision`。偏好 PUT 返回 403。撤销用 `POST /memory/undo {roomId,eventId}`，同键冲突或重复撤销返回 409。

## 其他工作台入口

- `GET/POST /workspaces`：列出/注册本地 Git 仓库工作区
- `PATCH /workspaces/:wsId`：更新 `WorkspaceSettings`，省略字段保留，`setupCommand: null` 清除命令。
- `POST /workspaces/:wsId/open`：接收 `{worktreeId?}`，只打开该工作区的注册仓库或已验证的任务工作树，按工作区的 `opener` 选择系统打开器、`code` 或 `agy`。无需传入客户端路径或命令。
- `GET /workspaces/:wsId/worktrees`：返回 `ManagedWorktree[]`，包含 ID、路径、分支、HEAD、状态与关联房间。只纳入 Git 注册、所有权和目录均一致的持久任务工作树。
- `GET /workspaces/:wsId/branches`：只读列出主仓库本地分支，返回 `{defaultBranch, current?, branches: string[]}`。`current` 是当前检出的本地分支；命令使用隔离 Git 环境变量，不经过 shell。
- `DELETE /workspaces/:wsId/worktrees/:id`：接收 `{expectedHead, confirmDirty?}`，清理已完成或废弃且无活跃进程的工作树，保留分支与记录。脏工作树二次确认后移至 daemon 同卷归档，返回 `{id, removed, archivePath?}`。
- `GET /workspaces/directories?path=<绝对路径>`：工作区选择器列出当前目录的可见子目录和 Git 标识，默认浏览用户主目录。返回 `{path, name, parent?, isRepository, entries:[{name,path,isRepository}], shortcuts:[{label,path}]}`，选择结果仍由注册接口验证。
- `GET/POST /roles` 列出或创建角色。通过 `PUT /roles/:roleId` 更新配置。
- `DELETE /roles/:roleId`：删除未被运行任务或待续写任务使用的角色及其会话配置。历史事件保留原 actorId。
- `GET /roles/presets` 返回本机角色预设 `[{id,label,acpCommand,acpArgs,recent}]`。可用 ID 为 `agy`、`codex-acp`、`claude-agent-acp`，npm 适配器使用已安装的 Node 入口。`recent` 为同一启动命令和参数下各注册角色最近回复中的 `{roleId,profileVersion,configOptions}[]`，仅含匹配当前版本的模型、深度和速度。新回复、实时回合和首个流式分片带 `profileVersion`，缺版本的历史仅匹配初始版本 1。选项按型号匹配，HTTP 422 后该型号失去确认，直到重新探测成功或由用户显式改为手工设置。提交提示词之前按最终 ACP 回执校验实际生效的配置。
- `GET /roles/presets/:presetId/options?model=<模型 ID>` 返回 `{configOptions}`。角色管理与房间覆盖使用同一个预设探测入口。临时 ACP 会话先应用所选模型，再返回可用的模型、思考深度和速度；成功结果按预设和模型短期缓存，`refresh=1` 强制重拉。型号已下线时可重读默认目录。显式设置的无效值报错，房间切换至不同模型时仅沿用该模型支持的全局思考深度与速度。
- Codex ACP 预设探测与运行共用宿主选择。优先使用 `CODEX_PATH`，其次为 `MYHARNESS_CODEX_EXECUTABLE`、绝对 PATH 条目中的 Codex 可执行文件，缺失时采用适配器内置版本。对已有角色同样生效。宿主负责加载个人及项目指令，myHarness 通过 ACP 传入角色 Prompt。
- `GET/POST /workspaces/:wsId/rooms` 列出或新建房间。列表默认 `?archive=active`，另支持 `archived` 和 `all`。房间的 `archivedAt` 是毫秒时间戳或 null。
- `POST /rooms/:id/archive` 和 `/restore` 更新房间归档状态。归档要求房间空闲且没有待处理的任务、队列或进程核查。重复请求幂等。房间与工作区活动推送同步归档变更。归档房内对话与 Diff 批注只读。发送消息（含点名、排队和纠偏）、新增或修改批注、删除批注、交办整改和核销均返回 409，并提示先点击「恢复房间」。恢复后可继续原任务的交互。
- `GET /workspaces/:wsId/room-search?query=…&beforeId=…&limit=…` 搜索本工作区房名和已落盘的 `human_message` / `agent_message` 正文，包含归档房。回应 `{hits,beforeId?}`，条目含 `roomId,title,archivedAt,eventId,snippet`。房名命中时 `eventId` 为 null。查询最多 512 个 UTF-8 字节，默认每页 20 条，上限 50。SQLite 在迁移事务中回填 `room_search_entries` 与 FTS5 索引，后续随写入、改名和删除更新。
- `DELETE /rooms/:id` 删除房间时先核查受管工作树与进程，脏工作树仍返回 409。删除成功后回收该房间未被检出、且 tip 已可从工作区注册默认分支到达的任务分支。归档工作树和含未合入提交的分支保留。新 checkpoint 引用按 `refs/myharness/checkpoints/<roomId>/<uuid>/{index,worktree}` 归属房间；旧版匿名 UUID 引用缺少归属记录，自动回收跳过。普通工作树清理、批量 prune 与删房相互独立。
- `GET /rooms/:roomId/diffs?source=task|working_tree|branch&ref=<本地分支>`：只读对比源。`task` 返回当前房间任务 Worktree 相对 `baseCommitSha` 的 Diff，支持行内批注；`working_tree` 返回主仓库工作目录（暂存与未暂存）相对 `HEAD` 的 Diff；`branch` 返回主仓库默认分支（或 `HEAD`）与所选本地分支的三点 Diff。响应为 `DiffSourceResult`：`{source, base, target, stat, files, patch, reviewable}`。`ref` 仅用于 `branch`，先经 `check-ref-format --branch` 与 `--end-of-options` 校验，只接受本地分支名，拒绝选项注入与任意 rev 表达式。非 `task` 源 `reviewable: false`。
- 任务 Diff 附 `review: {id,head,tree,dispatchable}`。版本绑定房间、任务分支、基线、HEAD、暂存区、工作树和补丁。SQLite 表 `diff_review_notes` 保存经补丁核实的原始行、批注版本和整改归属。旧版浏览器草稿仍可在匹配原锚点时填入消息。
- `GET /rooms/:id/diff-review` 返回 `{notes}`。`POST` 接受 `{version,anchor:{path,side,line},body}`，side 为 before 或 after，正文最多 2,000 字符。`PATCH /:noteId` 接受 `{revision,body}`，`DELETE /:noteId` 接受 `{revision}`，已交办批注冻结。
- 在同一批注路径下，`POST /dispatch` 接受 `{version,notes:[{id,revision}]}`，单批最多 20 条。要求当前任务 Diff 已验收且快照一致。交办事件与任务在 SQLite 中一起提交。整改回合可在原受管任务分支上产生中间提交。检查点核验新 HEAD 是回合开始时 HEAD 的后代。终审核验被验收的 HEAD 包含原交办提交，两次检查都覆盖新增提交历史中的受保护路径。提交归因使用房间和交办事件，比较原批注树与验收树后写入结果。`POST /:noteId/resolve` 接受 `{version,revision}`，操作者在同任务、包含整改产出的已验收版本上核销。重复、陈旧或整批无内容变化时返回 409。
- `POST /rooms/:roomId/task/reset`：无活跃任务时清空任务上下文并回到 `idle`。保留房间设置、聊天历史和记忆，递增 `mandateEpoch` 并广播空 `diff.updated`。若现存任务工作树包含未交付改动，或稳定目录中的任务提交尚未合入注册默认分支，返回 `409`。目录已从磁盘删除时允许解绑。
- `GET /rooms/:roomId/delivery/preflight`：对已审计的 `finalCommitSha` 和工作区默认分支执行 `git merge-tree` 预检，返回 `DeliveryPreview`（两端提交、合并方式、冲突路径）。
- `POST /rooms/:roomId/delivery/merge`：接收 `{expectedDefaultHead, expectedTaskHead}`，重复预检并核对两端 ref、索引、默认分支检出状态与主目录现场，只在条件仍满足时执行本地快进或普通合并。冲突或现场变化返回 `409`，保留未提交改动。
- `GET /rooms/:roomId/files?source=repo|task&path=<相对目录>&root=<预期根目录>` 与 `/files/content`：只读目录与源码预览，返回共享 `RoomFileDirectory` 或 `RoomFileContent`。根只能是已注册仓库或受管任务 worktree。拒绝越界、Git 元数据、嵌套仓库、符号链接、硬链接和忽略路径。源码只读 UTF-8 文本，限制 256 KiB。
- `GET /rooms/:roomId/files?source=repo|task&query=<子串>`：返回 `RoomFileSearch`，用同样的可见性边界查找仓库相对文件路径，结果有界。文件引用的 `{source, path}` 在发送时重新校验。
- `GET /memory?scope=…&workspaceId=…&roomId=…&query=…&limit=…&offset=…`：无查询时返回 `{docs: KnowledgeDoc[]}`，搜索时返回 `{hits: ScopedMemoryHit[]}`。可选分页参数，默认 20 条，最多 100 条。
- `GET /memory/section`：接受相同的工作区/房间上下文和 `itemId` 或 `docId`（可加 `sectionPath`），返回受限的 `MemorySectionResult`。
- `POST /memory/notes`：接收 `{scope,workspaceId?,roomId?,title,text,tags?}`，返回创建的 `KnowledgeDoc`。工作区和房间层须提供对应上下文，房间须归属于给定工作区。
- `POST /memory/import-path`：接收 `{scope,workspaceId?,path,tags?}`，作用域限 `workspace` 或 `global`。`path` 为用户选定的绝对路径，返回 `{imported,updated,unchanged,deleted}`。支持 `.md`、`.markdown`、`.txt` 和递归目录。
- `POST /memory/docs/:docId/resync`：通过查询参数传上下文，从原路径重读文档，返回相同的导入计数。源文件已删除时清除文档及切片。
- `POST /rooms/:roomId/terminal/run` 接受单行 `{command}`，在房间已验证的任务工作树或主仓库启动操作者命令并返回 202。`GET /rooms/:roomId/terminal/state` 和 `POST /rooms/:roomId/terminal/stop` 返回最近输出和执行状态，未启动过时返回 `null`。`terminal.updated` 推送最近 200 KiB 的 stdout、stderr 与退出状态。终端使用普通 stdio 与进程树监管，适合在当前目录运行单条命令。
- `GET /rooms/:roomId/checkpoints` 列出当前任务分支的快照。`POST /rooms/:roomId/checkpoints/:id/restore` 按记录恢复工作目录与暂存区，广播 `diff.updated`。发生实际回滚时作废当前交付结论。Git 分支 HEAD 保持原位置。活跃写入和变更冲突返回 409。
- `POST /workspaces/:workspaceId/worktrees/prune` 返回 `{removed,skipped}`。只回收已合入或闲置干净的受管工作树，保留活动、脏态和未合入提交的工作树及本地分支。

- 房间详情提供最近 60 条消息，`GET /rooms/:id/events?beforeId=…&limit=50` 返回更早的事件与 hasMoreEvents。队列支持 `DELETE /rooms/:id/queue` 或按队列项 ID 取消。
- `POST /rooms/:id/stop` 停止房间，`POST /rooms/:id/turns/:turnId/stop` 停指定回合，`POST /rooms/:id/turns/:turnId/retry` 重试可重试回合。角色临时设置使用 `POST /rooms/:id/roles/:roleId/override`。
- `GET /rooms/:id/attachments/:attachmentId` 只返回所属房间的图片。消息可附 PNG、JPEG、WebP、GIF，最多三张、每张 5 MiB。文件引用最多 12 个，按所选工作树验证可见性。支持图像的 ACP 接收原始图片块，其余适配器收到文字提示并产生 attachment_notice。
- `POST /rooms/:id/revert-turn` 接受 `{expected:{head,worktreeTree,indexTree}}`，按停止时快照恢复。

## V9 增量契约

**运行版本。** `GET /api/runtime` 返回 `{newFlow:8|9}`，表示新任务的版本。单主脑房间的对话版本保持 9。切回 V8 后，不能创建单主脑配置或发起新的 V9 工程，已有任务仍走持久化版本。

**角色和房间。** V9 新房有 Astra 而无 Neon 时自动配置 `{astraRoleId,subagentRoleIds:[],maxConcurrency:10}`。保留现有双主脑团队。新配置可在 `PATCH /api/rooms/:id` 传入这个 `team`。执行、排队、未决定事项和未完成工程期间不可更换团队。保留恢复中断直聊的原始焦点，完成的旧角色焦点在改选主脑时退让给新配置。未结案的固定审查角色、待执行工作项的执行者不可删除。

处于暂停或重启中断的旧接待若满足安全接手条件且方案出自本房间的 Astra，方案响应带 `canSwitchToAstra:true`。操作者选择切换时，客户端随 `team` 提交 `takeoverProposalId`，须匹配当前方案事件 ID，保留原 Astra 并移除 Neon 槽位。服务端重查任务、消息队列、角色、方案和写入回执。过期请求返回 409。只结束这次接待并推进纪元，保留会话、原提案和已有工作记录。另行授权后才启动实施。

**个人指令。** `GET /api/instructions` 读取本地数据目录内唯一的 `{text,scope,revision}`。初值是空文本、`all`、0。`PUT /api/instructions` 接受 `{text,scope,expectedRevision}`，上限 8,192 个 UTF-16 码元。版本冲突返回 409，同内容同范围重复保存不递增。空文本清空指令。`leads` 只覆盖主脑回合和主脑直聊，同角色作为子代理不接收。`all` 扩至所有 V9 角色。写入 `operator_instructions` 后自下一回合生效，不改原生指令文件。配置参与会话续接检查。`context_prepared.payload.operatorInstructions` 只含 `revision,scope,applied`，不记录指令原文。

**偏好和证据。** V9 由交谈中的主脑按操作者原话维护全局偏好。私有检查目录、只读、任务实现和子代理回合不可写偏好。增改需 `provenance:{kind:"explicit",sourceEventId,quote}`，原话须来自同房间人工消息且与内容一致。删除须引用当前用户请求，重复删除无变更。工作区事实、偏好和手写个人指令各自维护。

正式委托、直聊和排队共同遵循方案版本约束。批准短句在有活动回合或待消费队列时返回 409，同一请求键的重试优先读取已接受回执。歧义目标、待排除分支、未找到的显式目标需由操作者选定。确认提案后的首个分析回合使用隔离检出，工程实施另用任务树。已验收提交随任务保留 `deliveryTarget`，移除任务目录或继续对话后仍使用原交付目标。

**当前方案与执行基线。** `GET /api/rooms/:id/proposal` 返回 `{proposal?:{eventId,seq,roleId,summary,canSwitchToAstra?,branches:[{branch,head}],suggestedBranch?,targetIssue?}}`。按房间现行委托与清空水位选取较新的直聊或正式提案，旧版 Astra 直聊支持从明确索取方案的成功答复中恢复候选。执行中、归档、进程待核对及已有未完成工程时，返回空对象。可接手的旧 Neon 接待须无任务树、无待决定问题、无工程证据且没有未核清的写入。候选来自当前仓库登记的完整本地分支工作树，排除受管任务树与锁定、失效条目。分支名或路径有歧义时由操作者选择。

Web 点击执行或在当前待执行方案上输入明确授权短句（例如 `go`、`按方案执行`、`按照路线持续推进吧`），会向消息接口传 `mode:"work"`、`proposal:{eventId,branch,head}` 和 `requestId`。后端重新核对提案、房间和 Git 状态；旧提案、旧提交或活动冲突返回 409。相同请求键的同参重试返回已有回执。创建任务树前再次核对目标 HEAD。交付时以绑定分支为目标，使用其独立索引和 Git 公共目录；预检与双端 SHA 校验、操作者确认、脏工作树保护继续生效。

**工作台。** `GET /api/rooms/:id?includeDiff=false` 可读取不含任务 Diff 的快照，缺省仍包含任务 Diff。V9 初始展示进展，进入变更时独立取 Diff，离开时停止轮询。执行中的补充和纠偏携带显示中的纪元。明确的「继续」可在挂起的 Astra 工程上使用，未完成直聊的恢复优先。

**版本与路由。** `MYHARNESS_FLOW_VERSION=8|9`，缺省 8。每个新组织任务记录 `organization.flowVersion=9` 或沿用 V8 的无版本表示；恢复、未决卡和最终验收依据持久版本。显式 `POST /api/rooms/:id/messages`：

| 请求 | 生效条件与回执 |
| --- | --- |
| 普通文字；当前团队提案后单独说 `go` | 无当前直聊时，单主脑默认直达 Astra，双主脑默认由 Neon 接待。已结束波次有与其原始委托匹配的 `work_proposed` 时，短授权引用原件、提案和本条消息，进入 Astra。闲聊不会自动复活旧委托。 |
| `{"text":"…","mode":"work"}` | Web 的「交给 Astra 执行」使用该模式。Astra 直接进入正式工程流程，确认验收条件进入实现后可用 `assign_workers` 派工。显式 `@neon` 配合 `mode:work` 可在已授权的实现阶段登记到同一个计划。 |
| 直聊及后续消息 | V9 接受开头点名、独占一行的角色名，或第一行背景末尾的独立点名加换行正文。代码、引用、邮箱与一般叙述不构成收件人；歧义返回 400。合法点名优先于输入框选择的 `recipientRoleId`，后者优先于当前直聊焦点。`recipient:"team"` 显式返回团队，不能同时给出这两个字段。下拉选角保留正文和草稿原文，消息回执摘要区分收件人。新 V9 直聊（含 `mode:consult`）在注册项目目录以 ACP `edit` 运行；`consult` 表示不接管正式工程任务。用户指定的工作范围仍然有效。已入队的消息固定投递目标，晚出队不会抢回用户后来选的角色。 |
| 给 Astra 的明确执行短句 | 普通直聊的 `go`、「按这个方案派人继续」等明确指令引用该房间 Astra 已记录的方案，原请求与执行回执一起落库。旧直聊可用成功回答明确方案问题的回复接续。可追加「，目标工作树：feat/branch」消解歧义。对话中出现的疑问、引用和显式只读继续按直聊处理。纯接待阶段挂起且无执行产出时，Astra 可接手。已暂停的同一工程沿用任务来源、计划项和工作树；未确认的写入仍先核对。 |
| `mode:supplement` / `mode:steer` + `expectedEpoch` | 补材料只追加原件，后续回合可取，不撤销当前回合；强纠偏撤销旧执行，保留工作现场，旧验收失效。纪元不符返回 409。 |
| `requestId` / `sourceEventIds`（可选） | 稳定请求键最长 120；同房间同键同参数返回既有事件或排队回执，同键改参 409。入队、接受与回执原子落库；已撤销的队列项不自动重放。显式来源上限 32 条，必须属于同房间。 |

**工程授权。** 普通 Neon 接待与 Astra 的 understand 阶段可使用项目工具；Astra 可以 `explore`、记录提案或提供 `report(kind=diagnosis|poc)`。须指出证据原件和范围；POC 要有预期、观察、适用范围。`begin_engineering` 冻结验收问题和审核角色。写者以 `report(kind=change,test)` 结束实现，daemon 实测后由独立实例在专属临时工作树 `submit_audit`，覆盖功能、工程质量及性能。调查员可以写自己的探针；提交审查或接受结论时及回合结束时，私有受审目录的 HEAD、索引和内容必须与冻结候选相符。Astra 在相同 Git HEAD、索引树、工作树和验收版本下 `accept_result`；`technical_result` 与接受状态先入库，若配置 Neon 则由它补说明。读写阶段有明确的功能拍板与返工上限。

**计划和恢复。** `assign_workers.tasks[]` 在 V9 必须给 `planItemKey, writeScope, rationale`，可给 `dependsOn,test,reworkOf`；任务键在本委托内跨角色唯一，同参数重放返回原来的 `items:[{planItemKey,nodeId}]`，不同参数拒绝。有消费者的上游要有独立测试；未知依赖和环不允许。路径归属按相对路径组件、NFC、大小写归一判断；单个 `*` 代表整个目录树。归属用于排程，不是文件系统写入白名单。父批次只有一个激活者，冻结基线后并行执行互不覆盖的就绪任务。依赖只认合入父树的提交；C 的 `inputs` 记录上游键、节点和实际提交。同一事务追加 `work_inputs_bound` 保存派单理由、写入范围和冻结基线；下一波覆盖房间当前状态后，旧委托仍可按事件追问。冲突原件保留，Astra 在父树处置并通过 `resolve_worker` 的独立检查后才释放依赖。可按授权继续恢复已知失败；写请求丢失回执而无可核对产出时保留现场，不自动重新发送。

注册工作区时支持独立的 linked worktree 根目录。同一 Git 仓库的不同 checkout 可以分别注册。新任务树基于当前房间注册目录的 HEAD 创建，交付预检按该工作区登记的分支定位。

对话批准的方案可绑定同一仓库中唯一匹配的外部 linked worktree，`organization.target` 保存规范目录和实际检出分支。执行、恢复与交付重新核对 Git 注册和绑定分支。工程在隔离任务树上运行，基线来自目标 HEAD，交付仍走既有预检。目标不明、其他工程在途或产出尚待核对时，保留现场并给出具体冲突。

V9 用户直聊在 `room_dialogue_sessions` 按房间与角色记录 ACP 会话、目录、配置、材料水位和记忆预览摘要。支持 `loadSession` 且匹配时续接；成功上一轮之后只加载新增公开材料，记忆预览有变化才补送。不可复用或上一轮未确认时使用完整有界上下文。角色重置清除对应对话检查点。队列保留接收人和已接受的读写范围。Neon/Astra 直聊可以 `propose_work`（可带 `worktree`）和 `explore`，调查子代理在独立只读快照执行；正式编辑派工走工程授权。没有指定全局 ACP 上限时，前台直聊可额外占一个槽位。

V9 对支持关闭并加载的 Codex 直聊，在显式型号、同一房间、角色、目录、角色版本、访问模式、个人指令上下文且配置字段有无一致时，允许换型号或档位复用原进程及会话。关闭旧订阅并携带本轮 MCP 绑定加载原 ID，核对最终选项，配置不符时终止提交。旧格式检查点从同房间、同角色、同水位的 `context_prepared` 核对原访问模式。上一轮已成功且条件匹配时，升级后首次切换也能续接。其他宿主和独立子实例继续按原规则隔离。

用户在直聊提示词提交前主动停止，追加带 `{turnId,roleId,requestEventId,sideDiscussion:true,beforePrompt:true}` 的 `stopped` 事件。之后的 `work_context` 在可见截止点内标记对应原话为 `stoppedBeforePrompt:true`，仅供回顾，不自动附送旧附件。初始化失败、自动重试、超时和内部撤销不会产生这条人工停止记录。

**证据。** `context_prepared` 先记 cutoff、来源事件、尝试 ID 和提供的上下文字节。`inputBytes` 统计历史材料，`promptTextBytes` 统计整段发往 ACP 的文本（不含二进制图片和供应端封装）。`agent_message.payload.contextDelivery.state` 区分已送达与未确认；实际展开的原件另记 `expandedEventIds`，送达不代表模型理解。回执按 room、taskSourceEventId、nodeId、turnId 与测试/产出事件关联；旧记录无法唯一匹配时为 unknown。独立测试版本绑定具体树和验收修订。工程提交前先登记 publishing 意图，Git 原子写入任务分支与 `refs/myharness/deliveries/<room>/<source>-<revision>`；恢复时对账后只补结果。`work_proposed, work_audit, technical_result` 皆为公开事件。V9 过程消息附 `audience:progress`，保留角色历史/全量时间线及当前状态，不推高工作区未读或默认简报流。已结案后历史事件不能派工。

**结果与通知。** 单主脑由 Astra 直接给出技术结论。`technical_result` 附证据、限制及可选实验记录。`briefing` 带 `authorRoleId`，沿用同一技术结论时附 `technical:true`。保留一条完成通知，默认消息流合并重复结论。双主脑时 Neon 润色失败可只重试简报。直聊派出的独立调查按用户原请求记录，派工过程及子代理答复标记 `audience:"progress"`，不抢对话焦点或额外通知。完整记录可追溯。进展栏按已加载的实际配置记录区分与实现者或主脑同模型的审查，不按当前角色设置倒推旧模型。

**派工归因。** `worker_attempts.failure_kind` 对应尝试的可选 `failure`。可识别值为 `auth_required`、`quota_exhausted`、`provider_error`、`configuration`、`tool_denied`、`tools_failed`，无明确依据时留空。V9 名册提供有效配置、同类 `combinations` 与 `excludedTurns`。按配置分组记录总耗时、计时次数、独立测试、超时、失败原因、空回、取消、冲突、返工。节点按房间及节点 ID 去重，最后一次尝试决定该节点当前检验结果，重试仍计入尝试成本。未知模型或努力档位不比较。未指定速度只匹配同样未报告速度的记录。覆盖模型时不假定继承的档位一定受支持。历史聚合不构成固定能力评分。

**记忆和统计。** Markdown 保持偏好/项目事实的真源，SQLite 保存来源、可撤销更新和可搜索副本。V9 用户偏好必须能回到用户明确原话；观察和推断带标签。执行开始后记录适配器实际配置及新建/续接状态；未知保持空值。按工作区、角色、宿主、模型、努力、角色配置版本和任务类别分组，节点、尝试、独立测试、超时、冲突分列。可选离线分析见 [worker-feedback.py](scripts/analysis/worker-feedback.py)，无在线 DuckDB 写入或新 daemon 依赖。

**房间显示。** 持久的 `status/taskState.inboxGroup` 仍用于组织调度、恢复、归档和合入。V9 有前台直聊时，房间列表、详情、房间 WS（含首帧）与工作区 WS 统一提供 `displayState:{status,inboxGroup,conversationRoleId}`。所选请求正在运行时显示 `discussing`，确有完成回执时为 `idle`，未完成且无活跃回合时为 `paused`。旧主任务的暂停不会让前台显示暂停。新任务和恢复的 V9 工程按当前阶段计算运行状态。实现阶段为 `coding`，回归、独立审查、主脑验收为 `auditing`。真实决策仍归待拍板；全局停止、进程复检和归档优先，不覆盖为前台直聊。客户端接到没有投影的新状态时清除旧显示。

**直聊焦点与恢复（V9）。** `GET /rooms/:id` 和 `room.state_changed` 给出 `messageFlowVersion,conversationRoleId?,resumeTarget?,organizationResumeRoleId?`。房间状态中的 `conversation` 保留角色、当前提问与最初原件；旧房间按同房间已记录的只读直聊 ACP 投递与答复推断，不改写历史。入队时冻结直聊权限；升级前已经排队的直聊仍按原只读权限投递。焦点由用户收件选择决定，不因后台回合回复而切换。

支持 `session/close` 的 Codex ACP 在同一进程重新加载已打开的会话时，先关闭该进程的会话订阅，再按原会话 ID 加载当前轮的 MCP 地址。已结束回合的令牌仍然失效。

`POST /rooms/:id/resume` 的空体或 `{}` 优先处理当前中断的直聊，否则恢复挂起的主任务。原只读回合不会因升级被当作新写入授权。新的 `context_prepared` 记录实际 `access` 和 `checkout:project|task|private`；直聊回执的 `mayHaveWritten` 可为真、假或未知。若任一次写权限投递后缺回执或可能产生副作用，`resumeTarget.reconcile=true`，显式恢复仅在原项目核对当前现场；只有实际可确认没有副作用才允许沿原编辑权限继续。新发消息不受这一恢复限制。`{target:"conversation",requestEventId}` 仅续接该活跃选择的原请求，过期返回 409，不新增人工消息、不推进主任务纪元。`{target:"organization"}` 明确恢复原编排阶段；实际下一个执行者由阶段决定。已答完的焦点可继续输入，聚焦输入框不会重做已完成的动作。进程核对、归档和功能拍板仍遵守原约束。

**连接恢复。** ACP 在 `initialize`、`session/new`、`session/load` 收到结构化临时 502、503、504，或热进程报告精确对应原会话 ID 的 `session/load` 缺失（-32002）时，提示发送前可更换进程一次。必须已撤销旧令牌、核验进程退出并沿用原总时限。记录 `acp_setup_retry`，包含阶段、状态码、角色、原回合及请求标识。热进程找不到会话时先用原 ID 冷载，确认同一 ID 不存在才新建。适配器声明支持加载但明确返回 `-32601` 且 `data.method=session/load` 时，在原进程新建上下文，重新交付有界原件。鉴权、额度、配置错误、取消和结果不明均不触发此恢复。V8 冷连接维持旧行为。

**模型清单。** 声明支持 `session/close` 的 Claude Agent ACP 可能在网关冷启动时先返回不完整的可选模型。探测模型列表时会在同一进程补读一次。实际回合首次创建或恢复时若找不到指定型号，也会在发送提示前关闭订阅并补读一次。恢复时沿用原会话 ID。仍缺失则拒绝使用该型号。已发送的提示及不支持关闭的适配器不走此路径。

**工具失败（V9）。** 直聊或接待的读操作明确失败或遭拒，适配器空回或在工具失败后取消时，系统在确认没有进行中的工具和已尝试的副作用后，最多在同一原角色 ACP 会话追加一次文字补答（可写会话先收回宿主写权限）；不重发原始委托或图片，不重跑宿主命令。证据或报告不足仍记录为未完成。事件可带 `agent_message.payload.toolRecovery:{reason,firstStopReason}`。V8 旧手动重试保持兼容。配置过的远端可以用可信 Git 执行完整的 `git ls-remote <remote> refs/heads/<branch>` 或标签查询；该只读命令规则用于受限核对或 V8，不是正常 V9 直聊的白名单。
