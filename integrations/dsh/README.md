# DSH 接入

使用已安装的 `@deepseek-ai/dsh-mcp-client`（stdio）配置条目；不修改 `~/.dsh` 全局 profile。

1. 每个对话先运行一次 `tongqi session open --device <device> --harness DSH`。
2. 生成 Cordis 配置项片段并手动合并进项目/会话自管的 DSH 配置：

   ```sh
   tongqi integration render dsh --session <sessionId> --json
   ```

   片段使用 `name: '@deepseek-ai/dsh-mcp-client'`、`transport: stdio`、`serverName: tongqi`、`command`/`args` 指向 `<node> <cli> mcp`，`env` 仅含非秘密的 `TONGQI_STATE_DIR`、`TONGQI_URL` 和（按需）`TONGQI_SESSION`。token 始终留在权限 600 的私有凭据文件。
3. 在使用上述固定 ID 配置的独立进程中设置同一 TONGQI_SESSION，另开终端运行 `tongqi heartbeat --loop --session <sessionId>`。如需使用 session run，请改用未固定 ID 且可传递 TONGQI_SESSION 的配置。每个对话独占进程和会话。
4. 在任务 worktree 内运行 `tongqi hooks install`。

**环境说明**：DSH 启动 MCP 子进程时会清洗名称匹配 `KEY|PASSWORD|SECRET|TOKEN` 及 `DSH_*` 的环境变量；`TONGQI_STATE_DIR`/`TONGQI_URL`/`TONGQI_SESSION` 不匹配这些模式。会话 token 不放在环境变量或配置中，而由 MCP 进程读取本地私有文件。

**能力区分**：MCP 工具是拉取式，没有自动把 Hub 消息注入对话；本接入不改 DSH 全局插件/profile。Git hooks 仅本地事件触发；`tongqi watch` 仅宿主终端。

**验证状态** DSH 安装包的 YAML 解析器与 dsh-mcp-client 探测接口已通过真实 Hub 验证。未启动完整 DSH profile 或调用模型。
