# myHarness

myHarness 是本地多 Agent 工作台。在同一房间里点名不同角色讨论、调查或协作交付。任务在独立 Git Worktree 中执行，审计通过后生成本地提交。人工确认后可将该提交合入登记的默认分支。

## 本地启动

需要 Node.js 22.13 或更新版本及 pnpm。仓库固定的开发版本为 Node.js 24.10.0。Git 需要支持 `git merge-tree --write-tree` 和 `git update-ref --stdin` 的事务命令。守护进程使用内置 `node:sqlite`，安装无需编译 SQLite addon。

```text
pnpm install --frozen-lockfile
pnpm dev
```

在浏览器打开终端打印的地址，默认是 `http://127.0.0.1:5173`。`pnpm dev` 同时启动 Vite 和守护进程。守护进程默认监听 `127.0.0.1:3210`，通过开发代理提供页面同源的 `/api` 和 `/ws`。需要单独启动守护进程时使用 `pnpm dev:server`。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `MYHARNESS_DATA_DIR` | 主目录下的 `.myharness` | SQLite、附件、任务工作树和归档 |
| `MYHARNESS_PORT` | `3210` | 守护进程端口，`0` 交由操作系统分配 |
| `MYHARNESS_WEB_PORT` | `5173` | Vite 端口 |
| `MYHARNESS_ACP_POOL_MAX` | `6` | ACP 进程池容量 |
| `MYHARNESS_ACP_POOL_IDLE_MS` | `600000` | 空闲 ACP 进程回收时间 |
| `MYHARNESS_AGY_EXECUTABLE` | 按平台查找 `agy` 或 `agy.exe` | Antigravity ACP 启动入口 |

角色可选 Antigravity、Codex 或 Claude Code 预设。模型请求使用相应本机适配器的登录状态。模型、思考档位和速度选项取自适配器的 ACP 能力。

## 日常使用

1. 从工作区选择器在多个目录中勾选本地 Git 仓库，一次注册。已注册仓库可直接打开，批量注册失败的项目可单独重试。
2. 新建房间并用 `@` 点名角色。发送前可看实际路由，切换自动识别、只读讨论、牵头交付或直接开工。可在房间设置中指定 Leader，由它并发委派只读调查并提出交付方案。输入框支持粘贴、拖放和选择截图，`@` 也可搜索仓库或任务工作树中的路径。
3. 检视台可切换任务工作树、主仓库未提交改动或本地分支对比。工作区和分支对比可手动刷新。任务 Diff 支持行级批注并填入待发送草稿。「状态与方案」显示当前任务和可折叠方案卡片。
4. 可在工作区设置映射 `.env`、`.env.local` 等环境文件，或让新任务执行一次初始化命令。映射副本只读，排除在快照、Diff 和提交之外。
5. 任务完成后可查看本地提交、打开目录、预检并确认合并，或清理工作树。脏工作树二次确认后归档，保留文件与 Git 暂存内容。没有活跃任务时可清空任务状态并保留聊天历史。工作树已在磁盘删除时仍可讨论并重置，现存工作树的未交付改动需先处理。
6. 左下角个人入口可设置本机昵称与头像，只保存在浏览器。人类消息靠右、Agent 消息靠左。左侧栏可整栏收起，也可分别折叠工作区、房间和团队角色，折叠状态保存在浏览器。团队角色行的模型标签可直接打开当前房间的临时切模。角色 Prompt 可留空，适合只读讨论或审计角色。

新房间默认使用 `full_auto`。守护进程拦截只读回合写入、超出工作区、修改 Git 元数据和远端外发的请求。房间也可配置为询问未知工具或直接拒绝，并可管理工作区信任。关闭网页时守护进程继续工作，重启后会等待操作者继续。桌面通知需要授权，并在当前房间保持打开且页面处于后台时生效。

编码期间可以点名其他角色并行问答，忙碌角色的消息会排队。用 `Cmd+J` 或 `Ctrl+J` 打开终端，在当前任务工作树执行单条命令。任务 Diff 提供历史节点回滚，Worktree 管理提供闲置工作树批量清理。

## 验证与文档

```text
pnpm typecheck
pnpm --filter @myharness/web build
pnpm p2:accept
```

`p2:accept` 默认以并发 4 执行全部回归，包含 V7 群聊与工作台工具。传入 `--serial` 可串行排查，也可用 `--concurrency=N` 调整并发。常规验收使用本地 ACP 测试进程、临时 Git 仓库和 SQLite。`m1:accept`、`m3:accept` 和 `probe:acp` 另有真实适配器调用，需要本机登录与可用模型。

- [架构和数据流](docs/ARCHITECTURE.md)
- [接口契约](CONTRACTS.md)与[里程碑和实测边界](MILESTONES.md)
- [集成验收指南](scripts/integration/README.md)与[变更记录](CHANGELOG.md)

当前实机验收在 macOS 完成。Windows 实机回归和系统原生通知横幅仍待验证。
