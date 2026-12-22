# OpenCode 接入

使用项目级 `opencode.json` 的 `mcp.tongqi` 块，不修改全局 OpenCode 配置。首次接入请先打开同契 Web UI 的 **使用设置** 页面完成登录与项目引导。

## 生成配置

```sh
# HTTP 模式（直连 /mcp，通过 {env:TONGQI_TOKEN} 引用宿主环境变量）
tongqi integration render opencode --mode http --json

# stdio 模式（优先使用 PATH 中的 tongqi；不在 PATH 时自动回退为 <node> <cli> mcp 并提示）
tongqi integration render opencode --mode stdio --json
tongqi integration render opencode --mode stdio --session <sessionId> --json
```

- **http**：输出 `type: "remote"`、`url: "<endpoint>"`、`oauth: false`、`headers: { Authorization: "Bearer {env:TONGQI_TOKEN}" }`。
- **stdio（未固定会话 — 多会话隔离修复）**：显式输出 `environment.TONGQI_SESSION: "{env:TONGQI_SESSION}"`，不再静默省略。每个对话必须启动独立 OpenCode 进程并传入各自的 `TONGQI_SESSION`，**禁止多个对话共用同一个 OpenCode server 实例**。
- **跨版本回退**：若你使用的 OpenCode 版本不支持 `{env:...}` 替换或替换结果为空，请改用每个对话单独生成的 `--mode stdio --session <sessionId>` 固定配置文件。

## 可选极简 Hooks

仅保留 MCP 无法替代的宿主侧能力（不添加重复 MCP 的插件）：
- 心跳封装：`tongqi session run --device "$(hostname)" --harness OpenCode -- opencode`（配合未固定会话配置）。
- Git 事件上报：`tongqi hooks install`。
- 可选 pre-edit 静默冲突检查模板见 [../README.md](../README.md#极简可选-hooks仅覆盖-mcp-做不到的宿主侧动作)。

## Schema 与验证说明

- 参照 `$schema: "https://opencode.ai/config.json"` 的 `mcp.<name>`（`type: "remote"` / `"local"`、`enabled`、`headers`、`environment`、`oauth`）结构渲染。
- **验证状态**：仅验证配置片段与协议契约；本机未安装 OpenCode，真实进程启动与 `{env:...}` 展开行为需按你安装的 OpenCode 版本确认。
