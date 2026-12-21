# 008 访问模型迁移与回滚手册

本手册用于把已有站点升级到包含 `008_access_model.sql` 的版本、完成双读校验与 `new_only` cutover，以及在需要时回滚。模型语义见[访问模式、站点角色与仓库规则](access-model.md)，REST 契约见 [v1.md](v1.md#访问模式与-rest008)。

**适用前提与边界**

- 目标数据库是 MySQL 8.4；服务镜像/源码包含 `008_access_model.sql` 与双读代码。升级前先确认版本说明允许旧程序回退（见[版本部署与发布](release.md)）。
- 本文按**维护窗口**（先停止旧服务写入，再备份、迁移、验证）描述，这是已验证的路径。不要在仍有旧实例写入时执行 cutover。
- 示例中的 ID、令牌、站点地址均为合成值；不要把真实令牌、口令、私钥、OAuth 码或用户数据写进命令历史、日志、工单或仓库。所有 SQL 在隔离副本演练通过后再用于生产。
- 008 只做**加法**：新增表，不修改旧表结构与旧数据；`migrations` 表新增一行，旧表在迁移事务中不被改写。升级后启动目录对账与用户登录仍会按既有规则更新 `github_projects.checked_at`、`members`、`hub_proofs` 等旧表，这属于正常运行，不是迁移改写。

## 0. 命令约定

下面命令假设在内置 MySQL 的部署目录执行默认 `compose.yaml`；版本包、外部 MySQL 或自定义 `-p`/`--env-file`/`-f` 时，按实际参数替换 `docker compose` 命令（外部 MySQL 用 DBA 的 `mysql` 客户端执行同样的 SQL，备份由 DBA 完成）。

```sh
# 站点根地址：本机默认 http://127.0.0.1:3000；生产换成受信任的 HTTPS 站点根
BASE="${TONGQI_URL:-http://127.0.0.1:3000}"

# SQL 助手：从标准输入读取 SQL。外部 MySQL 改用 mysql -h <host> -u <user> -p -t <db>
sql() {
  docker compose exec -T db sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -t -u "$MYSQL_USER" "$MYSQL_DATABASE"'
}

# 站长登录令牌：优先用「使用设置」的一次性 CLI 登录码执行 tongqi login --code-stdin，
# 令牌保存在 CLI 私有状态目录的 user.json（权限 600）。不要把令牌回显到终端或写入脚本。
STATE_DIR="${TONGQI_STATE_DIR:?先指定 CLI 私有状态目录}"
TONGQI_TOKEN="$(node -e 'const fs=require("fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).token)' "$STATE_DIR/user.json")"
export TONGQI_TOKEN

# 带状态码的 REST 助手（输出响应头与 JSON 正文）
api() { curl -sS -i -H "Authorization: Bearer $TONGQI_TOKEN" -H "Content-Type: application/json" "$@"; }
rid() { node -e 'console.log(crypto.randomUUID())'; }
```

也可以从自己已登录站长的浏览器标签页 `sessionStorage` 的 `tongqi.web.userAuth.v1` 中只复制 `token` 字段到 `TONGQI_TOKEN`；同样不要回显或记录。普通 `hub_admin` 令牌可用于对账与查看，但 cutover、rollback、站长设置与转让必须由当前 `owner` 调用。`GET /v1/site/migration`、`POST /v1/site/migration/reconcile` 也接受 `hub_admin`。

## 1. 预检与备份

### 1.1 确认部署前提

1. 记录当前版本、计划升级版本与回滚版本；确认回滚版本为 008 之前的程序（其 `packages/database/migrations` 不含 `008_access_model.sql`）。升级前不要修改任何已应用的 `001`–`007` SQL 文件，否则新程序启动会因校验和不匹配拒绝启动。
2. 确认 `.env`/`.env.external`、`TONGQI_SETUP_KEY`、`TONGQI_HOOK_KEY` 与当前数据库备份分开保存；`TONGQI_SETUP_KEY` 丢失后数据库里的 GitHub App 密文无法解密。不要把密钥内容写进日志或聊天。
3. 在隔离环境验证 008 的升级与回滚流程（可运行 `node --test tests/access-migration.test.ts tests/access-model.test.ts`，需 Docker 与 MySQL 8.4；详见[验证](#10-验收与演练)）。

### 1.2 记录迁移前基线

在旧服务运行时执行（只读，不改数据）：

```sh
sql <<'SQL'
SELECT VERSION() AS mysql_version, @@character_set_database AS db_charset;
SELECT name, checksum FROM migrations ORDER BY name;
SELECT 'users' AS tbl, COUNT(*) AS rows_now FROM users
UNION ALL SELECT 'projects', COUNT(*) FROM projects
UNION ALL SELECT 'members', COUNT(*) FROM members
UNION ALL SELECT 'repos', COUNT(*) FROM repos
UNION ALL SELECT 'tasks', COUNT(*) FROM tasks
UNION ALL SELECT 'events', COUNT(*) FROM events
UNION ALL SELECT 'github_users', COUNT(*) FROM github_users
UNION ALL SELECT 'github_hub_admin', COUNT(*) FROM github_hub_admin
UNION ALL SELECT 'github_projects', COUNT(*) FROM github_projects
UNION ALL SELECT 'github_app_links', COUNT(*) FROM github_app_links
UNION ALL SELECT 'hub_users', COUNT(*) FROM hub_users
UNION ALL SELECT 'hub_repositories', COUNT(*) FROM hub_repositories
UNION ALL SELECT 'hub_proofs', COUNT(*) FROM hub_proofs
UNION ALL SELECT 'hub_policy', COUNT(*) FROM hub_policy
ORDER BY tbl;
SELECT * FROM hub_policy;
SELECT stage FROM hub_setup WHERE singleton=1;
SELECT a.github_id, u.login FROM github_hub_admin a LEFT JOIN github_users u ON u.github_id=a.github_id;
SELECT status, COUNT(*) AS n FROM github_projects GROUP BY status;
SELECT active, COUNT(*) AS n FROM github_users GROUP BY active;
SELECT COUNT(DISTINCT hu.github_id) AS hub_users_total,
       COUNT(DISTINCT CASE WHEN gu.github_id IS NULL THEN hu.github_id END) AS hub_users_unmapped
FROM hub_users hu LEFT JOIN github_users gu ON gu.github_id=hu.github_id;
SELECT COUNT(*) AS active_proofs FROM hub_proofs WHERE expires > UNIX_TIMESTAMP()*1000;
SELECT COUNT(*) AS expired_proofs FROM hub_proofs WHERE expires <= UNIX_TIMESTAMP()*1000;
SQL
```

预期：`migrations` 表只有 `001`–`007`，**没有** `008_access_model.sql`；`hub_policy` 一行（`singleton=1`，记录当前 `epoch`）；`hub_setup.stage` 为 `installed` 或 `external`。记下各表行数、`epoch`、有效/过期证明数。

再计算 008 回填的**期望行数**（在停写窗口执行，紧接迁移前；用于和迁移后 `created_at` 等于迁移时间戳的行核对）：

```sh
sql <<'SQL'
SELECT COUNT(*) AS expected_policies
FROM github_projects gp
JOIN hub_repositories hr ON hr.app_id=gp.app_id AND hr.repo_id=gp.repo_id
  AND hr.account_id=gp.account_id AND hr.installation_id=gp.installation_id;

SELECT COUNT(*) AS expected_whitelist
FROM github_projects gp
JOIN hub_repositories hr ON hr.app_id=gp.app_id AND hr.repo_id=gp.repo_id
  AND hr.account_id=gp.account_id AND hr.installation_id=gp.installation_id
JOIN hub_proofs hp ON hp.app_id=gp.app_id AND hp.repo_id=gp.repo_id AND hp.account_id=gp.account_id
JOIN hub_users hu ON hu.github_id=hp.github_id AND hu.account_id=gp.account_id
WHERE hp.expires > UNIX_TIMESTAMP()*1000;
SQL
```

- `expected_policies`：`github_projects` 与 `hub_repositories` 在 `app_id, repo_id, account_id, installation_id` 四个字段完全一致的绑定数（不看 `status`）。回填只为这些绑定创建 `repo_access_policies`。
- `expected_whitelist`：在上述精确绑定上，同时满足 `hub_proofs.expires > 当前毫秒`、`hub_proofs.account_id = github_projects.account_id`、`hub_users(github_id, account_id)` 存在的有效证明数（不看 `github_users` 是否存在，因此包含尚未登录的待绑定数字 ID）。回填只把这些证明写成白名单。
- 时钟说明：回填的 `:now` 取迁移进程的 `Date.now()`（毫秒）；预检 SQL 用数据库时钟 `UNIX_TIMESTAMP()*1000`。两者时钟应基本同步；临界毫秒的证明可能造成 `expected_*` 与回填结果差 1。以迁移后 `created_at=@migrated_at` 的实际行和 `migrations` 行为准；停写后立即执行预检与迁移可避免证明在窗口内过期/续期。
- 旧 `hub_users` 中保留但无 `github_users` 的待登录账号不会生成 `hub_members` 行；只回填其有效证明为 `repo_access_entries`（`user_id IS NULL`）。

### 1.3 备份并验证可恢复性

```sh
umask 077
backup=$(mktemp ./tongqi-before-008.XXXXXX)
if docker compose exec -T db sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysqldump --single-transaction --no-tablespaces --routines --triggers -u "$MYSQL_USER" "$MYSQL_DATABASE"' > "$backup" && test -s "$backup"; then
  printf 'Backup: %s\n' "$backup"
else
  rm -f "$backup"
  echo '数据库备份失败，停止升级。' >&2
fi
```

- 备份文件保存在仓库外、仅当前用户可读；再复制一份到异机/离线存储。不要把备份提交到 Git 或放进 Web 可访问目录。
- 在隔离的 MySQL 8.4 实例导入并核对基线（不要在生产库上演练恢复）：

```sh
docker run --rm -d --name tongqi-restore-check -e MYSQL_ROOT_PASSWORD="$(openssl rand -hex 24)" -e MYSQL_DATABASE=tongqi_restore mysql:8.4.7
# 等容器就绪后导入（容器内 MYSQL_ROOT_PASSWORD 由上面随机生成，注意从环境读取而非写死）
docker exec -i tongqi-restore-check sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -u root tongqi_restore' < "$backup"
docker exec tongqi-restore-check sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -t -u root tongqi_restore -e "SELECT (SELECT COUNT(*) FROM users) users,(SELECT COUNT(*) FROM projects) projects,(SELECT COUNT(*) FROM tasks) tasks,(SELECT COUNT(*) FROM hub_users) hub_users,(SELECT COUNT(*) FROM hub_proofs) hub_proofs; SELECT name FROM migrations ORDER BY name;"'
docker rm -f tongqi-restore-check
```

核对隔离库计数与 1.2 基线一致、`migrations` 只有 `001`–`007` 后再销毁临时容器。**验证未通过不要继续升级。**

## 2. 应用迁移与启动行为

### 2.1 启动顺序

1. 停止旧服务（保留数据库与卷）：`docker compose stop server web`（或 `docker compose down`，但**绝不要** `down -v`）。确认没有旧实例继续写入。
2. 部署新版本镜像/源码（版本包先 `docker compose pull`；源码构建用 `docker compose up --build` 或先构建 `server`）。保留原 `.env`、项目名、数据卷与 `TONGQI_SETUP_KEY`。
3. 启动新服务：`docker compose up --no-build --wait --wait-timeout 420`（或 `up --build --wait --wait-timeout 420`）。`apps/server/main.ts` 在监听端口前执行 `migrate(pool)`，008 自动应用。
4. 查看日志确认迁移结果：

```sh
docker compose logs server --no-log-prefix | tail -50
```

预期看到 `Tongqi listening on port 8787`；不应出现 `migration.backfill_failed`、`Applied migration changed`、`Migration lock unavailable` 或启动失败（`Tongqi startup failed`）。日志不含令牌或用户数据；不要整段粘贴到公开渠道。

可选：若希望在启动目录同步前严格比对旧表快照，可在停写后用**新镜像**先只应用迁移，再启动服务：

```sh
printf '{"users":[],"projects":[]}\n' | docker compose run --rm --no-deps -T server node apps/server/migrate-identities.ts
```

`migrate-identities.ts` 先 `migrate()` 再在单事务中预绑定；空清单只应用迁移并递增一次 `github_directory.revision`，不启动后台对账，适合做迁移前后旧表逐行比对。执行前需让数据库处于运行状态（若之前执行过 `docker compose down`，先 `docker compose up -d db` 并等待就绪；`--no-deps` 不会自动拉起 `db`）。之后正常 `docker compose up --no-build --wait` 启动即可（`migrate()` 会校验校验和后跳过已应用的 008）。外部 MySQL 用 `--env-file .env.external -f compose.external.yaml` 运行同一命令。

### 2.2 `migrate()` 的精确行为

- 获取 `GET_LOCK('tongqi:migrate', 30)`；30 秒内拿不到锁则启动失败（`Migration lock unavailable`）。多实例同时启动时只有一个执行迁移，其余等待后校验。
- 按文件名排序读取 `packages/database/migrations/*.sql`；对每个文件计算 SHA-256 并记录到 `migrations(name, checksum)`。已记录的文件若内容变化，启动立即失败并报 `Applied migration changed: <文件名>`；**已应用的迁移文件不可修改**，后续变更只能新增 `009_*.sql`。
- MySQL DDL 逐条隐式提交。008 在 `-- transactional backfill` 标记处拆成两段：
  1. **schema 段**：创建 8 张新表 + 插入 `hub_access_settings` 初始行。该行先于回填提交，因此在回填失败时仍保留 `schema_phase='dual_read'`、`legacy_fallback_enabled=1`，旧回退路径与登录保持可用。
  2. **回填事务**：`SELECT singleton FROM hub_access_settings WHERE singleton=1 FOR UPDATE` → 回填 owner/成员/owner_guard/策略/白名单 → 写入 `migrations` 行 → 提交。
- 回填失败时：整个回填事务回滚（不会留下部分成员、策略、白名单或 `migrations` 行），服务端向 stderr 输出 `migration.backfill_failed`，向 `hub_access_audit` 写入 `operation='migration.backfill_failed'`、`detail='{}'`，**服务继续启动**（不因回填失败阻断登录；旧账号经双读回退仍可登录，Owner 引导也可用）。下次重启会重新执行 008：DDL 使用 `IF NOT EXISTS`，回填与设置行使用 `NOT EXISTS` 守卫，已存在的成员/策略/白名单不会重复插入。
- 校验和与 `migrations` 行只在回填事务提交后写入；若 `migrations` 中没有 `008_access_model.sql`，说明回填尚未成功，不要手工插入该行，按 3.2 处理。
- 全新库的初始设置行由 schema 段写入：`hub_access_mode='approval'`、`onboarding_complete=0`（空库）或 `1`（已有 `users` / `projects` / `github_hub_admin` / `hub_users` / `hub_repositories` 任一数据）；`schema_phase='dual_read'`、`legacy_fallback_enabled=1`、`policy_epoch=0`。`rolled_back` 是保留的枚举值，当前代码不会写入：回滚后 `schema_phase` 为 `dual_read`。

### 2.3 回填失败的处理

```sh
sql <<'SQL'
SELECT seq, FROM_UNIXTIME(sent_at/1000) AS at, operation, detail
FROM hub_access_audit WHERE operation='migration.backfill_failed' ORDER BY seq DESC LIMIT 5;
SELECT name FROM migrations ORDER BY name;
SQL
```

若 `migrations` 无 008 行且存在 `migration.backfill_failed`：查看 `docker compose logs server` 中该时刻的错误（常见原因：磁盘满、锁等待超时/死锁、外键数据异常、权限不足）；修复后**重启新服务**触发重试。重启后核对 `migrations` 出现 008 行、`hub_members`/策略/白名单计数符合预期（见第 3 节）。历史 `migration.backfill_failed` 审计行保留，属于故障记录，不代表当前状态。

## 3. 迁移后 SQL 验证

以下查询在 008 行写入 `migrations` 后立即执行；输出为制表符/表格格式，数字 0/1 表示布尔 `FALSE`/`TRUE`。

### 3.1 设置行与校验和

```sh
sql <<'SQL'
SELECT singleton, hub_access_mode, onboarding_complete, schema_phase,
       legacy_fallback_enabled, policy_epoch, top_level, updated_by
FROM hub_access_settings;
SELECT name, checksum FROM migrations WHERE name='008_access_model.sql';
SQL
```

预期（迁移刚完成时）：

| 场景 | `hub_access_mode` | `onboarding_complete` | `schema_phase` | `legacy_fallback_enabled` | `top_level` | `updated_by` |
|---|---|---|---|---|---|---|
| 全新库 | `approval` | `0`（owner 完成模式选择后为 `1`） | `dual_read` | `1` | `NULL` | `NULL` |
| 有旧数据的库 | `approval` | `1` | `dual_read` | `1` | `NULL` | `NULL` |

- 初始模式是 `approval`（即使全新库）；`onboarding_complete=0` 时站长必须在首次安装向导或看板引导中选择模式，cutover 才会放行，见第 5、6 节。
- 008 行的 `checksum` 必须等于当前版本迁移文件的 SHA-256：

```sh
# 在源码/版本包中核对（或对镜像内同一文件计算）：
sha256sum packages/database/migrations/008_access_model.sql
```

若 `migrations` 没有 008 行，按 2.3 排查回填失败；不要手工插入。

### 3.2 站点角色与 owner 唯一性

```sh
sql <<'SQL'
SELECT u.github_id, u.login, h.role, h.enabled, h.explicit_role, h.owner_guard
FROM hub_members h JOIN github_users u ON u.user_id=h.user_id
ORDER BY FIELD(h.role,'owner','hub_admin','user','guest'), u.github_id;

SELECT COUNT(*) AS owners FROM hub_members WHERE owner_guard=1;
SELECT owner_guard, COUNT(*) AS n FROM hub_members GROUP BY owner_guard;
SELECT * FROM hub_owner_guard;
SQL
```

预期：

- `owners = 1`（有管理员的旧库）；`GROUP BY owner_guard` 为 `1 → 1` 与 `NULL → 其余成员数`；`hub_owner_guard` 有且只有一行 `singleton=1`。全新库在首个 owner 建立前两表为空，完成首次安装后同样为 1 行。
- 旧 `github_hub_admin` 对应的 `github_users` → `role='owner'`、`enabled=1`、`explicit_role=1`、`owner_guard=1`。
- 旧 `hub_users` 能映射到 `github_users` 的用户 → `role='user'`、`explicit_role=0`；旧 `hub_users` 中只有数字 ID、没有 `github_users` 的待绑定账号不生成 `hub_members` 行，仍保留在旧表与白名单中。
- 其余已知 `github_users` → `role='guest'`、`explicit_role=0`；`hub_members.enabled` 回填均为 `1`，实际是否启用还取决于 `github_users.active`。
- 回填不修改 `members`（项目角色）表。

**数据库级唯一性探测**（只在隔离副本或维护窗口的临时演练库执行，会报错但不改数据）：

```sh
sql <<'SQL'
-- 以下四条均应失败；记录 errno 后继续，不要修改数据
DELETE FROM hub_members WHERE role='owner';
UPDATE hub_members SET role='user' WHERE role='owner';
UPDATE hub_members SET enabled=FALSE WHERE role='owner';
UPDATE hub_members SET role='owner' WHERE role='user' LIMIT 1;
SQL
```

预期错误：前两条 `ERROR 1451 (23000)`（`hub_owner_guard` 外键固定 `owner_guard=1`）；第三条 `ERROR 3819 (HY000)`（`chk_owner_enabled` 检查约束）；第四条 `ERROR 1062 (23000)`（`uq_hub_single_owner` 重复键）。若任一条成功，停止升级并排查表结构是否与 008 一致。

### 3.3 仓库策略、白名单与生效范围

```sh
sql <<'SQL'
-- 策略：每个精确匹配的旧绑定应有且仅有一行，min_role=whitelist_only，updated_by IS NULL
SELECT p.name, rp.min_role, rp.updated_by, rp.created_at
FROM repo_access_policies rp JOIN projects p ON p.id=rp.project_id
ORDER BY p.name;

-- 诊断：有活跃旧批准（hub_repositories）却未得到策略的绑定，预期为空
SELECT gp.repo_id, gp.project_id, gp.status, gp.account_id AS gp_account, gp.installation_id AS gp_install,
       hr.account_id AS hr_account, hr.installation_id AS hr_install
FROM github_projects gp JOIN hub_repositories hr ON hr.app_id=gp.app_id AND hr.repo_id=gp.repo_id
LEFT JOIN repo_access_policies rp ON rp.project_id=gp.project_id
WHERE rp.project_id IS NULL AND gp.status='active';

-- 白名单：只应包含回填产生的行；created_by IS NULL；list_kind 只有 whitelist
SELECT p.name, e.github_id, e.user_id, e.list_kind, e.created_by
FROM repo_access_entries e JOIN projects p ON p.id=e.project_id
ORDER BY p.name, e.github_id;
SELECT list_kind, COUNT(*) AS n FROM repo_access_entries GROUP BY list_kind;

-- 迁移时间戳：设置行与全部回填行使用同一个 :now
SET @migrated_at := (SELECT updated_at FROM hub_access_settings WHERE singleton=1);
SELECT
  (SELECT COUNT(*) FROM repo_access_policies WHERE created_at=@migrated_at) AS policies_at_migrate,
  (SELECT COUNT(*) FROM repo_access_entries WHERE created_at=@migrated_at AND list_kind='whitelist') AS whitelist_at_migrate,
  (SELECT COUNT(*) FROM hub_members WHERE created_at=@migrated_at) AS members_at_migrate;

-- 负向核对（均预期为空；对照迁移前 1.2 的 expected_* 与基线）
SELECT e.project_id, e.github_id, hp.expires
FROM repo_access_entries e
JOIN github_projects gp ON gp.project_id=e.project_id
LEFT JOIN hub_proofs hp ON hp.app_id=gp.app_id AND hp.repo_id=gp.repo_id AND hp.github_id=e.github_id
WHERE e.created_at=@migrated_at AND e.list_kind='whitelist'
  AND (hp.expires IS NULL OR hp.expires <= @migrated_at);

SELECT e.project_id, e.github_id, hp.account_id, gp.account_id
FROM repo_access_entries e
JOIN github_projects gp ON gp.project_id=e.project_id
LEFT JOIN hub_proofs hp ON hp.app_id=gp.app_id AND hp.repo_id=gp.repo_id AND hp.github_id=e.github_id
LEFT JOIN hub_users hu ON hu.github_id=e.github_id AND hu.account_id=gp.account_id
WHERE e.created_at=@migrated_at AND e.list_kind='whitelist'
  AND (hp.account_id IS NULL OR hp.account_id<>gp.account_id OR hu.github_id IS NULL);

-- 待首次登录的纯数字 ID（user_id IS NULL）；应与预期的 pending 数一致
SELECT e.project_id, e.github_id FROM repo_access_entries e
WHERE e.created_at=@migrated_at AND e.user_id IS NULL;
SQL
```

预期：

- `policies_at_migrate = expected_policies`（大表检查若迁移前有证明在窗口内过期或新增，需折算；通常两者相等）。
- `whitelist_at_migrate = expected_whitelist`；`list_kind='blacklist'` 行数为 `0`（迁移不创建黑名单）。
- 第一条负向查询为空：`expires == 迁移时刻` 的证明、过期证明、`expires` 缺失都不回填（回填条件严格为 `expires > :now`）。第二条为空：`hub_proofs.account_id` 必须等于 `github_projects.account_id`，且 `hub_users(github_id, account_id)` 必须匹配；跨账号、错安装、错归属的证明均不回填。
- 策略行数只覆盖精确匹配的旧绑定；`lab/two` 若在旧表中被暂停但 `hub_repositories` 仍匹配，仍会得到 `whitelist_only` 策略（回填不按状态过滤）；未匹配的活跃绑定会让 `missingPolicies > 0`，需按 5.2 诊断处理，不能直接跳过。
- `min_role` 默认值三种情况勿混淆：`008` 建表列默认 `user`；本次迁移回填为既有绑定写入 `whitelist_only`；`POST /v1/my/repos` 新绑定写入 `user`；`repoDecisions` 仅在**没有策略行**时回退 `whitelist_only`。因此迁移后若看到某活跃绑定没有策略行（`missingPolicies > 0`）或某新绑定是 `user`，都属预期/需诊断，不能把 `whitelist_only` 当成所有仓库的固定默认。
- 若在迁移完成后已有人登录或目录同步已运行，回填行与旧表可能已发生正常变化：`repo_access_entries.user_id` 会被登录回填，旧证明可能被续期/清理；此时以 `created_at=@migrated_at` 的行与基线数量对照，或重新运行第 6 节对账。

### 3.4 旧表未被迁移改写

```sh
sql <<'SQL'
SELECT 'users' AS tbl, COUNT(*) AS rows_now FROM users
UNION ALL SELECT 'projects', COUNT(*) FROM projects
UNION ALL SELECT 'members', COUNT(*) FROM members
UNION ALL SELECT 'repos', COUNT(*) FROM repos
UNION ALL SELECT 'tasks', COUNT(*) FROM tasks
UNION ALL SELECT 'events', COUNT(*) FROM events
UNION ALL SELECT 'github_users', COUNT(*) FROM github_users
UNION ALL SELECT 'github_hub_admin', COUNT(*) FROM github_hub_admin
UNION ALL SELECT 'github_projects', COUNT(*) FROM github_projects
UNION ALL SELECT 'github_app_links', COUNT(*) FROM github_app_links
UNION ALL SELECT 'hub_users', COUNT(*) FROM hub_users
UNION ALL SELECT 'hub_repositories', COUNT(*) FROM hub_repositories
UNION ALL SELECT 'hub_proofs', COUNT(*) FROM hub_proofs
UNION ALL SELECT 'hub_policy', COUNT(*) FROM hub_policy
ORDER BY tbl;
SELECT name, checksum FROM migrations ORDER BY name;
SQL
```

预期：除 `migrations` 新增 008 行外，上表所有旧表计数与 1.2 基线一致；`migrations` 中 `001`–`007` 校验和不变。`hub_policy.epoch` 值在迁移本身中不变（只有 cutover/rollback/写入才会递增）。注意：一旦新服务开始监听并运行后台目录对账，`github_projects.checked_at`/`status`、`members`、`hub_proofs`、`github_users` 会按原规则更新；因此严格比对应在启动服务前用 2.1 的可选命令完成，或只比较不受对账影响的业务表（`users`、`projects`、`tasks`、`events`、`hub_users`、`hub_repositories`、`github_hub_admin`）。隔离副本中可用 `SELECT * ... ORDER BY` 对全部旧表做逐行快照比对（自动化测试即如此验证）。

### 3.5 新表清单

```sh
sql <<'SQL'
SELECT table_name FROM information_schema.tables
WHERE table_schema=DATABASE() AND table_name IN (
  'hub_access_settings','hub_members','hub_owner_guard','hub_access_receipts',
  'repo_access_policies','repo_access_entries','hub_mcp_tokens','hub_access_audit'
) ORDER BY table_name;
SQL
```

预期返回全部 8 张表：`hub_access_audit`、`hub_access_receipts`、`hub_access_settings`、`hub_mcp_tokens`、`hub_members`、`hub_owner_guard`、`repo_access_entries`、`repo_access_policies`。

## 4. 启动后验证（登录、空状态与双读）

1. 健康检查：`curl -fsS "$BASE/health"` → `{"ok":true}`（Web 代理或直连 `http://127.0.0.1:8787/health` 均可；生产用 HTTPS 站点根）。
2. 用站长账号登录 Web；检查 `GET /v1/session`：

```sh
api "$BASE/v1/session"
```

预期 `200`，`Cache-Control: no-store`，`user.hubRole` 为 `owner`（旧库若有唯一管理员）或新站首次安装后的 `owner`；`hubAccessMode` 为 `approval`（未完成引导的新站；旧库默认）或已选模式；`onboarding.required/complete/stage` 与设置行一致；`capabilities.canManageSite=true`、`canTransferOwnership=true`、`canManageSettings=true`；新站未引导时 `canCompleteOnboarding=true`、`onboarding.stage="access_mode"`；`authorizedRepoCount` 为当前允许访问的仓库数（可以是 0）。

3. 验证“零仓库不跳登录”：用一个没有任何授权的 GitHub 账号登录（旧库 `approval` 下是 `guest`），确认 `GET /v1/repos` 返回：

```json
{"repos":[],"nextCursor":null,"emptyState":{"show":true,"code":"NO_AUTHORIZED_REPOS","title":"还没有可用仓库","body":"你已登录。请等待仓库管理员授权。","primaryAction":null}}
```

页面停留在看板并显示“还没有可用仓库”，不重定向到登录页；只有 `401 UNAUTHENTICATED` 或主动退出才回到登录页。新站 `owner` 的 `body`/`primaryAction` 可能为添加仓库提示与 `"ADD_REPO"`。

4. 双读回退验证（仅 `dual_read` + `legacy_fallback_enabled=1`）：
   - 旧 `hub_users` 用户（有 `github_users` 映射）登录后，`/v1/session` 的 `hubRole` 应为 `user`（`explicit_role=0`），`/v1/repos` 能按旧 `approvedMember` 路径看到仍有效的旧证明对应仓库；如果回填尚未完成或旧证明未被回填，回退路径仍让旧账号可登录并访问已核验仓库。
   - 旧 `github_hub_admin` 登录后应为 `owner`；`GET /v1/migration`（站长/管理员）显示 `schemaPhase:"dual_read"`、`legacyFallbackEnabled:true`。
   - 新 GitHub 用户登录成功并进入看板；`approval`/`private` 下隐式 `guest`，`public` 下隐式 `user`；登录不再因不在 `hub_users` 返回 `FORBIDDEN`。
   - 旧 `list_hub_admissions`、`set_hub_user`、`set_hub_repository` 仍可用（需已配置 GitHub App 或只读 JSON；未配置 App 时所有身份操作返回 `403 FORBIDDEN`）。`set_hub_user allow=false` 只把由旧清单派生的隐式 `user` 降为 `guest`，显式角色不变；撤销导入证明/白名单并写审计。
5. 模式切换验证（`hub_admin`/`owner`）：

```sh
api "$BASE/v1/site/access-mode"
api -X PATCH "$BASE/v1/site/access-mode" -d "{\"mode\":\"private\",\"requestId\":\"$(rid)\"}"
```

预期 `200`，返回 `{mode,onboardingComplete,updatedAt,updatedBy}`；切换不会改动现有角色/名单/绑定；重复相同 `requestId` 与相同 `mode` 返回同一响应，同 `requestId` 换 `mode` 返回 `409 CONFLICT`；非法模式返回 `400 INVALID_MODE`；`guest`/`user` 调用返回 `403 SITE_ADMIN_REQUIRED`。验证后切回目标模式。

6. 全新站引导（仅 `onboarding_complete=0`）：

```sh
api -X POST "$BASE/v1/onboarding/access-mode" -d "{\"mode\":\"approval\",\"requestId\":\"$(rid)\"}"
```

预期 `200 {"mode":"approval","onboarding":{"complete":true,"completedAt":<ms>}}`；`GET /v1/session` 变为 `onboarding:{required:false,complete:true,stage:"complete"}`、`capabilities.canCompleteOnboarding=false`；再次调用返回 `403 ONBOARDING_CLOSED`；非站长调用 `403 OWNER_REQUIRED`；非法模式 `400 INVALID_MODE`。完成后该站与旧库一样可进入第 5 节。

## 5. 对账（reconcile）

对账是只读检查加一条 `migration.report` 审计；不修改业务数据、不切阶段。`hub_admin` 或 `owner` 可执行：

```sh
api -X POST "$BASE/v1/site/migration/reconcile" -d "{\"requestId\":\"$(rid)\"}"
```

预期 `202`，返回 `{equivalent, counts, reportId}`；`hub_access_audit` 新增 `operation='migration.report'`，`detail` 为 `{equivalent,counts,reportId,epoch}`（`epoch` 为对账时的 `policy_epoch`）。`guest`/`user` 调用返回 `403 SITE_ADMIN_REQUIRED`。

`counts` 字段含义（来自 `packages/database/migration.ts` 的覆盖检查）：

| 字段 | 含义 | 健康值 |
|---|---|---|
| `owners` | 同时具有 `hub_members.owner_guard=1`、`hub_owner_guard` 固定、`github_hub_admin` 同一 GitHub ID 且启用的站长数 | `1` |
| `members` | `hub_members` 总行数 | 与已知用户规模一致 |
| `policies` | `repo_access_policies` 总行数 | 与绑定仓库数一致 |
| `whitelist` | `repo_access_entries` 中 `list_kind='whitelist'` 总数（含导入与显式） | 与授权数一致 |
| `githubUsers` | `github_users` 总行数（含 inactive 预绑定） | 与基线一致 |
| `missingUsers` | 启用中却缺成员行的 `github_users`，或“仍是 `guest` + 有 `hub_users` + 无 `site.role` 审计”的隐式旧用户数 | `0` |
| `boundProjects` | 有策略的项目数，或“`active` 且仍有 `hub_repositories`”的待补策略项目数；退役/解绑墓碑（无策略且非 `active`）不计入 | 与 `policies` 一致 |
| `missingPolicies` | `boundProjects - 有策略的项目数` | `0` |
| `activeProofs` | 仍满足精确绑定、`expires > 当前时间`、`status='active'`、未被 `repo.whitelist.remove` 审计移除的旧证明数 | 与活跃旧证明一致 |
| `missingWhitelist` | `activeProofs - 已有对应白名单的证明数` | `0` |

`GET /v1/site/migration` 返回 `{schemaPhase,legacyFallbackEnabled,counts,lastRun,canCutover,rollbackNotes}`；`lastRun` 是最近一条 `migration.report` 的 `{equivalent,counts,reportId,epoch,sentAt}`，没有对账过时为 `null`。

覆盖检查的两个边界：`boundProjects` 只统计“有策略”或“`status='active'` 且有 `hub_repositories`”的项目；既无策略、又无 `hub_repositories` 的 `active` 项目不会被计入（正常 006→008 生命周期下不应出现；若看到此类项目，需人工核实其绑定来源）。退役/解绑墓碑（无策略且非 `active`）不计入 `boundProjects` 与 `policies`。`activeProofs` 只统计 `github_projects.status='active'` 的精确绑定；已暂停但仍有策略的旧项目会得到回填策略与白名单（3.3 说明），但其旧证明不计入 `activeProofs`，不会阻塞 cutover。

**对账通过条件**：`equivalent=true`，即 `owners=1`、`missingUsers=0`、`missingPolicies=0`、`missingWhitelist=0`。`equivalent=true` 后 `GET /v1/site/migration` 仍需满足：`schemaPhase="dual_read"`、`onboardingComplete=true`（新站已完成引导）、**实时**覆盖检查 `equivalent=true`、`lastRun.equivalent=true` 且 `lastRun.epoch` 等于当前 `policy_epoch`（对账之后没有任何访问相关写入），`canCutover` 才为 `true`。**以 `canCutover:true` 为准**；对账后改模式/角色/启停/转让/绑定/策略/名单/站点设置都会递增 `policy_epoch` 使 `canCutover` 变回 `false`，重新对账即可（MCP 令牌创建/轮换/吊销不影响仓库访问判定，不递增 `policy_epoch`）。目录对账/协作者关系变化（`members`、导入白名单、旧证明续期或到期）不递增 `policy_epoch`，但会实时改变覆盖结果：若导致 `equivalent=false`（如出现 `missingWhitelist`），`canCutover` 同样变回 `false`，修复后需重新对账使 `lastRun.equivalent=true`。

### 5.1 `missingUsers > 0` 的诊断与处理

```sh
sql <<'SQL'
SELECT u.github_id, u.login, u.active, h.role, h.enabled, h.explicit_role
FROM github_users u LEFT JOIN hub_members h ON h.user_id=u.user_id
WHERE u.active=1 AND (h.user_id IS NULL OR (
  h.role='guest' AND h.enabled=TRUE
  AND EXISTS (SELECT 1 FROM hub_users hu WHERE hu.github_id=u.github_id)
  AND NOT EXISTS (SELECT 1 FROM hub_access_audit a
    WHERE a.subject_user_id=u.user_id AND a.operation='site.role')
));
SQL
```

- 有 `hub_users` 的隐式旧用户停留在 `guest`：通常是回填未成功（`migrations` 无 008 行）——按 2.3 修复并重启；或在回填后新增的旧邀请——由管理员对应用户执行 `PATCH /v1/site/users/:userId/role` 设为 `user`（写入显式角色与 `site.role` 审计），或重新执行旧邀请流程。不要直接改 `hub_members`。
- 缺成员行的启用用户（如旧库后来新增的 `github_users`、或回填失败后新登录的用户）：让该用户重新登录一次（`enroll` 会补写成员行），或由管理员通过 `PATCH /v1/site/users/:userId/role` 设置角色。
- 预绑定（`migrate-identities.ts`）产生的 `github_users.active=0` 行不计入 `missingUsers`，首次 OAuth 登录后才会成为启用成员，不会阻塞 cutover。

### 5.2 `missingPolicies > 0` 的诊断与处理

先跑 3.3 的“诊断”查询。出现行说明这些 `active` 项目在 `github_projects` 与 `hub_repositories` 的 `(app_id, repo_id)` 上匹配，但 `account_id` 或 `installation_id` 不一致，回填按精确四元组跳过了它们。处理方式：

- 若旧批准记录已过时/错误（例如仓库已换归属或换安装）：按旧流程撤销该旧批准或等待目录对账退役项目（`status` 变为 `paused`/`transfer` 后不再计入活跃旧批准）；不要为错配绑定手工插入策略，否则会按错误归属授权。
- 若项目确实应保留且绑定关系正确：先确认 `github_projects` 与 `hub_repositories` 的归属/安装 ID 已一致（修复旧数据或重新审批），再重新对账；或由仓库管理者在 `dual_read` 下对正确绑定重新发起 `POST /v1/my/repos`/旧审批，使新策略建立。任何绕过对账的手工 `INSERT` 都必须先备份并记录原因。
- 已退役/解绑的项目（`status` 为 `paused`/`transfer` 且无 `repo_access_policies` 行）是保留 UUID 的墓碑：不在 `GET /v1/my/repos` 中出现，`canManagePolicy`/`canManageApp=false`，对它们写策略或黑白名单返回 `404 REPO_NOT_FOUND`，且不计入 `boundProjects`/`policies`。不要为让 `missingPolicies` 归零而给墓碑补策略；要恢复它只能通过经过 GitHub 校验的 `POST /v1/my/repos` 重新绑定（复用同一 `projectId` 并重建策略/成员）。有策略的暂停/过期仓库仍计入 `boundProjects` 并由管理者维护。

### 5.3 `missingWhitelist > 0` 的诊断与处理

```sh
sql <<'SQL'
SELECT gp.project_id, p.name, h.github_id, h.expires
FROM github_projects g
JOIN projects p ON p.id=g.project_id
JOIN hub_repositories hr ON hr.app_id=g.app_id AND hr.repo_id=g.repo_id
  AND hr.account_id=g.account_id AND hr.installation_id=g.installation_id
JOIN hub_proofs h ON h.app_id=g.app_id AND h.repo_id=g.repo_id AND h.account_id=g.account_id
JOIN hub_users hu ON hu.github_id=h.github_id AND hu.account_id=g.account_id
LEFT JOIN repo_access_entries e
  ON e.project_id=g.project_id AND e.github_id=h.github_id AND e.list_kind='whitelist'
WHERE h.expires > UNIX_TIMESTAMP()*1000 AND g.status='active'
  AND e.github_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM hub_access_audit a
    WHERE a.project_id=g.project_id AND a.subject_github_id=h.github_id
      AND a.operation='repo.whitelist.remove')
ORDER BY g.project_id, h.github_id;
SQL
```

- 典型原因：旧证明被回填为白名单后，GitHub 协作者被移除或旧邀请被撤销，目录同步删除了“导入白名单”（`created_by IS NULL`），但 8 小时旧证明尚未过期；或该用户在迁移后重新登录续期了旧证明。只要证明未过期且未被 `repo.whitelist.remove` 审计移除，对账就会要求它有白名单。
- 处理：若该用户仍应保留访问，由仓库管理者显式添加白名单（`POST /v1/my/repos/:projectId/allowlist`，`{"listKind":"whitelist","githubId":<id>,"requestId":"<uuid>"}`，`201`；显式行 `created_by` 非空，目录同步不会删除）；若不应保留，等待旧证明过期（最长 8 小时；用户重新登录只会续期已批准仓库的证明，已移除协作关系的仓库不会续期）后重新对账。不要直接删除 `hub_proofs` 来绕过；如确需立即解除，走旧 `refresh_github`/目录对账或让证明自然到期。
- 迁移后不要对“已移除协作关系但证明仍活跃”的用户执行 `refresh_github` 续期；先处理白名单。

### 5.4 对账通过示例

```sh
api -X POST "$BASE/v1/site/migration/reconcile" -d "{\"requestId\":\"$(rid)\"}"
api "$BASE/v1/site/migration"
```

预期 `reconcile` 返回 `202`，其中 `equivalent:true`、`missingUsers:0`、`missingPolicies:0`、`missingWhitelist:0`、`owners:1`；随后 `GET` 返回 `schemaPhase:"dual_read"`、`legacyFallbackEnabled:true`、`canCutover:true`、`lastRun.equivalent:true`。未对账或对账后又有写入时 `canCutover:false`。

## 6. cutover 到 `new_only`

### 6.1 执行

只有当前 `owner` 可执行；`hub_admin` 调用返回 `403 OWNER_REQUIRED`：

```sh
api -X POST "$BASE/v1/site/migration/cutover" -d "{\"requestId\":\"$(rid)\"}"
```

预期 `200 {"schemaPhase":"new_only","cutoverAt":<ms>}`。服务端在同一事务中把 `schema_phase` 设为 `new_only`、`legacy_fallback_enabled` 设为 `0`、递增 `policy_epoch` 与 `hub_policy.epoch`、写 `site` 设置 `updated_by`，并追加 `hub_access_audit` 的 `migration.cutover`（`before:"dual_read", after:"new_only"`）；不删除旧表数据、不修改任何角色/名单/绑定。

失败情形：

| 调用 | 状态 | 错误体 | 原因 |
|---|---:|---|---|
| `owner` 调用但 `canCutover=false` | `409` | `{"error":{"code":"MIGRATION_NOT_READY",...}}` | 未对账、`equivalent=false`、对账后又有访问写入、新站未完成引导或已是 `new_only` |
| `hub_admin`/`guest`/`user` 调用 | `403` | `OWNER_REQUIRED` | 仅站长可切换阶段 |
| 请求体缺 `requestId`/格式错误 | `400` | `INVALID` | 需要 `{"requestId":"<uuid>"}` |
| 相同 `requestId` 重放相同请求 | `200` | 原 cutover 响应 | 幂等重放，不重复切换；仅当调用者当前仍是站长时返回原响应 |
| 相同 `requestId` 换参数/操作 | `409` | `CONFLICT` | 回执指纹不匹配 |

**幂等与实时权限**：带 `requestId` 的重放只在调用者仍具当前权限时返回原响应。若在 `cutover` 成功后把站长转让给他人，原站长再用同一 `requestId` 重试会先在实时鉴权处得到 `403 OWNER_REQUIRED`，不会回放旧的 `200`；`rollback`、`settings`、`transfer` 同理（转让后原站长变 `hub_admin`，重试 `transfer` 得到 `403 OWNER_REQUIRED`）。重试前先 `GET /v1/session` 与 `GET /v1/site/migration` 确认已提交结果，不要依赖旧回执。

若返回 `MIGRATION_NOT_READY`：重新 `GET /v1/site/migration` 与 `POST .../reconcile`，直到 `canCutover:true`；新站先完成 `POST /v1/onboarding/access-mode`。

### 6.2 cutover 后验证

```sh
api "$BASE/v1/site/migration"
api "$BASE/v1/site/settings"
```

预期：

- `GET /v1/site/migration`：`schemaPhase:"new_only"`、`legacyFallbackEnabled:false`、`canCutover:false`，`counts` 与对账时一致；`lastRun` 仍是最近对账报告。
- `GET /v1/site/settings`：`legacy.fallbackEnabled:false`、`legacy.schemaPhase:"new_only"`、`legacy.legacyTables:["hub_users","hub_repositories","hub_proofs","hub_policy"]`。
- 在 `new_only` 下，`PATCH /v1/site/settings` 切换 `legacyFallbackEnabled` 返回 `409 MIGRATION_NOT_READY`（`siteName` 仍可修改）；回退只走 `rollback`。

SQL 核对：

```sh
sql <<'SQL'
SELECT hub_access_mode, onboarding_complete, schema_phase, legacy_fallback_enabled, policy_epoch
FROM hub_access_settings;
SELECT seq, operation, detail FROM hub_access_audit WHERE operation LIKE 'migration.%' ORDER BY seq;
SELECT u.github_id, u.login, h.role, h.owner_guard
FROM hub_members h JOIN github_users u ON u.user_id=h.user_id
WHERE h.role IN ('owner','hub_admin') ORDER BY h.role, u.github_id;
SELECT COUNT(*) AS owners FROM hub_members WHERE owner_guard=1;
SQL
```

预期：`schema_phase='new_only'`、`legacy_fallback_enabled=0`；审计包含 `migration.report` 与最近一条 `migration.cutover`（若曾有回填失败还保留历史 `migration.backfill_failed`）；`owners=1`；旧表行数不变。

兼容行为核对（旧准入读取与写入都要求已配置 GitHub App 或只读 JSON；未配置 App 时全部身份操作返回 `403 FORBIDDEN`，部署站点通常已配置）：

```sh
# 旧准入写入在 new_only 下应被拒绝（返回 409 CONFLICT；需已配置 GitHub App / 只读 JSON）
api -X POST "$BASE/v1/set_hub_user" -d '{"githubId":72,"ownerId":123,"allow":true}'
api -X POST "$BASE/v1/set_hub_repository" -d '{"installationId":19,"ownerId":123,"repoId":171,"allow":true}'
# 旧准入读取仍可用（200，只读；同样需已配置 GitHub App / 只读 JSON）
api -X POST "$BASE/v1/list_hub_admissions" -d '{}'
```

预期：前两条 `409 {"error":{"code":"CONFLICT",...}}`；`list_hub_admissions` 返回 `200 {"users":[...],"repositories":[...]}`（未配置 App 时三者均为 `403 FORBIDDEN`，不能据此判断 `new_only` 生效）。`new_only` 下新用户绑定走 `POST /v1/my/repos`；旧仓库转移确认 `confirm_github_transfer` 仍可发现新 owner 的安装并激活项目，但不再写 `hub_repositories`。运行 `refresh_github` 与目录刷新时，`new_only` 下的已绑定项目会按 `repo_access_policies` 参与扫描与事件匹配，因此 `new_only` 期间新绑定的仓库在回退 `dual_read` 后仍会被扫描。

MCP 核对：`new_only` 下 `/mcp` 只按新模型判定（本就不使用旧证明回退）；用第 8 节的 MCP 令牌撤销步骤可验证移出白名单/加黑名单/停用账号在下一请求立即生效。

## 7. 回滚

先判断处于哪个阶段。任何回滚都**不要删除或修改旧表结构**，也**不要在回滚窗口删除 008 新表**；`rolled_back` 枚举当前不被写入，回滚后的阶段值统一为 `dual_read`（`legacy_fallback_enabled=1`）。

### 7.1 尚未 cutover（`schema_phase='dual_read'`）

此时旧表仍是权威数据源，008 只新增表与回填。回滚步骤：

1. 停止新服务写入（`docker compose stop server web`），必要时停止整个栈保留数据卷。
2. 另存当前数据（备份/导出，至少包含升级后新增的任务、消息与审计），确认无写入。
3. 部署 008 之前的版本（旧镜像/旧 Compose；保持同一 `.env`、项目名、数据卷）。
4. 旧程序启动时会校验其已知迁移（001–007）的校验和；`migrations` 中多出的 008 行会被忽略，新表不会被读取。若旧程序报告的 `Applied migration changed`，说明 001–007 被改动过，停止并排查。
5. 用旧版流程核对：旧管理员登录、`list_projects`、`list_hub_admissions`、旧仓库读写与 WebSocket；确认旧 `approvedMember`/`trustedIdentity` 路径正常后开放访问。
6. 回滚后建议保留 008 表与数据，便于以后重新升级；不要 `DROP` 任何新表。

可选：若想把新程序的回退开关显式关掉/打开，可在 `dual_read` 下由站长调用 `PATCH /v1/site/settings {"settings":{"legacyFallbackEnabled":true|false},"requestId":"..."}`；旧程序不读取该开关，它只在 `dual_read` 下控制新程序的旧回退路径。**回滚到旧程序前应保持 `legacy_fallback_enabled=1`**（默认值）。

### 7.2 已 cutover（`new_only`）但保留新程序：回退到 `dual_read`

适用于发现 `new_only` 下新模型行为异常、但希望继续运行新程序并恢复旧回退路径；不需要旧程序，不丢数据：

1. 暂停写入（维护窗口；至少暂停绑定、策略、名单、角色、模式、转让等写操作）。回滚接口本身不阻止并发写入，必须由运维停写或挂维护页。
2. 备份当前库（同 1.3 命令，文件名标注 `before-rollback`）。
3. 当前站长调用：

```sh
api -X POST "$BASE/v1/site/migration/rollback" -d "{\"requestId\":\"$(rid)\"}"
```

预期 `200 {"schemaPhase":"dual_read","rolledBackAt":<ms>}`；服务端在同一事务中设置 `schema_phase='dual_read'`、`legacy_fallback_enabled=1`、递增 `policy_epoch` 与 `hub_policy.epoch`、写 `migration.rollback` 审计（`before:"new_only", after:"dual_read"`）。`hub_admin` 调用返回 `403 OWNER_REQUIRED`。回滚不删除任何 008 数据，也不回填 `hub_users`/`hub_repositories`/`hub_proofs`；旧表保持 cutover 前状态。若在回滚前站长已转让，原站长重试同一 `requestId` 会因实时权限检查返回 `403 OWNER_REQUIRED`（即使回滚已由新站长成功提交）；用 `GET /v1/site/migration` 确认当前阶段即可，不要重复切换。

4. 核对：`GET /v1/site/migration` → `schemaPhase:"dual_read"`、`legacyFallbackEnabled:true`、`canCutover:false`（`lastRun.epoch` 已过期，需重新对账才能再次 cutover）；`GET /v1/site/settings` → `fallbackEnabled:true`。验证旧回退路径可用（旧 `hub_users` 用户可通过旧证明路径访问已核验仓库）。
5. 恢复业务写入。`new_only` 期间新增的绑定/用户/角色/名单仍保存在新表中并继续生效；旧回退只补充“新表没有对应授权、但旧表证明仍有效”的原有授权。`new_only` 之前已经回填的白名单同样仍在 `repo_access_entries` 中。之后若再次 cutover：重新对账直到 `canCutover:true`。`rollback` 本身不吊销已签发凭据或 MCP 令牌；若回滚由安全事件触发，另按 7.4 的强制重新认证 SQL 清理（`hub_mcp_tokens` 行仅在当前库已含 008 表时存在）。

### 7.3 已 cutover 后回退到旧版程序（008 之前）

旧版程序只认旧准入表与旧登录门禁，且不知道 008 新表。**不要在未对齐旧表前直接用旧程序连接该库**；也不要为了回退而删除旧表或 008 新表。步骤：

#### 第 1 步：停写、备份、回退到 `dual_read`

1. 停写（维护窗口），备份当前库（`before-old-binary-rollback`），另存当前数据快照。
2. 在当前新程序上执行 7.2 的 `POST /v1/site/migration/rollback`（站长），把 `schema_phase` 置回 `dual_read`、`legacy_fallback_enabled=1`、`hub_policy.epoch` 递增；确认返回 `200`。若新程序已不可用，可停服后在 SQL 中执行等价更新（仅维护窗口、先备份）：
   ```sql
   UPDATE hub_access_settings SET schema_phase='dual_read', legacy_fallback_enabled=1,
     policy_epoch=policy_epoch+1, updated_at=UNIX_TIMESTAMP()*1000 WHERE singleton=1;
   UPDATE hub_policy SET epoch=epoch+1 WHERE singleton=1;
   ```
3. 停止新服务（`docker compose stop server web`）。

#### 第 2 步：导出 cutover 后新增/修改的用户与 ACL

```sh
sql <<'SQL'
SET @cutover_seq := (SELECT seq FROM hub_access_audit WHERE operation='migration.cutover' ORDER BY seq DESC LIMIT 1);
SET @cutoff := (SELECT sent_at FROM hub_access_audit WHERE seq=@cutover_seq);
SELECT @cutover_seq AS cutover_seq, FROM_UNIXTIME(@cutoff/1000) AS cutover_at;

-- 1) cutover 以来所有访问/管理审计（含角色、启停、转让、绑定、策略、名单、模式、设置、令牌）
SELECT seq, FROM_UNIXTIME(sent_at/1000) AS at, operation, project_id, subject_user_id, subject_github_id, actor_user_id, detail
FROM hub_access_audit WHERE seq > @cutover_seq ORDER BY seq;

-- 2) 当前用户与站点角色（含 cutover 后新登录/被改角色的用户）
SELECT u.github_id, u.login, u.active, h.role, h.enabled, h.explicit_role, h.created_at, h.updated_at, h.last_login_at
FROM hub_members h JOIN github_users u ON u.user_id=h.user_id ORDER BY h.created_at, u.github_id;

-- 3) 当前仓库绑定与策略（含 cutover 后新绑定的仓库）
SELECT gp.repo_id, gp.project_id, gp.app_id, gp.installation_id, gp.account_id, gp.repo, gp.status, rp.min_role, rp.updated_by
FROM github_projects gp LEFT JOIN repo_access_policies rp ON rp.project_id=gp.project_id
ORDER BY gp.repo_id;

-- 4) 当前白名单/黑名单（cutover 后的显式变更）
SELECT p.name, e.project_id, e.github_id, e.list_kind, e.user_id, e.created_by, e.created_at
FROM repo_access_entries e JOIN projects p ON p.id=e.project_id
ORDER BY p.name, e.list_kind, e.github_id;

-- 5) 当前项目成员（GitHub 协作者关系；旧程序访问判定需要 members 行）
SELECT p.name, m.project_id, m.user_id, u.github_id, u.login, m.role
FROM members m JOIN projects p ON p.id=m.project_id JOIN github_users u ON u.user_id=m.user_id
ORDER BY p.name, m.role, u.github_id;

-- 6) MCP 令牌（旧程序不支持；回退前吊销；如需保留给未来新程序，记录 token_id/label/scope/project_id）
SELECT token_id, user_id, scope, project_id, label, created_at, expires_at, revoked_at, generation
FROM hub_mcp_tokens ORDER BY created_at;
SQL
```

把输出保存到受控的运维记录（不含令牌明文；`hub_mcp_tokens` 只有摘要/元数据，仍按敏感数据保管）。其中第 2)–5) 项是“当前生效状态”，第 1) 项是增量审计；二者结合足以还原 cutover 后谁获得了什么权限。若经历过多次 `cutover`/`rollback`，`@cutover_seq` 取最近一次 `cutover`；需要覆盖更早窗口时，改用更早的 `migration.cutover`/`migration.rollback` 的 `seq` 或人工指定时间点。

#### 第 3 步：把 008 期间的授权对齐到旧准入表

旧版程序（008 之前）的判定与登录约束：

- **登录门禁**：`finish_github_login` 仅允许 `github_hub_admin`（当前管理员）或 `hub_users` 中存在的 GitHub 用户；非名单用户返回 `FORBIDDEN`。`trustedIdentity` 也要求 `github_users` 在 `hub_users` 或 `github_hub_admin` 中，否则既有令牌调用返回 `UNAUTHENTICATED`。
- **项目访问**：必须同时满足 `github_projects.status='active'` 且 `checked_at` 在 15 分钟内、当前 `members` 行、`hub_repositories` 四元组精确匹配、`hub_users(github_id, account_id)` 与 `github_projects.account_id` 匹配、`hub_proofs` 未过期。旧版没有黑名单、`min_role`、`whitelist_only`、站点角色或“无 `members` 行的访客白名单”概念；仓库所有者/管理员在旧版同样需要 `hub_users` + 有效证明 + `members` 行。
- **模式与绑定**：旧版没有 `public`/`approval`/`private`，也不认识 `POST /v1/my/repos`；`new_only` 期间绑定的仓库若要在旧版可见，必须在 `hub_repositories` 有匹配行，并由用户重新登录生成证明。
- **旧审批接口的信任边界**：`dual_read` 下的 `set_hub_repository allow=true` 是受信管理员的兼容审批路径——`public`/`approval` 下 `hub_admin`/`owner` 可调用，`private` 下仅 `owner` 可调用；它只信任管理员在站外核验的仓库归属/安装/仓库数字 ID，**不会**重新向 GitHub 校验调用者是否为仓库所有者/管理员（`POST /v1/my/repos` 才会）。`new_only` 下这些写入返回 `409 CONFLICT`。旧版程序本身没有新绑定校验，回退窗口内新增批准仍应按旧流程人工核验 GitHub 归属与权限。

按以下顺序在旧库上对齐（先备份；先在一个隔离副本演练并核对 SQL 输出）：

1. **补齐新绑定到旧批准表**：为 `new_only` 期间绑定、且回退后仍要保留的活跃项目补 `hub_repositories`（只补旧表缺失的行，已有行不动；四元组必须与 `github_projects` 完全一致）。已退役/解绑的墓碑（`paused`/`transfer` 且无策略）不要补回旧批准表；如需恢复，只能在旧版用旧审批流程重新批准，或等切回新程序后用 `POST /v1/my/repos` 重新绑定：

```sql
-- 先预览将新增哪些旧批准：
SELECT gp.repo_id, gp.project_id, gp.app_id, gp.installation_id, gp.account_id, gp.repo
FROM github_projects gp JOIN repo_access_policies rp ON rp.project_id=gp.project_id
LEFT JOIN hub_repositories hr ON hr.app_id=gp.app_id AND hr.repo_id=gp.repo_id
WHERE gp.status='active' AND hr.repo_id IS NULL;

-- 预览无误后插入（仅新增，不覆盖）：
INSERT IGNORE INTO hub_repositories(app_id,repo_id,installation_id,account_id)
SELECT gp.app_id, gp.repo_id, gp.installation_id, gp.account_id
FROM github_projects gp JOIN repo_access_policies rp ON rp.project_id=gp.project_id
LEFT JOIN hub_repositories hr ON hr.app_id=gp.app_id AND hr.repo_id=gp.repo_id
WHERE gp.status='active' AND hr.repo_id IS NULL;
```

2. **补齐旧版邀请（`hub_users`）**：旧版按 `(github_id, account_id)` 邀请；对每个需要在旧版登录、或需要访问某归属账号下仓库的用户，为其目标仓库的 `github_projects.account_id` 各插入一行（只登录不访问仓库的用户可任选一个已存在 `account_id`，但不能访问该账号下仓库，除非同时有 `members` 行与证明）。先导出“应保留的 `(github_id, account_id)` 清单”再插入，例如：

```sql
-- 预览：当前新模型中仍可见的仓库（allowed）与可能涉及的账号；
-- 实际清单需结合第 2 步导出的人工审核结果（哪些用户回退后仍需访问哪些仓库）。
SELECT gp.account_id, gp.repo_id, gp.repo, gp.status
FROM github_projects gp JOIN repo_access_policies rp ON rp.project_id=gp.project_id
WHERE gp.status='active' ORDER BY gp.account_id, gp.repo_id;

-- 按审核清单逐条执行（合成示例）：
INSERT IGNORE INTO hub_users(github_id,account_id) VALUES (72,123),(73,123);
```

   - 管理员（`github_hub_admin`）可登录，但访问项目仍需 `hub_users` + 证明 + `members`；若当前站长/管理员在 cutover 后不是旧版管理员（例如转让后的原站长），必须为其补 `hub_users` 才能通过旧版登录门禁，否则只能让当前 `github_hub_admin` 登录。
   - 仅由白名单授权、并非 GitHub 协作者的访客：旧版 `authorize` 要求 `members` 行，而目录对账会移除不符合 GitHub 协作者关系的 `members` 行；因此这类访问在旧版下无法稳定保留。回退前请改为 GitHub 协作者关系、或接受这些用户暂时失去访问并在恢复新程序后重新授权。
   - 黑名单与 `min_role` 在旧版无对应机制：被拉黑或仅靠角色层级获得访问的用户，若不应在旧版获得访问，就不要为其插入 `hub_users`/`hub_repositories`，并清理其旧证明；需要保留的访问按“加入 `hub_users` + 让其重新登录生成证明 + 具备 `members` 行”处理。`min_role` 的“仅 `hub_admin`/`owner` 可访问”等限制无法在旧版表达，回退窗口内请通过 GitHub 协作者与 `hub_users` 控制。
   - 不要手工插入 `hub_proofs` 伪造证明；让用户在旧版启动后通过 GitHub 登录，由旧版 `finish_github_login` 按 GitHub 实际可访问仓库签发新证明。升级前已存在且未过期的证明在旧表中保持原样。

3. **吊销旧版不兼容的凭据**（同一维护窗口、旧服务启动前）：

```sh
sql <<'SQL'
-- 旧版不支持 MCP 令牌：全部吊销，避免将来切回新程序时被继续使用
UPDATE hub_mcp_tokens SET revoked_at = COALESCE(revoked_at, UNIX_TIMESTAMP()*1000) WHERE revoked_at IS NULL;
-- 旧版不认识的一次性码与待完成登录状态：清空
DELETE FROM github_cli_codes;
DELETE FROM github_login_states;
SQL
```

   如回滚原因涉及凭据泄漏、账号停用或从备份恢复，再执行 7.4 的“强制重新认证”清理。旧版的 `hub_users` 被撤销会删除对应 `hub_proofs` 与导入白名单；撤销旧邀请用旧版 `set_hub_user allow=false` 或经审核的 SQL，不要直接删 `users`。

4. **部署并启动旧版程序**：使用 008 之前的镜像/版本与同一份 `.env`、项目名、数据卷；确认 `migrations` 中 001–007 校验和一致（008 行被旧程序忽略）、旧表结构与数据完整。启动后日志无迁移校验错误。

5. **旧版启动后核对**：
   - 用旧版管理员/已加入 `hub_users` 的账号经 GitHub 登录；旧版没有 `/v1/session`、`/v1/repos` 等 REST 路由，使用旧流程验证：`GET /health`、登录成功、`POST /v1/list_projects`（或 `tongqi projects`）、`POST /v1/list_hub_admissions`、旧版项目读取/写入与 WebSocket。
   - 让需要项目访问的用户各自重新登录一次，使旧版为已批准仓库签发 8 小时证明；随后核对 `list_projects` 与旧版项目访问。未登录/无 `hub_users` 的用户在旧版被拒绝是预期行为。
   - 核对 `members`、`tasks`、`events`、`projects`、`repos`、`github_*` 与备份前一致；`hub_members`、`hub_access_*` 等新表在旧版运行期间不会被更新（保留原样）。

6. **以后若切回新程序**：停旧服务、备份；启动新程序（`schema_phase` 仍是 `dual_read`）。旧版在窗口内写入的 `hub_users`/`hub_repositories`/`hub_proofs`/`members` 会通过双读回退被新程序识别；旧版没有写入 `hub_members` 的新用户需要重新登录（`enroll` 补行）或由管理员设置显式角色；旧版撤销的邀请/仓库会经旧表与 `hub_proofs` 生效，但新表中已有的显式白名单/策略不会自动消失，需按第 5 节重新对账，必要时调整名单。再次 cutover 前必须重新对账到 `canCutover:true`，并重新核对 `owners=1`（若旧版窗口期曾手工改过 `github_hub_admin` 或转让，需保持 `hub_members.owner_guard`、`hub_owner_guard` 与 `github_hub_admin` 一致；不一致时按[github-login.md](github-login.md#只读配置下建立首位可信管理员) 的维护说明在停服备份后同步）。

### 7.4 从备份恢复（仅在必要时）

只有旧表被误改/损坏、或必须回到升级前一致快照时才恢复备份；这会丢失备份之后产生的任务、消息、用户与审计，除非另行导出回放。恢复步骤：

1. 停新服务与所有写入；确认备份文件完整、对应升级前时点。
2. 在隔离库验证备份；再恢复到目标库（或切到恢复库）。
3. **凭据安全**：备份之后被撤销/停用的账号、会话、Agent、CLI 码会在备份中“复活”；备份之后签发的凭据在恢复后不存在。开放访问前，在恢复库执行强制重新认证清理（先备份恢复库）：

```sh
sql <<'SQL'
-- 停服维护窗口内执行；保留 users/projects/tasks/events/github_* 与审计。
-- 清空全部人类登录、派生项目会话、Agent 会话与一次性码；删除凭据会级联清理 login_grants、github_cli_codes、github_app_states。
DELETE FROM credentials;
DELETE FROM github_login_states;
UPDATE agents SET revoked=1 WHERE revoked=0;
UPDATE sessions SET revoked=1 WHERE revoked=0;
SQL
```

   若恢复的是升级前备份，008 新表不存在，上述 SQL 已足够；若恢复的是含 008 的备份，再执行：

```sh
sql <<'SQL'
UPDATE hub_mcp_tokens SET revoked_at=COALESCE(revoked_at, UNIX_TIMESTAMP()*1000) WHERE revoked_at IS NULL;
SQL
```

   如升级前做过站长转让或停用，恢复后需核对 `github_hub_admin`、`hub_members.owner_guard`、`hub_owner_guard` 与 `hub_access_settings` 是否与备份时点一致；恢复库是升级前备份，008 新表不存在（`migrations` 只有 001–007），启动旧程序即可；若要直接启动新程序，`migrate()` 会重新创建 008 并回填（从备份时点的数据重新计算，回填后需重新对账）。
4. 恢复备份后，把第 2 步导出的 cutover 后变化（任务/消息/用户/ACL）作为人工回放清单：需要保留的用户在旧版需补 `hub_users` 并重新登录；任务/消息可用受控脚本回放或接受丢失；不要直接把新表行塞回旧库。
5. 启动旧程序（或按第 4 节重新走新程序引导/对账）；验证旧表计数与登录后开放访问。之后如需再次升级，回到第 1 节重新备份、迁移。

## 8. MCP 实时撤销核对（运维验证）

迁移/回退后若需验证 MCP 撤销链路（使用合成账号或隔离副本；真实站点用测试账号并在验证后吊销其令牌）：

1. 以某启用用户登录 Web，在「使用设置」创建用户级令牌（明文只显示一次，立即通过安全渠道保存或验证后吊销；不要记录到日志）。
2. 管理员在「我的仓库」把策略设为 `whitelist_only` 并确保该用户不在白名单/或加入黑名单，再用该令牌调用 `/mcp`：

```sh
# 只读发现：应在策略/名单撤销后返回 JSON-RPC error（HTTP 仍为 200）
curl -sS -i -H "Authorization: Bearer $USER_MCP_TOKEN" -H "Content-Type: application/json" \
  "$BASE/mcp" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_context","arguments":{"projectId":"<projectId>"}}}'
```

3. 预期错误映射（详见[access-model.md](access-model.md#错误映射与-resultiserror-的分界)）：移出白名单且不再满足 `min_role` → `-32030 MCP_REPO_ACCESS_REVOKED`；加入黑名单 → `-32031 MCP_REPO_BLACKLISTED`；`min_role` 高于用户角色 → `-32032 MCP_ROLE_TOO_LOW`；仓库暂停/退役 → `-32020 MCP_REPO_UNAVAILABLE`；停用账号（使用 `hub_mcp_tokens` 令牌）→ `-32010 MCP_ACCOUNT_DISABLED`；吊销/轮换/过期 → `-32001`/`-32002`；缺少在线会话的写工具 → `-32040 MCP_SESSION_REQUIRED`。HTTP 状态保持 `200`；只有传输层无效凭据返回 `401 UNAUTHENTICATED`（停用账号的裸项目会话凭据已随停用删除，也走该 401），畸形 JSON/JSON-RPC 返回 `400 INVALID`。
4. 核对 `hub_mcp_tokens` 只含 `digest`（64 位十六进制摘要），响应/审计/回执/日志不含明文令牌；`SELECT digest,token_id,scope,revoked_at FROM hub_mcp_tokens` 中摘要不应等于明文，也不要把摘要当令牌使用。

## 9. 兼容表与禁止操作

**绝对不能删除或改写的表/数据**：

- 旧准入兼容表：`hub_users`、`hub_repositories`、`hub_proofs`、`hub_policy`。回滚旧程序、`setup.existing()` 判定、旧 `list_hub_admissions` 与旧登录门禁都依赖它们；`new_only` 只是停止写入，不是废弃。
- 核心业务与身份表：`users`、`projects`、`members`、`repos`、`tasks`、`contracts`、`events`、`receipts`、`credentials`、`login_grants`、`agents`、`sessions`、`github_users`、`github_projects`、`github_hub_admin`、`github_audit`、`github_directory`、`github_app_links`、`github_hooks`、`github_pulls`、`github_checks`、`github_deliveries` 等既有表；回滚与历史保留都依赖它们。
- 008 新表：`hub_access_settings`、`hub_members`、`hub_owner_guard`、`hub_access_receipts`、`repo_access_policies`、`repo_access_entries`、`hub_mcp_tokens`、`hub_access_audit`。回滚窗口内同样保留，便于恢复双读/重新 cutover 与审计；不要用 `DROP TABLE`、`TRUNCATE`、`DELETE FROM hub_access_audit` 或 `down -v`。

**禁止操作**：

- 不要修改已应用的迁移文件（001–008）或手工改 `migrations` 校验和；不需要的变更写新迁移。
- 不要直接修改 `hub_members.role`/`enabled` 来绕过 API（会跳过审计、令牌吊销、`explicit_role` 与 `policy_epoch` 递增）；不要在 `new_only` 下手写 `hub_users`/`hub_repositories`/`hub_proofs` 期待新程序读取（`new_only` 已停用旧回退）。
- 不要在 `new_only` 期间 `PATCH /v1/site/settings` 试图关闭/打开回退（返回 `409 MIGRATION_NOT_READY`），回退只走 `rollback`。
- 不要在「我的仓库」之外直接写 `repo_access_entries`/`repo_access_policies`（会跳过 `policy_epoch`、审计与幂等回执）；不要删除 `hub_owner_guard` 行来“解除”站长（会破坏唯一约束）。
- 未来若确需清理兼容表或 `hub_access_*` 历史表：必须单独备份、维护者审批、审计保留窗口与回滚预案，不能与 008 回滚同一窗口执行。

## 10. 验收与演练

在隔离构建副本（Docker + MySQL 8.4）中验证迁移、回滚与 HTTP 行为：

```sh
# 迁移/回滚/回填/旧表保留（需 Docker）
node --test tests/access-migration.test.ts tests/access-model.test.ts tests/access-legacy.test.ts tests/access-lifecycle.test.ts
# MCP 实时撤销与安全用例（大部分用内存适配器；access-security.test.ts 含一个 MySQL 并发撤销用例，需 Docker）
node --test tests/access-mcp.test.ts tests/access-security.test.ts
```

- `tests/access-migration.test.ts` 覆盖：全新库默认 `approval`+未完成引导、旧库回填（仅未过期且四元组一致的证明）、幂等重跑、回填中断（`migration.backfill_failed`、`migrations` 无 008 行、`dual_read`/回退保留、旧表逐行不变）、`owner_guard` 外键/检查约束与 1062、`cutover` 门禁与 `rollback`、校验和变化拒绝启动。
- `tests/access-model.test.ts` 覆盖：仓库判定全角色/全阈值/关系覆盖；REST 引导、空状态、角色/启停/软删、转让竞态、策略/名单、`new_only` 下旧写返回 `CONFLICT`、对账与 cutover/rollback。
- `tests/access-legacy.test.ts` 覆盖：旧库双读回退、MCP 只认显式 ACL、cutover/rollback 保留旧数据；旧 `set_hub_user`/`set_hub_repository` 别名在 `dual_read` 可写、`new_only` 只读、回滚后恢复。
- `tests/access-lifecycle.test.ts` 覆盖：退役/解绑墓碑不出现在“我的仓库”、`canManagePolicy`/`canManageApp=false`、策略/名单写入返回 `404 REPO_NOT_FOUND`、有策略的暂停仓库仍可管理、重新绑定复用同一项目 UUID；`mcp.revoke` 审计记录令牌所有者（`subject_user_id`）、项目范围（`project_id`）与 `before`/`after` 状态（自主吊销与管理员代吊销已停用账号）；停用账号的登录凭据持续返回 `ACCOUNT_DISABLED`。
- `tests/access-mcp.test.ts` 与 `tests/access-security.test.ts` 覆盖：令牌摘要/一次明文、无正缓存、逐请求实时撤销映射（`-32001`/`-32002`/`-32010`/`-32020`/`-32030`/`-32031`/`-32032`/`-32040`）、HTTP 200/401/400 与 `result.isError` 分界、旧证明不授权 MCP、回执重放先鉴权、日志/审计/回执无明文、WebSocket 撤销关闭、MySQL 撤销竞态串行化。
- 其它验证命令见[github-login.md 的验证章节](github-login.md#验证)与 [README](../README.md#开发与验证)。
