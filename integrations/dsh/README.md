# DSH 接入

使用 `@deepseek-ai/dsh-mcp-client` 的项目/profile 自管 Cordis 配置条目，不修改 `~/.dsh` 全局 profile。首次接入请先打开同契 Web UI 的 **使用设置** 页面完成登录与项目引导。

## 生成配置

```sh
# HTTP 模式（streamable-http，通过 ${credential:TONGQI_TOKEN} 引用凭据）
tongqi integration render dsh --mode http --json

# stdio 模式（优先使用 PATH 中的 tongqi；不在 PATH 时自动回退为 <node> <cli> mcp 并提示）
tongqi integration render dsh --mode stdio --json
tongqi integration render dsh --mode stdio --session <sessionId> --json
```

- **http**：输出 `transport: streamable-http`、`url`、`expandTemplates: true` 及 `Authorization: "Bearer ${credential:TONGQI_TOKEN}"`。使用 `dsh-credentials-local` 时确保未存有旧的 `TONGQI_TOKEN` 覆盖值。
- **stdio**：输出 `transport: stdio`、`command`/`args`（优先 `tongqi mcp`）及 `env`（仅 `TONGQI_STATE_DIR`、`TONGQI_URL`，固定模式加 `TONGQI_SESSION`）。这些变量名不匹配 DSH 子进程环境变量清洗规则（`KEY|PASSWORD|SECRET|TOKEN` / `DSH_*`），token 仍保存在权限 600 的私有凭据文件中。

## 可选极简 Hooks

仅保留 MCP 无法替代的宿主侧能力（不添加重复 MCP 的插件）：
- 心跳封装：`tongqi session run --device "$(hostname)" --harness DSH -- dsh`。
- Git 事件上报：`tongqi hooks install`。
- 可选 pre-edit 静默冲突检查模板见 [../README.md](../README.md#极简可选-hooks仅覆盖-mcp-做不到的宿主侧动作)。

## Schema 与验证说明

- 核验基线：`dsh 0.3.0-rc.4`（`@deepseek-ai/dsh-mcp-client` Cordis 配置字段 `serverName`、`transport`、`url`、`expandTemplates`、`headers`、`command`、`args`、`env`、`startupTimeoutMs`）。
- **验证状态**：仅核对配置结构与 YAML 输出；未启动完整 DSH profile 或运行真实模型对话做端到端验证。
