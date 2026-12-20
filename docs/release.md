# 同契版本部署与发布

## 按版本部署，不需要 Git 或源码

在 [GitHub Releases](https://github.com/IGNGserver/tongqi/releases) 选择具体的版本（例如 `v1.0.0-rc.1` 是版本格式示例，不表示已经发布）。正式版标签没有后缀；`-alpha.N`、`-beta.N`、`-rc.N` 是预览，不替换正式版入口。下载该版本的 **tongqi-compose-版本.zip** 和 **SHA256SUMS.txt**，不要选 GitHub 自动生成的 Source code ZIP。

要求：有可访问 Docker Hub 和 GHCR 的 Docker 主机、Compose v2（支持 `up --wait`）、OpenSSL、unzip 和 curl。镜像目标为 Linux AMD64 与 ARM64，需相应的 Docker Engine 或 Linux 容器模式。

在下载目录核对文件，下面的版本号请换成实际选中的标签。

```bash
version=v1.0.0-rc.1
sha256sum -c SHA256SUMS.txt   # macOS 可用：shasum -a 256 -c SHA256SUMS.txt
unzip "tongqi-compose-$version.zip"
cd "tongqi-compose-$version"
sh ./init-env.sh
docker compose pull
docker compose up --no-build --wait --wait-timeout 420
curl -fsS http://127.0.0.1:3000/health
```

这会运行 Web、应用中枢和自带的 MySQL。所有镜像已构建，Compose 文件同时记录版本标签和不可变摘要；镜像不会随 `main` 或 `latest` 漂移。`release.json` 记录同版的源提交与镜像摘要。默认端口只绑定到部署主机的环回地址，面板是 `http://127.0.0.1:3000`。本地 HTTP 可以检查服务和查看安装条件。不要直接暴露给公网。

`init-env.sh` 创建仅当前用户可读的 `.env`，不会覆盖已有内容。不要把它提交到 Git 或分享。`TONGQI_PORT` 和 `TONGQI_WEB_PORT` 可修改本机端口。用 `docker compose down` 停止但保留卷；**不要在真实实例上使用 `down -v`**。同一台主机若要并存多实例，请使用不同的 `docker compose -p 项目名`、端口和 `.env`，且之后保持各自的项目名不变。

## 首次打开面板

1. 用受信任的 HTTPS 域名将站点根路径代理到 Web，保留 `Host`、`Origin`、WebSocket 升级头、GitHub 签名头和原始正文。限制面板和回调访问，让 GitHub 能访问 `/hooks/github/app`。关闭代理的回调查询串、请求头、请求体及响应体日志。
2. 在浏览器打开这个 HTTPS 站点。通过私有编辑器查看 `.env`（外部 MySQL 用 `.env.external`），只把 `TONGQI_SETUP_TOKEN` 的值输入本站向导。用将担任站长的 GitHub 个人账号注册 App，再用同一账号登录；全新库在向导第 4 步选择初始访问模式（公开/审批/纯私有）。详见[同包首次安装与故障处理](github-login.md#首次安装)。
3. 确认进入中枢，首页身份条显示“站长”与所选访问模式。此时可从环境文件移除 `TONGQI_SETUP_TOKEN`，用原参数重新执行 Compose 的 `up --no-build --wait`。**保留 `TONGQI_SETUP_KEY` 并与数据库分开备份**，否则重启后无法解密 App 凭据。仓库由 GitHub 所有者/管理员在「我的仓库」绑定（须通过 GitHub 校验），或沿用旧版逐仓批准；站点角色、策略与黑白名单在「站点管理」「我的仓库」维护。

GitHub 是唯一的人类登录方式。向导无需 `compose.github.yaml`。已使用只读 JSON 配置的实例继续保留原 `TONGQI_GH_CONFIG_FILE` 和覆盖文件，无需安装密钥。内置数据库使用 `docker compose -f compose.yaml -f compose.github.yaml up --no-build --wait`。同一站点不要混用两种配置。健康检查通过只证明服务可达，仍需单独核验登录和投递。

## 可选：使用现成 MySQL

同一个版本包也能只启动 Web 和同契中枢，不会启动数据库容器，也不会挂载本地 MySQL 数据卷。外部服务器使用专用的库和应用账号，由数据库管理员预先创建和备份。应用账号不使用 root，仅授予该库中运行数据迁移和日常读写所需的权限。中枢启动时在此库执行迁移，数据库网络应仅允许部署环境访问。

在同一个解压目录执行：

```bash
sh ./init-env.sh external
# 编辑私有 .env.external，取消注释并填写 DATABASE_URL 和 MYSQL_CA_FILE。
docker compose --env-file .env.external -f compose.external.yaml pull
docker compose --env-file .env.external -f compose.external.yaml up --no-build --wait --wait-timeout 420
curl -fsS http://127.0.0.1:3000/health
```

`DATABASE_URL` 指向容器可达的 MySQL DNS 名称与库名，例如 `mysql://tongqi:URL_ENCODED_PASSWORD@mysql.example.net:3306/tongqi`。用户名、密码中的 URL 保留字符需百分号编码。不要附加查询参数或片段；外部 MySQL 不使用 Unix socket。`MYSQL_CA_FILE` 是部署主机上受信任的数据库 CA PEM 文件的绝对路径；它以只读文件供中枢使用，须可供容器读取，**不是 CA 私钥**。默认验证 TLS 证书和数据库主机名，不必、也不应把数据库开到公网。

操作、升级、停止时使用同一个 `--env-file .env.external -f compose.external.yaml` 及原项目名。如果沿用原有 JSON 配置，再将 `-f compose.github.yaml` 加在外部 Compose 参数之后。外部库的备份和恢复由数据库管理员处理。**不要把改 Compose 文件当成迁移数据**，从内置模式换到外置模式需要先备份、恢复并验证，再停旧实例并切换。

## 升级与回滚

1. 保留当前版本目录与 `.env`，阅读下一版说明。维护窗口内备份 MySQL（并在隔离实例验证备份可恢复），同时保留凭据和两个版本的部署包。
2. 下载并校验目标版本，解压到新目录。使用原项目名和同一份私有 `.env`，不要重新生成数据库口令，不要新建一套数据卷。包内默认项目名始终是 `tongqi`；之前显式使用 `-p` 的，也要传原值。
3. 在新目录运行 `docker compose --env-file /绝对路径/.env pull`，再以同一个 `--env-file` 运行 `up --no-build --wait --wait-timeout 420`。核对 Web `/health` 和日志。若启用了 JSON 配置或其他自定义覆盖，在 pull 和 up 都保留旧的参数。向导配置的实例必须使用与数据库匹配的原始 `TONGQI_SETUP_KEY`。
4. 单纯换回应用镜像不能撤销数据库迁移。只有版本说明明确允许旧应用使用新库时，才可保留数据并用旧版 Compose 回退。如果不兼容，停应用、保存当前数据以便排查，先把升级前备份恢复到一个隔离数据库并核验，再切回旧版。不要盲目降级 MySQL 或覆盖正在运行的库。
5. 升级到包含 `008_access_model.sql` 的版本（006/007 → 008）时，除本节通用备份与升级步骤外，升级前预检、启动迁移行为、SQL 校验、对账、`cutover`、回滚到 `dual_read` 与旧版程序回退按[008 迁移与回滚手册](access-model-runbook.md)执行。008 只新增表、不修改或删除旧表与兼容表；回滚窗口内不要删除 `hub_users`、`hub_repositories`、`hub_proofs`、`hub_policy` 或 008 新表，回滚到旧版程序前需先停写、导出并对齐 cutover 后的用户与 ACL 变更并吊销 MCP 令牌。

自带数据库的备份示例（从实际部署目录运行，按实际参数补上 `--env-file`／`-p`；不要让空文件冒充成功的备份）：

```bash
umask 077
backup=$(mktemp ./tongqi-before-upgrade.XXXXXX)
if docker compose exec -T db sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysqldump --single-transaction --no-tablespaces -u "$MYSQL_USER" "$MYSQL_DATABASE"' > "$backup" && test -s "$backup"; then
  printf 'Backup: %s\n' "$backup"
else
  rm -f "$backup"
  echo '数据库备份失败，停止升级。' >&2
fi
```

## 维护者：创建版本

1. 先合并并核对源码。版本标签必须指向默认分支上的提交。分别使用 `vX.Y.Z` 发布正式版、`vX.Y.Z-rc.N` 等发布预览；已公开的版本不重打标签、不覆盖。如果预览和正式指向同一源码，仍用各自独立的版本标签。
2. 从所选准确提交创建并推送注解标签，例如 `git tag -a v1.0.0-rc.1 -m 'Tongqi v1.0.0-rc.1'`，然后 `git push origin refs/tags/v1.0.0-rc.1`。推送是发版触发，不部署任何生产实例。建议在 GitHub 给版本标签启用禁止更新和删除的保护规则，限制谁可创建。
3. Release workflow 验证同一提交，构建两种架构的 Server/Web 两个候选镜像，将它们与版本化 Compose 包绑定；两个架构都用无私有凭据的 Runner 从包拉取，分别启动自带 MySQL 和证书校验的外部 MySQL 模式，通过 Web 入口验证首次安装状态和部署口令，并检查服务日志有无泄漏凭据。这项冒烟测试不会在 GitHub 注册应用。都通过后，才把指定摘要赋予 GHCR 版本标签并公开 GitHub Release。两个镜像需要配套使用，所以不分开公开下载包。
4. 首次推送到 GHCR 的包可能默认私有。如果匿名拉取门禁报 401/403，组织维护者需把 `tongqi-server` 和 `tongqi-web` 的 GHCR 可见性设为 Public，并确认本仓库具有 Actions 包权限，再重跑 workflow；不要把 PAT 放进用户安装资料。工作流不会私下降低门禁。候选标签由 CI 使用，不是发布通道，清理候选时不得删除已发版标签对应的摘要。
5. GitHub Release 提供 Compose ZIP 和 SHA256SUMS，`release.json` 可用来确认同一源提交、应用镜像及数据库的确切摘要。已发布的版本用新补丁标签修复，不修改历史资产。推荐开启 GitHub Release 不可变功能作为额外保护。
