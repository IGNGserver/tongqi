# 同契 · Tongqi

面向开发者与 AI 编程助手的自托管协作中枢，让改动范围在冲突发生前就可见。

开发者继续使用自己的 Codex、DSH、OpenCode 等工具。同契让参与同一项目的人和 AI 报备计划触碰的分支、文件或共享接口，看见彼此的进度，在撞车前决定哪些工作可并行，哪些要按顺序整合。

**当前状态** Web、核心、MySQL、CLI、Git 钩子和 MCP 桥已在隔离环境联调。已在两台开发机验证同一中枢的 Codex、DSH、OpenCode 本机接入，以及两个成员通过 MCP 争抢并交接同一条任务。测试未调用真实模型。人类仅用 GitHub 登录；站点提供 `public` 公开模式 / `approval` 审批模式 / `private` 纯私有三种访问模式与 `guest` 访客 / `user` 普通用户 / `hub_admin` 中枢管理员 / `owner` 站长四种角色，按仓库黑名单、白名单和 `min_role` 逐仓判定，并与 GitHub 实际协作权限对账；面板分为首页、使用设置、我的仓库、站点管理四区，MCP 令牌每次请求实时鉴权、无正缓存。原有 harness 的设备和会话认证保留。使用模拟 GitHub 验了登录、目录和撤权，真实托管端安装和投递尚待隔离验收。详见[项目范围](docs/project-scope.md)、[访问模式与仓库规则](docs/access-model.md)、[008 迁移与回滚手册](docs/access-model-runbook.md)、[客户端契约与样例](docs/v1.md)和[开发规范](AGENTS.md)。

## 轻量纯插件版（无需部署）

如果只需要同机多个 AI 助手共享改动范围，不需要 Web、数据库或 GitHub 登录，可以使用独立目录 [tongqi-lite](tongqi-lite/README.md)：零运行时依赖的 MCP stdio 插件，支持 Claude Code、Codex 和 DeepSeek Harness，协作状态写入当前项目的单个 JSON 文件。见其[安装与工具说明](tongqi-lite/README.md)。

## 按版本部署

普通部署使用 GitHub Release 的同版本 Compose 包，直接拉取预构建且固定摘要的 Web/中枢镜像，无需 Git 或从 main 构建。按[版本部署及回滚](docs/release.md)创建私有环境文件并启动，再从 HTTPS 面板完成[首次安装](docs/github-login.md#首次安装)。向导验证部署者，在 GitHub 个人账号下注册本站 App，再通过 GitHub 登录核对注册人并绑定唯一站长，在向导第 4 步选择初始访问模式（公开/审批/纯私有）。组织仓库仍可安装此 App。已配置的实例继续使用原有 GitHub 登录。从 006/007 等更早版本升级到 008 时，请按[008 迁移与回滚手册](docs/access-model-runbook.md)完成预检、备份、对账、cutover 与回滚预案。

## 本机开发：构建面板和核心服务

在独立构建副本中使用 Docker Compose。初始化脚本生成私有 `.env`，不覆盖已有文件。同一数据卷重启和升级时保留该文件。

```bash
sh deploy/release/init-env.sh
docker compose up --build --wait
curl -fsS http://127.0.0.1:3000/health
```

打开 [Web 面板](http://127.0.0.1:3000)检查服务和安装条件。本地 HTTP 只能查看向导。要注册 App，请先配置可信 HTTPS 入口，再按[GitHub 登录与迁移指南](docs/github-login.md)操作。只向本站向导输入 `TONGQI_SETUP_TOKEN`，`TONGQI_SETUP_KEY` 必须留在服务端并单独备份。从 006/007 升级到 008 保留现有登录与准入清单：旧库默认 `approval` 模式且视为已完成引导，未过期且归属/安装/账号/旧邀请一致的旧证明回填为白名单，旧 `hub_users` 成为隐式 `user`，其余已知用户为 `guest`；全新库初始 `approval` 但引导未完成，由站长在向导第 4 步选择模式。早于 006 的实例请先备份，迁移 006 会停用旧凭据并暂停项目。管理员可在「站点管理」调整访问模式、角色与迁移，在「我的仓库」绑定仓库并管理策略与黑白名单（绑定须通过 GitHub 所有者/管理员校验）；旧版“管理本站准入”仍可按数字 ID 邀请成员并批准仓库（受信管理员兼容路径）。成员登录后按仓库规则进入项目，之后可在项目「在线设备」开启可供 harness 使用的会话。升级、对账、cutover 与回滚的完整步骤见[008 迁移与回滚手册](docs/access-model-runbook.md)。

可在 .env 设置 TONGQI_WEB_PORT 和 TONGQI_PORT 调整面板和核心的本机端口。仅运行核心可使用 `docker compose -f compose.core.yaml up --build --wait`。MySQL 8.4 使用独立卷，服务经 Unix socket 连接。停止用 `docker compose down`，保留数据。服务不预置账号或项目；本地离线验收由脚本创建合成 GitHub 身份，不需要授权真实仓库。

如果已有可达的外部 MySQL，不需要启动内置数据库：运行 `sh deploy/release/init-env.sh external`，使用独立入口 `docker compose --env-file .env.external -f compose.external.yaml up --build --wait`，在 `.env.external` 中配置 `DATABASE_URL`（TCP 外部模式不设 `MYSQL_SOCKET`，无需 `TONGQI_DB_PASSWORD` 或 `TONGQI_ROOT_PASSWORD`），并按[外部 MySQL 部署](docs/external-mysql.md)配置 `MYSQL_CA`/`MYSQL_SERVER_PUBLIC_KEY`（或其 `_FILE` 变体）。默认内置 MySQL 方案保持不变。

## 从自己的 Git 工作区接入

在同契源码根目录用 Node 24 运行 `node apps/cli/bin/tongqi.mjs --help`。CLI 不依赖 npm 运行时包，保留完整源码树以便加载适配器。进入要协作的工作区后，使用入口的绝对路径。见[双成员接入、会话与断线恢复](docs/clients.md)和[各 Harness 配置](integrations/README.md)。

## 开发与验证

在本机构建区的源码快照使用 Node 24 和 npm。以下示例从已提交的版本创建新副本。若要验证尚未提交的工作区，先用 `git status --short` 核对新增文件，再将示例中的 `git archive` 那一行换成 `git ls-files --cached --others --exclude-standard -z | tar --null -T - -cf - | tar -x -C "$copy"`。请确认副本不含私有配置或凭据。

```bash
root="${BUILD_SCRATCH_ROOT:-$HOME/.build}/tongqi"
mkdir -p "$root"
copy=$(mktemp -d "$root/core.XXXXXXXX")
git archive HEAD | tar -x -C "$copy"
cd "$copy"
npm ci
npm run contract
npm run typecheck
npm test
# 单独运行访问模型用例（需 Docker + MySQL 8.4；access-mcp 用内存适配器无需 Docker）
node --test tests/access-migration.test.ts tests/access-model.test.ts tests/access-legacy.test.ts tests/access-lifecycle.test.ts tests/access-security.test.ts
node --test tests/access-mcp.test.ts
# 前端类型检查 + 契约单测、生产构建、Mock 浏览器 E2E
npm --prefix apps/web ci
npm --prefix apps/web test
npm --prefix apps/web run build
export CHROMIUM_PATH="$(command -v chromium || command -v google-chrome)"
test -x "$CHROMIUM_PATH" && npm --prefix apps/web run test:e2e
# 真实后端 + 构建后 Web 的独立浏览器验证（自动起一次性 MySQL；也可传 Web 镜像摘要用镜像启动 Web）
node apps/web/tests/install.mjs
```

`npm run typecheck` 覆盖核心、CLI、适配器测试；`npm run contract` 只跑协议样例，无需数据库。`npm test` 自动创建一次性 MySQL 容器，走真实 HTTP、WebSocket 和 MCP 入口，结束后关闭容器，随后运行适配器 Mock 回归；`tests/access-migration.test.ts`、`tests/access-model.test.ts`、`tests/access-legacy.test.ts`、`tests/access-lifecycle.test.ts`、`tests/access-security.test.ts` 覆盖 008 回填/对账/cutover/回滚、仓库规则与退役墓碑、令牌吊销审计、MCP 令牌摘要与实时撤销、并发撤销及安全边界（`access-security` 含一个需 Docker 的 MySQL 并发用例），`tests/access-mcp.test.ts` 覆盖 MCP 令牌与实时撤销（内存适配器，无需 Docker）。前端 `npm --prefix apps/web test` 为类型检查加契约单测；`npm --prefix apps/web run build` 生成生产构建，`npm --prefix apps/web run test:e2e` 使用 Mock 中枢与构建后的 Web 在浏览器中覆盖四区面板、三种模式、四种角色、仓库判定优先级、零仓库空状态、`← 上一步`、浅色/深色与 375px 移动端。`node apps/web/tests/install.mjs` 不需要 Compose：它另起一次性 MySQL、真实 `apps/server` 与构建后的 Web，经本地 HTTPS 入口验证首次安装、上一步、模式选择、账号不符拒绝、重启恢复，以及审批/公开/私有模式、四种角色、黑白名单优先、站长唯一与转让、零仓库不跳登录和令牌不泄漏；设置 `TONGQI_EVIDENCE_DIR` 可保存合成截图。独立运行 `npm start` 需设置 DATABASE_URL 指向专用 MySQL 库，连接可通过 MYSQL_SOCKET、MYSQL_CA 或固定的 MYSQL_SERVER_PUBLIC_KEY 配置（也支持 `MYSQL_CA_FILE`、`MYSQL_SERVER_PUBLIC_KEY_FILE`）；TCP 外部连接必须配置校验 TLS 的 CA 或固定的服务器公钥。服务启动时执行迁移，默认监听 127.0.0.1 的 8787 端口。外部 MySQL 的完整配置和隔离验收脚本见[外部 MySQL 部署](docs/external-mysql.md)；008 升级、对账与回滚见[迁移与回滚手册](docs/access-model-runbook.md)。

轻量纯插件版独立于主服务、MySQL 和 Docker，在 `tongqi-lite` 目录用 Node 24 运行 `npm run build && npm test && npm run test:dist` 即可验证三个宿主的构建产物；无需 `npm install`。

### 一次性全栈验收

从上述副本根目录运行。需要 Docker Compose 和本地 Chromium。脚本新建随机项目，在环回地址分配端口，执行真实 CLI、stdio MCP、Git、断线续读、租约超时及浏览器验收，退出时只回收该项目的容器、卷和本地构建镜像。其中 `apps/web/tests/install.mjs` 复用 Web 镜像，另起空白 MySQL 和模拟 GitHub 的中枢，经本地 HTTPS 入口检查首次安装、账号不符拒绝、站长绑定、模式选择与访问模型浏览器流程；`apps/web/tests/live.mjs` 在真实 Compose 栈上验证多成员协作与断线恢复。省略 CHROMIUM_PATH 会跳过浏览器步骤。可选的本机 Harness 探测与跨机验收要求见[客户端指南](docs/clients.md#验收范围)；外部 MySQL 与内置 MySQL 两种部署的验收脚本为 `bash tests/acceptance/external-mysql.sh`。

```bash
(cd apps/web && npm ci && npm test)
export CHROMIUM_PATH="$(command -v chromium || command -v google-chrome)"
test -x "$CHROMIUM_PATH" && TONGQI_TEST_LEASE=1 bash tests/acceptance/compose.sh
```

### 真实浏览器联调

在上面的临时副本内，创建专用 Compose 项目。以下命令使用本机随机端口，使用临时随机凭据，忽略部署环境文件。不要指向已有数据的服务。

```bash
export COMPOSE_PROJECT_NAME="tqci$(openssl rand -hex 8)"
export TONGQI_DB_PASSWORD="$(openssl rand -hex 24)"
export TONGQI_ROOT_PASSWORD="$(openssl rand -hex 24)"
export TONGQI_HOOK_KEY="$(openssl rand -hex 32)"
unset TONGQI_SETUP_TOKEN TONGQI_SETUP_KEY TONGQI_GH_CONFIG TONGQI_GH_CONFIG_FILE
export TONGQI_WEB_PORT=0 TONGQI_PORT=0
docker compose --env-file /dev/null -f compose.yaml up --build --wait
export TONGQI_TEST_ORIGIN="http://$(docker compose --env-file /dev/null -f compose.yaml port web 3000)"
(cd apps/web && npm ci && npm test)
# 若 Playwright 缓存里没有匹配版本，设置 CHROMIUM_PATH 指向本机 Chromium 可执行文件
node apps/web/tests/live.mjs
docker compose --env-file /dev/null -f compose.yaml down
```

`tests/live.mjs` 使用随机账号和真实数据库，校验未配置实例的向导锁定、签发凭据、两人协作、冲突、签名事件、重连、项目切换和服务端登出。可选 TONGQI_EVIDENCE 指向构建区内的 PNG 路径保存合成数据面板截图。测试会创建持久数据，空白测试卷不用后可在确认专用项目名后清理。原有 test:e2e 使用 Mock，不能代替上述流程。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。
