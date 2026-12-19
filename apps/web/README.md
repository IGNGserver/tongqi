# 同契 Web 面板 (`apps/web`)

面向多项目自托管 AI 协作中枢的 Fluent 2 Web 看板（Next.js + TypeScript + `@fluentui/react-components`），严格对接已冻结的 v1 契约（`docs/v1.md` 与 `packages/protocol/v1.ts`）。

> 本面板是工程协作看板，**不是模型聊天网页**：用于查看成员、设备/Harness 会话、分支与 PR 绑定、计划与实际改动范围、五级冲突严重度、依赖与合入前置、共享契约以及交接/决策记录。所有消息均视为非可信文本，不会被解析为指令、授权或自动回复。

## 独立安装与运行（不依赖根目录安装）

需要 Node 24+：

```bash
cd apps/web
npm ci
npm run typecheck
npm run test:unit
npm run build
```

启动生产服务（默认监听 `0.0.0.0:3000`，同源代理 `/health`、`/v1/*`、`/ws` 到 `TONGQI_API_ORIGIN`）：

```bash
TONGQI_API_ORIGIN=http://127.0.0.1:8787 npm start
```

开发模式：

```bash
TONGQI_API_ORIGIN=http://127.0.0.1:8787 npm run dev
```

## 契约模拟端点说明（仅用于开发与验证，非最终核心联调）

在单独开发面板时，可启动 `apps/web/mock/server.mjs` 进行真实页面行为验证。该模拟端点直接加载并按 `packages/protocol/v1.ts` 的 Zod 4 Schema 双向校验所有请求与响应，并支持由 `packages/protocol/fixtures/flow.json` 载入样例快照：

```bash
# 终端 1：启动契约校验模拟中枢（仅限本地测试）
MOCK_SEED_FIXTURE=1 MOCK_AUTO_JOIN_FIXTURE=1 npm run mock

# 终端 2：启动面板并指向模拟中枢
TONGQI_API_ORIGIN=http://127.0.0.1:8787 npm run dev
```

- 模拟端点的 `GET /health` 返回 `{"ok":true,"mode":"contract-mock"}`，界面顶栏会明确标识“模拟契约端点（非最终核心）”，防止与真实核心联调混淆。
- 面板代码自身不内置任何样例 ID、演示密码或预置 Token。

## 与真实核心集成

根目录 [Compose](../../compose.yaml) 已集成本面板、核心和 MySQL。按[启动文档](../../README.md)创建临时项目后执行 `node tests/live.mjs`。浏览器测试必须传入临时面板的 TONGQI_TEST_ORIGIN，使用本机 IPv4 环回地址。原有 `npm run test:e2e` 仅验证 Mock 契约。

### 同源代理与安全边界

- 浏览器使用同源 `/health`、`/v1/<op>` 与 `/ws`，代理也支持 `/mcp` 及 `/hooks/github/<hookId>`，由 `apps/web/server.mjs` 转发至 `TONGQI_API_ORIGIN`（如部署在 Nginx/Caddy 之后直接由网关分流 `/v1` 与 `/ws` 同样兼容）。
- `/ws` 严格在连接建立后的首帧发送 `{"token":"…","projectId":"…","after":N}`，代理层与客户端均拒绝在 URL 查询参数中携带凭据。
- 用户 Token 与各项目独立面板会话 Token 仅保存在当前标签页 `sessionStorage`，退出或收到 `401`/`4401` 时立即清除；`issue_agent` 返回的 Agent 凭据仅在签发当次展示并提供隐藏清除，不入日志、URL 或错误信息。
- 前端自身存活探针：`GET /api/web-health`（不依赖上游核心即可回报容器存活）；上游核心探针：`GET /health`。
