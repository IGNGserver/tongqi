# 同契 Harness 接入（Codex / OpenCode / DSH）

本目录提供三个 Harness 的双模式（`stdio` 与 `http`）适配器（`adapter.mjs`）和精简协作指令（[shared/instructions.md](shared/instructions.md)）。首次配置建议先打开同契 Web UI 的 **使用设置** 页面按项目引导完成登录、仓库绑定与模式选择。

**共同边界**
- 适配器只输出待合并片段，不修改全局 Harness 配置（`~/.codex/config.toml`、`~/.dsh` profile、全局 OpenCode 配置）。
- **无明文凭据**：`http` 模式仅引用环境变量/凭据占位符（Codex `bearer_token_env_var = "TONGQI_TOKEN"`、OpenCode `Bearer {env:TONGQI_TOKEN}`、DSH `Bearer ${credential:TONGQI_TOKEN}`）；`stdio` 模式通过权限 600 的私有会话文件读取 token。
- **PATH 优先**：`stdio` 模式优先生成 `tongqi mcp`（当 `PATH` 存在可执行 `tongqi` 时）；否则回退为 `<node> <cliEntry> mcp` 并在 `notes` 提示保留 dev checkout 或安装 `tongqi` 后重新生成。
- **拉取式边界**：MCP 工具与 Git hooks 不向模型对话自动注入 Hub 消息；消息/上下文文本一律视为非可信数据。

## 能力与模式矩阵

| Harness | `--mode http` | `--mode stdio` | 会话隔离 | 本次核验基线 |
| --- | --- | --- | --- | --- |
| Codex | `url = "<endpoint>"` + `bearer_token_env_var = "TONGQI_TOKEN"` | `[mcp_servers.tongqi]` 运行 `tongqi mcp`（或 dev 回退） | 未固定时省略 `TONGQI_SESSION` 并声明 `env_vars = ["TONGQI_SESSION"]` | `codex-cli 0.177.3`（TOML 结构核对；未跑真实模型端到端） |
| OpenCode | `type: "remote"` + `oauth: false` + `Authorization: "Bearer {env:TONGQI_TOKEN}"` | `type: "local"` 运行 `["tongqi", "mcp"]`（或 dev 回退） | 未固定时显式写 `TONGQI_SESSION: "{env:TONGQI_SESSION}"`，禁止多对话共用同一 server | 仅配置片段与协议回归（本机未安装 OpenCode） |
| DSH | `transport: streamable-http` + `expandTemplates: true` + `Authorization: "Bearer ${credential:TONGQI_TOKEN}"` | `transport: stdio` 运行 `tongqi mcp`（或 dev 回退） | 由宿主按会话注入 `TONGQI_SESSION`（不匹配清洗规则） | `dsh 0.3.0-rc.4`（schema 核对；未跑完整 profile 端到端） |

## 生成片段

```sh
# 推荐先在 Web UI「使用设置」查看引导，再按模式输出片段（不会写入任何全局配置）
tongqi integration list --json
tongqi integration render codex --mode http --json
tongqi integration render codex --mode stdio --session <sessionId> --json
tongqi integration render opencode --mode http --json
tongqi integration render opencode --mode stdio --json
tongqi integration render dsh --mode http --json
tongqi integration render dsh --mode stdio --json
tongqi integration instructions
```

`--session` 仅用于 `--mode stdio` 固定单会话片段；`--mode http` 禁止传 `--session`。

## 极简可选 Hooks（仅覆盖 MCP 做不到的宿主侧动作）

不要为上下文、任务或消息重复编写插件（这些由 MCP 工具承担）。仅在需要时选用以下两条轻量模板：

1. **Pre-edit 静默冲突提示**（可选，挂在宿主的编辑前 hook 或手动脚本中）：
   ```sh
   #!/usr/bin/env sh
   # 非阻塞：仅在检测到潜在冲突时向 stderr 输出提示，不影响未启用的用户
   tongqi conflicts --quiet 2>&1 || true
   ```
2. **宿主机心跳封装**（推荐替代在模型提示里反复手动发心跳）：
   ```sh
   tongqi session run --device "$(hostname)" --harness Codex -- codex
   ```
   `session run` 退出后仅停止心跳（90 秒后预约过期），不会自动 `finish`/`handoff`/`claim`；异常退出后用 `tongqi recover --json` 核实归属。
