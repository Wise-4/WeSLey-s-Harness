# 现行契约 · ACP 会话、Git 交付与进程恢复

> **状态**：反映当前代码实现（As-Is）。返回 [契约索引](README.md) · [架构总览](../architecture/OVERVIEW.md)

## ACP 会话

统一通过 `@agentclientprotocol/sdk` 的 stdio 会话执行。初始化读取 `agentCapabilities`，配置采用适配器实际返回的 configOptions 和选项值。支持标准追加 systemPrompt、Antigravity 的追加扩展以及首轮角色上下文。角色记录保留 acpCommand、acpArgs、模型、effort、速度、头像和配置版本；房间 override 独立于全局配置。

池的复用键包含房间、角色、节点身份、工作目录、配置版本、读写模式和模型设置。每次 prompt 使用本轮新的 MCP 绑定。Agent 的流式事件带 turnId，工具信息保留最近 500 条明细与全量计数。静默提醒写入 `agent_silent`。取得池槽位后开始计算空闲时限 `MYHARNESS_ACP_TURN_IDLE_TIMEOUT_MS`（默认 600000 ms）和总上限 `MYHARNESS_ACP_TURN_TIMEOUT_MS`（默认 14400000 ms）。限值为 1 至 2147483647 的整数。仅当前 prompt 的有效活动续期，工具处于 `in_progress` 时只计算总时限。工具结束后恢复空闲计时。子任务已提交提示、尚无工具或思考活动时允许排队至同轮总上限，继续保留取消和进程退出核验。超时立即撤销本轮令牌，给 ACP 有界取消时间，再由 ProcessSupervisor 核验退出。池保留等待退出核验的槽位，确认退出后唤醒等待者。

正常 `end_turn` 须有正文或已接受的正式组织动作。生成期间中止时，事件的 `payload.stopReason` 区分 `timeout`、操作者 `cancelled`、`adapter_cancelled` 与 `empty_reply`。生成期间发生超时另带 `timeoutKind: "idle" | "total"`。握手或会话配置失败直接写入房间或直聊诊断。适配器要求的计划审批不会代替操作者拍板。工具失败后的补答与中断恢复规则见下文。

`POST /rooms/:id/roles/:roleId/reset-session` 在房间无活跃任务和维护操作时回收此角色的进程，清空其持久会话 ID、工作目录、路由上下文及历史游标，并写入 `role_session_reset`。成功返回 `{roomId,roleId}`；角色覆盖、聊天历史和任务工作树保留。

同房的角色直聊在注册目录进行，Astra 写者的持久会话绑定任务树。主仓首次分析可留下会话，切换到任务树后，后续主仓分析不会覆盖不同目录中仍有效的写者检查点。复用要求适配器支持加载、角色配置版本、目录和路由上下文匹配。独立审查、子实例和主仓直聊分别使用独立会话。每次续接仍需新的 MCP 绑定。

## 外部线程只读回放

指定的 Codex 线程通过已安装的 `@agentclientprotocol/codex-acp` 和 ACP SDK 读取。仅初始化、请求 `_session/read` 并接收本线程公开的用户和助手文本。拒绝权限请求，不调用新建、加载、恢复或发送提示。用临时工作目录及 ProcessSupervisor 清理子进程。适配器可能回放完整历史，去重在本地进行。按顺序处理公开消息，只保留尾部窗口。超过 12 条时保留最近 12 条并标明窗口范围。超过旧的 8 MiB 或 10,000 条限制仍会继续读取。无消息 ID 的同角色连续文本按片段合并，角色切换、工具和思考记录会分段。复用 `acpEnvironment` 决定 Codex 路径，子进程只继承运行所需的环境变量。只在收到完整回放结束信号后更新快照，超时或异常中止仍展示上次成功内容。单条截断会标注。

DSH 只预留来源类型及只读读取接口。当前没有注册 DSH 读取器，也不能用会恢复写会话的接口代替历史读取。

## Git、权限与恢复

- 主任务稳定目录为 `<dataDir>/worktrees/<roomId>`。新任务使用新的 epoch 分支和仓库 HEAD。复用前核验工作树注册及所属分支、提交可达性、暂存区与未交付修改，Git 安全切换保留忽略文件。旧 epoch 目录按原绑定继续。并行子任务对同一主任务快照独立修改，收回本地 Git 对象后合并。冲突版本及 Diff 交回 astra 处理。`GET /rooms/:id/nodes/:nodeId/diff` 按房间和执行节点读取子任务 Diff。
- 工作树执行验证，前后快照必须匹配；终审提交再次核对受审的 HEAD、工作树及索引。自动提交仅更新本地任务分支。默认分支交付须经预检并提供预期两端 SHA。
- ACP 工具请求按个人工作台直通策略执行：可写回合（`astra`、`subagent` 与 `@直聊`）默认放行本地编辑与常规命令（含 `git push` / `gh` / `curl` / 包发布等，由提示词约束未获操作者要求前不主动远端推送）；文件和命令执行遵循三类结构保护：只读回合（例如直聊中的只读调查）禁止写文件与非只读命令、禁止直接覆写 `.git/` 元数据、禁止绕过 `upsert_memory_entry` 直接写 `<dataDir>/memory/`。适配器自身工具和外部程序的操作系统权限由运行环境提供。
- Stop 撤销当轮令牌并核验进程树。重启后，无未完成任务的房间可回到空闲，中断的组织任务等待恢复，待拍板卡继续有效。若旧 PID 仍存活，房间进入 `needs_check`；`taskState.processCheck` 保存复检通过后恢复的 `status,pauseReason?`。若启动检查时发现仍存活的旧 PID，同时签发 `recoveryId`；每次 daemon 重启重新签发。
- `POST /rooms/:id/recheck-processes` 在房间无活跃回合时返回复检后的房间记录。当前 daemon 的受管进程树核验退出、且重启前记录的 PID 已消失后，恢复原任务、拍板或空闲入口。旧 PID 所有权未知时只查存活。Windows 使用 taskkill 回收受管进程树，POSIX 使用独立进程组。
- `POST /rooms/:id/acknowledge-processes` 接受 `{recoveryId,pids}`。操作者在「人工核对并解绑」弹窗核对具体 PID 后确认。服务端核对恢复批次与全部 PID，并复查存活和本房间托管状态。字段非法返回 400；批次或 PID 集合变化、房间忙碌、仍有本 daemon 托管的房间进程、重复确认均返回 409。成功返回 200 和恢复后的房间，将操作者事件 `previous_processes_detached`（`recoveryId,pids,restoredStatus`）与状态变更一并提交到 SQLite。原进程继续运行。可运行的队列按恢复后的状态调度，中断任务仍需显式继续。
- `POST /rooms/:id/dismiss-notice` 清除普通暂停提示。仍有可续跑任务时保留继续入口；有待拍板卡或待核查进程时返回 409。旁聊可与中断的组织任务并存。

旁聊进程未确认退出时，房间进入 `needs_check`，保留待核对进程和恢复目标。存在活跃主任务时，在同一房间命令中递增授权纪元并通知取消。迟到结果不能覆盖复检状态。待复检、停止中及遗留存活进程计入忙碌检查，进程核对未清除前禁止正常开工。

## 恢复、连接重试、模型清单与工具失败

支持 `session/close` 的 Codex ACP 在同一进程重新加载已打开的会话时，先关闭该进程的会话订阅，再按原会话 ID 加载当前轮的 MCP 地址。已结束回合的令牌仍然失效。

`POST /rooms/:id/resume` 的空体或 `{}` 优先处理当前中断的直聊，否则恢复挂起的主任务。原只读回合不会因升级被当作新写入授权。新的 `context_prepared` 记录实际 `access` 和 `checkout:project|task|private`；直聊回执的 `mayHaveWritten` 可为真、假或未知。若任一次写权限投递后缺回执或可能产生副作用，`resumeTarget.reconcile=true`，显式恢复仅在原项目核对当前现场；只有实际可确认没有副作用才允许沿原编辑权限继续。新发消息不受这一恢复限制。`{target:"conversation",requestEventId}` 仅续接该活跃选择的原请求，过期返回 409，不新增人工消息、不推进主任务纪元。`{target:"organization"}` 明确恢复原编排阶段；实际下一个执行者由阶段决定。已答完的焦点可继续输入，聚焦输入框不会重做已完成的动作。进程核对、归档和功能拍板仍遵守原约束。

**连接恢复。** ACP 在 `initialize`、`session/new`、`session/load`、`session/set_config_option` 收到结构化临时 502、503、504，或热进程报告精确对应原会话 ID 的 `session/load` 缺失（-32002）时，提示发送前可更换进程一次。必须已撤销旧令牌、核验进程退出并沿用原总时限。记录 `acp_setup_retry`，包含阶段、状态码、角色、原回合及请求标识。热进程找不到会话时先用原 ID 冷载，确认同一 ID 不存在才新建。适配器声明支持加载但明确返回 `-32601` 且 `data.method=session/load` 时，在原进程新建上下文，重新交付有界原件。鉴权、额度、配置错误、取消和结果不明均不触发此恢复。

**模型清单。** 适配器声明支持时可通过 `session/options` 读取默认目录。首查后 60 秒内可复用同预设已核实型号的清单，强制刷新跳过缓存。未声明支持或明确缺少方法时使用临时会话。实际提交前重新核对生效配置。声明支持 `session/close` 的 Claude Agent ACP 可能在网关冷启动时先返回不完整的可选模型。探测模型列表时会在同一进程补读一次。实际回合首次创建或恢复时若找不到指定型号，也会在发送提示前关闭订阅并补读一次。恢复时沿用原会话 ID。仍缺失则拒绝使用该型号。已发送的提示及不支持关闭的适配器不走此路径。

**工具失败。** 直聊的读操作明确失败或遭拒，适配器空回或在工具失败后取消时，系统在确认没有进行中的工具和已尝试的副作用后，最多在同一原角色 ACP 会话追加一次文字补答（可写会话先收回宿主写权限）；不重发原始委托或图片，不重跑宿主命令。证据或报告不足仍记录为未完成。事件可带 `agent_message.payload.toolRecovery:{reason,firstStopReason}`。配置过的远端可以用可信 Git 执行完整的 `git ls-remote <remote> refs/heads/<branch>` 或标签查询；只读回合才适用此命令约束。
