# 同契 · Tongqi

面向开发者与 AI 编程助手的自托管协作中枢，让改动范围在冲突发生前就可见。

开发者继续使用自己的 Codex、DSH、OpenCode 等工具。同契让参与同一项目的人和 AI 报备计划触碰的分支、文件或共享接口，看见彼此的进度，在撞车前决定哪些工作可并行，哪些要按顺序整合。

**当前状态** Web、核心、MySQL、CLI、Git 钩子和 MCP 桥已在隔离环境联调。已在两台开发机验证同一中枢的 Codex、DSH、OpenCode 本机接入，以及两个成员通过 MCP 争抢并交接同一条任务。测试未调用真实模型。人类仅用 GitHub 登录；站点按归属邀请成员，逐项批准 App 安装与仓库，再按 GitHub 同步协作权限，原有 harness 的设备和会话认证保留。使用模拟 GitHub 验了登录、目录和撤权，真实托管端安装和投递尚待隔离验收。详见[项目范围](docs/project-scope.md)、[客户端契约与样例](docs/v1.md)和[开发规范](AGENTS.md)。

## 按版本部署

普通部署使用 GitHub Release 的同版本 Compose 包，直接拉取预构建且固定摘要的 Web/中枢镜像，无需 Git 或从 main 构建。详见[版本部署及回滚](docs/release.md)。

## 本机开发：构建面板和核心服务

在独立构建副本中使用 Docker Compose。首次启动前生成两份不同的随机口令和 Webhook 主密钥，保留该副本的 .env 供同一数据卷重启使用。当前只用于本机联调，请勿对公网开放。

```bash
if [ ! -e .env ]; then
  (umask 077
   printf 'TONGQI_DB_PASSWORD=%s\nTONGQI_ROOT_PASSWORD=%s\nTONGQI_HOOK_KEY=%s\n' "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" "$(openssl rand -hex 32)" > .env)
fi
docker compose up --build --wait
curl -fsS http://127.0.0.1:3000/health
```

打开 [Web 面板](http://127.0.0.1:3000)确认基本健康。启用人类登录需按 [GitHub 登录与迁移指南](docs/github-login.md)配置 GitHub App 和凭据，仅授权需要同步的仓库。升级到迁移 006 会停用旧凭据并暂停项目，请先备份。管理员在“管理本站准入”按数字 ID 邀请成员并批准仓库，成员重新登录后按 GitHub 实际权限进入项目，之后可在“设备与会话”开启可供 harness 使用的会话。

可在 .env 设置 TONGQI_WEB_PORT 和 TONGQI_PORT 调整面板和核心的本机端口。仅运行核心可使用 `docker compose -f compose.core.yaml up --build --wait`。MySQL 8.4 使用独立卷，服务经 Unix socket 连接。停止用 `docker compose down`，保留数据。服务不预置账号或项目；本地离线验收由脚本创建合成 GitHub 身份，不需要授权真实仓库。

如果已有可达的外部 MySQL，不需要启动内置数据库：使用独立入口 `docker compose -f compose.external.yaml up --build --wait`，在 `.env` 中配置 `DATABASE_URL`（TCP 外部模式不设 `MYSQL_SOCKET`，无需 `TONGQI_DB_PASSWORD` 或 `TONGQI_ROOT_PASSWORD`），并按[外部 MySQL 部署](docs/external-mysql.md)配置 `MYSQL_CA`/`MYSQL_SERVER_PUBLIC_KEY`（或其 `_FILE` 变体）。默认内置 MySQL 方案保持不变。

## 从自己的 Git 工作区接入

在同契源码根目录用 Node 24 运行 `node apps/cli/bin/tongqi.mjs --help`。CLI 不依赖 npm 运行时包，保留完整源码树以便加载适配器。进入要协作的工作区后，使用入口的绝对路径。见[双成员接入、会话与断线恢复](docs/clients.md)和[各 Harness 配置](integrations/README.md)。

## 开发与验证

在本机构建区的源码快照使用 Node 24 和 npm。以下示例从已提交的版本创建新副本。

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
```

npm run typecheck 覆盖核心、CLI、适配器测试。npm test 自动创建一次性 MySQL 容器，走真实 HTTP、WebSocket 和 MCP 入口，结束后关闭容器，随后运行适配器 Mock 回归。只跑协议样例用 npm run contract，无需数据库。独立运行 npm start 需设置 DATABASE_URL 指向专用 MySQL 库，连接可通过 MYSQL_SOCKET、MYSQL_CA 或固定的 MYSQL_SERVER_PUBLIC_KEY 配置（也支持 `MYSQL_CA_FILE`、`MYSQL_SERVER_PUBLIC_KEY_FILE`）；TCP 外部连接必须配置校验 TLS 的 CA 或固定的服务器公钥。服务启动时执行迁移，默认监听 127.0.0.1 的 8787 端口。外部 MySQL 的完整配置和隔离验收脚本见[外部 MySQL 部署](docs/external-mysql.md)。

### 一次性全栈验收

从上述副本根目录运行。需要 Docker Compose 和本地 Chromium。脚本新建随机项目，在环回地址分配端口，执行真实 CLI、stdio MCP、Git、断线续读、租约超时及浏览器验收，退出时只回收该项目的容器、卷和本地构建镜像。省略 CHROMIUM_PATH 会跳过浏览器步骤。可选的本机 Harness 探测与跨机验收要求见[客户端指南](docs/clients.md#验收范围)。

```bash
(cd apps/web && npm ci && npm test)
export CHROMIUM_PATH="$(command -v chromium || command -v google-chrome)"
test -x "$CHROMIUM_PATH" && TONGQI_TEST_LEASE=1 bash tests/acceptance/compose.sh
```

### 真实浏览器联调

在上面的临时副本内，创建专用 Compose 项目。以下命令使用本机随机端口，适用于已生成上述 .env 的空白测试副本。不要指向已有数据的服务。

```bash
export COMPOSE_PROJECT_NAME="tqtest$(openssl rand -hex 6)"
export TONGQI_WEB_PORT=0 TONGQI_PORT=0
docker compose up --build --wait
export TONGQI_TEST_ORIGIN="http://$(docker compose port web 3000)"
cd apps/web
npm ci
npm test
# 若 Playwright 缓存里没有匹配版本，设置 CHROMIUM_PATH 指向本机 Chromium 可执行文件
node tests/live.mjs
cd ../..
docker compose down
```

`tests/live.mjs` 使用随机账号和真实数据库，校验 GitHub 登录界面、签发凭据、两人协作、冲突、签名事件、重连、项目切换和服务端登出。可选 TONGQI_EVIDENCE 指向构建区内的 PNG 路径保存合成数据面板截图。测试会创建持久数据，空白测试卷不用后可在确认专用项目名后清理。原有 test:e2e 使用 Mock，不能代替上述流程。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。
