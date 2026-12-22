# 现行契约 · REST API、WebSocket 与 Web 客户端

> **状态**：反映当前代码实现（As-Is）。返回 [契约索引](README.md) · [架构总览](../architecture/OVERVIEW.md)  
> 所有 HTTP 路径均以 `/api` 为前缀（WS 与当轮 MCP 除外）。跨端类型见 `packages/shared/src/index.ts`，入口校验见 `packages/server/src/runtime/inputs.ts`。

## 当前任务与阅读窗口

- `GET /rooms/:id/milestones?afterId=…` 是房间对话目录。附加正整数 `taskId` 时改取该次委托的时间线，仍返回 `{milestones,throughId}`。仅返回本房间原始提案、分工、整合、拍板、回归、审查和交付的短记录。每项含 `id,kind,createdAt,summary,taskSourceEventId`，有证据时附 `nodeId,tree,exitCode,verdict,stage`。明细按事件 ID 读取，游标是数据库事件 ID，不是 WebSocket 序号。
- `work_progress` 只记录有分工键的节点进入 `merged` 或 `conflict` 的转换。技术结果带 `acceptanceRevision`，对应简报保留 `technicalResultEventId`、`limitations`、`evidenceEventIds` 及可用的 `tree` 和 `commit`，不得用较短的解释覆盖未测范围。
- `GET /rooms/:id/events` 的 `beforeId`、`aroundId`、`afterId` 是互斥的正整数游标，重复传入返回 400。`limit` 默认为 50，范围 1–100。省略游标取尾页，`beforeId` 和 `afterId` 分别取游标以前和以后的记录，均不含游标。`aroundId` 按房间索引读取目标和相邻原文，目标不在该房间返回 404。已知 ID 不经过相似检索。
- 响应的 `events` 按 ID 升序，`hasMoreEvents` 表示尚有更早记录。`aroundId` 和 `afterId` 另给出 `hasNewerEvents`，`aroundId` 同时返回 `room` 以便跨房定位。页内有拍板卡或记忆写入时，`historyContext.answers` 和 `historyContext.undone` 按需补充窗口之后的答复和被撤销的原事件 ID。窗口与实时尾页按房间内的 `seq` 连续性衔接，允许事件 ID 与其他房间交错。
- 打开搜索面板时启动专用 Web Worker，关闭面板即终止。只有选中跨房消息后才按 `aroundId` 读取最多 5 条事件。每个面板使用独立的随机 `BroadcastChannel`，按请求序号接收结果。更改关键词、切换目标或离开面板时取消旧请求，面板关闭时释放频道和线程。线程未就绪或环境不支持时由页面直接读取。已发出的读取超时或失败后由用户重试。
- `GET /rooms/:id/history-context?eventId=12&eventId=17` 只返回 `{answers?,undone?}`。断线缺页且仍有未决状态时，用原始事件 ID 补查。每次 1–100 个不重复正整数，参数错误返回 400。缺失、跨房、非 `decision_requested` 或 `memory.updated` 返回 404。慢响应不阻塞实时尾页，失败可重试。
- 展示层以 `technicalResultEventId`、任务、树和提交核对简报，保留对应版本的限制与回归入口。普通长文从 Markdown 原文块摘取重点，复制取全文。引用追问将同房来源放入 `sourceEventIds`，即使已超过增量游标也重送所引用的正文，不沿用附件或批准。

## 房间快照和推送

`GET /rooms/:id` 返回 `status, taskState, events, hasMoreEvents, liveTurns, activeRoleIds, queue, streamSeq, pendingMemoryCount, hasProposal` 等字段。`hasProposal` 只说明存在需要继续核对的候选。没有候选时省去目标分支查询。新回复、换团队或授权纪元变化时重新核对。先打开旧窗口时，完整目录在使用导航或回到最新后加载。记忆候选只给数量，新增或处理候选时给已打开房间推送各自作用域下的 `memory.candidates {count}`。打开记忆页再读取候选正文。列表和快照直接暴露 `taskState.inboxGroup`。

| inboxGroup | 含义 |
| --- | --- |
| decision | 待操作者拍板、恢复或核查 |
| running | 正在调查、执行、验证或终审 |
| merge | 有已通过终审且尚待合入的本地提交 |
| idle | 空闲 |

`taskState.organization` 可选。它包含 `phase, request, revisionCount, nodes` 及当前 `evidence, briefing, decision` 等阶段数据。`nodes` 为带父指针的树，每个节点有 `id,parentId?,tier,roleId,status,startedAt,endedAt?,summary,changes?,worktree?,commit?`。阶段为 astra / review / decision / done，节点状态为 running / waiting / completed / stopped / failed。已完成节点以时间戳差计算耗时。终审证据包括验证对应的 Git head、工作树、暂存区、文件、stat、实际命令与退出码。简报为 `{summary,files,verification}`，`briefing` 和 `decision_requested` 事件保留于时间线。

房间 WS 包络为 `{type,roomId,seq,ts,payload}`。初始连接及 `room.state_changed` 带 `status,taskState`，变更推送附 `activeRoleIds` 与 `activeTurnIds`。客户端先读快照，以 seq 去重，按 turnId 跟踪 `agent.chunk`。`event.appended` 推送落盘事件，`room.queue_changed` / `diff.updated` / `terminal.updated` 分别更新队列、Diff 和终端。工作区 WS 可按 `/ws?workspaceId=<id>` 订阅，或通过 `/ws?workspaceActivity=all` 订阅所有工作区。两者推送相同的 `workspace.room_activity`，携带 `workspaceId,title,status,inboxGroup,updatedAt,lastActivityId?,notice?`。可选的 `notice` 为 `approval`、`completed`、`delivery`、`failure`、`reply` 或 `reply_failed`，由对应事件触发。客户端用 `lastActivityId` 去重；重新连接从此刻接收新活动。

### 命令提交

房间写接口先完整解析请求体，再按[房间命令顺序](workflow-and-mcp.md#同房间命令顺序)提交。返回的成功响应对应已接收的状态或入队回执。批量归档在所有涉及房间的前序命令完成后统一复核并提交，不阻塞其他房间。

### 已读状态与默认团队

- `GET /operator-state` 返回 `{readActivity,defaultTeam,teamRevision}`。已读游标按房间 ID 索引，使用属于该房间的可见活动事件 ID。默认团队未设置时为 `null`。
- `PATCH /operator-state` 接受 `{readActivity?,defaultTeam?,expectedTeamRevision?,importLegacy?}`。常规团队变更携带期望版本，旧版本返回 409。游标只前进，当前端状态落后时不会回退服务端记录。响应包含推进的游标及当前团队和版本。
- 首次打开可带 `importLegacy:true` 导入现有浏览器的值。已有服务端团队版本时不覆盖，旧游标按房间取最大有效值。仅在成功后清理旧浏览器键。实际变更通过 `workspaceActivity=all` 连接的 `operator.state_changed` 发出。
- 常规已读批次返回 400 时，客户端拆分后逐步定位失效游标。其余房间分别确认，拒绝项回退到已确认值，更新中的更大游标保留。网络失败的批次在重连、刷新或下一次阅读时重试。默认团队未编辑时跟随服务端版本。编辑期间远端变更保留本地输入，用户可重新载入或明确确认覆盖，提交仍带版本检查。

### 定向复核

复用房间消息入口，字段与证据校验见[主线契约](workflow-and-mcp.md)。`taskState.mainline.reviews[].resolution` 随原房间状态更新，包含结论事件、裁决、摘要、证据、影响及核实角色。通过事件号回查原件，不新增复核轮询或独立状态接口。

`mainlineView.reviews` 仅为排队中、核实中或上次缺证的开放意见下发 `{eventId,checking,canRecheck}`。`checking` 包含排队与运行中的核实，`canRecheck` 表示上次缺证后出现可查的新材料。其余意见沿用原主线记录。`room.queue_changed` 仍只包含 `{queue}`。有开放意见时，排队状态变化通过 `room.state_changed` 更新 `mainlineView`。网页无需扫描最近 60 条消息或等待定时器。核实过期时，`work_progress.stage=review_stale` 提示原因，不替代复核结论。

### 验收文件

`GET /api/rooms/:id/acceptance-file?taskSourceEventId=…&revision=…&candidate=…&path=…` 只读一个任务的 CSV。前两项是本房间的任务事件号和验收修订号。`candidate` 是当前验收投影的完整工作树对象号，`path` 必须在这次受验收的文件清单里。

响应 `{taskSourceEventId, revision, path, current, previous?}`。每份文件包含 `{tree, eventId, text}`，事件号指向记录该候选的验证事件。服务端在同一房间、任务和验收修订内选择本次验证之前最近一次命令成功、树号不同的验证记录。上一版命令成功不说明文件验收通过。没有可用历史时省略 `previous`。已知上一版验证、但无法读取该文件时返回 `previousUnavailable: {eventId,reason}`，原因取 `missing`、`too_large`、`unsupported` 或 `restricted`。查看旧版本不会改变当前候选的结论或授权。

普通文件浏览器反映当前磁盘，验收文件来自当时 Git 树中可读的普通文件。仅接受有界 UTF-8 CSV，每个版本最多 256 KiB。路径、候选、任务或可见性失配时拒绝读取，不退回当前磁盘冒充验收原件。归档房间可只读回看，已移除工作区不可访问。合入后已清理托管工作树时，在当前房间所属项目核对同一验收提交与树，仍检查文件可见性。内容以 Git 保存的版本为准，可能与检出时的换行或过滤器输出有别。Git LFS 指针不可预览。

### 外部会话

以 `/api/rooms/:id/external-session` 为基址。一个房间最多关联一条线程。入口只接受指定标识，不接受外部命令、地址、凭据或任意适配器。

| 请求 | 行为 |
| --- | --- |
| GET 基址 | 只读本地快照 `{session?,excerpts,refreshing}`，不触发外部访问。`refreshing: true` 表示房间已有在途读取。 |
| GET 基址加 `?wait=1` | 只等待请求到达时已有的那次读取，结束或取消后再读当前本地快照。无在途请求时直接返回。旁观页面按需等待一次，不轮询，也不启动新的 ACP 读取。 |
| POST 基址 | 仅接收 `{reference}`，值为 `codex://threads/<UUID>` 或 UUID。同一标识不重置快照，换绑清空旧摘录。Web 关联后主动发起首次刷新。 |
| POST 基址加 `/refresh` | 只读拉取。并发刷新同一绑定时共享在途读取，按位置和内容去重。按完整回放计数，保留最近 12 条公开摘录，每条最多 4,000 个 UTF-16 代码单元。历史超出窗口或单条正文被截断时展示相应提示。通过 `lastSuccessAt`、`lastIncrement`、`historyChanged`、`partial`、`lastError` 区分结果。读取失败可返回带错误的原快照，HTTP 200 本身不能证明读取成功。 |
| DELETE 基址 | 解除关联并清理快照。迟到结果不能恢复旧绑定。 |

非法链接返回 400。归档房间只允许查看。未关联刷新、过期绑定或归档写入返回 409。“摘录 #”只在外部快照内定位，不能当作房间事件 ID。不触发消息发送、自动派工、记忆写入或验收通过。

### 断线补拉与通知

Web 客户端在房间补拉合并完成后，先记录进入前的已读游标，再推进已读。只使用当前房间实际收到的活动，不用列表中的较新编号。只有起点可查、房间序号连续且尾部完整时才汇总「上次之后」的变化。无法证明区间完整时只显示当前状态或提示记录不完整。进入历史定位或交付视图不推进对话游标。

待处理房间由当前决策、异常、待复核与交付状态决定。已读只抑制重复提醒。前台可见房间不重复通知，普通直聊回复仅更新未读标记。首次产生开放方案的答复或 `work_proposed` 事件带 `openedProposalEventId`，按新决定提醒。结构化提案事件不改动 `lastActivityId`。后续普通回复不重复触发。P0 优先于 P1，P2 不弹窗。提醒沿用现有 WS 载荷和设备的桌面权限、静音选项。

- 房间详情和状态帧携带 `stateRevision` 与服务端投影 `mainlineView`，其中 `goal,stage,constraints,needsDecision,openReviewCount` 分别对应当前目标、阶段、有效约束、待决定标记及未决复核数。工作区活动保留原 `notice`，另带 `attention`，P0 表示需决策或失败，P1 表示阶段交付，P2 表示普通进展。存在开放方案、受阻条件或重启中断时，后续活动仍维持 P0，原事件的 notice 保留。
- `mainlineView.acceptance` 在工程验收期间提供清单、分阶段计数和当前候选。每行展示事项、阶段、状态和证据。恢复检查点导致已验收提交失效时，当前清单撤去通过状态并清空候选。只有失败命令匹配本任务、修订、工作树及命令原件时，`failedVerificationEventId` 才指向相应记录。`evidenceEventIds` 指向支撑结论的记录，`observationEventId` 可定位本地逐项观测原文。进展栏按目标、进展、拍板排列。结构化清单的 `summary.blocked` 为真时，已结束任务也不能显示验收通过。后续环境未验时只显示本地完成。
- `GET /rooms/:id` 和房间 WS 可同时携带 `afterEventId` 与 `stateRevision`，均为非负安全整数。缺一、重复或非法值返回 400。房间内的事件序号用来判定连续性，事件 ID 允许与别的房间交错。版本回退、跨房间锚点、无效锚点或缺口超过 60 条时返回尾页快照。有效增量含 `sync.mode=incremental`、锚点、截止 ID 和增量事件；无变化时事件可为空。
- Web 先订阅再以 HTTP 补拉，中间帧缓存到快照合并后按序应用。重启时内存里的 `streamSeq` 可以回到零，不能作为持久游标。切换房间、旧响应晚到、断线补拉均保留历史窗口和已有阅读锚点。
- `workspace.rooms_changed` 带 `{workspaceId,roomId,action}`，动作包括 `created`、`updated`、`deleted`。客户端在首屏、目录变更、重连与页面恢复可见时按需加载，普通进度不触发固定频率的列表请求。远端删除当前房间时退出该房间、关闭订阅并清理搜索与记忆来源定位。刷新工作区目录时丢弃被新操作取代的响应。
- 房间连接可发送 `{"type":"diff.watch","enabled":true}` 订阅当前受管工作树，传 `false` 取消。只在编码期间共享文件监听器。控制帧 `diff.invalidated` 使用 `seq:0` 与 `payload.mandateEpoch`，不消耗业务序号。客户端按需请求 `GET /rooms/:id/diffs?source=task`。系统无法监听时附 `unavailable:true`。仅此时前台可见的编码中 Diff 临时按 4.5 秒刷新，恢复监听、隐藏、离开或结束编码即停止。原 `diff.updated` 帧继续携带完整结果。
- 首次连接和重连等快照合并后再订阅 Diff。补拉期间保留有效的失效通知，按任务纪元重新核对。手动刷新任务 Diff 直接读取 `/diffs?source=task`。实时更新到达后，旧手动请求的结果和错误均失效。行内草稿跨版本时只供复制或放弃，不向新版本自动提交。
- HTTP 与 WS 握手使用同一[本机访问策略](../../packages/server/src/transport/access-guard.ts)，只接受原有回环主机和同源请求。此阶段未开启局域网访问。升级成功后若初始化失败，释放订阅和监听并关闭连接。广播隔离单个连接的发送异常。

### Web 客户端

时间线和检查器在同一 React 布局内组合。打开记录区时按需生成工作记录行，关闭后仍保留事件 ID 和原文定位。工作台的挂载、切换和滚动不改变 HTTP、WS 事件形状或历史分页游标。

对话窗口只呈现用户输入、公开答复、必要的附件与对话操作。历史提案、后台执行、回归、审批、记忆和错误记录归工作面板。技术结果有同一委托的最终简报时，优先展示对应答复，原始证据可从记录打开。当前回合、接手预览、待拍板和消息队列在工作面板呈现。切换布局不提交请求或修改事件顺序。

- `myharness.conversation.side` 保存 `center` 或 `right`。并排布局从 1051 CSS 像素开始，右侧对话和右侧工作面板的宽度分别写入 `myharness.conversation.width` 和 `myharness.inspector.width`。
- `myharness.reading` 包含 `face`、`size`、`code`、`width`。正文字体为 `mono|sans|serif`，默认 `mono`。正文和代码各使用 `small|normal|large`，阅读宽度为 `focus|normal|wide`。无效值逐项回退到默认值。均为本地外观偏好，不进入模型输入或共享记忆。
- 「进展」的文件预览取自 `organization.evidence.files`，最多显示前三项。有验收快照时，HEAD、工作树和索引树均与快照匹配才展示。文件列表表示候选版本的改动范围，不能据此推断测试覆盖率。查看进展不读取 Diff。
- 最近一轮的 `timing.submittedMs` 和 `timing.firstTextMs` 从请求发起计时，`durationMs` 从提交给宿主计时。总用时为 `timing.submittedMs + durationMs`。仅在时间点齐全且有序时展示准备、等待首段和首段后三段用时。明细沿用原始事件。

执行树按节点 ID 区分同一角色的并行实例。新派单保留不可变的 `goal`。隔离编辑子任务的 `workerStage`、最近公开活动 `progress` 和产出 `commit` 随房间任务状态持久化；旧记录缺少字段时仍可读取。阶段包括 queued、running、committed、merged、conflict、interrupted 和 failed。committed 表示已有可核验的子任务产出，merged 表示改动已应用于主任务工作树。重连到同一数据目录时读取原房间；独立数据目录各自管理房间。

工作台使用 `taskState.inboxGroup` 分组，在 Diff & 交付按 `organization.nodes[].parentId` 投影执行树。房间快照的 `agentParticipants` 按角色汇总发言数和最近活动时间，包含已翻出消息窗口的参与者。Web 结合实时回合与当前节点展示参与角色。节点详情渲染 Markdown 并折叠长文本。独立子任务 Diff 复用 `GET /rooms/:id/nodes/:nodeId/diff`。文件页复用目录、搜索和预览 API，支持主仓库与任务工作区切换及独立预览。当前拍板卡以快照为准，已选项从成功决策生成的 `human_message` 事件的 `cardId`、可选的 `optionId` 与 `text` 恢复。服务端在创建房间的同一操作中使用当前默认团队，已有房间保持自己的团队。

- `GET /rooms/:id/agent-history?roleId=…&scope=task|room&nodeId=…&beforeId=…&limit=…` 返回按事件 ID 倒序的 `{entries,beforeId?}`，默认 12 条，上限 30。nodeId 只用于当前任务，区分同角色并行实例。taskSourceEventId 将同一任务的多次恢复连在一起。旧记录缺少归属时仍可按角色查看。
- `GET /rooms/:id/agent-history/:eventId` 返回公开正文及已记录的工具摘要，`/diff` 按房间解析保留的子任务或验证引用。新事件 `agent_assigned`、`agent_artifact` 和对应节点状态在同一事务落库。`test_result` 记录可归属的节点。实时回合和首个增量帧可携带 nodeId、requestEventId。
- `GET /rooms/:id/milestones?afterId=…` 返回 `{milestones,throughId}`，条目只含 id、kind、createdAt 和短摘要。目录按游标增量更新，选中旧消息时按事件 ID 补页、挂载和定位。

热切房先显示标签页内缓存（最多 8 间，每间最近 120 条事件），新连接用 HTTP 快照重建序号基线，再合并 WS 帧。阅读位置按房间保留事件 ID 与相对偏移，回到更早的记录时可按游标补页。首次排版期间主动向上滚动离开尾部后，自动跟尾应让出阅读位置。文本草稿和批注绑定的提交保存在本地浏览器，同标签内保留图片、文件引用和发送状态。

房间 WS 在取得执行槽后发送 `turn.progress`。其载荷为 `LiveTurn`，`phase` 为 `connecting`、`opening`、`restoring` 或 `waiting`。快照 `liveTurns` 使用相同的临时状态，`startedAt` 从取得执行槽起计。热进程可跳过连接，首个 `agent.chunk` 清除准备阶段。正常结束由 `agent_message` 收尾，准备失败或重试前发送 `{turnId,phase:"ended"}`。这些临时帧不增加历史事件和通知。已联网的发消息操作跟随序号应用推送，断连时通过快照重新对齐。

`agent_message.payload.timing` 记录本次角色尝试开始后的累计毫秒数，准备阶段依次是 `acquiredMs`、`initializedMs`、`configuredMs`、`submittedMs`。`firstActivityMs?`、`firstTextMs?`、`firstToolMs?` 分别取首个有效 ACP 活动、首个非空正文、首次工具活动。`queueMs?` 是宿主明确报告的各段等待时长之和，已包含在总耗时内。缺失时省略。布尔值 `hot` 指复用进程，`resumed` 指加载原会话。原 `durationMs` 仍从提交提示词起计。以上均为服务端时间，排队等待被调度和浏览器绘制另计。

## 其他工作台入口

普通文件夹作为房间主目录时，直接对话和终端在该目录运行。工作区不自动建仓或选定子仓。分支和工作树枚举跳过无 Git 的成员。显式 Git 工程委托与该成员的分支、工作区差异请求返回 409。会话与删除操作保留原有权限和忙碌检查。

- `GET /workspaces` 默认列出未移除工作区；`?includeDeleted=1` 同时返回软删除项及其 `deletedAt`。`POST /workspaces` 接受 `{name,projectRoots,primaryProjectRoot}`，一次事务保存一个多项目工作区；单项目仍兼容 `{name,repoRoot}`。所有根先规范化、去重并验证，任一失败不写入任何工作区。普通目录沿用 `repoRoot` 保存所选绝对路径，`defaultBranch` 为空字符串。工作区和成员均使用同一约定。选择仓库子目录时不扩大到父仓。Git 根目录仍验证 HEAD。
- `PATCH /workspaces/:wsId` 接受 `{name?,projectRoots?,primaryProjectRoot?,symlinkFiles?,setupCommand?,opener?}`。成员增删在一次事务内完成；仍被房间绑定的成员不能移除；默认主项目只影响新房间，已有房间的 `projectRoot` 不变。项目设置按成员保存，切换默认主项目不会把原主项目的初始化命令或环境文件复制给新主项目。异步校验期间工作区被移除时返回 404，不复活。
- `DELETE /workspaces/:wsId` 为可恢复软删除。存在执行、队列或运行中终端时返回 409。保留房间、事件、任务状态、Git 绑定、记忆与本地目录。`POST /workspaces/:wsId/restore` 恢复。已移除工作区的房间读取和写入统一返回 404。
- `POST /workspaces/:wsId/open`：接收 `{worktreeId?}`，只打开该工作区的注册目录或已验证的任务工作树，按工作区的 `opener` 选择系统打开器、`code` 或 `agy`。无需传入客户端路径或命令。
- `GET /workspaces/:wsId/worktrees`：返回 `ManagedWorktree[]`，包含 ID、路径、分支、HEAD、状态与关联房间。只纳入 Git 注册、所有权和目录均一致的持久任务工作树。
- `GET /workspaces/:wsId/branches?project=<绝对根>`：普通文件夹返回空的 `defaultBranch` 和 `branches: []`，Git 成员列出本地分支，返回 `{defaultBranch, current?, branches: string[]}`。缺省使用默认主项目。`current` 是当前检出的本地分支；命令使用隔离 Git 环境变量，不经过 shell。
- `DELETE /workspaces/:wsId/worktrees/:id`：接收 `{expectedHead, confirmDirty?}`，清理已完成或废弃且无活跃进程的工作树，保留分支与记录。脏工作树二次确认后移至 daemon 同卷归档，返回 `{id, removed, archivePath?}`。
- `GET /workspaces/directories?path=<绝对路径>`：工作区选择器接受绝对路径、`~` 和 `~/` 前缀，默认浏览用户主目录。可见子目录均可选择，Git 标识只辅助显示。返回 `{path, name, parent?, isRepository, entries:[{name,path,isRepository}], shortcuts:[{label,path}]}`，选择结果仍由注册接口验证。
- `GET/POST /roles` 列出或创建角色。通过 `PUT /roles/:roleId` 更新配置。
- `DELETE /roles/:roleId`：删除未被运行任务或待续写任务使用的角色及其会话配置。历史事件保留原 actorId。
- `GET /roles/presets` 返回本机角色预设 `[{id,label,acpCommand,acpArgs,recent}]`。可用 ID 为 `agy`、`codex-acp`、`claude-agent-acp`，npm 适配器使用已安装的 Node 入口。`recent` 为同一启动命令和参数下各注册角色最近回复中的 `{roleId,profileVersion,configOptions}[]`，仅含匹配当前版本的模型、深度和速度。新回复、实时回合和首个流式分片带 `profileVersion`，缺版本的历史仅匹配初始版本 1。选项按型号匹配，HTTP 422 后该型号失去确认，直到重新探测成功或由用户显式改为手工设置。提交提示词之前按最终 ACP 回执校验实际生效的配置。
- `GET /roles/presets/:presetId/options?model=<模型 ID>` 返回 `{configOptions}`。角色管理与房间覆盖共用预设探测。未指定型号时，支持 `session/options` 的适配器可直接返回默认型号、思考深度和速度。当前型号可复用同一份有效回执。切换到其他型号或缺少查询能力时，在临时会话应用后读取。成功结果按预设和模型缓存 60 秒，`refresh=1` 强制重拉。显式设置的无效值报错，房间切换至不同模型时仅沿用该模型支持的全局思考深度与速度。
- Codex ACP 预设探测与运行共用宿主选择。优先使用 `CODEX_PATH`，其次为 `MYHARNESS_CODEX_EXECUTABLE`、绝对 PATH 条目中的 Codex 可执行文件，缺失时采用适配器内置版本。对已有角色同样生效。宿主负责加载个人及项目指令，Straw 通过 ACP 传入角色 Prompt。
- `GET/POST /workspaces/:wsId/rooms` 列出或新建房间。列表默认 `?archive=active`，另支持 `archived` 和 `all`。房间的 `archivedAt` 是毫秒时间戳或 null。新建房间接受 `{title,projectRoot?}`；`projectRoot` 必须是工作区成员，缺省为默认主项目。房间记录持久化 `projectRoot`，旧房间在迁移时回填。
- `POST /rooms/:id/archive` 和 `/restore` 更新房间归档状态。归档要求房间空闲且没有待处理的任务、队列或进程核查。重复请求幂等。房间与工作区活动推送同步归档变更。归档房内对话与 Diff 批注只读。发送消息（含点名、排队和纠偏）、新增或修改批注、删除批注、交办整改和核销均返回 409，并提示先点击「恢复房间」。恢复后可继续原任务的交互。
- `GET /workspaces/:wsId/room-search?query=…&beforeId=…&limit=…` 搜索本工作区房名和已落盘的 `human_message` / `agent_message` 正文，包含归档房。回应 `{hits,beforeId?}`，条目含 `roomId,title,archivedAt,eventId,snippet`。房名命中时 `eventId` 为 null。查询最多 512 个 UTF-8 字节，默认每页 20 条，上限 50。SQLite 在迁移事务中回填 `room_search_entries` 与 FTS5 索引，后续随写入、改名和删除更新。
- `DELETE /rooms/:id` 删除房间时先核查受管工作树与进程，脏工作树仍返回 409。删除成功后回收该房间未被检出、且 tip 已可从工作区注册默认分支到达的任务分支。归档工作树和含未合入提交的分支保留。新 checkpoint 引用按 `refs/myharness/checkpoints/<roomId>/<uuid>/{index,worktree}` 归属房间；旧版匿名 UUID 引用缺少归属记录，自动回收跳过。普通工作树清理、批量 prune 与删房相互独立。
- `GET /rooms/:roomId/diffs?source=task|working_tree|branch&ref=<本地分支>&project=<绝对根>`：只读对比源。`task` 只返回当前房间主项目的任务 Worktree 相对 `baseCommitSha` 的 Diff，支持行内批注；`working_tree` 和 `branch` 使用 `project` 指定的成员项目根，缺省为房间主项目。响应为 `DiffSourceResult`：`{source, base, target, stat, files, patch, reviewable}`。`ref` 仅用于 `branch`，先经 `check-ref-format --branch` 与 `--end-of-options` 校验，只接受本地分支名，拒绝选项注入与任意 rev 表达式。非 `task` 源 `reviewable: false`。
- 任务 Diff 附 `review: {id,head,tree,dispatchable}`。版本绑定房间、任务分支、基线、HEAD、暂存区、工作树和补丁。SQLite 表 `diff_review_notes` 保存经补丁核实的原始行、批注版本和整改归属。批注保存与交办独立于聊天草稿，交办时重新核对当前版本。
- `GET /rooms/:id/diff-review` 返回 `{notes}`。`POST` 接受 `{version,anchor:{path,side,line},body}`，side 为 before 或 after，正文最多 2,000 字符。`PATCH /:noteId` 接受 `{revision,body}`，`DELETE /:noteId` 接受 `{revision}`，已交办批注冻结。
- 在同一批注路径下，`POST /dispatch` 接受 `{version,notes:[{id,revision}]}`，单批最多 20 条。要求当前任务 Diff 已验收且快照一致。交办事件与任务在 SQLite 中一起提交。整改回合可在原受管任务分支上产生中间提交。检查点核验新 HEAD 是回合开始时 HEAD 的后代。终审核验被验收的 HEAD 包含原交办提交，两次检查都覆盖新增提交历史中的受保护路径。提交归因使用房间和交办事件，比较原批注树与验收树后写入结果。`POST /:noteId/resolve` 接受 `{version,revision}`，操作者在同任务、包含整改产出的已验收版本上核销。重复、陈旧或整批无内容变化时返回 409。
- `POST /rooms/:roomId/task/reset`：无活跃任务时清空任务上下文并回到 `idle`。保留房间设置、聊天历史和记忆，递增 `mandateEpoch` 并广播空 `diff.updated`。若现存任务工作树包含未交付改动，或稳定目录中的任务提交尚未合入注册默认分支，返回 `409`。目录已从磁盘删除时允许解绑。
- `GET /rooms/:roomId/delivery/preflight` 对已审计的 `finalCommitSha` 和当前交付目标执行 `git merge-tree` 预检。`DeliveryPreview` 包含两端分支和提交、合并方式、冲突路径，以及可选的 `baseBranch,baseHead,originalBranch,proposedBranch,alternatives,targetVersion`。`alternatives` 的每项为 `{branch,checkedOut}`。
- `POST /rooms/:roomId/delivery/target` 接收 `{branch,expectedBranch,expectedDefaultHead,expectedTaskHead,expectedTargetVersion?}`。成功后返回本次校正后的 `DeliveryPreview`，不合入。
- `POST /rooms/:roomId/delivery/merge` 接收 `{expectedDefaultHead,expectedTaskHead,expectedTargetVersion?}`，核对目标版本，重复预检并核对两端 ref、索引、目标分支检出状态与本地现场，只在条件仍满足时执行本地快进或普通合并。冲突或现场变化返回 `409`，保留未提交改动。
- `GET /rooms/:roomId/files?source=repo|task&path=<相对目录>&root=<预期根目录>&project=<绝对根>` 与 `/files/content`：只读目录与源码预览。房间不存在或所属工作区已移除时，目录、文件内容和跨项目搜索均返回 404。返回共享 `RoomFileDirectory` 或 `RoomFileContent`。`project` 必须是工作区成员，缺省为房间主项目；`task` 仍只读主项目任务 worktree。响应携带 `project`（规范根身份）与 `projectName`。拒绝越界、Git 元数据、符号链接、硬链接和 Git 忽略路径。普通文件夹按需枚举非隐藏文件，进入子仓后按该仓的规则判断可见性，返回路径仍相对所选目录。Git 项目内继续拒绝嵌套仓库。源码只读 UTF-8 文本，限制 256 KiB。
- `GET /rooms/:roomId/files?source=repo|task&query=<子串>&project=<绝对根>`：返回 `RoomFileSearch`。`source=repo` 且省略 `project` 时跨全部成员项目搜索，`hits` 每项携带规范根 `project`、显示名 `projectName` 和相对 `path`；同名目录不会合并。文件引用使用 `{source,path,project?}`，发送时按 `project` 重新校验并读取对应根。
- `GET /memory?scope=…&workspaceId=…&roomId=…&query=…&limit=…&offset=…&archive=active|archived|all`：无查询时返回 `{docs: KnowledgeDoc[]}`，搜索时返回 `{hits: ScopedMemoryHit[]}`。`archive` 默认 `active`，归档资料不出现在默认目录，但可切换查看或用搜索按需检索。可选分页参数，默认 20 条，最多 100 条。
- `POST /memory/docs/:docId/archive` 与 `/restore`：归档或恢复知识库笔记和导入文档。托管偏好与项目事实（`memory-profile:` 文档）明确拒绝单独归档，不能被这两个接口修改。
- `GET /maintenance/archive-preview?before=<ISO>&workspaceId=…`：返回一次性归档范围计数。自动范围只纳入 `createdAt` 和 `updatedAt` 都早于截止时间、尚未归档且无执行/队列/终端的房间，以及截止前未归档的非托管知识文档。可追加重复 `roomId`/`docId` 查询参数预览显式白名单。
- `POST /maintenance/archive`：接受 `{before,workspaceId?,roomIds?,docIds?,confirm:true}`。显式数组必须是字符串数组，空数组表示零项，绝不回退为全选；未知、已归档或忙碌项返回 409。归档只写 `archived_at`，不修改任务状态、Git 绑定、偏好或项目事实。归档完成后向房间订阅推送带新 `archivedAt` 的 `room.state_changed`，匹配的工作区订阅收到 `workspace.room_activity` 和 `workspace.rooms_changed`（`updated`）。
- `GET /memory/section`：接受相同的工作区/房间上下文和 `itemId` 或 `docId`（可加 `sectionPath`），返回受限的 `MemorySectionResult`。
- `POST /memory/notes`：接收 `{scope,workspaceId?,roomId?,title,text,tags?}`，返回创建的 `KnowledgeDoc`。工作区和房间层须提供对应上下文，房间须归属于给定工作区。
- `POST /memory/import-path`：接收 `{scope,workspaceId?,path,tags?}`，作用域限 `workspace` 或 `global`。`path` 为用户选定的绝对路径，返回 `{imported,updated,unchanged,deleted}`。支持 `.md`、`.markdown`、`.txt` 和递归目录。
- `POST /memory/docs/:docId/resync`：通过查询参数传上下文，从原路径重读文档，返回相同的导入计数。源文件已删除时清除文档及切片。
- `POST /rooms/:roomId/terminal/run` 接受单行 `{command}`，在房间已验证的任务工作树或主仓库启动操作者命令并返回 202。`GET /rooms/:roomId/terminal/state` 和 `POST /rooms/:roomId/terminal/stop` 返回最近输出和执行状态，未启动过时返回 `null`。`terminal.updated` 推送最近 200 KiB 的 stdout、stderr 与退出状态。终端使用普通 stdio 与进程树监管，适合在当前目录运行单条命令。
- `GET /rooms/:roomId/checkpoints` 列出当前任务分支的快照。`POST /rooms/:roomId/checkpoints/:id/restore` 按记录恢复工作目录与暂存区，广播 `diff.updated`。发生实际回滚时作废当前交付结论。Git 分支 HEAD 保持原位置。活跃写入和变更冲突返回 409。
- `POST /workspaces/:workspaceId/worktrees/prune` 返回 `{removed,skipped}`。只回收已合入或闲置干净的受管工作树，保留活动、脏态和未合入提交的工作树及本地分支。

- 房间详情提供最近 60 条消息，`GET /rooms/:id/events?beforeId=…&limit=50` 返回更早的事件与 hasMoreEvents。队列支持 `DELETE /rooms/:id/queue` 或按队列项 ID 取消。
- `POST /rooms/:id/stop` 停止房间，`POST /rooms/:id/turns/:turnId/stop` 停指定回合。中断由 `POST /rooms/:id/resume` 恢复。角色临时设置使用 `POST /rooms/:id/roles/:roleId/override`。
- `GET /rooms/:id/attachments/:attachmentId` 只返回所属房间的图片。消息可附 PNG、JPEG、WebP、GIF，最多三张、每张 5 MiB。文件引用最多 12 个，按所选工作树验证可见性。支持图像的 ACP 接收原始图片块，其余适配器收到文字提示并产生 attachment_notice。
- `POST /rooms/:id/revert-turn` 接受 `{expected:{head,worktreeTree,indexTree}}`，按停止时快照恢复。

## 房间显示与工作台投影

**工作台。** `GET /api/rooms/:id?includeDiff=false` 可读取不含任务 Diff 的快照，缺省仍包含任务 Diff。工作台初始展示进展，进入变更时独立取 Diff，离开时停止轮询。执行中的补充和纠偏携带显示中的纪元。明确的「继续」可在挂起的 Astra 工程上使用，未完成直聊的恢复优先。

**房间显示。** 持久的 `status/taskState.inboxGroup` 仍用于组织调度、恢复、归档和合入。有前台直聊时，房间列表、详情、房间 WS（含首帧）与工作区 WS 统一提供 `displayState:{status,inboxGroup,conversationRoleId}`。所选请求正在运行时显示 `discussing`，确有完成回执时为 `idle`，未完成且无活跃回合时为 `paused`。仅后台工程暂停时，房间分组随前台对话更新，运行时为 `running`，正常结束为 `idle`（有待交付时保留 `merge`）。保留后台恢复入口。真实待决和进程复检优先。新任务和恢复的工程按当前阶段计算运行状态。实现阶段为 `coding`，回归、独立审查、主脑验收为 `auditing`。真实决策仍归待拍板；全局停止、进程复检和归档优先，不覆盖为前台直聊。客户端接到没有投影的新状态时清除旧显示。

**直聊焦点与恢复。** `GET /rooms/:id` 和 `room.state_changed` 给出 `conversationRoleId?,resumeTarget?,organizationResumeRoleId?`。房间状态中的 `conversation` 保留角色、当前提问与最初原件；旧房间按同房间已记录的只读直聊 ACP 投递与答复推断，不改写历史。入队时冻结直聊权限；升级前已经排队的直聊仍按原只读权限投递。焦点由用户收件选择决定，不因后台回合回复而切换。
