# 同契客户端适配器测试（`tests/adapters`）

本目录是 CLI/Git hooks/MCP 桥/Harness 适配器的独立测试包，使用 Node 24 内置 `node:test`，零外部运行时依赖（导入协议类型/校验器由仓库根既有 `zod` 提供，不引入额外包）。

## 运行

```sh
node --test tests/adapters/*.test.ts
# 或
cd tests/adapters && npm test
```

类型检查（使用根安装的 TypeScript）：

```sh
node ../../node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
```

## 覆盖

- `mock-hub.ts`：本地 127.0.0.1 mock Hub，严格按 `packages/protocol/v1.ts` 的 input/output Zod schema 校验所有 `/v1/<op>` 请求与响应，实现注册登录、项目/成员/仓库、Agent/会话、心跳、上下文/增量、任务/scope/冲突/契约/依赖/消息/完成/合并、幂等重放、401 注入、离线/丢失租约模拟、`/mcp` JSON-RPC 白名单桥，以及最小 RFC6455 `/ws` 首帧订阅/4401 关闭。
- `cli.test.ts`：真实 CLI 走完整接入与任务流程、独立凭据文件和权限、多会话隔离与冲突/私信/回复、幂等重试与不重试签发、401 丢弃精确凭据。
- `lifecycle.test.ts`：多成员、任务交接/释放与手动 claim/recover、Agent 撤销、logout/relogin 的真实 CLI 生命周期。
- `hooks.test.ts`：真实临时 Git 仓库中安装/执行 `post-commit`/`post-checkout` 钩子，验证心跳在先、累计 actual、失败 journal 重试、多会话 env 选择、hook 备份/恢复/跳过，以及不泄露凭据。
- `mcp.test.ts`：真实 CLI `mcp` 子进程的 JSON-RPC 2.0 stdio 转发、工具白名单、业务 `isError=true`、未知工具/非法参数/解析错误、401 丢弃凭据和退出码。
- `recovery.test.ts`：真实 CLI `recover`（heartbeat 先于 get_context，不自动 claim，`lease_expired`/`task_not_owned` 解释）、`session run` 正常/异常退出/信号转发与心跳停止、`heartbeat --loop` 信号停止。
- `watch.test.ts`：真实 CLI `watch` 轮询 NDJSON/限次退出、`task scope --from-git`（提交范围和未提交工作树）、`watch --ws` 首帧订阅和 4401 凭据丢弃。
- `integrations.test.ts`：Codex/DSH/OpenCode 片段生成、无 secrets、pull-only/无自动注入能力事实、无全局配置写入。

测试使用 os.tmpdir() 下的临时工作区，可将 TMPDIR 指向本地构建区的专用临时目录。根目录 npm run typecheck 和 npm test 包含本目录。Mock 回归独立于[一次性 Compose 验收](../../README.md#一次性全栈验收)。真实 Hub 联调用根目录的 npm run test:live，要求 TONGQI_TEST_ORIGIN 指向专用测试实例的 Web 环回地址。
