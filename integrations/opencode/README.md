# OpenCode 接入

使用 OpenCode 支持的**项目级** `opencode.json` 本地 MCP 片段；不修改全局 OpenCode 配置。

1. 每个对话先运行一次 `tongqi session open --device <device> --harness OpenCode`。
2. 生成项目 `opencode.json` 的 `mcp.tongqi` 块并手动合并：

   ```sh
   tongqi integration render opencode --session <sessionId> --json
   ```

   生成的配置使用 `type: "local"`、`command: [<node>, <cli>, "mcp"]`、`environment` 仅含非秘密的 `TONGQI_STATE_DIR`、`TONGQI_URL` 和（按需）`TONGQI_SESSION`。不要把 token 写进 `opencode.json`。
3. 在使用上述固定 ID 配置的独立进程中设置同一 TONGQI_SESSION，另开终端运行 `tongqi heartbeat --loop --session <sessionId>`。如需使用 session run，请改用未固定 ID 且可传递 TONGQI_SESSION 的配置。每个对话独占进程和会话。
4. 在任务 worktree 内运行 `tongqi hooks install`。

**能力区分**：OpenCode 的 MCP 工具为拉取式；本接入不提供 OpenCode 插件自动注入。增量/消息需模型主动调用工具，`tongqi watch` 只用于宿主终端；Git hooks 只响应本地 Git 事件。

**验证状态** 仅验证了配置片段和 stdio 协议，尚未实测 OpenCode 进程。
