# Codex 接入

使用 Codex 支持的 MCP stdio 和项目级指令，不修改 `~/.codex/config.toml`。

1. 每个对话先运行一次 `tongqi session open --device <device> --harness Codex`，保存其 session id。
2. 生成项目自管的配置片段并手动合并（或由启动脚本临时使用独立的 `CODEX_HOME`）：

   ```sh
   tongqi integration render codex --session <sessionId> --json
   ```

   片段生成 `[mcp_servers.tongqi]`：`command` 为 Node，`args` 为 `<cli> mcp`，`env` 仅含 `TONGQI_STATE_DIR`、`TONGQI_URL`，以及（按需渲染的）`TONGQI_SESSION`。token 不在片段中。
3. 在使用上述固定 ID 配置的独立进程中设置同一 TONGQI_SESSION，另开终端运行 `tongqi heartbeat --loop --session <sessionId>`。如需使用 session run，请改用未固定 ID 且可传递 TONGQI_SESSION 的配置。每个对话独占进程和会话。
4. 在任务 worktree 内运行 `tongqi hooks install` 启用本地 Git hooks。

**能力区分**：Codex 的 MCP 工具是拉取式，只有模型调用时才读取 `get_context`/`get_updates` 等；本接入不安装 Codex 的全局 `notify` 或自动注入钩子。人类终端可用 `tongqi watch`，它不写入模型对话。Git hooks 只在本地 commit/merge/checkout 事件上报和心跳。

**验证状态** Codex App Server 在空白 CODEX_HOME 中加载固定会话 TOML 并发现同契的 MCP 工具。未启动模型或验证真实对话。
