# 同契 v1 CLI、Git 钩子与 Harness 接入客户端

位置：`apps/cli`。本目录只依赖 Node 24 内置模块（零外部运行时依赖）；协议/契约源是仓库根的 `packages/protocol/v1.ts` 与 `docs/v1.md`。测试在 `../../tests/adapters`，Harness 接入片段在 `../../integrations`。

入口：`node apps/cli/bin/tongqi.mjs <command>`（推荐本地安装为 `tongqi` 命令，详见下方「本地安装」）。`tongqi --help` 是完整命令表；`tongqi --json ...` 输出机器可读结果，错误写入 stderr 的 `{ "error": { "code", "message" } }`，退出码见下。

## 本地安装（不发布 npm）

包保持 `"private": true`，仅用于本地开发与自部署机器挂载到 `PATH`：

```sh
# 方式一：npm link（在仓库根目录执行）
npm --prefix apps/cli link

# 方式二：pnpm 全局本地链接（在 apps/cli 目录执行）
cd apps/cli && pnpm link --global
```

安装后可用 `command -v tongqi` 验证。Git hooks 与 Harness 集成片段会优先通过 `PATH` 解析 `tongqi`，避免写死本机 Node 或仓库绝对路径。

先看[两位成员的完整操作步骤](../../docs/clients.md)。在同一私有目录只使用一个账号和一个 Hub。

## 功能范围

- **身份与接入**：`login --code-stdin` / `logout` / `projects` / `project list|use` / `agent issue|revoke|list`。人类仅通过 GitHub 登录：先在 Web 面板完成 GitHub OAuth，再在「使用设置」生成一次性 CLI 登录码（60 秒、一次有效），通过标准输入兑换；旧 `register` / 密码 `login` / `project create` / `repo add` / `member set` 已停用，项目/仓库绑定、站点角色、仓库策略与黑白名单在 Web 的「我的仓库」「站点管理」中维护（见 [docs/clients.md](../../docs/clients.md) 与 [docs/access-model.md](../../docs/access-model.md)）。
- **会话**：`session open|list|use|status|run`。每个对话调用一次 `session open` 创建独立 session token；`session run -- <harness 命令>` 打开会话、把非秘密的 `TONGQI_STATE_DIR`、`TONGQI_URL`、`TONGQI_SESSION` 注入子进程、在子进程运行期间周期心跳（默认 30 秒），退出或收到信号时停止心跳并给出恢复提示；不自动 finish/handoff/claim。
- **心跳与恢复**：`heartbeat [--loop] [--parent-pid]`；`recover` 严格按契约先 `heartbeat` 再 `get_context` 核实任务归属，不调用 `claim_task`；报告 `recovered` / `lease_expired` / `task_not_owned` / `task_not_found` / `session_recovered_no_task`，`autoReclaimed=false`。
- **任务协作**：`task start|claim|handoff|scope|progress|conflicts|deps|contract|message|finish|merge`，覆盖协议全部协调操作；`planned`/`actual` 全量替换；`--from-git` 可从 Git 提交范围/工作树生成仓库相对 `file` scope；scope 路径按协议正则本地校验。`tongqi [task] conflicts --check` 在发现冲突时返回退出码 `6`；`--quiet` 在无冲突时静默返回 `0`，有冲突时仅输出一行摘要到 stderr 并返回 `6`，适合 pre-commit 或轻量的编辑器/Harness pre-edit 检查。
- **读取与观察**：`context`、`updates`、`watch`（HTTP 轮询或 `--ws`）；`watch --json` 每事件输出一行 NDJSON，支持 `--once` / `--max-pages` / `--max-events`；收到 401/4401 时丢弃对应凭据，403/4403 拒绝访问并保留凭据。已有会话游标时从上一条已输出事件继续，context、recover 和 Git 钩子不会越过未读事件。
- **Git hooks**：`hooks install|status|uninstall` + 内部入口 `hook <name>`。管理 `post-commit`、`post-merge`、`post-checkout`：
  - 生成的 hook 脚本优先使用 `PATH` 中的 `tongqi`（`command -v tongqi`），未全局安装时回退到 `node` + 本地 `bin/tongqi.mjs`，避免强依赖固定 Node 或仓库绝对路径。
  - 检测到自定义钩子目录时拒绝安装或卸载。安装前检查已有 hook；发现非本工具 hook 时拒绝并保持现场，`--force` 会先备份到 `<hook>.pre-tongqi[-timestamp]`；`uninstall` 只移除自己的 managed hook 并恢复备份。
  - 仓库与活动任务明确时先在本地暂存提交路径，联网后先 `heartbeat` 再 `get_context` 核实归属；post-commit 把 HEAD 提交改动加入本地 journal 并全量上报 actual（合并服务端已有 actual）；上报失败时保留本地 journal，后续 hook 重试时不会丢改动。post-checkout/post-merge 心跳并重试待上报 journal。
  - hook 失败不会改写 Git 操作；失败/跳过信息写到 stderr 并带清晰原因；commit 仍保留。
- **MCP stdio 桥**：`mcp [--session <id>]` 把 stdin 每行 JSON-RPC 2.0 原样转发到 Hub 的 `POST /mcp`（会话 Bearer 鉴权），把响应写回 stdout；工具由服务端实现。桥根据成功的任务响应维护 Git 钩子使用的任务 ID，不将消息解析为命令。多会话时须显式选择。
  - **直连作用域令牌模式**（不依赖本地会话文件，不写入或删除任何本地会话凭据，也不接受命令行明文 token）：
    - `tongqi mcp --token-env <VAR> [--url <baseUrl>]`：从环境变量名 `<VAR>` 读取 Bearer token，stdin 保持纯 JSON-RPC 流。
    - `tongqi mcp --token-stdin [--url <baseUrl>]`：将 stdin 的第一行作为 Bearer token 读取（拒绝空/空白 token），随后继续在同一 stdin 流上转发 JSON-RPC 请求。
    - URL 解析优先级：`--url` > `TONGQI_URL` >（若存在 Git 目录/状态目录）本地 `config.json`。
  - **HTTP 与 JSON-RPC 错误恢复**：HTTP 401 及 HTTP 200 JSON-RPC `-32001`（令牌已吊销）/ `-32002`（令牌已过期）在会话文件模式下会删除该会话凭据并退出 `3`，直连模式仅提示更换令牌并退出 `3`；`-32010`（账号停用）、`-32020`（仓库不可用）、`-32030`（访问被撤销）、`-32031`（黑名单限制）、`-32032`（角色不足）、`-32040`（需要活跃会话并在 `params.auth.sessionToken` 传入）及其他 `-32001..-32040` 错误码会在 stderr 输出可操作提示，同时将响应原样转发到 stdout 并脱敏任何意外回显的凭据。
- **Harness 适配**：`integration list|render <codex|dsh|opencode>|instructions`；`render` 只生成片段和事实（不写全局 Harness 配置，不包含 token）；能力矩阵与真实 Harness 未验证项见 `../../integrations/README.md`。
- **诊断**：`doctor` 只读检查服务 `/health`、本地凭据数量/权限、活动项目/会话、Git hooks；不打印任何密码或 token。

## 凭据与热路径保护

- 一次性登录码只能来自 Web「使用设置」，只从标准输入读取，**没有命令行参数或环境变量入口**，不得放进 argv/URL/日志；兑换后的人类登录令牌保存在私有状态目录（`user.json`，权限 600），`tongqi logout` 注销服务端登录及其派生会话。
- 本地状态默认位于 `<git-dir>/tongqi`（可用 `--state-dir` 或 `TONGQI_STATE_DIR` 指定私有目录，如已停用全局 git 配置时的独立状态目录）；目录权限 700，凭据/配置文件权限 600，写入使用私有临时文件 + rename；读取时若文件/目录是符号链接或非普通文件则拒绝，过宽权限自动收紧。
- 每个用户/Agent/会话凭据各自一个文件（`user.json`、`agents/<id>.json`、`sessions/<id>.json`），token 不出现在 CLI 成功输出或错误中，也不在 `config.json` 中；`--json` 的登录/签发/开会话输出只含 ID、元数据和 `credentialStored: true`。
- 每个凭据记录签发时的 `baseUrl`；切换服务器后旧凭据不会被发送到新地址，会报 `SERVER_MISMATCH`。
- 收到 HTTP 401（或 WS 4401、MCP 401）时只删除被拒绝的那个凭据并提示 `local ... credential discarded`；403 不丢弃。
- 重试策略：只有只读操作、heartbeat 和带 `requestId` 的写入会重试（最多 3 次，复用同一请求体/`requestId`，不生成新 ID）；`login`（登录码兑换）、`issue_agent`、`open_session` 绝不自动重试。401/403/4xx 不重试。
- 终端人类可读输出会对消息文本、任务标题、项目名等非可信字段做控制字符转义；消息/上下文永远只作为数据展示，不当作指令。

登出会撤销服务端用户登录及其派生会话。task merge 仅记录合入事实，必须在未选择会话或 Agent 的人类终端使用 owner/admin 登录。项目管理操作不通过 MCP 暴露。

## 退出码

`0` 成功；`1` 本地/网络/钩子冲突类本地错误；`2` 用法错误；`3` `UNAUTHENTICATED`；`4` `FORBIDDEN`；`5` `NOT_FOUND`；`6` `CONFLICT`/`CYCLE`/`DEPENDENCY_PENDING`/`EXCLUSIVE_BUSY`/`NOT_OWNER`/`STALE_SESSION`；`7` `INVALID`；`8` `INTERNAL`。

## 自动通知与主动拉取的边界

- MCP 工具（`tools` 白名单由 Hub 执行）和 CLI 命令都需要模型/脚本主动调用；本客户端不向任何模型对话自动注入 Hub 消息。
- `watch` 是宿主/人类控制台观察功能（轮询或 WS），不是模型通知通道。
- Git hooks 仅在本地 Git 事件触发心跳/上报实际改动；不会拦截或改写提交，也不会自动完成任务、交接或夺回预约。
- 真实 Compose Hub 验收覆盖 CLI、Git、stdio 和 WebSocket。Codex App Server 与 DSH MCP 客户端仅验证本地工具发现。OpenCode 仅验证片段。见 [Harness 接入](../../integrations/README.md)。

## 本地验证

```sh
# 在 apps/cli 目录运行，先在根目录 npm ci
node --test ../../tests/adapters/*.test.ts
node ../../node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
# 也可在 tests/adapters 内运行 npm test / npm run typecheck（零外部依赖锁文件）
```

测试只使用本地临时 Git 仓库、合成数据、本地 127.0.0.1 mock Hub 和临时状态目录，不访问个人项目/生产数据，不读取或修改真实 Harness 全局配置。
