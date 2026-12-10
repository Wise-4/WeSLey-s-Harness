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

协议字段、REST/WS 路由与 MCP 入参详见 [CONTRACTS.md](../CONTRACTS.md)。
