# 现行契约 · 消息路由、房间主线、MCP 与工程编排

> **状态**：反映当前代码实现（As-Is）。返回 [契约索引](README.md) · [架构总览](../architecture/OVERVIEW.md)  

## 消息与团队配置

`PATCH /rooms/:id` 接受 `{title?, team?}`。team 整体替换并持久化在 TaskState 中，以下示例将执行池容量设为 20。

```json
{"team":{"neonRoleId":"role-n","astraRoleId":"role-a","subagentRoleIds":["role-w"],"maxConcurrency":20}}
```

ID 对应已注册角色。`neonRoleId` 可省略，指定时须与 `astraRoleId` 不同。`subagentRoleIds: []` 表示向调查与工程派单开放全部已注册角色。非空数组限定池内角色，允许包含主脑，ID 不重复。Astra 可亲自实现，也可多次实例化同一角色。并发上限须为正安全整数，省略为 10。显式设置的进程级 `MYHARNESS_ACP_POOL_MAX` 仍约束所有房间。新房间默认由已注册的 Astra 接收，保留用户选择的默认团队。未配团队时仍支持单角色直聊。

`POST /rooms/:id/messages` 接受 `{text, attachments?, fileReferences?, test?, reviewTaskHead?, mode?, expectedEpoch?}`，返回 202 和已记录的事件或排队项。文件引用为 `{source,path,project?}`；`project` 是成员项目的规范根，发送时按它重新校验并保留到 ACP 上下文，成员 B 独有的同名路径不会退回主项目。显式收件人和点名优先，默认直接与 Astra 对话。仅附图片时遵循相同路由。收件人不支持图像时，在答复前写入 `attachment_notice` 并向原收件人提供文字说明，保留本地图片。直聊以会话主项目为工作目录，工具权限取决于本轮访问模式。Diff 批注通过 `reviewTaskHead` 核对原审阅提交。用户提供的 `test` 优先于角色提出的回归命令，命令形状为 `{command,args,timeoutMs?}`。

运行中显式传 `mode: "queue"` 将独立消息排在当前工作之后，冻结收件人和访问模式，按 FIFO 消费。自动排队的追问绑定原任务，若委托已替换则停止派发。显式只读请求进入只读直聊，不更新长期记忆。同时指定 `mode:work`、`mode:steer` 或 `proposal` 返回 409。旧队列按原收件人投递，只读原话优先。即使旧接待角色迁为只读直聊，显式排队也必须等待前一回合完成。缺少编辑授权的旧直聊按只读投递，不能抢走用户后来选择的焦点。普通组织消息传 `mode: "steer"` 时同时提交当前 `expectedEpoch`。服务端在同一事务保存操作者事件、媒体引用、验证命令与新的授权纪元，再撤销旧回合、核验进程退出并续跑。续跑从 `organization.steeringEventIds` 按顺序恢复纠偏内容，保留原任务来源、子任务产出、旁聊和队列。工作树初始化、待拍板、受管进程待核查、正在发布提交或纪元过期时，纠偏返回 409。

### 同房间命令顺序

- 守护进程按 `roomId` 排队处理短状态变更。不同房间互不等待，某条命令失败后释放后续命令，最后一条完成后回收该房间的队列状态。
- 命令队列只确定状态变更的先后。消息等待发送时仍由 SQLite 的 `room_message_queue` 保管，网络重试通过原 `requestId` 找回已接收结果。重启不重放未完成的授权。
- 发起耗时操作前记录必要的目标和授权，附件准备、Git 操作和模型回合不占用整段变更队列。提交前核对当前房间、提案和任务，过期操作不能覆盖新状态。停止或纠偏先使旧授权失效，进程退出和候选核对遵循原有规则。
- 同时批准同一请求只能开工一次。同一授权纪元的两次纠偏最多一次成功。核对前提期间若收到停止，即使稍后收到通过的回执也不能启动工程。

删除房间、关闭守护进程期间不能解归档，冲突返回 409。结束任务时未交付的提交与任务分支、基线提交和交付目标一起保留。

## 当轮 MCP

动作入参和本轮工具集合由 [运行时契约](../../packages/server/src/runtime/mcp-actions.ts) 定义，[传输桥](../../packages/server/src/transport/mcp-bridge.ts) 负责注册与分发。每个 ACP 回合绑定独立、可撤销的 MCP 令牌。服务按节点身份和阶段注册工具；每轮最多接受一项组织动作。执行者可并行运行的实例数由当次房间配置约束。

| 动作 | 授权回合 | 参数 |
| --- | --- | --- |
| explore | 用户直聊角色或工程负责人 | `{tasks:[{roleId,task}]}`，每项创建独立调查实例 |
| propose_work | 用户对话或主脑提案 | `{summary,sourceEventIds?,worktree?,baseBranch?,newBranch?,workerRoleIds?,reviewerRoleId?,goal?,basedOnEventId?,options?,selectedOptionId?,unresolved?,constraints?}` |
| begin_engineering | Astra 确定验收条件 | `{acceptance,reviewerRoleId}` |
| assign_workers | 工程派工 | `{tasks:[{roleId,task,planItemKey,writeScope,rationale,dependsOn?,test?,reworkOf?}]}` |
| resolve_worker | Astra 处理冲突 | `{planItemKey,test}`，验证整合后的父任务树 |
| submit_audit | 独立审查 | `{verdict,summary,findings,coverage,items?}` |
| accept_result | Astra 验收 | `{summary,lesson?}`，重查验收版本和候选树 |
| report | 结果、提案复核或条件核对 | `{kind,summary,test?,evidenceEventIds?,limitations?,experiment?,lesson?,proposalReview?,conditionCheck?,reviewResolution?}`，代码变更必须运行验证命令；复核提案时传 `{proposalEventId,verdict,differences?,evidenceEventIds?,impact?}` |
| escalate_functional | 确需操作者决定的回合 | `{question,options:[{id,label}]}`，至少两个不同选项 |

Astra 名册包含 `id,handle,model,eligibleForAssignment,routing?`，可派角色另带 `performance,experience`。角色管理可设置 `routing.capabilityLabel`（最多 120 字符）及 `routing.cost`（included / metered）。角色自身的执行指令通过其 ACP 回合加载。

Astra 实现回合可调用 `save_worker_experience {nodeId,note,expectedRevision}`，依据本工程任务下已有结束记录的子节点写入工作区角色经验。同一回合仍能报告验收。经验为最多 400 字符的单行文本。操作者通过 `GET /workspaces/:wsId/worker-feedback/:roleId` 读取经验与该角色最近 20 个节点的尝试；`PUT` 接受 `{note,expectedRevision}`，空字符串清空笔记，版本冲突返回 409。独立测试按回合、命令、树与退出码归因，缺少独立测试记为 unknown。

有待决卡时，未点名的普通团队消息返回 409，继承上次对话焦点也不例外。显式点名或明确选择收件角色可以旁聊，旁聊不消费卡片。停止仍优先，操作者通过带卡片 ID 的决策接口答复。

主脑需要用户选择时可签发 `functional` 待决策卡。两次非功能返工后仍需修改时签发 `revision_limit` 卡。卡片带 `id,kind,question,options`。`POST /rooms/:id/decision` 接受 `{cardId,optionId}`、`{cardId,optionId,text}` 或 `{cardId,text}`。非空白答复最多 4,000 个 UTF-16 码元。答复事件与卡片消费在同一事务提交，重复提交、过期卡和无效选项返回 409。完整选项与原文进入续跑上下文。返工上限卡仅在显式选择 `revise` 时进入 Astra，其他答复进入独立复审。复审中纠偏沿用此权限，新指定的验证命令须重新执行。显式恢复其他中断任务使用 `POST /rooms/:id/resume`。

`list_knowledge_index`、`search_memory`、`read_memory_section` 和 `get_memory_source` 在本轮可见的知识范围内读取。`upsert_memory_entry` 接受 `{target,section,key,action,content?,reason,provenance}`。写入和删除都需提供来源，返回 `{changed}`。推断仅登记候选，返回 `{changed:false,pending:true}`。权限与来源规则见[存储与知识](storage-and-memory.md)。

诊断、实验报告及最终代码验收可附 `lesson:{cause?,attempts?,reuse?,invalidWhen?,next?}`。单项最长 320 个字符，不允许控制字符或换行。`attempts` 与 `invalidWhen` 各最多四条。该对象只允许归纳，不接收提交、版本、验收状态或证据 ID。代码验收将归纳随发布意图持久化，提交成功才进入 `technical_result`。公开进展可用 `WorkMilestone.planItemKey` 关联同一派工项。

## 对话、提案与工程验收

**运行入口。** 只启动 Astra 流程，默认沿用 `~/.myharness-v9-dev`、服务端 3219 和 Web 5189。旧数据独立只读存档，启动在写入前拒绝旧版数据库。取消版本切换、`GET /api/runtime` 与快照里的 `messageFlowVersion`。旧流程的派单与终审工具退出。

**角色和房间。** 新房注册 Astra 后默认配置 `{astraRoleId,subagentRoleIds:[],maxConcurrency:10}`。配置 Neon 后仍由 Astra 负责执行和验收，Neon 可被点名解说、复核提案或承担独立审查。新配置可在 `PATCH /api/rooms/:id` 传入这个 `team`。执行、排队、未决定事项和未完成工程期间不可更换团队。保留恢复中断直聊的原始焦点，完成的旧角色焦点在改选主脑时退让给新配置。未结案的固定审查角色、待执行工作项的执行者不可删除。

旧接待仅在数据库升级时处理。已结束的技术结果和原始记录继续可查，未获授权的接待不能恢复成执行任务。保留原收件人的旧接待队列按只读直聊消费，已失效的委托不会重放。

正式委托、直聊和排队共同遵循方案版本约束。批准短句在有活动回合或待消费队列时返回 409，同一请求键的重试优先读取已接受回执。歧义目标、待排除分支、未找到的显式目标需由操作者选定。确认提案后的首个分析回合使用隔离检出，工程实施另用任务树。已验收提交随任务保留 `deliveryTarget`，移除任务目录或继续对话后仍使用原交付目标。

**当前方案与执行基线。** `GET /api/rooms/:id/proposal` 返回 `{proposal?:{eventId,seq,roleId,summary,version,mainlineRevision?,goal?,basedOnEventId?,options?,selectedOptionId?,unresolved?,constraints?,status?,requireExplicitReview?,branches:[{branch,head}],bases?,baseBranch?,newBranch?,delegation?,suggestedBranch?,targetIssue?}}`。当前主线有方案时只读取有效的开放版本。旧房间保留从明确索取方案的成功答复中恢复候选的路径。执行中、归档、进程待核对及已有未完成工程时返回空对象。

**房间主线。** `TaskState.mainline` 按房间持久化，随快照和状态更新一起发送。它包含 `revision,goal,constraints,proposal,reviews,authorization,pendingConditional`。提案的事件 ID 与版本号共同识别当前方案，`mainlineRevision` 是房间主线变化序号。使用完整提案中的结构化选项或提取明确的 A/B 选项，普通编号步骤不代表选项。主角色未调用提案工具但在普通可写直聊给出清晰多选项时，可用同房间公开原件作为候选。侧聊、复核意见、只读、失效版本和历史引用无权自行启动工程。

当前快照只保存候选编号、短标题和当前版本的未决复核。完整选项、模型推荐、已处置意见及核对依据留在事件原件。旧快照的开放方案即使带 selectedOptionId 也不代表已获授权。authorization 保留用户和任务事件号、提案、已选项、状态和时间，执行中的纪元和验收版本取 TaskState 与 OrganizationState。用户明确将一条现有限制改为另一条时，replaces 记录原限制的来源事件号，其他限制继续有效。

**上下文。** 允许接收主线的角色通过 `pinned_task_state.mainline` 取得目标、约束、方案、未决复核和条件状态。工作上下文保留相关事件号。当前版本的未决异议作为补充材料参与派工与验收检查。每条正文最多 2 KiB，选项预览只带编号和短标签。依据不足时按事件号核查原件。复核通过 `report.proposalReview` 记录 `work_audit{stage:"proposal_review"}`，绑定对应版本和证据。旧版意见保留为历史，不能代替正式的代码验收。

**直接开工。** 发送普通消息时可同时传 `proposalRef:{eventId,version?,selectedOptionId?}` 和 `requestId`。无需先下载分支列表。服务端独立核对原话、目标与方案。选择 A 时仅用 A 的完整内容和共用限制确定执行范围与 Git 目标。选项按 ID 精确匹配。proposal 与 proposalRef 同时提交时，事件号、版本或选择冲突一律返回 409。旧方案、失效提交、互斥选项不明确、并发冲突不启动任务。按原始请求摘要去重，重试同一请求返回原回执，同键参数不一致返回 409。独立角色的无关只读直聊可继续，写入中、接手中或已有主工程时不并发开第二份工程。消息里的明确补充和纠偏复用原机制。已授权范围重复提案时提醒一次，仍无实际实施则暂停。

**只读调查后的复核。** 直聊有开放或已接受的方案时，独立只读审查者可用 `report.proposalReview` 提交意见。一次 `explore` 结束后保留这项能力，续轮不再派调查。普通审查角色从本轮获准的来源读取提案，不获得主脑专属的固定主线或工程写入工具。空报告和错误分支被拒绝，不占用有效回执。条件核对只接收 `report.conditionCheck`。

**定向核实。** 进展栏只对本房间当前版本已登记的开放意见（`proposal_review`）提供“让 Astra 核实”。沿用 `POST /api/rooms/:id/messages`，发送 `text`、`requestId`、`reviewEventId` 及 `proposalRef{eventId,version,selectedOptionId?}`。不可混入工程模式、附件、测试命令或手工提案。服务端按原意见及提案事件确定收件人，绑定当时的 Astra、方案版本、选项、目标、有效约束、授权与纪元。另一条意见的变化不会单独使回执失效。旧队列记录没有这些绑定细节时仍按主线修订号保守校验。同请求键重放沿用原回执，另一请求不得重复派发同一在途意见。队列出队时重新核对主线，在派发前按当前可见原件更新材料。派发后只能核实已绑定且确实送达的原件。

仅该只读回合可提交 `report.reviewResolution`。外层 `summary` 写结论依据，内部 `verdict` 为 `adopt`、`reject` 或 `insufficient`，另带 `evidenceEventIds` 和 `impact`。采纳、驳回至少需要一条本次实际送达、同房且可见的独立证据。原意见、原提案、旧结论、普通文字声明或只转引它们的消息不能单独作为依据。工具收到报告后先保留本轮结果，正常结束且绑定有效才在房间短命令内写 `work_audit(stage=review_resolution)` 并更新原意见的 `resolution`。保留原始 `verdict`，证据不足维持开放。补充新材料后由用户再次触发，旧结论可追溯。普通文字、停止、撤回、改版或迟到均不产生工程授权。

新材料按实际原件判断。转引旧样本不会使其成为新证据。先按当前房间检查可见性与依据，再取最多 32 条。原意见、提案和新材料优先进入 64 条绑定及 24 KiB 的上下文预算。模型只读接收编码后的引用数据，不能用 `search_history` 检索其他房间。未实际送达的事件不可作为本次证据。

**先核对后执行。** 只有 Astra 的有效核对结果可按原授权开工。显式点名 Neon 的核对限于只读，成功也不能自动开工。 条件消息先进入只读回合。有唯一有效提案时先核对并绑定本地分支和 HEAD。通过 `report.conditionCheck` 提交 `{requestEventId,proposalEventId,proposalVersion,selectedOptionId?,satisfied,evidenceEventIds?,fileChecks?,detail}`。回执落入 `work_audit{stage:"condition_check"}`。仅本次核对完成且有效、证据可读、授权与基线仍一致时，沿用原始用户事件号，经同一套开工校验进入实施。纯文字答复不能放行。Stop、前提不成立、旧版本、歧义和核对中分支变化不触发自动实施。回执只记录核对事实，单回合取消、适配器取消和提供方错误即使晚于回执也不放行。首次核对可传 `fileChecks:[{path,contains}]`，最多 12 条。路径相对主项目根目录，宿主在已绑定 HEAD 中逐项匹配非空单行原文，不执行模型提供的命令。也可引用与本轮或当前方案关联的成功测试、通过的工程审查或技术结论。肯定结论至少有一种依据。有版本和基线时核对一致性。核对中的新结果须绑定本回合，其他动作仍遵守回合起始截止点。技术判断由核对角色给出。

**手工配置与交付。** 若主动调整目标，仍可传 `mode:"work"`、`proposal:{eventId,version?,selectedOptionId?,branch,head,newBranch?,useExisting?}` 和 `requestId`。分支草稿按房间和方案版本区分。条件消息沿用该草稿与用户的测试命令，仍先进入只读核对。显式队列或咨询模式不能代替条件核对。新建目标与沿用已有目标互斥。创建任务树前再次核对目标 HEAD。交付时以绑定分支为目标，使用其独立索引和 Git 公共目录。保留预检、双端 SHA 校验、操作者确认及脏工作树保护。

**消息路由。** `POST /rooms/:id/messages` 采用下列规则。新任务保留 `organization.flowVersion=9` 作为持久格式标识。

| 请求 | 生效条件与回执 |
| --- | --- |
| 普通文字或当前团队提案后单独说 `go` | 无当前直聊时，普通消息默认直达 Astra。已结束波次有与其原始委托匹配的 `work_proposed` 时，短授权引用原件、提案和本条消息，进入 Astra。闲聊不会自动复活旧委托。 |
| `{"text":"…","mode":"work"}` | Web 的「交给 Astra 执行」使用该模式。直接要求 Neon 承担普通工程写任务返回 400，不入队。明确委派、提案绑定与有条件的只读核查继续沿用相应入口。Astra 直接进入正式工程流程，确认验收条件进入实现后可用 `assign_workers` 派工。 |
| 直聊及后续消息 | 接受开头点名、独占一行的角色名，或第一行背景末尾的独立点名加换行正文。代码、引用、邮箱与一般叙述不构成收件人；歧义返回 400。合法点名优先于输入框选择的 `recipientRoleId`，后者优先于当前直聊焦点。`recipient:"team"` 显式返回团队，不能同时给出这两个字段。下拉选角保留正文和草稿原文，消息回执摘要区分收件人。新 V9 直聊（含 `mode:consult`）在注册项目目录以 ACP `edit` 运行；`consult` 表示不接管正式工程任务。用户指定的工作范围仍然有效。已入队的消息固定投递目标，晚出队不会抢回用户后来选的角色。 |
| 给 Astra 的明确执行短句 | 普通直聊的 `go`、「按这个方案派人继续」等明确指令引用该房间 Astra 已记录的方案，原请求与执行回执一起落库。旧直聊可用成功回答明确方案问题的回复接续。可追加「，目标工作树：feat/branch」消解歧义。对话中出现的疑问、引用和显式只读继续按直聊处理。已暂停的同一工程沿用任务来源、计划项和工作树；未确认的写入仍先核对。 |
| `mode:supplement` / `mode:steer` + `expectedEpoch` | 补材料只追加原件，后续回合可取，不撤销当前回合；强纠偏撤销旧执行，保留工作现场，原执行的验收失效。当前委托只在核对需求时，纠偏保留上一项独立交付的提交、审查树和测试记录。纪元不符返回 409。 |
| `requestId` / `sourceEventIds`（可选） | 稳定请求键最长 120；同房间同键同参数返回既有事件或排队回执，同键改参 409。入队、接受与回执原子落库；已撤销的队列项不自动重放。显式来源上限 32 条，必须属于同房间。 |

**分阶段清单。** `begin_engineering.acceptance` 接收 1–30 项。新条目为 `{item,stage}`，阶段为 `local`、`staging`、`prod`，默认本地。开工时拒绝仅含预发布或生产条目的清单。Astra 在已授权范围内逐项列出要求，命令与实际产物分列。范围调整和例外仍由用户决定。冻结时沿用 `acceptanceRevision`。旧版字符串兼容，未逐项核查的历史清单显示待验，不推断通过。

结构化清单的独立审查通过 `submit_audit.items` 逐项报告 `{index,status,observation,evidenceEventIds?}`。下标从 0 开始且不能重复。状态为 `pending`、`passed`、`failed`、`shelved`。服务端将实际观测与当前验收修订、任务和 Git 快照绑定到 `work_audit`。`test_result` 记录工作树、HEAD 与索引树。历史验证事件缺少后两项时按已有字段兼容。每个 `passed` 项的 `evidenceEventIds` 须显式引用成功的 `test_result`，绑定同一房间、任务、修订和候选。验证命令的输出应能说明检查范围，实际产物仍需独立审查者逐项核对。本次审查原文用于查看逐项观测，无法独立证明通过。命令成功不能自动推断产物正确。本地至少有一项且全部通过才能给出本地通过结论，仍需 Astra 最终确认和原交付检查。预发布与生产在本地只能待验或搁置，不附本地审查事件号。换版后旧记录保留，失配行回到待验。恢复验收时，旧版缺少合格独立证据的结构化审查须重新审查。

**工程授权。** Astra 的 understand 阶段可使用项目工具；Astra 可以 `explore`、记录提案或提供 `report(kind=diagnosis|poc)`。须指出证据原件和范围；POC 要有预期、观察、适用范围。`begin_engineering` 冻结验收问题和审核角色。写者以 `report(kind=change,test)` 结束实现，daemon 实测后由独立实例在专属临时工作树 `submit_audit`，覆盖功能、工程质量及性能。调查员可以写自己的探针；提交审查或接受结论时及回合结束时，私有受审目录的 HEAD、索引和内容必须与冻结候选相符。Astra 在相同 Git HEAD、索引树、工作树和验收版本下 `accept_result`；`technical_result` 与接受状态先入库，再由 Astra 直接结案。读写阶段有明确的功能拍板与返工上限。

**计划和恢复。** `assign_workers.tasks[]` 须提供 `planItemKey, writeScope, rationale`，可给 `dependsOn,test,reworkOf`；任务键在本委托内跨角色唯一，同参数重放返回原来的 `items:[{planItemKey,nodeId}]`，不同参数拒绝。有消费者的上游要有独立测试；未知依赖和环不允许。路径归属按相对路径组件、NFC、大小写归一判断；单个 `*` 代表整个目录树。归属用于排程，不是文件系统写入白名单。父批次只有一个激活者，冻结基线后并行执行互不覆盖的就绪任务。依赖只认合入父树的提交；C 的 `inputs` 记录上游键、节点和实际提交。同一事务追加 `work_inputs_bound` 保存派单理由、写入范围和冻结基线；下一波覆盖房间当前状态后，旧委托仍可按事件追问。冲突原件保留，Astra 在父树处置并通过 `resolve_worker` 的独立检查后才释放依赖。可按授权继续恢复已知失败；写请求丢失回执而无可核对产出时保留现场，不自动重新发送。

注册工作区时支持独立的 linked worktree 根目录。同一 Git 仓库的不同 checkout 可以分别注册。新任务树基于当前房间注册目录的 HEAD 创建，交付预检按该工作区登记的分支定位。

对话批准的方案可绑定同一仓库中唯一匹配的外部 linked worktree，`organization.target` 保存规范目录和实际检出分支。执行、恢复与交付重新核对 Git 注册和绑定分支。工程在隔离任务树上运行，基线来自目标 HEAD，交付仍走既有预检。目标不明、其他工程在途或产出尚待核对时，保留现场并给出具体冲突。

V9 用户直聊在 `room_dialogue_sessions` 按房间与角色记录 ACP 会话、目录、配置、材料水位和记忆预览摘要。支持 `loadSession` 且匹配时续接；成功上一轮之后只加载新增公开材料，记忆预览有变化才补送。不可复用或上一轮未确认时使用完整有界上下文。角色重置清除对应对话检查点。队列保留接收人和已接受的读写范围。Neon/Astra 直聊可以 `propose_work`（可带 `worktree`）和 `explore`，调查子代理在独立只读快照执行；正式编辑派工走工程授权。没有指定全局 ACP 上限时，前台直聊可额外占一个槽位。

V9 对支持关闭并加载的 Codex 直聊，在显式型号、同一房间、角色、目录、角色版本、访问模式、个人指令上下文且配置字段有无一致时，允许换型号或档位复用原进程及会话。关闭旧订阅并携带本轮 MCP 绑定加载原 ID，核对最终选项，配置不符时终止提交。旧格式检查点从同房间、同角色、同水位的 `context_prepared` 核对原访问模式。上一轮已成功且条件匹配时，升级后首次切换也能续接。其他宿主和独立子实例继续按原规则隔离。

用户在直聊提示词提交前主动停止，追加带 `{turnId,roleId,requestEventId,sideDiscussion:true,beforePrompt:true}` 的 `stopped` 事件。之后的 `work_context` 在可见截止点内标记对应原话为 `stoppedBeforePrompt:true`，仅供回顾，不自动附送旧附件。初始化失败、自动重试、超时和内部撤销不会产生这条人工停止记录。

**证据。** `context_prepared` 先记 cutoff、来源事件、尝试 ID 和提供的上下文字节。`inputBytes` 统计历史材料，`promptTextBytes` 统计整段发往 ACP 的文本（不含二进制图片和供应端封装）。`agent_message.payload.contextDelivery.state` 区分已送达与未确认；实际展开的原件另记 `expandedEventIds`，送达不代表模型理解。回执按 room、taskSourceEventId、nodeId、turnId 与测试/产出事件关联；旧记录无法唯一匹配时为 unknown。独立测试版本绑定具体树和验收修订。工程提交前先登记 publishing 意图，Git 原子写入任务分支与 `refs/myharness/deliveries/<room>/<source>-<revision>`；恢复时对账后只补结果。`work_proposed, work_audit, technical_result` 皆为公开事件。过程消息附 `audience:progress`，保留角色历史/全量时间线及当前状态，不推高工作区未读或默认简报流。已结案后历史事件不能派工。

**结果与通知。** 由 Astra 直接给出技术结论。`technical_result` 附证据、限制及可选实验记录。`briefing` 带 `authorRoleId`，沿用同一技术结论时附 `technical:true`。保留一条完成通知，默认消息流合并重复结论。直聊派出的独立调查按用户原请求记录，派工过程及子代理答复标记 `audience:"progress"`，不抢对话焦点或额外通知。完整记录可追溯。进展栏按已加载的实际配置记录区分与实现者或主脑同模型的审查，不按当前角色设置倒推旧模型。

**派工归因。** `worker_attempts.failure_kind` 对应尝试的可选 `failure`。可识别值为 `auth_required`、`quota_exhausted`、`provider_error`、`configuration`、`tool_denied`、`tools_failed`，无明确依据时留空。名册提供有效配置、同类 `combinations` 与 `excludedTurns`。按配置分组记录总耗时、计时次数、独立测试、超时、失败原因、空回、取消、冲突、返工。节点按房间及节点 ID 去重，最后一次尝试决定该节点当前检验结果，重试仍计入尝试成本。未知模型或努力档位不比较。未指定速度只匹配同样未报告速度的记录。覆盖模型时不假定继承的档位一定受支持。历史聚合不构成固定能力评分。

## 对话委派与新分支（2026-12-16）

- 前台用户可直接向当前角色要求派人实施。明确的本地执行指令由服务端按原消息和当时收件人建立一项 Astra 工程，保留 `delegation:{fromRoleId,workerRoleIds,reviewerRoleId?}`。问题、否定、引文、只读、咨询、旁聊及排队不构成新增的写授权。普通角色可以转交待批准方案，不获得工程写派单、跨项目原文或主脑记忆权限。用户点名优先，错误的实现者、审核者或未履行的分工均不得通过验收。
- `propose_work` 可带 `baseBranch,newBranch,workerRoleIds,reviewerRoleId`。原 `worktree` 仍指定已有检出。GET proposal 增加本地基线 `bases`、可选 `newBranch,baseBranch,delegation`。审批传 `proposal:{eventId,branch,head,newBranch?}`，带新分支时 branch/head 只作起点。启动前校验本地引用，不覆盖同名分支，在独立目录创建用户命名的交付工作树。受管任务分支、独立复核和显式合入确认仍生效。常规旧请求沿用已有检出。对明确新建的提案，选择已有分支须显式传 `useExisting:true`，两种交付方式互斥。通过消息接口重新发送同一 `requestId` 只返回原回执。
- 模型排队沿用当前 ACP 请求，允许用户停止，保留总时限。模型配置错误展示适配器的错误详情。只在操作者指定后按当前房间覆盖型号。`POST /rooms/:id/resume` 的 `target:"organization"` 可传 `expectedEpoch`，与当前授权不符时返回 409，避免恢复另一项委托。
- 切换器按工作区区分多项目、单项目，支持搜索名称与路径，管理操作单列。工作区恢复上次阅读的会话，按会话和提案隔离分支草稿，已有会话的主项目不变。

## 结束委托与撤回方案

- `POST /api/rooms/:id/task/end` 要求 `expectedEpoch` 和 `taskSourceEventId`、`proposalEventId` 中的一项。按任务或提案的原始事件 ID 核对，已替换或已结束、归档、提交发布和进程待复查时拒绝旧请求。
- 结束主任务先撤销其执行权并核实退出，保留前台直聊、会话记录、未提交文件、分支和工作树。取消旧任务的恢复、拍板和继续执行入口，任务结束以 `work_progress.stage=ended` 留档。后续委托独立分配任务目录。已验收的交付仍可预检。尚未执行的方案可单独撤回，不回退到更早的方案。
- 「停止」保留恢复能力，「忽略提示」仅清提示。「结束任务」和「撤回方案」需显式确认，不提供对已结束委托的自动续跑。

## 交付进展与校正（2026-12-16）

- 独立审查以 `end_turn` 结束、至少报告过一个工具且全部成功、没有已登记或处理中的动作时，核对候选和私有检出后向原会话补请求一次 `submit_audit` 或 `escalate_functional`。补交结构化清单时仍要求 `items` 覆盖所有条目并为通过项提供本版独立证据。不重放实施、验证或派单，不把文本答复提升为验收。停止、错误、候选变化、回执已确认时不重试。补交仍缺失则暂停，并保留失败节点与实际原因。
- `agent_message.payload` 可记录 `action`、`auditReminder`。ACP `notice.title` 作为 `LiveTurn.hostNotice` 发送，可选元数据 `_meta.queuePosition` 为正整数时显示队列位置。值为零、工具活动、思考或回合结束时停止计时。普通文本不推测队列位置，未上报时不生成耗时。
- 任务发布时 `deliveryTarget` 保留起点分支、来源事件和原提案。仅在已验收未交付、当前目标与备选目标都位于任务起点、可以快进时允许改到同仓本地分支。未检出分支创建独立检出，目标有未提交改动时保留现场。成功后记录 `work_progress.stage=retargeted` 并更新 `deliveryTarget.version`。后续调整和合并都必须附最新 `expectedTargetVersion`，旧确认即使两端 SHA 相同也失效。
- Astra 在未指定执行者时可获得 `implementationAdvice`。同工作区、同角色版本和实际配置的实现节点，至少三个有独立测试结果才生成。未确认配置的失败单独记为 `unconfiguredFailures`。未知、排队和宿主故障不计为测试失败。用户指定人选优先。
