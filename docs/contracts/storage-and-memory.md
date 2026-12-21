# 现行契约 · 存储、队列、工作经验与记忆

> **状态**：反映当前代码实现（As-Is）。返回 [契约索引](README.md) · [记忆与检索](../architecture/MEMORY-RETRIEVAL.md)  
> 向量索引由守护进程主连接写入。现有 Markdown 偏好和项目事实仍按下文维护。

## 存储与知识

- `rooms.state_revision` 原位添加，初始为 0。房间更新、归档和旧接待状态迁移实际改变记录时递增该值。重复打开已迁移的库不会再次递增。状态版本、事件游标和主线版本使用不同的计数范围。
- `operator_read_activity` 以 `room_id` 为主键，房间删除时级联清理。工作区软删除期间拒绝推进其房间的已读游标，恢复后保留原进度。单行 `operator_team_state` 记录默认团队 JSON 及修订号。新建房间优先取有效的服务端默认值，删除角色时清理相关引用。
- 语义线程以 `readOnly` 和 `PRAGMA query_only` 访问索引源和检索结果，每批最多 8 项。主连接在同一事务复核当前原文、可复用范围和摘要后写入 `memory_vectors`，再确认批次。迟到结果不可复活已删除、已更新或已撤销的资料。

行内批注统一保存在 `diff_review_notes`。前端从房间批注接口加载、按版本提交和交办，聊天草稿单独保留。工作区记忆查询统一使用 `GET /memory?scope=workspace&workspaceId=…&query=…`，手动记录使用 `POST /memory/notes`。

### 外部只读快照

`room_external_sessions` 以 `room_id` 为主键，删房级联清理。`generation` 用于在途结果的条件提交，`snapshot_json` 保存绑定、回放摘要、最近成功时间、错误与有限公开摘录。与房间消息、搜索和长期记忆分离。仅守护进程主连接写入。读取在队列外进行，结果提交时再核对房间、归档、维护状态及绑定。单房或批量归档、软删工作区、进入删房维护时取消该房间正在进行的读取。恢复房间不会让旧请求生效。读取成功或失败后写入快照都会递增代次。解除后清空快照内容并保留代次，防止同一线程重新绑定后误收旧结果。

### 工作经验

- `GET /memory/cases?workspaceId=…&beforeId=…&limit=…&archive=active|archived|all` 返回 `{cases:TaskMemory[],beforeId?}`，按最新来源事件倒序，仅一个工作区。`archive` 默认 `active`，已归档来源的工作经验不出现在默认列表，可切换查看；自动接手是显式历史请求，仍可检索已归档任务并标注。默认 12，范围 1–50，`beforeId` 是排除式游标。字段以 [TaskMemory](../../packages/shared/src/memory.ts) 为准。`taskEventId` 绑定该次委托，`sourceEventId` 绑定当前原件，档案和任务分别管理。
- `POST /memory/cases/:sourceEventId` 仅接受 `{roomId,excluded:boolean}`，成功返回 `{changed:true}`。房间不匹配、归档或原件更新返回 409。排除只影响自动接手和接手详情，保留原始会话、普通检索及独立档案。
- `task_memory_pending` 与原事件同时入库，`task_memories` 每次委托一行，`task_memory_fts` 可重建。`dependencies_json` 保存完整来源号用于撤销检查，展示的 `evidence` 最多 12 项。派工按来源事件截点还原。技术结果优先于后续简报暂停，修改必须有同委托、同验收修订和同树的成功测试与独立审核。讨论只记 `discussed`。历史回填依靠正式事件，普通直聊只接受当轮已标 `leadReply:true` 的成功可写答复。删房级联移除索引。

### 长期偏好和项目事实

**证据与候选。** 可写的主脑对话结束后，明确的长期偏好可由同房间用户原话自动记录。经过整体验证且已经接受的代码交付只记录可核对的版本与验证结果。临时要求、只读回合、私有检查和未验证推断不自动变成长期规则。反复出现的使用习惯可进入待确认区。旧版档案本身不接入检索。

- `GET /memory/candidates?workspaceId=…` 返回 `{candidates,semantic}`。候选包含 `id,target,key,content,reason,createdAt`，有来源时附 `roomId,sourceEventId`，拟替换旧记录时附 `previous:{section,content,updateEventId?}`。本地模型状态为 `off|standby|indexing|ready|unavailable`。只有待处理项需要用户确认。
- `memory_candidates.id` 单调分配，迁移保留既有编号。`previous_json` 保存提议时的原条目。唯一约束仅对待确认项生效。同义偏好和已过期的同键候选不反复展示。确认时校验原内容与更新号，跨房确认事件已删除也不得恢复已撤销的原话。
- `POST /memory/candidates/:id` 接受 `{action:"accept"|"dismiss",roomId,content?}`。接受可带修正后的原文，保存可撤销的确认与来源。`target` 为 `preference` 或 `facts`。确认先追加 `memory.confirmed`，再写入同一事务下的档案更新。忽略不写档案。归档、候选已处理、越过工作区、更正时同键冲突返回 409。已生效的写入沿用 `POST /memory/undo`。
- `search_memory` 保留房间、工作区、全局的可见范围。明确代码标识符和路径优先精确检索，材料不足时在首屏补查语义并合并排名。`expand:true` 可显式要求补查。后续分页保留全文检索顺序。检索重新核对可见范围和事件上界。冷查询最多等待 1.2 秒，热查询最多等待 300 毫秒。索引构建期间及不可用时继续全文检索。
- `search_history` 仅向本次负责的 Astra 主脑开放，在工作台其他房间和工作区查找公开记录，命中项包含来源工作区、房间与事件 ID。跨工作区原文通过 `get_memory_source` 按本次命中读取，不能靠枚举 ID 获取。外部材料仅供参考，不得用作本次批准或验收。执行者与审查者只得到必要摘要。跨房命中为 `sourceKind:message`。记录来源时不保存外部正文片段，涉及外部资料的回复附 `externalHistory:true` 和 `historyIds`。续接前复核原始来源，失效时重建会话。相关回复不会进入其他角色的普通上下文、执行回执和原文展开路径。转交任务或写回前核对本轮和已续接的历史来源，拦截整段照搬。受限普通答复也不可回退为可批准的提案。助手负责按任务需要概括，程序无法判断任意改写是否足够精简。
- `provenance:{kind,sourceEventId,quote?}` 绑定当前房间。`explicit` 要求本轮人类原话，写入内容须为准确摘录。只有对话主脑可写全局偏好。偏好要求明确的长期表达，不能截取否定句中的片段。删除偏好或项目事实要引用本轮完整的移除要求，范围必须一致。原话明确指定条目键时也要匹配。`observed` 由服务端从成功测试或已验收提交生成受限描述，不采用模型自行扩大的结论。`inferred` 仅可提交项目建议，用户确认前不进入生效档案。只读、私有检查及工具失败后的补答不能写记忆。
- `memory_candidates` 按目标、工作区、键和正文去重。`memory_vectors` 是可重建的 BLOB 缓存，按来源类别和 ID 定位，记录模型、内容摘要和维数。向量维数为零、范数为零或非有限时跳过该次写入，无效查询向量返回空的语义候选。推理与排序在后台执行，记录变更使旧向量失效，旧权限不能通过命中缓存恢复。删除房间会移除仍与来源一致的托管条目，保留人工改写。同键撤销时若上一版本依赖已删除的来源，只移除当前版本。
- `memory.undone` 与条目更正使旧原生回合失效。经验证的新版本回执只适用于它自己的版本。角色降级时不能继承主脑会话。能在加载后重新配置并核对当轮授权的 Codex Astra 直聊可以保留原线程，其他适配器仍按读写模式隔离。

`workspaces,workspace_projects,roles,rooms,events,room_role_sessions` 保存工作区、成员项目、角色、房间和消息。`workspace_projects` 以 `(workspace_id,repo_root)` 为主键保存规范成员根、显示名、默认分支、设置与顺序；`workspaces.repo_root` 对多项目工作区使用内部唯一键，公开记录由默认主项目回填 `repoRoot/defaultBranch/settings`。`workspaces.deleted_at` 是可恢复移除标记。`rooms.project_root` 持久化每个房间的主项目，旧库按原工作区根回填。`rooms.task_state_json` 保存团队槽位、组织阶段、节点、验证证据、Git 绑定及卡片。隔离子工作树沿用工作区的 `symlinkFiles` 副本和 `setupCommand`。节点可选 `workerSetup` 记录初始化状态、退出码及诊断。已完成初始化的节点沿原树恢复。重试未完成的初始化前核对冻结基线和暂存区。新波次复用目录时从主仓更新已核验的受保护副本。同一任务内，子树从主任务树复制这些文件，主仓其后的变化随下一波生效。子实例拥有独立 ACP 会话，避免覆盖同角色持久会话的游标。V7 数据原位迁移，保留事件、Git 绑定、角色覆盖、附件、已采纳方案的历史事件与记忆来源；旧工具信任和方案工作流表退役。

`rooms.task_state_json` 中的 `organization.workerBatch` 保存冻结基线、派单节点 ID、父树起始快照及可选应用计划。批次和全部节点先于 MCP 派单回执持久化。隔离子提交与所属引用原子发布，恢复时核对引用、父提交与父树快照。若父树现场已变化，保留修改、标记冲突并交回 Astra。`worker_attempts` 以 turnId 去重，`worker_experience` 按 workspaceId 和 roleId 保存笔记与版本。

[StoreDatabase](../../packages/server/src/storage/store-database.ts) 管理连接、语句缓存及嵌套事务。启动时在同一连接执行[原位迁移](../../packages/server/src/storage/store-migrations.ts)，由各领域模块共用。服务端和集成脚本经 `store.rooms`、`store.roomEvents`、`store.queue`、`store.sessions`、`store.memory` 等只读领域对象访问；跨领域写入仍使用 `store.transaction`。运行时命令排序不写入消息队列。

工程验收清单随原房间工程状态保存。`work_audit` 保存本版逐项结论和观测，通过项另引独立验证事件，不另建验收表。逐项审查用 `engineering.audit.eventId` 直接定位原件。无逐项数据的旧文本清单保留原回执格式，通过交付结果回链；历史记录可按任务、节点与修订查找。通过逐项校验后写入的审查事件带 `itemsEvidenceVersion: 1`。没有标记的历史审查按引用 ID 批量核实，不能因引用了另一份审查而判通过。缺失或版本不匹配的审查记录不提供通过证据。

定向复核沿用队列的原始输入和请求回执。排队时保存提案版本、原意见、有效材料与授权绑定。处置历史保存在 `work_audit`，当前结论随房间主线一起持久化。

`room_message_queue` 按房间和插入序号保存 FIFO。队列预览只返回 `id,text,roleIds,createdAt`，完整输入（含图片、文件引用、审阅提交与验证命令）留在 SQLite。每间上限 16 项，图片 Base64 累计上限 24 MiB。出队、写入 `human_message` 和更新房间任务状态在同一事务中完成。恢复检查结束并建立 MCP 入口后，可运行的队列继续消费；暂停、待拍板和进程复检中的房间等待恢复。显式房间 Stop 清空队列，单回合 Stop 和 daemon 关停保留队列。

`knowledge_docs,memory_items,memory_fts` 保存可见域和 FTS5 检索索引。`knowledge_docs.archived_at` 区分默认目录与已归档资料；托管偏好和项目事实不在知识文档目录中。中文检索沿用一元、相邻二元词与英文标识符。个人偏好在 `<dataDir>/memory/preference.md`，项目事实在 `<dataDir>/memory/workspaces/<id>/facts.md`。读取档案使用 `GET /memory/profile`，facts 手动编辑要求 `expectedRevision`。偏好 PUT 返回 403。撤销用 `POST /memory/undo {roomId,eventId}`，同键冲突或重复撤销返回 409。

## 只读接手

明确请求继续或回顾历史工作时，Astra 可按线索查找其他房间。当前工单提到日期、上次处理人等信息不足以触发接手。用户明确改为新问题或拒绝历史候选后，后续消息沿用当前直聊。`human_message.payload` 记 `directAccess:"readonly"` 和 `handoff:true` 或所选来源，限定本项目时记 `handoffWorkspaceOnly:true`。后续补关键词和选择沿用限制，用户明确放宽后才可跨项目。新执行、补充、纠偏、媒体和引用不作为自动接手选择。已有待恢复的本房间工作仍走原入口。

- 选择同名任务使用 `POST /rooms/:id/messages`，正文仅含 `{text,recipientRoleId,requestId,handoff:{replyEventId,sourceEventId}}`。两个事件号均为正整数。原回复须属于当前房间、当前 Astra 的成功歧义回执，所选来源须仍可读。不能排队。参数组合错误返回 400，角色变更、来源失效、重复消费或同请求键不同内容返回 409。相同请求键和内容返回原接收结果。
- 活动中的 `LiveTurn.handoff` 由 `{kind,sourceEventIds,preparedEventId}` 组成。`preparedEventId` 取这次请求的人类事件号。`GET /rooms/:id/handoff?preparedId=…` 仅供该房间当前 Astra 的活动回合预览。回合结束后返回 `stale`。不能同时指定 `replyId`。预览不可用于选择或执行。
- `context_prepared` 和 `agent_message` 都带 `handoff:{kind,sourceEventIds}`。`kind` 取 `matched`、`ambiguous` 或 `missing`。`contextDelivery.handoffBytes` 记录编码后的历史 JSON 字节，计入 `inputBytes`。`promptTextBytes` 包含交接指令。交付以 8 KiB 为预算，超出时缩短字段并标记 `truncated`。模型只得到汇总的来源号和 `evidenceTypes`，子回执的链接由界面从原房间查询。答复记 `externalHistory:true`，无原文阅读凭据，不可成为本房间的可执行提案。
- `GET /rooms/:id/handoff?replyId=…` 按当前来源与版本重新生成 `{kind,cases}`。来源被替换、排除、撤销、删除或主脑变更时返回 `{kind:"stale",cases:[]}`。版本 `same` 要求同一工作区的 HEAD、提交树和原验收匹配，且工作区干净。`changed`、`unverified`、`other-workspace` 均需重新核实。
- 只读接手不挂载 MCP，不自动续跑或写档案。支持按轮重新配置的 Codex Astra 使用本房间已有直聊线程，投递前将接手来源号写入 `room_dialogue_sessions` 的 JSON 检查点。后续复用前重新核对可见性和访问范围，撤销或排除后不再加载，可主动重置。其他适配器的接手仍使用独立 ACP 会话。回执只引用原件。接手之后较早的本房提案附 `requireExplicitReview:true`，不能凭 `go` 等短句自动批准。手动核对后仍按原始事件、分支和 HEAD 校验。

## 个人指令与记忆统计

**个人指令。** `GET /api/instructions` 读取本地数据目录内唯一的 `{text,scope,revision}`。初值是空文本、`all`、0。`PUT /api/instructions` 接受 `{text,scope,expectedRevision}`，上限 8,192 个 UTF-16 码元。版本冲突返回 409，同内容同范围重复保存不递增。空文本清空指令。`leads` 覆盖 Astra 主任务和团队配置中的 Astra、Neon 直聊。未配团队时只识别 Astra 句柄，同角色作为子代理不接收。`all` 扩至所有 V9 角色。写入 `operator_instructions` 后自下一回合生效，不改原生指令文件。配置参与会话续接检查。`context_prepared.payload.operatorInstructions` 只含 `revision,scope,applied`，不记录指令原文。

**记忆和统计。** Markdown 保持偏好/项目事实的真源，SQLite 保存来源、可撤销更新和可搜索副本。执行开始后记录适配器实际配置及新建/续接状态；未知保持空值。按工作区、角色、宿主、模型、努力、角色配置版本和任务类别分组，节点、尝试、独立测试、超时、冲突分列。可选离线分析见 [worker-feedback.py](../../scripts/analysis/worker-feedback.py)，无在线 DuckDB 写入或新 daemon 依赖。
