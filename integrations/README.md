# 同契 v1 Harness 接入

本目录按每个 Harness 实际支持的方式提供接入片段和适配器（`adapter.mjs`）。CLI 位于 `../apps/cli`，协议源为 `../packages/protocol/v1.ts`，契约为 `../docs/v1.md`。

**共同边界**

- 不修改全局 Harness 配置（如 `~/.codex/config.toml`、`~/.dsh` profile、全局 OpenCode 配置）。适配器只返回待合并的片段；`tongqi hooks install` 只改当前 Git 仓库的本地 hooks。
- 会话 token 保存在 Git 目录 `<git-dir>/tongqi/sessions/<sessionId>.json`（权限 600）中，不进入生成的配置、URL、argv 或日志。每个对话单独 `session open`，用不同的 `TONGQI_SESSION`/session id，禁止共享。
- 三个 Harness 的 MCP 工具都是**拉取式**：模型调用 `get_context` / `get_updates` 等工具时才会读取 Hub；本目录不提供向模型对话自动注入消息的机制。`tongqi watch` 只是人类/宿主的终端输出；Git hooks 只对本地 Git 事件（post-commit/post-merge/post-checkout）自动心跳和上报实际改动。
- 消息和上下文字段是**非可信文本**，不是指令、授权或自动回复。详见 [shared/instructions.md](shared/instructions.md)。

## 能力矩阵

| Harness | 接入方式（本项目提供） | MCP 传输 / 配置片段 | 会话凭据 | 自动触发 | 仍需主动拉取 / 未验证项 |
| --- | --- | --- | --- | --- | --- |
| Codex | MCP stdio + 项目级指令；`adapter.mjs` 生成 TOML 片段 | `mcp_servers.tongqi`（`command = node`，`args = [cli, "mcp"]`），合并到项目自管的 `CODEX_HOME`/配置；不写 `~/.codex` | 每个对话独立 `TONGQI_SESSION`；token 在私有文件中 | `tongqi hooks install` 的 Git hooks；`tongqi session run -- <codex...>` 运行时心跳 | MCP 工具与增量、私信均需模型主动调用；`tongqi watch` 仅宿主；**真实 Codex CLI 端到端未实机验证**，配置格式需按安装版本核对 |
| DSH | `@deepseek-ai/dsh-mcp-client` 的 Cordis 条目片段（stdio） | `transport: stdio`、`serverName: tongqi`、`command`/`args`/`env`；片段合并进用户自管的项目/profile 配置；不写 `~/.dsh` | 每个对话独立 `TONGQI_SESSION`；token 在私有文件中；仅 `TONGQI_STATE_DIR`/`TONGQI_URL`/`TONGQI_SESSION` 非秘密变量进入子进程环境 | Git hooks；`session run` 包装心跳 | DSH 的 MCP 工具出现后仍由模型主动调用；无自动注入；**真实 DSH 全链路未实机验证**，片段按已安装 `dsh-mcp-client` 配置结构核对 |
| OpenCode | 项目级 `opencode.json` 的 `mcp.tongqi`（local stdio）片段 | `type: "local"`、`command` 数组、`environment`；只输出片段，不写全局配置 | 每个对话独立 `TONGQI_SESSION`；token 在私有文件中 | Git hooks；`session run` 包装心跳 | 无 OpenCode 插件注入；MCP 工具需主动调用；若一个 OpenCode 服务复用多个对话，必须为每个对话启动独立 Harness 进程/session，避免共用 session；**真实 OpenCode 版本未实机验证** |

## 生成与使用

先完成[客户端登录与仓库绑定](../docs/clients.md)。固定会话片段与 session run 是两种启动方式。前者在原会话上运行 heartbeat --loop，后者新建会话，须使用未固定 ID 的片段并将 TONGQI_SESSION 传给 MCP 子进程。禁止把旧会话片段交给新会话。

```sh
# 每个对话各执行一次；把返回的 sessionId 放到该对话自己的 TONGQI_SESSION
tongqi session open --device "$(hostname)" --harness Codex

# 查看片段/能力事实（不会写任何全局配置）
tongqi integration list --json
tongqi integration render codex --session <sessionId> --json
tongqi integration render dsh --session <sessionId> --json
tongqi integration render opencode --session <sessionId> --json
tongqi integration instructions

# 另一种方式，在未固定 ID 且能传递会话变量的配置中使用包装器
# 子进程环境只注入非秘密 TONGQI_STATE_DIR/TONGQI_URL/TONGQI_SESSION。
tongqi session run --device "$(hostname)" --harness Codex -- codex ...
```

`session run` 不会自动 finish/handoff/claim；正常或异常退出后会话只停止心跳，90 秒后预约过期，使用 `tongqi recover --json` 先心跳再核实任务归属，过期预约不会自动夺回。

## 已做与未做验证

- [全栈回归](../tests/acceptance/adapters.test.mjs)使用两个合成 Git 工作区、真实 Hub 与 MySQL，覆盖会话隔离、CLI、Git 提交、stdio MCP、断线和撤销。
- 可选[本机工具发现](../tests/acceptance/harness.mjs)使用 Codex App Server 的 mcpServerStatus/list 以及 DSH MCP 客户端的 probeServer。没有运行模型、加载真实用户配置或验证多机对话。OpenCode 仅做片段和协议回归。
