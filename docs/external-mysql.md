# 外部 MySQL 部署（可选）

同契默认仍使用 [compose.yaml](../compose.yaml) 内置的 MySQL 8.4 容器（数据卷 + Unix socket）。如果部署者已有可达的 MySQL 服务器，可以改用独立的 [compose.external.yaml](../compose.external.yaml)：它只启动 `server` 和 `web` 两个同契容器，不启动同项目的 `db` 容器，也不使用内置 socket、内置数据卷或 MySQL root 密码。

外部 MySQL 模式只通过 TCP 连接，继续使用 `DATABASE_URL` 指向专用数据库；**不要在外部模式设置 `MYSQL_SOCKET`**。已有数据库的数据、备份和升级由数据库管理员负责，同契容器停止或删除不会删除外部数据库。

## 一、准备外部 MySQL

要求 MySQL 8.4，数据库使用 `utf8mb4`，并由独立的应用账号访问。不要使用 `root` 或带全局权限的账号，也不要连接已有业务库：

```sql
CREATE DATABASE tongqi CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'tongqi'@'<允许访问的客户端主机或网段>' IDENTIFIED BY '<长随机口令>';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON `tongqi`.* TO 'tongqi'@'<允许访问的客户端主机或网段>';
```

将 `'tongqi'@'<...>'` 替换为同契 `server` 容器实际出口地址或受控网段更安全；仅在隔离测试网络中使用 `'tongqi'@'%'`。应用启动时会自动执行 `packages/database/migrations` 中的迁移并记录校验和，因此首次需要 `CREATE`、`REFERENCES`（以及迁移实际用到的 DDL）权限；日常读写需要 `SELECT`、`INSERT`、`UPDATE`、`DELETE`。`ALTER`、`INDEX` 留给后续只增不减的迁移使用，不需要 `DROP`、全局权限或 `GRANT OPTION`。只授权 `tongqi.*`，不要授权其他库。

外部 MySQL 必须能从同契 `server` 容器通过 TCP 到达。`DATABASE_URL` 中的主机名应是容器内可解析的地址（不能写容器内的 `localhost` 来指向宿主机，也不是内置的 socket 路径）。`packages/database/migrations` 会从空库初始化表结构和 `migrations` 表；重复启动会校验已执行迁移的校验和，不会重复建表或丢数据。

## 二、安全连接与配置契约

TCP 外部模式必须从以下两种方式中至少配置一种；未配置时服务拒绝启动：

1. **推荐：使用可校验的 TLS（`MYSQL_CA` 或 `MYSQL_CA_FILE`）**
   - 值为 CA 证书 PEM 内容（或容器内可读的 PEM 文件路径）。服务端证书必须匹配 `DATABASE_URL` 里的主机名/IP（DNS SAN 或 IP SAN）；服务使用 `verifyIdentity: true` 校验证书与主机身份，并拒绝未通过校验的证书。
   - 可从 MySQL 管理员处取得 CA 证书（不是私钥）。在 `.env.external` 中可用字面量 `\n` 表示换行，也可以使用多行引用值。
   - 如果 MySQL 账号强制 TLS，请先确认客户端 CA 与主机名校验能通过，例如管理员可另行设置 `ALTER USER ... REQUIRE SSL`（是否使用由数据库管理员按环境决定）。

2. **备用：固定 MySQL RSA 服务器公钥（`MYSQL_SERVER_PUBLIC_KEY` 或 `MYSQL_SERVER_PUBLIC_KEY_FILE`）**
   - 用于未启用 TLS、但只能走可信隔离网络的 `caching_sha2_password` 认证。内容为 MySQL 服务器数据目录中的 `public_key.pem`（公钥，不是私钥）。
   - 固定公钥可阻止连接路径上的公钥替换，服务不会开启不安全的 `allowPublicKeyRetrieval` 自动取公钥；但它**不加密后续查询和数据**。跨不可信网络请优先使用 TLS 方式。

同一份材料只能设置一种来源：同时设置 `MYSQL_CA` 和 `MYSQL_CA_FILE`（或同时设置公钥及其 `_FILE`）会被拒绝；文件不可读或为空也会拒绝。文件变量读取的是**容器内**路径，本地 Compose 需要把证书/公钥只读挂载进 `server` 容器，可用额外的覆盖文件，例如：

```yaml
# compose.external.certs.yaml（示例，按实际文件名挂载）
services:
  server:
    volumes:
      - ./certs/mysql-ca.pem:/run/secrets/mysql-ca.pem:ro
```

并在 `.env.external` 中设置 `MYSQL_CA_FILE=/run/secrets/mysql-ca.pem`，启动时追加 `-f compose.external.certs.yaml`。挂载文件只需容器内 `node` 用户（UID 1000）可读。

### 环境变量契约

| 变量 | 必填 | 说明 |
|---|---|---|
| `DATABASE_URL` | 是 | `mysql://<用户>:<URL 编码后的口令>@<主机>:<端口>/<数据库名>`。外部 TCP 模式不设置 `MYSQL_SOCKET`。URL 中的口令按 URL 规则编码；不要带查询参数或片段（会被拒绝）。 |
| `MYSQL_CA` / `MYSQL_CA_FILE` | 二选一（或与公钥二选一） | 推荐的安全配置：启用并校验 TLS。`MYSQL_CA` 为 PEM 文本，`MYSQL_CA_FILE` 为容器内文件路径。 |
| `MYSQL_SERVER_PUBLIC_KEY` / `MYSQL_SERVER_PUBLIC_KEY_FILE` | 二选一（或与 CA 二选一） | 无可信 TLS 时的认证固定公钥；公钥为 PEM 文本/容器内路径。 |
| `TONGQI_HOOK_KEY` | 建议 | 独立随机的 Webhook 签名主密钥，至少 32 字符，推荐 32 字节随机数的十六进制（`openssl rand -hex 32`）。不配置时禁用 Webhook 签发/投递；保持稳定，轮换会使旧签名失效。 |
| `TONGQI_SETUP_TOKEN` | 向导首次安装 | 验证部署者的随机安装口令。完成绑定后可移除。 |
| `TONGQI_SETUP_KEY` | 向导安装及重启 | 用于保护数据库中 App 凭据的独立密钥，须长期保留并与数据库分开备份。两个安装变量均为独立的 32 字节随机数，各编码为 64 个十六进制字符。 |
| `TONGQI_REGISTRATION` | 否 | 旧版兼容项。任何值都不会启用密码注册，登录仅限 GitHub。 |
| `TONGQI_LOGIN_DAYS` | 否 | 默认 `7`，正整数，登录及派生人类会话的保留天数。 |
| `TONGQI_ACTIVITY_DAYS` | 否 | 默认 `0` 表示保留活动记录；设为正整数会永久清理早于该天数的非消息活动，设置前先备份。 |
| `TONGQI_PORT` / `TONGQI_WEB_PORT` | 否 | 宿主环回端口，默认分别为 `8787` / `3000`。 |
| `TONGQI_GH_CONFIG_FILE` | 否 | 仅在沿用只读 JSON 配置、叠加 `compose.github.yaml` 时使用，见 [GitHub 登录](github-login.md)。 |

外部模式不会使用也不会要求 `TONGQI_DB_PASSWORD`、`TONGQI_ROOT_PASSWORD` 或 `MYSQL_SOCKET`。错误信息只提示变量名和通用原因，不打印 `DATABASE_URL`、口令、CA、公钥或 Hook 密钥；请同样避免把真实凭据写进示例、脚本日志或截图。

## 三、启动、停止与持久化

以下命令适用于源码构建副本。使用版本包时请依照[版本部署指南](release.md)操作。已有外部数据库的实例沿用原来的环境文件路径和项目名。新建外部实例时运行以下命令创建仅本机用户可读的环境文件。脚本保留同名文件原有内容。

```bash
sh deploy/release/init-env.sh external
chmod 600 .env.external
```

用私有编辑器在 `.env.external` 中填写 `DATABASE_URL` 以及 CA 或公钥配置。按上节说明挂载文件时，Compose 命令要带上对应的覆盖文件。新文件已包含三个独立随机值。已有只读 JSON 配置的站点无需向导变量。不要提交该文件，也不要在日志或聊天中粘贴 `docker compose config` 展开后的内容。

启动并等待健康检查：

```bash
docker compose --env-file .env.external -f compose.external.yaml up --build --wait
curl -fsS "http://127.0.0.1:${TONGQI_WEB_PORT:-3000}/health"
```

打开 `http://127.0.0.1:${TONGQI_WEB_PORT:-3000}` 检查安装条件。新站点从 [HTTPS 面板完成首次安装](github-login.md#首次安装)。已有只读 JSON 配置时在同一命令追加 `-f compose.github.yaml` 并设置 `TONGQI_GH_CONFIG_FILE`，无需配置向导变量。Web 容器不接收数据库、安装或 Hook 密钥。

停止并删除同契容器（不删除外部数据库）：

```bash
docker compose --env-file .env.external -f compose.external.yaml down
```

再次执行 `up --build --wait`（或仅重启服务）会再次执行迁移校验并继续使用外部 MySQL 中的项目、用户、任务和消息，证明持久化不依赖 Compose 数据卷。外部数据库自身的备份、恢复、扩容和高可用由部署者负责；升级到含 008 的版本时的预检、备份、对账、cutover 与回滚步骤同样适用于外部 MySQL，见[008 迁移与回滚手册](access-model-runbook.md)（SQL 与备份命令改用 DBA 的 MySQL 客户端/备份流程）。

### 路由与端口契约

外部入口与内置方案保持一致，不改变任何应用路由：

- `server` 容器监听 `8787`（宿主默认只绑定 `127.0.0.1:${TONGQI_PORT:-8787}`）：`GET /health`、`POST /v1/<操作名>`、`POST /v1/setup/<动作>`、`POST /mcp`、`GET /ws`（WebSocket 升级）、`POST /hooks/github/<hookId>`、`POST /hooks/github/app`。
- `web` 容器监听 `3000`（宿主默认只绑定 `127.0.0.1:${TONGQI_WEB_PORT:-3000}`）：Web 页面 `/`、`GET /api/web-health`、App 注册回调 `/github/manifest`、GitHub OAuth 回调页 `/github/callback`；并同源代理 `/health`、`/v1/*`、`/mcp`、`/hooks/github/*` 和 `/ws` 到 `TONGQI_API_ORIGIN=http://server:8787`。
- 默认只监听环回地址。需要局域网或公网访问时，放在 HTTPS 反向代理之后，并确保代理保留 `Host`、`Origin`、`WebSocket Upgrade`、GitHub 签名头和原始请求体；不要直接把数据库端口或核心端口暴露到公网。Webhook 主密钥、GitHub App 私钥和数据库口令不要交给 Web 容器。

## 四、验收脚本

`tests/acceptance/external-mysql.sh` 是自包含的真实 Docker Compose / MySQL 验收脚本，需要本机已安装 Docker、Docker Compose v2、Node 24 和 `openssl`，并已缓存默认镜像 `mysql:8.4.7`（可用 `TONGQI_TEST_MYSQL_IMAGE` 覆盖为已有的固定镜像）。脚本会：

1. 用唯一随机名字创建隔离 Docker 网络和独立 MySQL 8.4 容器，创建空数据库和仅有上述库级权限的 `tongqi` 用户，复制其 `public_key.pem` 并通过只读挂载和 `MYSQL_SERVER_PUBLIC_KEY_FILE` 提供给同契。
2. 用 `compose.external.yaml` 启动外部模式栈，确认 Compose 只有 `server`/`web`、没有 `db`，容器环境没有 `MYSQL_SOCKET`，从空库迁移后经 Web 代理完成安装和站长绑定。只有隔离测试栈挂载模拟 GitHub 的脚本。通过兼容的旧准入接口邀请管理员本人并批准测试仓库（`dual_read` 下的受信管理员审批路径），经 GitHub 模拟登录和目录同步后开会话，写任务、范围和消息并读回。
3. 移除安装口令再重建外部栈（外部 MySQL 保持运行），用同一个 GitHub 账号重新登录并核对站长身份，读回数据、再次写入，检查迁移数量不重复及应用日志未泄漏生成的口令或密钥。
4. 再用 `compose.yaml` 启动内置 MySQL/socket 栈，写入后停止并重启整个内置栈，验证默认路径迁移、socket 连接和数据卷持久化未退化。

脚本只清理自己创建的随机网络、MySQL 容器、Compose 项目、测试镜像和卷；失败时也只按本次记录的随机名称清理，不触碰其他容器、卷或仓库 `.env`。
