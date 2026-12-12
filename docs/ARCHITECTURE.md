# myHarness 本地架构

Web 通过同源 HTTP 发送命令，订阅房间与工作区 WebSocket；本地守护进程（daemon）持有房间状态、Git 引用与 ACP 进程。浏览器刷新时先读 SQLite 快照，再按事件游标续接实时推送。

```mermaid
flowchart LR
    Web[React 三栏工作台] -->|HTTP / WS| HTTP[回环守护进程]
    HTTP --> Runtime[RoomRuntime]
    Runtime --> Org[Organization 三层引擎]
    Runtime --> Delivery[DeliveryService / Git Guard]
    Runtime --> Terminal[TerminalService]
    Runtime --> Store[SQLite WAL + FTS5 + 附件]
    Runtime --> Profiles[MemoryProfiles: preference.md / facts.md]
    Org --> Turns[TurnRunner / ACP 进程池]
    Turns --> ACP[本机 ACP 适配器 stdio]
    ACP -->|回合独立令牌| MCP[McpBridge]
    MCP --> Runtime
```

## 一次任务的生命周期

1. **入口路由**：共享路由解析器（`shared/message-route.ts`）识别开头的单角色 `@handle` 直聊，其余消息交给房间配置的 `neon`。两者默认在主仓库工作，拥有本地命令与编辑能力；仅当操作者在本轮消息明确要求推送或包发布时，向该回合开放对应远端命令。
2. **三层编排与当轮 MCP**：`Organization` 按节点身份与阶段向 ACP 会话挂载允许的 MCP 动作，校验当轮令牌与授权纪元；向 Neon 提供配置名册，向 Astra 提供能力与成本名片、工作区内可归因实绩与经验，执行池留空时开放全量已注册角色。
3. **隔离执行与冲突回收**：
   - 小任务由 `neon` 派单个执行者在主任务 Worktree 完成并验证；
   - 复杂工程任务进入 `astra` 的主任务 Worktree；`astra` 可亲自实现或并发派出多个子任务实例（支持同角色并发），每个并行子任务从冻结的主任务树拉出独立子 Worktree，结束后收回子分支 Diff 并自动合并，存在冲突的版本交回 `astra` 解决。
4. **验证、终审与交付**：回归命令在主任务树运行，记录命令、退出码、输出与树快照。`neon` 读取真实 Diff 与验证结果终审——非功能问题最多打回 2 轮，功能性取舍生成一次性拍板卡等待操作者选择；审核通过且树快照一致时写入本地提交，合入默认分支另走 `git merge-tree` 预检与双端 SHA 复核。

## 模块与所有权

工作区、房间、事件、消息、模型选项和角色参数的共同结构由 shared 定义。Web 的角色编辑与房间覆盖共用 ModelFields，探测和真正执行共用 AcpClient 的宿主选择。RoomRuntime 负责投递、队列、状态与请求回执事务，HTTP 的交付操作直接调用 DeliveryService。Git 快照比较由 git-guard 统一提供。

| 模块 | 职责 |
| --- | --- |
| `packages/shared` | 房间状态、执行节点、收件箱分组、拍板卡、时序消息块、点名与补丁解析 |
| `runtime/room-runtime.ts` | 房间入口、SQLite FIFO 调度、旁聊、Stop、重启恢复、HTTP 快照与 WS 广播 |
| `runtime/organization.ts` | 三层派单、并发上限控制、子 Worktree 合并/冲突回收、验证、终审与打回 |
| `runtime/turn-runner.ts` · `acp/` | 统一 ACP SDK、权限回调、会话池复用、流式增量、`stderr` 与进程退出核查 |
| `transport/mcp-bridge.ts` | 当轮令牌绑定、动作 Zod 校验（HTTP / stdio MCP） |
| `git/` · `runtime/delivery-service.ts` | Worktree 初始化、受保护环境副本、快照、多源 Diff、Checkpoint、安全本地合入与批量清理 |
| `runtime/terminal-service.ts` | 绑定当前工作目录的单命令终端与 200 KiB 输出缓冲（零 `node-pty`） |
| `storage/` | Node 内置 SQLite WAL、事件分页、三层知识库、`preference.md` / `facts.md` 与图片附件 |
| `packages/web` | 工作区聚合通知、房间快照缓存与草稿、按视口挂载的历史消息、简报与拍板卡、3 层执行树与工作舞台、全高文件浏览器、记忆与终端抽屉 |

## 数据与进程隔离边界

- 角色配置全局共享；角色实例与任务状态归属房间。探索（`explore`）与终审（`review`）运行在受控只读副本；工程编辑运行在隔离任务树；直聊使用主仓库且与任务树并发互不阻塞，单轮 Stop 只停该直聊。
- 终端、Checkpoint 恢复、本地合入与 Worktree 清理均复用房间维护门禁；`ProcessSupervisor` 在 POSIX 清理进程组、在 Windows 经 `taskkill /T /F` 清理进程树。
- Markdown 文件是 `preference.md` 与 `facts.md` 的内容真源，SQLite FTS5（CJK 1-gram/2-gram + ASCII 词元）提供增量检索；关闭网页后 daemon 持续运行，异常重启后待拍板卡保留、执行中任务等待显式恢复。

排队消息先持久化，消费时在同一 SQLite 事务内删除队首、写入人类事件并提交房间状态。进程复检和维护门禁控制恢复时机。人工解绑限于上一次运行遗留的 PID，服务端按本次启动签发的恢复标识和 PID 集合校验，并在同一事务记录操作者与恢复结果。浏览器使用一条全工作区活动连接和一条当前房间连接，切房后通过新快照重新同步。

Organization 在返回派单回执前，把冻结的 Git 基线、整批节点与不可变目标写入房间状态。子提交与产出引用一起发布，父工作树应用前先保存目标树与节点集。恢复通过这些证据对账已提交、已应用、冲突和待续跑的节点，保留原有 PID 和 Stop 门禁。独立验收的命令、树与退出码按真实回合归属，Astra 的经验笔记单独保存。

执行树按父子节点投影，历史按房间、角色、任务来源与节点过滤。选中节点后才加载历史页、完整正文及 Diff。中栏目录从事件表读取短摘要，通过事件 ID 驱动窗口定位。编辑器通过懒加载的 CodeMirror Markdown 语法树装饰原始文本，按房草稿、附件和发送共用同一份 Markdown。

### 第三波运行边界

- TurnRunner 从取得槽位起同时管理空闲与总时限。AcpClient 过滤非当前 prompt 的活动，只用有效增量或工具状态更新续期。发生超时先撤销回合令牌，再发送有界取消并核验进程退出。
- RoomRuntime 接受纠偏时，把事件与新的授权纪元原子写入 SQLite。旧组织任务退出后按原任务来源和节点重启，旁聊独立运行。拍板也在同一事务消费当前卡和记录完整的人类答复。返工上限和只读复审的权限跨纠偏保留。
- DeliveryService 核验稳定目录的 Git 注册、已交付提交、暂存区和受保护副本，再切换至新波次分支。TurnRunner 按角色主会话加载 ACP 会话，终审与子实例各自隔离。主树和子树共用初始化入口。新波次从主仓准备受保护文件，子任务继承主任务树中的副本。各树独立安装 pnpm 依赖，子树的初始化状态随执行节点落库。
- Diff 版本包含 HEAD、暂存区和工作树。Astra 在同一分支接收锚点，代理可在原任务分支上推进 HEAD。检查点和终审都核对提交祖先关系，受保护路径的核验覆盖中间提交。Neon 终审发布提交时，用原交办事件回写整改产出。操作者最后逐条核销。
- 归档状态与组织阶段分别保存。归档房的对话和 Diff 只供回看，服务端在消息入队、附件准备完成和整改交办处核对归档状态。房名和公开消息通过 SQLite 触发器与 FTS5 同事务更新，搜索先在索引中按工作区过滤，再读取命中页的摘要。前端按房间 ID 和事件 ID 复用已有的跨页定位。

协议字段、REST/WS 路由与 MCP 入参详见 [CONTRACTS.md](../CONTRACTS.md)。

## V9：同一工作区内的工程生命周期

提案的分析目录、任务的写入目录与最终交付目标分别由隔离快照、受管工作树和已验收提交的目标记录确定。主任务或直聊在途时，批准短句不能排队去批准未来的提案。

RoomRuntime 在接收原话的 SQLite 事务里创建带版本的委托并绑定提案、证据引用与消息回执。旁聊、补材与正式写任务的路由在进入 ACP 之前确定；前台对话拥有独立生命周期。Organization 保管验收问题、修订号、独立审查、提交意图和技术结果。进度由 WS 投影，是否需要人处理由消息受众和房间状态决定。

[work-plan.ts](../packages/server/src/runtime/work-plan.ts) 只做计划校验与就绪选择。两位主脑使用同一入口登记任务；Git 快照由唯一主回合冻结，worker 在隔离目录执行，合入时记录每个使用者具体消费的提交。[work-context.ts](../packages/server/src/runtime/work-context.ts) 以事件截止点查询原话和逐次回执，供 TurnRunner 构造不同用途的输入。提供过材料、模型自报、daemon 测试、独立审查和 Astra 接受分别保存。

`room_requests` 保存房间内的请求摘要和结果，执行样本沿用 `worker_attempts` 并增补源事件与实际配置。运行时仅用 Node 内置 SQLite；DuckDB 仅用于离线全量重建工作区已结束波次，可删除重建。恢复使用已有的 PID 归属、工作树保护和 Git 引用核验，不靠 ACP 进程仍在运行来推定提交成功。

V9 的对话接收人和工程阶段分开保存。浏览器与 RoomRuntime 共用点名规则；已接受的直聊保存角色、请求和原始锚点，排队时固定接收人。恢复对话时重新交付受权原件及该角色的公开部分答复。若已发出的编辑动作结果不明，只核对原目录，不重放写者。历史 V9 房间使用 SQLite 事件中的真实只读投递恢复焦点；若没有证据，不猜上次接收人。TurnRunner 仅在一次已知只读工具失败后尝试同会话文字补答，复用同一时限、Stop 和权限边界。


V9 人工直聊在注册项目根目录工作，按房间和角色保存独立于工程主会话的 ACP 检查点。适配器续接成功时使用事件水位交付增量材料，当前任务状态从持久计划和产出回执取得。上下文查询先按可见域和截止点筛选事件 ID 并去重，冷启动省去角色事件的工具载荷。直聊调查以当前项目的工作区快照为准，同批调查共享基线，在独立目录读文件。执行项目的受保护环境文件由既有规则排除。

现有「交给 Astra 执行」和来自同房间的明确方案批准共用 Organization 工程流程。RoomRuntime 在接收批准时绑定方案原件、目标及任务标识。DeliveryService 在 Git 登记里核对同仓 linked worktree，目标 HEAD 提供执行基线，登记分支提供交付目标。

RoomRuntime 以当前明确选择的角色、请求、活动 job 和完成回执计算 `displayState`，不把这份显示状态写回 SQLite 的任务状态。详情、列表、房间和工作区的 WebSocket 使用同一投影；控制操作仍依据后台状态与恢复凭据。Web 在刷新/切房时用新快照与在途推送对齐，普通的后台暂停收进次级任务详情。

V9 的进展栏与输入框共用 `useProposal`。空闲时按房间、当前事件及任务纪元取方案，旧响应在切房或新事件到来时作废。进展、计划项、独立审查和结果来自现有房间状态。变更面板打开才请求 Diff，角色历史继续按需分页。短句和按钮通过同一消息事务绑定方案、分支和提交；执行进程由既有 Organization 管理。已检出的 linked worktree 使用 Git 实际的公共目录、对应工作树索引和分支锁完成本地交付。
