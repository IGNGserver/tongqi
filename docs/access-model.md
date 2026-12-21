# 同契访问模式、站点角色与仓库规则（008）

迁移 `008_access_model.sql` 起，登录不再受旧数字允许名单限制：任何通过 GitHub 验证的用户都能登录并进入看板，实际可见与可操作范围由**访问模式**、**站点角色**和**仓库协作者访问规则**共同决定。本文说明这套模型的运行语义；REST 契约见 [v1.md](v1.md#访问模式与-rest008)，迁移与回滚操作见[008 迁移与回滚手册](access-model-runbook.md)，旧数字准入清单兼容见 [github-login.md](github-login.md)。

关键边界：

- 所有权限均由服务端判定。前端只根据 `/v1/session` 返回的 `capabilities` 与当前角色决定显示，不是权限边界。
- 站点角色（`hub_members.role`）与项目角色（`members.role`，来自 GitHub 协作者同步）是两套独立数据，不能互相替代。
- `hub_admin`/`owner` 管理站点与策略的权限不等于读取仓库数据的权限；读取仓库仍按仓库规则判定。
- 访问模式只影响**新登录的隐式角色**和**谁可以绑定新仓库**，不会改写既有角色、仓库绑定、黑名单/白名单、`members` 或会话。

## 三种访问模式

| 模式 | 中文 | 新 GitHub 登录（没有显式站点角色时） | 添加/绑定仓库 | 既有角色与仓库授权 |
|---|---|---|---|---|
| `public` | 公开模式 | 隐式 `user`（普通用户）；已有隐式 `guest` 在后续登录时升为 `user`，显式角色保留 | `user`、`hub_admin`、`owner` 可绑定自己拥有或担任 GitHub 仓库管理员的仓库 | 全部保留 |
| `approval` | 审批模式 | 隐式 `guest`（访客）；登录不被拒绝 | `user` 及以上可绑定自己的仓库；`guest` 不可绑定 | 全部保留；管理员可提权 |
| `private` | 纯私有 | 隐式 `guest`（访客）；登录不被拒绝 | 仅 `owner` 可绑定新仓库；`hub_admin` 可管理已绑定仓库的策略与名单，但不能绑定新仓库 | 全部保留；`private` 本身不撤销已有协作者 |

补充语义：

- **隐式与显式角色**：`hub_members.explicit_role` 区分两者。管理员通过用户管理修改角色会置 `explicit_role=1`；旧允许名单回填的 `user`、重复登录产生的角色为隐式。`public` 下后续登录只会把 `explicit_role=0` 的 `guest` 升为 `user`，不会降级显式 `guest`、隐式 `user`、`hub_admin` 或 `owner`。切换模式不会自动改写任何已有角色；例如从 `public` 切到 `approval` 后，既有隐式 `user` 仍是 `user`。
- **自动发现与绑定仓库**：在 GitHub 将同契应用安装到仓库后，Webhook（`installation.created` / `installation_repositories.added`）会在触发者（`sender`）已登录同契且满足当前模式 `canBind` 条件时自动完成初始化绑定与协作者同步；用户也可通过 `POST /v1/my/repos/sync`（或前端完成 `/github/setup` 回调/切回标签页时的自动触发）一键同步所有已安装且拥有 GitHub 管理权限的仓库。手动按 ID 绑定（`POST /v1/my/repos`）保留为折叠的高级回退入口，先检查站点角色与模式（`canBind`），再通过 GitHub 校验申请人是否为该仓库的 GitHub 所有者或具有 `admin` 权限的协作者；`private` 下 `owner` 也必须通过这项 GitHub 校验，不能绑定自己无管理权限的仓库。`guest` 在任何模式下都不能绑定新仓库。旧接口 `set_hub_repository allow=true` 在 `private` 下同样只允许 `owner`。绑定成功会复用同一仓库 ID 对应的项目 UUID（已退役墓碑会被重新激活）、把新仓库的 `min_role` 初始化为 `user`（旧库回填的仓库为 `whitelist_only`），并同步 GitHub 协作者角色；响应为 `201 {projectId,repo,status:"active",policy:{minRole:"user"}}`，目标已活跃或仍有策略时返回 `409 REPO_ALREADY_BOUND`。
- **解绑、退役与重新绑定**：解绑、转移与卸载由 GitHub 侧事件、目录对账或双读阶段的旧撤销接口处理；`new_only` 下旧撤销接口返回 `CONFLICT`。项目退役/解绑后保留项目 UUID、`tasks` 与历史，但删除策略与名单、吊销 MCP 令牌并清空 `members`/`github_projects` 的活跃状态，成为**退役墓碑**（`github_projects.status` 为 `paused`/`transfer` 且没有 `repo_access_policies` 行）。墓碑不出现在 `GET /v1/my/repos` 中，其 `canManagePolicy`/`canManageApp` 为 `false`；对墓碑写策略或黑白名单（`PATCH .../policy`、`GET/POST/DELETE .../allowlist`）返回 `404 REPO_NOT_FOUND`，不能用写策略的方式“复活”它。重新绑定只能走经过 GitHub 校验的 `POST /v1/my/repos`：校验通过后复用同一 `projectId`，重建策略、成员并恢复 `active`。有策略行的暂停/过期仓库（`checked_at` 过期或被目录对账暂停）不属于墓碑，仍会出现在仓库管理者/站点管理员的“我的仓库”中并可继续管理策略与名单（访问本身仍按 `REPO_UNAVAILABLE` 拒绝）。
- **模式切换**：`PATCH /v1/site/access-mode`，`hub_admin`/`owner` 可调用；首次安装的初始选择走 `POST /v1/onboarding/access-mode`（仅 `owner`）。切换在事务内更新设置、递增 `policy_epoch`（双读阶段同时递增 `hub_policy.epoch`）并写入 `hub_access_audit`（`site.setMode`/`site.onboarding`）。已有协作者不会因切到 `private` 自动失去访问；但提高 `min_role`、加黑名单或移除白名单会在下一次请求立即生效。任何 `hub_admin` 都能把站点切回 `public` 或离开 `private`，因此 `private` 是产品约束而非安全隔离边界，依赖可信站点管理员。
- **首次安装与迁移站点**：全新库运行 008 后初始行为 `approval`、`onboarding_complete=0`；首个注册应用的个人账号成为唯一 `owner`，必须在首次安装向导第 4 步或看板引导中选择初始模式，完成后 `onboarding_complete=1`，才能执行 cutover。有既有用户、项目、`github_hub_admin`、`hub_users` 或 `hub_repositories` 的旧库初始化为 `approval`、`onboarding_complete=1`，跳过模式引导；005 之前没有管理员但有数据的旧库由 `TONGQI_GH_BOOTSTRAP_ID` 在首次登录时建立 `owner`，也不要求重新引导。
- **登录与空状态不变量**：`finish_github_login` 始终绑定 `github_users`、按模式写入隐式角色并签发登录令牌，不再检查 `hub_users`，不会因“不在允许名单”返回 `FORBIDDEN`。没有任何可用仓库的已登录用户仍可访问看板：`GET /v1/session`、`GET /v1/repos` 返回 `200`，`repos=[]` 且带 `emptyState:{show:true,code:"NO_AUTHORIZED_REPOS",...}`；页面显示空状态和模式提示，不会因为仓库数为零而跳回登录页。只有凭据失效（`401 UNAUTHENTICATED`）、主动退出或账号被停用（`403 ACCOUNT_DISABLED`）才离开看板。

## 四种站点角色

站点角色保存在 `hub_members.role`，与项目角色 `members.role`（`owner`/`admin`/`developer`/`observer`，由 GitHub 协作者权限同步）相互独立。

| 角色 | 中文 | 说明 |
|---|---|---|
| `guest` | 访客 | 默认登录身份（`approval`/`private`）。可进入首页、使用设置，只能看到仓库规则允许的仓库；不能主动绑定新仓库。 |
| `user` | 普通用户 | 在 `public`/`approval` 下可绑定自己的仓库；可协作并参与获授权仓库；可管理自己拥有/管理仓库的策略和名单。 |
| `hub_admin` | 中枢管理员 | 可切换访问模式、管理非站长的角色与启停、管理任意已绑定仓库的策略与名单、查看用户与迁移状态、运行对账；不能修改站长顶级设置、不能转让站长、不能执行 cutover/rollback。 |
| `owner` | 站长 | 全站唯一。任意模式下都可发起绑定（仍须通过 GitHub 所有者/管理员校验）；拥有全部站点管理能力，包括站长顶级设置、迁移 cutover/rollback 与站长转让。不能被降级、停用或删除。 |

### 权限矩阵

`repo_owner` 指 GitHub 仓库归属账号本人（`github_projects.account_id` 等于其 GitHub 数字 ID）；`repo_admin` 指当前 `members` 行为 `owner` 或 `admin`（来自 GitHub 协作者同步）。这两个关系覆盖叠加在站点角色之上，不是站点角色。

| 操作 | `guest` | `user` | `hub_admin` | `owner` | 仓库所有者/管理员覆盖 |
|---|---:|---:|---:|---:|---:|
| 登录并进入看板 | 是 | 是 | 是 | 是 | 是 |
| 查看获授权仓库数据 / 经 MCP 协作 | 按仓库规则 | 按仓库规则 | 按仓库规则 | 按仓库规则 | 是（账号停用、仓库不可用除外） |
| 绑定新仓库（`POST /v1/my/repos`） | 否 | `public`/`approval` 可，且须 GitHub 所有者/admin 校验 | `public`/`approval` 可，且须 GitHub 所有者/admin 校验；`private` 否 | 任意模式可，且须 GitHub 所有者/admin 校验 | 不能替代站点角色；仍看站点角色与模式 |
| 管理某已绑定仓库的策略与黑白名单 | 否（除非仓库所有者/管理员覆盖） | 自己拥有/管理的仓库 | 任意已绑定仓库 | 任意已绑定仓库 | 是 |
| 修改访问模式 | 否 | 否 | 是 | 是 | 否 |
| 查看用户列表；改非站长角色/启停/软删除 | 否 | 否 | 是 | 是 | 否 |
| 查看迁移状态、运行对账 | 否 | 否 | 是 | 是 | 否 |
| 切换 `new_only` / 回退 `dual_read` | 否 | 否 | 否 | 是 | 否 |
| 修改站长顶级设置（`GET/PATCH /v1/site/settings`） | 否 | 否 | 否 | 是 | 否 |
| 转让站长 | 否 | 否 | 否 | 是 | 否 |
| 在 `dual_read` 使用旧 `set_hub_user` / `set_hub_repository` | 否 | 否 | 是 | 是 | 否 |
| 确认仓库转移 `confirm_github_transfer` / 全量刷新 `refresh_github` | 否 | 否 | 是 | 是 | 否 |
| 绕过仓库黑名单 / 提高 `min_role` 限制读取数据 | 否 | 否 | 否 | 否 | 是 |

### 站长唯一性与转让

- **唯一性**：`hub_members.owner_guard` 是生成列（`role='owner'` 时为 `1`，否则 `NULL`），`uq_hub_single_owner` 唯一索引允许多个 `NULL` 但只允许一个 `1`；`hub_owner_guard` 单行表以外键固定 `owner_guard=1`，`chk_owner_enabled` 禁止 `owner` 停用。数据库层因此拒绝第二个 owner、删除或降级当前 owner、停用 owner。
- **不可降级/停用/删除**：`PATCH /v1/site/users/:userId/role` 的请求体不接受 `owner`（传 `owner` 返回 `400 INVALID`）；对当前 owner 改角色返回 `400 OWNER_DEMOTION_FORBIDDEN`；`PATCH .../status {enabled:false}` 返回 `400 OWNER_DISABLE_FORBIDDEN`；`DELETE /v1/site/users/:id` 返回 `400 OWNER_DELETE_FORBIDDEN`。`DELETE` 是软停用（保留 `users`/`hub_members` 行与审计，避免旧回退路径复活身份），不是物理删除。
- **转让**：只有当前 `owner` 可调用 `POST /v1/site/ownership/transfer`，请求 `{targetUserId,requestId}`。目标必须存在且当前启用，不能是自己，否则 `400 INVALID`；非 owner 调用返回 `403 OWNER_REQUIRED`。服务端在单事务中锁定 `hub_owner_guard` 行与双方成员行，把受保护的 owner 行移动到目标用户，把原 owner 改为 `hub_admin`，同步 `github_hub_admin`，递增 `policy_epoch` 并写入 `site.transfer` 审计（`before:{actor:"owner",target:...}, after:{actor:"hub_admin",target:"owner"}`）；响应为 `{ownerUserId:<新站长>,targetUserId:<新站长>,transferredAt}`。并发转让在同一事务锁下只有一个成功，其余返回 `403 OWNER_REQUIRED`。转让后双方旧登录令牌在下一次请求即按新角色判定，无需重新登录；前端刷新会话即可看到新能力。
- **`hub_admin` 与 `owner` 的边界**：`hub_admin` 可做日常站点运营（模式、用户角色与启停、仓库策略/名单、对账、查看迁移状态），但所有“站长级”动作仅 `owner`：`POST /v1/onboarding/access-mode`、`GET/PATCH /v1/site/settings`、`POST /v1/site/ownership/transfer`、`POST /v1/site/migration/cutover`、`POST /v1/site/migration/rollback`。`hub_admin` 不能把自己提为 `owner`：角色接口的 `role` 枚举只有 `guest`/`user`/`hub_admin`，任何其他路径都不能创建第二个 owner，只能由当前 owner 转让。
- **停用与恢复**：停用（`enabled=false`）在一个事务内撤销该用户的 MCP 令牌、Agent、项目会话、派生登录授权与项目凭据；已签发的浏览器登录凭据保留到恢复前用于返回 `ACCOUNT_DISABLED`，恢复后旧令牌永久失效，必须重新登录。停用用户不会出现在旧回退路径中；被停用用户的 MCP 令牌即使尚未过期，也在下一次 `/mcp` 请求返回 `-32010 MCP_ACCOUNT_DISABLED`（同时 `revoked_at` 已写入）；裸项目会话凭据已随项目凭据删除，下一次 `/mcp` 返回 `401 UNAUTHENTICATED`。通过旧 `set_hub_user allow=false` 或目录移除（`removeUser`）撤销的用户会删除其登录凭据，旧登录令牌下一次请求返回 `401 UNAUTHENTICATED`（属于“注销全部登录”）；只有站点管理器的显式停用/软删除保留登录凭据行以持续回报 `403 ACCOUNT_DISABLED`。`DELETE`（软删除）与停用共用同一撤销逻辑，审计操作分别为 `site.delete`/`site.status`。管理员在站点管理中修改自己的角色或停用自己后，前端会立即刷新会话信息：前者更新导航与能力，后者切换到“账号已停用”页面。`PATCH /v1/site/settings` 的 `siteName` 只接受非空字符串（不能用空串清除名称）。
- **旧允许名单回填的隐式角色**：旧 `hub_users` 用户回填为隐式 `user`（`explicit_role=0`）；撤销旧邀请（`set_hub_user allow=false`）只把这类隐式 `user` 降回 `guest` 并写 `site.role` 审计，显式角色不变。`set_hub_user allow=true` 会把隐式 `guest` 升为隐式 `user`，同样不覆盖显式角色。

## 仓库协作者访问规则

每个已绑定项目可有一行 `repo_access_policies`（`min_role`）和若干 `repo_access_entries`（`project_id, github_id, list_kind ∈ {whitelist,blacklist}`）。`github_id` 是 GitHub 数字 ID；`user_id` 可空，表示尚未首次登录的待绑定账号，首次登录时由 `enroll` 回填。规则按项目隔离，一个仓库的黑名单不影响其他仓库。

`min_role` 的默认值分三种情况：建表列默认值为 `user`；旧库迁移回填为既有绑定写入 `whitelist_only`；`POST /v1/my/repos` 新绑定由 `bindRepository` 写入 `user`。`repoDecisions` 只在**没有任何策略行**时（如异常遗留或部分旧数据）把 `whitelist_only` 当作兜底，因此看到仓库“默认最严格”时先确认是否真的存在策略行。

### 判定顺序：黑名单 > 白名单 > 最低角色层级

服务端判定（`evaluateRepoAccess` 与 `repoDecisions`）严格按以下顺序执行；仓库的“有效状态”在 `github_projects.status='active'` 且 `checked_at` 在 15 分钟新鲜度窗口内才视为 `active`，否则按 `paused` 处理：

```text
roleRank(guest)=0, roleRank(user)=1, roleRank(hub_admin)=2, roleRank(owner)=3
enabled = github_users.active AND hub_members.enabled

if !user OR !enabled:                         DENY  ACCOUNT_DISABLED
if !bound OR repo.status != 'active':         DENY  REPO_UNAVAILABLE
if user.githubId == repo.accountId
   OR members.role ∈ ('owner','admin'):       ALLOW REPO_OWNER_OR_ADMIN
if blacklist entry (project, githubId):       DENY  REPO_BLACKLISTED
if whitelist entry (project, githubId):       ALLOW REPO_WHITELISTED
if min_role == 'whitelist_only':              DENY  REPO_WHITELIST_REQUIRED
if github_repo_collaborators (project, gid):  ALLOW REPO_COLLABORATOR
if roleRank(hubRole) >= roleRank(min_role):   ALLOW MIN_ROLE_MET
else:                                         DENY  HUB_ROLE_TOO_LOW
```

要点：

- **账号停用与仓库不可用优先于一切**：停用账号、未绑定/暂停/待转移/过期未校验的仓库，即使调用者是仓库所有者或管理员也拒绝。`REPO_UNAVAILABLE` 也用于目标项目不存在或 MCP 遇到已退役项目的令牌。
- **仓库所有者/管理员覆盖**：GitHub 仓库归属账号本人（`github_projects.account_id`）或当前 `members` 行为 `owner`/`admin` 的用户，始终保留该仓库的管理与访问权限，绕过黑名单、白名单与 `min_role`，但**不绕过**账号停用和仓库不可用。`members.role` 由目录同步按 GitHub 协作者权限写入：`admin`/`maintain` → `admin`，`push`/`triage` → `developer`；`admin` 与 `maintain` 都落入 `admin` 覆盖。仓库所有者/管理员关系不改变站点角色，也不使 `guest` 获得绑定新仓库的资格。
- **黑名单优先于白名单**：普通协作者同时存在于两个名单时被 `REPO_BLACKLISTED` 拦截；白名单优先于 `min_role`，包括 `guest` 和 `whitelist_only` 策略，被加入白名单的访客可直接访问。黑名单不拦截该仓库的 GitHub 所有者/管理员。
- **`min_role` 取值**：`whitelist_only`（除所有者/管理员外仅白名单可访问）、`guest`（所有已启用且未拉黑的登录用户）、`user`（`user`/`hub_admin`/`owner`）、`hub_admin`（`hub_admin`/`owner`）、`owner`（仅 `owner`）。`guest` 是最低门槛，不排除任何已启用登录用户；`whitelist_only` 是最严格门槛。
- **待登录数字 ID**：白名单/黑名单可预先填写尚未登录的 GitHub 数字 ID（`user_id IS NULL`）。未登录者没有有效凭据，无法访问；首次 GitHub 登录后，`enroll` 按模式赋予隐式角色并回填 `repo_access_entries.user_id`，随后按上述顺序判定。旧数字允许名单之外的新 GitHub 用户仍是合法 `guest` 或 `user`，只是不会自动获得任何 `whitelist_only` 仓库。
- **跨仓库隔离**：名单按 `project_id` 存储；把某用户加入仓库 A 的黑名单不会影响其在仓库 B 的访问。删除/退役项目时，其策略、名单与 MCP 令牌一并清理，历史任务与审计保留。
- **与旧证明/旧准入的关系**：`whitelist_only` 等新策略在 `dual_read` 阶段可与旧 `approvedMember` 回退共存，但仅限 HTTP/WebSocket/项目列表等旧读取路径；MCP 从不使用旧证明回退。旧回退仅在 `schema_phase='dual_read'` 且 `legacy_fallback_enabled=1`、策略未被显式更新（`repo_access_policies.updated_by IS NULL`）、存在当前 `members` 行、该用户未被 `repo.whitelist.remove` 审计移除、且旧 `hub_repositories` + `hub_users` + 未过期 `hub_proofs` 组合仍成立时，等价于一条白名单；黑名单与显式白名单仍先于旧回退判定。管理员通过 `PATCH .../policy` 显式更新过策略的仓库不再使用旧回退；移除协作者时目录同步会删除由旧证明导入的白名单（`created_by IS NULL`），管理员显式添加的名单保留。`new_only` 阶段不再读取旧证明；`cutover` 后所有路径只按新模型判定。

## 四区面板与角色可见性

看板导航分两组：“站点”固定包含 `首页`、`使用设置`，按条件显示 `我的仓库` 与 `站点管理`；“当前项目”组仅在用户有可用项目时显示，保留原有项目协作导航（项目总览、任务、改动冲突、依赖与约定、在线设备、消息与结论、项目设置）。

| 面板 | 内容 |
|---|---|
| **首页** | 身份条（问候、站点角色与访问模式徽标、GitHub ID 复制、刷新）；“我的可用仓库”卡片（状态、访问判定原因、搜索、分页加载更多）；空状态（`NO_AUTHORIZED_REPOS`、按模式/角色给出下一步提示、添加仓库或刷新入口、打开使用设置）；当前项目协作概览。 |
| **使用设置** | MCP 接入地址 `/mcp` 与实时鉴权说明；命令行一次性登录码（60 秒，供 `tongqi login --code-stdin` 兑换）；MCP 当前可访问仓库（只按显式 ACL 判定）；MCP 令牌管理（创建用户级/仓库级令牌、令牌名称与有效期、明文只显示一次并可隐藏、列表、轮换、吊销、分页加载更多）。 |
| **我的仓库** | 可管理仓库列表（`hub_admin`/`owner` 见全部未退役的已绑定仓库；其他角色见自己拥有或管理的仓库，含 GitHub 仓库所有者/管理员覆盖的 `guest`；退役/解绑墓碑不显示）；自动接入栏（前往 GitHub 安装/管理仓库、一键「从 GitHub 同步仓库」，安装完成后通过 Webhook、`/github/setup` 回调或切回标签页自动同步；折叠的「高级：手动按 ID 绑定」回退表单）；策略编辑器（优先级说明、`min_role`、白名单/黑名单分页、按 GitHub 数字 ID 添加/移除）；可选的 GitHub App PR 补同步连接。 |
| **站点管理** | 分类页签：访问模式（三模式选择与保存）；用户管理（搜索、按角色/状态筛选、非站长角色下拉、站长行锁定、启停、分页）；迁移与兼容（计数、旧回退状态、最近对账、运行对账；`new_only`/`dual_read` 切换按钮仅 `owner` 可见，`hub_admin` 只看到“仅限站长操作”提示）；站长设置（仅 `owner`：站点名称、双读阶段可调的旧允许名单回退开关、兼容表与环境变量提示、站长转让卡片）。 |

可见性规则：

- `guest`：`首页` + `使用设置`；仅当 `GET /v1/my/repos` 返回非空（即通过 GitHub 仓库所有者/管理员覆盖实际管理至少一个仓库）时显示 `我的仓库`；看不到 `站点管理`。
- `user`：`首页` + `使用设置` + `我的仓库`；看不到 `站点管理`。
- `hub_admin`：四区全部可见，但 `站点管理` 中没有“站长设置”页签，迁移页签不显示切换/回退按钮。
- `owner`：四区全部可见，`站点管理` 额外有“站长设置”页签（顶级设置与转让）。
- 直接访问未授权接口时服务端仍会拒绝：`guest`/`user` 调 `/v1/site/*` 返回 `403 SITE_ADMIN_REQUIRED`（站长专属操作返回 `403 OWNER_REQUIRED`）；`guest` 无管理仓库时 `GET /v1/my/repos` 返回 `403 FORBIDDEN`；`POST /v1/my/repos` 按模式返回 `403 MODE_REPO_ADD_FORBIDDEN` 或 `403 GITHUB_OWNER_REQUIRED`。

其他前端约定：

- **全新站点引导**：`onboarding.required=true` 且 `capabilities.canCompleteOnboarding=true` 的站长登录后，看板先显示“选择站点初始访问模式”卡片（导航隐藏），选择并提交 `POST /v1/onboarding/access-mode` 后进入四区面板并刷新会话。其他角色在该窗口内不显示引导卡片，按当前模式进入看板。
- **已登录空状态不变量**：任何已认证用户（包括零仓库的 `guest`）都停留在看板并看到首页空状态；前端只在 `401 UNAUTHENTICATED` 或主动退出时清除登录，账号停用显示独立的“账号已停用”页面（提示全部会话与 MCP 令牌已失效），不会因仓库列表为空跳回登录页。
- **保留「上一步」**：首次安装向导在“注册 GitHub 应用”与“确认管理员账号”步骤保留带左箭头的「上一步」按钮（分别退出安装会话回到验证口令、或清除待确认应用配置后重新注册）；“选择访问模式”是最后一步。`我的仓库` 的三步绑定引导在第 2、3 步保留「上一步」，回退时保留已填写的仓库名、安装 ID、仓库 ID 草稿。
- **浅色/深色与移动端**：顶栏与安装向导均提供浅色/深色主题切换（`html[data-theme]`）；布局在 375px 宽度下不产生页面级横向滚动，宽表格通过自身滚动容器承载，四区面板与安装向导步骤均按移动端适配。浏览器端到端用例覆盖 1280px 与 375×812、浅色与深色组合及无页面错误。

## MCP 令牌与实时撤销

### 令牌模型

- `hub_mcp_tokens` 保存 `token_id`、`digest`（明文令牌的 SHA-256 十六进制，唯一）、`user_id`、`scope`（`user`/`repo`）、`project_id`（`user` 必为 `NULL`，`repo` 必填，由 `CHECK` 约束）、`label`、`created_at`、`last_used_at`、`expires_at`、`revoked_at`、`generation`。
- 明文令牌是 32 字节随机数的 base64url 编码，只在 `POST /v1/settings/mcp/tokens` 或 `POST .../:tokenId/rotate` 的 `201` 响应中返回一次；数据库、`hub_access_receipts`、`hub_access_audit` 与错误信息只出现令牌 ID、标签、作用域、时间等元数据，不保存明文或摘要。相同 `requestId` 重放创建请求只返回非秘密元数据，不重发明文。
- **用户级令牌**（`scope=user`，`project_id=NULL`）：可跨仓库使用；每次调用以工具参数里的 `projectId` 为目标实时计算该用户当前可访问的仓库集合，不能枚举或访问未授权仓库。可直接创建，用于无会话只读发现。
- **仓库级令牌**（`scope=repo`）：绑定单个 `project_id`；创建时必须当前通过该仓库的实时访问判定，并存在该仓库的有效项目会话（`sessions.seen` 在 90 秒内，人类会话登录授权或 Agent 会话有效）。它是便捷作用域，不是权限快照；目标仓库退役后 `generation=-1`，即使项目后续重新绑定，旧令牌也永久不可用。
- **轮换**：`POST .../:tokenId/rotate` 原子地把旧令牌 `revoked_at` 置为当前时间并插入 `generation+1` 的新令牌；旧令牌立即返回 `-32001`。非令牌所有者调用返回 `404 TOKEN_NOT_FOUND`。轮换会重新执行签发前校验：仓库级令牌轮换时若已失去仓库访问或不存在在线会话，分别返回 `403 REPO_ACCESS_DENIED` / `MCP_SESSION_REQUIRED`（旧令牌尚未被替换，可恢复权限后重试）；已吊销或已过期的令牌轮换返回 `409 CONFLICT`。
- **吊销**：`DELETE .../:tokenId` 写入 `revoked_at`；所有者可吊销自己的令牌；`hub_admin`/`owner` 仅可代吊销**已停用账号**的令牌（对启用账号代吊销返回 `404 TOKEN_NOT_FOUND`）；重复吊销保持幂等并返回原 `revokedAt`。停用账号时同一事务自动吊销其全部令牌。

### 每次请求实时鉴权（无正缓存）

`/mcp` 接受两类 Bearer：`hub_mcp_tokens` 中的 MCP 令牌明文，或既有项目会话凭据（`credentials.session_id IS NOT NULL`，兼容旧客户端与 `tongqi mcp` 代理）。每次请求——包括 `initialize`、`tools/list`、`ping`、`tools/call`、通知和未知方法——都在一个新的数据库事务中重新解析凭据并判定，**不存在访问决策缓存、JWT 声明、旧证明或 `tools/list` 预授权**：

1. 锁定设置行（共享锁）与目标项目行/策略行（更新锁），与策略/角色/名单/令牌写入串行化；并发撤销提交后，后续请求必然看到新状态。
2. 按摘要解析 Bearer：先查 `hub_mcp_tokens`（加锁），否则查 `credentials` 中带 `session_id` 的会话凭据。未找到有效凭据（或旧会话凭据已失效）返回传输层 `401 UNAUTHENTICATED`。
3. 加载当前 `hub_members` 角色、`github_users.active` 与 `hub_members.enabled`；停用账号返回 `-32010 MCP_ACCOUNT_DISABLED`。注意：账号停用时项目会话凭据随会话一起删除，因此**裸项目会话 Bearer** 在停用后的下一次 `/mcp` 请求会因凭据不存在返回传输层 `401 UNAUTHENTICATED`；只有 `hub_mcp_tokens` 签发的用户级/仓库级令牌返回 `-32010`。两者都不会放行工具调用。
4. 对 MCP 令牌依次检查：仓库退役（`generation=-1` → `-32020`）、已吊销（`-32001`）、已过期（`-32002`）；通过后更新 `last_used_at`。
5. 确定目标项目：仓库级令牌固定为其 `project_id`；用户级令牌取 `tools/call` 参数中的 `projectId`。仓库级令牌调用其他仓库的工具返回 `-32030 MCP_REPO_ACCESS_REVOKED`。
6. 读取当前 `members`（仓库所有者/管理员覆盖）、黑名单、白名单与 `min_role`，按上节规则判定；**MCP 从不回退到 `hub_proofs`/旧 `approvedMember`**，因此旧证明过期或 `hub_policy.epoch` 变化不会放行，`schema_phase` 为 `dual_read` 时也一样。判定失败映射为稳定错误码（见下）。对需要会话的写操作，随后才解析 `params.auth.sessionToken` 并检查会话归属、有效性与 90 秒在线窗口。
7. 只有以上全部通过才分发工具；带 `requestId` 的写操作在这一步之后才检查回执，**撤销后的重试不会命中旧回执**。

### 会话规则（MCP 令牌调用 `tools/call`）

MCP 工具保留既有协作会话语义。使用 MCP 令牌时，可在 `params.auth = {"sessionToken":"<项目会话 token>"}` 提供目标仓库的会话凭据；仓库级令牌创建时记录的会话不会自动带入后续调用。

- **只读发现工具**（`get_context`、`get_updates`、`check_conflicts`）：没有会话凭据、会话凭据失效或会话已超过 90 秒离线时，以无会话范围执行（`sessionId=null`，只读广播/发现）；提供有效且在线（90 秒内）的会话凭据时按该会话范围执行。提供其他用户或其他项目的会话凭据不会提权，也不会报错，直接按无会话范围处理。
- **`heartbeat`**：必须提供目标仓库的有效会话凭据；会话可以已超过 90 秒离线（`heartbeat` 本身就是恢复/续期入口），服务端校验会话未被撤销、Agent 未撤销、人类登录授权未过期后把 `seen` 更新为当前时间。缺少或无效会话凭据返回 `-32040 MCP_SESSION_REQUIRED`。
- **其他协作写入与会话操作**（`start_task`、`claim_task`、`handoff_task`、`update_scope`、`send_message`、`open_session` 等）：必须提供目标仓库的**在线**（`seen` 在 90 秒内）且有效的会话凭据，否则返回 `-32040 MCP_SESSION_REQUIRED`。`open_session` 等操作仍按原规则要求人类登录或 Agent 会话身份，MCP 令牌本身不能代替项目会话。
- 旧的项目会话 Bearer（不经 `hub_mcp_tokens`）保留原有会话语义：目标仓库固定为该会话所属项目，会话必须有效；离线的项目会话调用写工具时沿用旧 `STALE_SESSION` 业务错误（`result.isError=true`，不走 `-32040`；`heartbeat` 仍可续期），会话被撤销/凭据失效返回传输层 `401`，仓库访问被撤销返回对应 `-320xx`。MCP 令牌调用则按上表在写工具缺少在线会话时返回 `-32040 MCP_SESSION_REQUIRED`。

### 错误映射与 `result.isError` 的分界

认证、吊销、权限拒绝使用 JSON-RPC 原生 `error` 成员；HTTP `/mcp` 对合法 JSON-RPC 请求仍返回 `200`。`error.data.code` 为稳定字符串，`message` 不含令牌、GitHub 数字 ID 或其他敏感值：

| JSON-RPC `error.code` | `data.code` | 触发场景 |
|---:|---|---|
| `-32001` | `MCP_TOKEN_REVOKED` | 令牌被吊销、轮换、账号停用/删除时已吊销（重新启用后仍保持吊销）、代吊销 |
| `-32002` | `MCP_TOKEN_EXPIRED` | 令牌 `expires_at` 已到 |
| `-32010` | `MCP_ACCOUNT_DISABLED` | `github_users.active=0` 或 `hub_members.enabled=0` |
| `-32020` | `MCP_REPO_UNAVAILABLE` | 目标仓库暂停/待转移/过期未校验/未绑定/不存在（含用户级令牌指定未知 `projectId`），或仓库级令牌对应的项目已退役 |
| `-32030` | `MCP_REPO_ACCESS_REVOKED` | 仓库级令牌调用其他项目的工具、需白名单但不在白名单、其他访问拒绝的兜底 |
| `-32031` | `MCP_REPO_BLACKLISTED` | 普通协作者被目标仓库黑名单拦截（仓库所有者/管理员覆盖除外） |
| `-32032` | `MCP_ROLE_TOO_LOW` | 站点角色低于仓库 `min_role` 要求（含角色被降级后不再满足策略） |
| `-32040` | `MCP_SESSION_REQUIRED` | 写操作/心跳缺少有效会话凭据，或会话超过 90 秒离线且不是只读发现/续期 |
| `-32602` | 无（`message` 为 `Unknown tool` / `Invalid auth envelope`） | 未知工具名或 `params.auth` 结构非法（先完成身份鉴权再返回） |
| `-32601` | 无 | 未知 JSON-RPC 方法 |

边界说明：

- **业务失败保持 `result.isError=true`**：工具参数校验失败（`INVALID`）、任务不存在（`NOT_FOUND`）、`CONFLICT` 等非认证/吊销/权限拒绝错误，仍放在 `result.content[0].text` 的 `{"error":{"code","message"}}` 中并置 `isError:true`，兼容现有 CLI/适配器。`result.isError=false` 表示工具成功执行。
- **传输层失败**：`/mcp` 缺少 Bearer、Bearer 不是有效 MCP 令牌/会话凭据（含旧会话凭据已被删除）返回 HTTP `401` 与 `{"error":{"code":"UNAUTHENTICATED","message":"UNAUTHENTICATED"}}`；请求体不是合法 JSON 或不是合法 JSON-RPC 2.0 对象返回 HTTP `400 INVALID`。
- **通知与空响应**：没有 `id` 的 JSON-RPC 通知（如 `notifications/initialized`）通过鉴权后返回 HTTP `202` 空响应；带 `id` 的未知方法返回 `-32601`。
- **日志与审计**：错误日志只记录工具名等非敏感信息；`hub_access_audit` 中令牌相关记录只含 `tokenId`、`scope`、`projectId`、令牌所有者（`subject_user_id`）与变更前后状态（`mcp.revoke` 记录 `before:"active"|"revoked"`、`after:"revoked"`，管理员的代吊销指向被吊销令牌的所有者），不含明文、摘要、OAuth 码或私钥。

### 常见撤销场景与下一次请求结果

| 变更（已提交） | 下一次 `/mcp` 请求结果 |
|---|---|
| 从白名单移除且策略为 `whitelist_only`，或移除后不再满足 `min_role` | `-32030 MCP_REPO_ACCESS_REVOKED`；若仍满足 `min_role`（如 `guest`/`user` 且角色足够）则继续允许 |
| 加入仓库黑名单（非仓库所有者/管理员） | `-32031 MCP_REPO_BLACKLISTED`；仓库所有者/管理员覆盖仍允许 |
| 提高 `min_role` 到高于用户站点角色 | `-32032 MCP_ROLE_TOO_LOW` |
| 站点角色被降为 `guest`，仓库要求 `user` 及以上 | `-32032 MCP_ROLE_TOO_LOW`；若策略为 `guest` 或白名单仍可访问 |
| 仓库暂停、待转移、未校验超时、解绑/退役 | `-32020 MCP_REPO_UNAVAILABLE` |
| 账号被停用 | 令牌请求返回 `-32010 MCP_ACCOUNT_DISABLED`（`revoked_at` 同时写入）；重新启用后旧令牌为 `-32001 MCP_TOKEN_REVOKED`，需重新登录并新建令牌。裸项目会话凭据已随停用删除，返回 `401 UNAUTHENTICATED`；需重新登录后开会话 |
| 令牌轮换/吊销 | 轮换后的旧令牌与已吊销令牌返回 `-32001`；过期返回 `-32002` |
| 写操作缺少有效/在线会话 | `-32040 MCP_SESSION_REQUIRED`；只读发现仍可无会话执行，`heartbeat` 可用离线但有效的会话续期 |
| 带 `requestId` 的成功写入被回放，但权限已撤销 | 先鉴权后查回执，因此返回对应的 `-320xx`，不会返回旧结果 |
| WebSocket `/ws` 订阅期间仓库访问被撤销 | 下一次约 500ms 内的轮询返回 `403 FORBIDDEN`，连接以 `4403` 关闭；登录失效以 `4401` 关闭 |

旧别名与兼容：`start_github_app`/`connect_github_app` 与 `POST /v1/my/repos/:projectId/github-app/start|callback` 共用一次性状态与权限检查；旧 `list_hub_admissions` 只读保留。旧 `set_hub_user`/`set_hub_repository` 是**受信管理员的兼容审批路径**：在 `dual_read` 下继续写旧准入表并同步新模型影响（见 [github-login.md](github-login.md)），但 `set_hub_repository allow=true` 只信任管理员在站外核验的归属/安装/仓库数字 ID，**不会**像 `POST /v1/my/repos` 那样重新向 GitHub 校验调用者是否为仓库所有者/管理员；`private` 下仅 `owner` 可调用（`hub_admin` 返回 `403 MODE_REPO_ADD_FORBIDDEN`），`public`/`approval` 下 `hub_admin`/`owner` 可调用；`new_only` 下这些写入返回 `409 CONFLICT`。在 `new_only` 阶段或对安全敏感的环境，应优先使用经过 GitHub 校验的 `POST /v1/my/repos` 绑定流程。
