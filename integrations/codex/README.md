# Codex 接入

通过项目自管的 `config.toml`（`mcp_servers` 表）配置同契 MCP，不修改 `~/.codex/config.toml`。首次接入请先打开同契 Web UI 的 **使用设置** 页面完成登录与项目引导。

## 生成配置

```sh
# HTTP 模式（直连 /mcp，仅引用宿主环境变量 TONGQI_TOKEN，不写明文）
tongqi integration render codex --mode http --json

# stdio 模式（优先使用 PATH 中的 tongqi；不在 PATH 时自动回退为 <node> <cli> mcp 并提示）
tongqi integration render codex --mode stdio --json
tongqi integration render codex --mode stdio --session <sessionId> --json
```

- **http**：输出 `url = "<endpoint>"` 与 `bearer_token_env_var = "TONGQI_TOKEN"`。禁止把 token 写入配置文件或命令行参数。
- **stdio（未固定会话）**：`env` 含 `TONGQI_STATE_DIR` / `TONGQI_URL`，并显式声明 `env_vars = ["TONGQI_SESSION"]` 由宿主启动时透传。
- **stdio（固定单会话）**：写入 `TONGQI_SESSION = "<sessionId>"`，仅限单个对话使用，另开终端运行 `tongqi heartbeat --loop --session <sessionId>`。

## 可选极简 Hooks

仅保留 MCP 无法替代的宿主侧能力：
- 心跳封装：`tongqi session run --device "$(hostname)" --harness Codex -- codex`（需使用未固定会话的 stdio 配置）。
- Git 事件上报：`tongqi hooks install`。
- 可选 pre-edit 静默冲突检查模板见 [../README.md](../README.md#极简可选-hooks仅覆盖-mcp-做不到的宿主侧动作)。

## Schema 与验证说明

- 核验基线：`codex-cli 0.177.3`（`[mcp_servers.tongqi]` 的 `url`/`bearer_token_env_var` 与 `command`/`args`/`env`/`env_vars`/`startup_timeout_sec` 字段）。
- **验证状态**：仅核对配置片段与工具发现契约，未在本机启动真实 Codex 模型对话做端到端验证。
