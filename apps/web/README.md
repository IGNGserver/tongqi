# 同契 Web 面板 (`apps/web`)

面向多项目自托管 AI 协作中枢的 Fluent 2 Web 看板（Next.js + TypeScript + `@fluentui/react-components`），严格对接已冻结的 v1 契约（`docs/v1.md` 与 `packages/protocol/v1.ts`）。

> 本面板是工程协作看板，**不是模型聊天网页**：用于查看成员、设备/Harness 会话、分支与 PR 绑定、计划与实际改动范围、五级冲突严重度、依赖与合入前置、共享契约以及交接/决策记录。所有消息均视为非可信文本，不会被解析为指令、授权或自动回复。

## 四区导航与访问模型（008）

登录后的看板分“站点”和“当前项目”两组；站点角色、访问模式与仓库规则由服务端判定，前端只根据 `/v1/session` 的 `capabilities` 与角色决定显示。

- **首页**：身份条（角色与模式徽标、GitHub ID 复制、刷新）、“我的可用仓库”卡片与搜索/分页、空状态（`NO_AUTHORIZED_REPOS`，按当前模式与角色给出提示）、当前项目协作概览。任何已登录用户（含零仓库访客）都停留在看板显示空状态，**不会因零仓库跳回登录页**；仅 `401`、主动退出或账号停用离开。
- **使用设置**：MCP 地址 `/mcp`、实时鉴权说明、命令行一次性登录码（60 秒）、MCP 当前可访问仓库（仅显式 ACL）、MCP 令牌创建/一次明文展示/列表/轮换/吊销/分页。
- **我的仓库**：条件显示——`user` 及以上可见；`guest` 仅在通过 GitHub 仓库所有者/管理员覆盖实际管理至少一个仓库时可见。含三步绑定引导（安装 App → 填写仓库全名/安装 ID/仓库 ID 并提交 GitHub 校验 → 配置规则并刷新）、`min_role`、白名单/黑名单、优先级提示（黑名单 > 白名单 > 最低角色层级）、可选 GitHub App PR 补同步。退役/解绑墓碑不显示，策略/名单写入返回 `404 REPO_NOT_FOUND`。
- **站点管理**：仅 `hub_admin`/`owner` 可见。页签：访问模式（三模式选择与保存）、用户管理（搜索/筛选、非站长角色、站长行锁定、启停、分页）、迁移与兼容（计数、最近对账、运行对账、回退状态；切换/回退按钮仅 `owner`）、站长设置（仅 `owner`：站点名称、双读阶段回退开关、站长转让）。`guest`/`user` 看不到入口，直接调用 `/v1/site/*` 返回 `403 SITE_ADMIN_REQUIRED`/`OWNER_REQUIRED`。
- **当前项目**：有可用项目时保留项目总览、任务、改动冲突、依赖与约定、在线设备、消息与结论、项目设置。
- **首次安装向导与上一步**：向导步骤为验证口令 → 连接 GitHub → 绑定管理员 → 选择访问模式；第 2、3 步保留「上一步」（分别取消安装会话回到验证口令、清除待确认应用配置重新注册），第 4 步保存访问模式并进入工作台。`我的仓库` 三步绑定引导在第 2、3 步保留「上一步」，回退保留表单草稿。
- **主题与移动端**：顶栏与向导提供浅色/深色切换（`html[data-theme]`）；375px 宽度下无页面级横向滚动，宽表格在自身容器内滚动。浏览器用例覆盖 1280px 与 375×812、浅色/深色组合与零页面错误。

## 独立安装与运行（不依赖根目录安装）

需要 Node 24+：

```bash
cd apps/web
npm ci
npm run typecheck
npm run test:unit
npm test            # typecheck + 契约/模拟端点单测
npm run build
npm run test:e2e    # Mock 中枢 + 构建后的 Web + Chromium（无 Docker）
```

`test:e2e` 需要 Chromium：脚本优先使用 `CHROMIUM_PATH`，其次 Playwright 缓存或系统 Chromium；找不到会明确报错。`TONGQI_EVIDENCE_DIR` 指向仓库外目录时可在失败/关键步骤保存合成数据截图。

真实后端（`apps/server` + 一次性 MySQL）的浏览器安装与访问模型验证独立运行（先 `npm --prefix apps/web run build`，且本机有 Docker 与 Chromium）：

```bash
CHROMIUM_PATH="$(command -v chromium || command -v google-chrome)" node apps/web/tests/install.mjs
# 可选：TONGQI_EVIDENCE_DIR=/secure/scratch/screens 保存合成截图；传 Web 镜像摘要时改用镜像启动 Web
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

根目录 [Compose](../../compose.yaml) 已集成本面板、核心和 MySQL。按[启动文档](../../README.md)创建临时项目后执行 `node tests/live.mjs`（真实 Compose 栈上的多成员协作、冲突、断线恢复与登出）。浏览器测试必须传入临时面板的 TONGQI_TEST_ORIGIN，使用本机 IPv4 环回地址。`bash tests/acceptance/compose.sh` 会在干净构建副本中依次运行 `test:live`、带 Web 镜像的 `apps/web/tests/install.mjs` 与 `live.mjs`；`install.mjs` 也可按上文在仓库根目录独立运行（真实 `apps/server` + 一次性 MySQL + 构建后的 Web）。`npm run test:e2e` 仅验证 Mock 契约与 UI 行为，不能代替真实后端验证。访问模式、站点角色、仓库规则与 MCP 撤销语义见 [docs/access-model.md](../../docs/access-model.md)，008 升级/回滚见 [docs/access-model-runbook.md](../../docs/access-model-runbook.md)。

### 同源代理与安全边界

- 浏览器使用同源 `/health`、`/v1/<op>` 与 `/ws`，代理也支持 `/mcp` 及 `/hooks/github/<hookId>`，由 `apps/web/server.mjs` 转发至 `TONGQI_API_ORIGIN`（如部署在 Nginx/Caddy 之后直接由网关分流 `/v1` 与 `/ws` 同样兼容）。
- `/ws` 严格在连接建立后的首帧发送 `{"token":"…","projectId":"…","after":N}`，代理层与客户端均拒绝在 URL 查询参数中携带凭据。
- 用户 Token 与各项目独立面板会话 Token 仅保存在当前标签页 `sessionStorage`，退出或收到 `401`/`4401` 时立即清除；`issue_agent` 返回的 Agent 凭据仅在签发当次展示并提供隐藏清除，不入日志、URL 或错误信息。
- 前端自身存活探针：`GET /api/web-health`（不依赖上游核心即可回报容器存活）；上游核心探针：`GET /health`。
