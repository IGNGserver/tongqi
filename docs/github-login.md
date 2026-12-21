# 同契 GitHub 登录、项目同步与迁移

本版新增迁移 `008_access_model.sql`：三种访问模式（`public` 公开模式、`approval` 审批模式、`private` 纯私有）、四种站点角色（`guest` 访客、`user` 普通用户、`hub_admin` 中枢管理员、`owner` 站长）、仓库黑名单/白名单与 `min_role`、单站长约束、MCP 令牌与访问审计；迁移 `007_hub_setup.sql` 继续保存安装进度和加密的 App 配置。模型语义见[访问模式、站点角色与仓库规则](access-model.md)，迁移、对账、cutover 与回滚操作见[008 迁移与回滚手册](access-model-runbook.md)。008 对旧库保留 `approval` 兼容默认、已知用户与旧证明可见性，只把未过期且归属/安装/账号/旧邀请均匹配的旧证明回填为白名单。旧文档中有关密码、手动创建项目、添加仓库和分配角色的操作在本版本停用；旧准入清单接口保留兼容。已通过只读 JSON 配置的实例保留原有登录与准入，请直接阅读[原有配置](#原有配置)。

## 首次安装

使用全新的专用数据库。版本包执行 `sh ./init-env.sh`，外部 MySQL 加参数 `external`。源码构建副本使用 `sh deploy/release/init-env.sh`。脚本在当前目录创建私有 `.env` 或 `.env.external`，不会覆盖原文件。部署后按以下顺序操作。

1. **检查访问地址。** 在受信任的 HTTPS 域名根路径打开 Web。反向代理保留原始 Host、Origin、签名头、请求正文和 WebSocket 升级头。让浏览器能返回同源 `/github/manifest` 与 `/github/callback`，让 GitHub 能向 `/hooks/github/app` 投递。代理、监控和错误追踪均应关闭回调查询串、请求头、请求体和响应体日志。避免录屏和公开调试输出。
2. **验证部署者。** 仅在可信设备的私有编辑器中查看环境文件，将 `TONGQI_SETUP_TOKEN` 的值填入本站向导。不要把文件、密钥或 `docker compose config` 展开内容发给他人。安装授权仅在当前页面内存中保留，有效期 30 分钟。未取得部署者授权的访客无法启动注册或认领本站。
3. **注册 GitHub App。** 用将担任站长的个人账号登录 GitHub，保留同契标签页，在新窗口按 [GitHub Manifest 流程](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)确认名称、只读权限和回调地址，在 10 分钟内返回。服务端向 GitHub 兑换并加密保存凭据，无需手动复制 App 私钥或客户端密钥。
4. **核对注册人并登录。** 返回原标签页，用同一个人账号完成 GitHub 授权。中枢核对 GitHub 返回的个人所有者数字 ID 和本次 OAuth 的用户数字 ID，相同才完成配置、建立唯一的站长绑定并登录。向导只接受个人名下新注册的 App。组织名和组织 ID 不能证明是哪位个人完成了注册。组织仓库仍能安装这个公开 App，已有组织名下的 App 可继续用下文的只读配置。
5. **进入中枢。** 全新站点的向导第 4 步为「选择站点访问模式」：选择 `public`/`approval`/`private` 之一后点击「保存访问模式并进入工作台」；已有数据的旧库或只读配置站点直接点击「进入工作台」。进入后首页身份条应显示“站长”和当前访问模式；仓库的 GitHub 所有者/管理员可在「我的仓库」按三步引导绑定仓库（`guest` 不能绑定）。可在「站点管理」调整模式、用户角色/启停、仓库策略与迁移；也可按旧版“管理本站准入”邀请成员和批准仓库。完成后向导关闭，可移除环境文件中的 `TONGQI_SETUP_TOKEN` 并按原参数重新运行 Compose 的 `up`。**保留服务端 `TONGQI_SETUP_KEY` 并与数据库分开备份**，重启、升级和恢复时都需要它。不要再次挂载 JSON 配置。

### 安装口令、会话与重启

- `TONGQI_SETUP_TOKEN` 是部署者在安装完成前使用的口令。每次成功验证只保留最新页面的安装授权。刷新后重输口令，选择「返回验证部署」会撤销本次会话。要撤回或更换口令，更新环境文件并用相同 Compose 参数重新创建所有 server 实例。旧页面不能再继续。完成绑定后，即便保留原口令也无法再次安装。
- 在 GitHub 注册后，需等同契显示「确认中枢管理员」才表示凭据已由服务端加密保存。在原 HTTPS 地址重试或重启可恢复这一步。待确认配置从兑换成功起有效 **24 小时**，重新输入口令不会延长。到期立即停止接受验证，服务启动、每小时维护或下次验证部署者时清除这份密文。已确认的 App 不受这个期限影响。
- `TONGQI_SETUP_KEY` 只给 server，用于加密配置。已有待确认或正式配置时，缺少密钥、换错密钥或密文损坏会阻止启动。恢复匹配的备份和密钥后再启动。已采用只读 JSON 的实例即使尚无用户，后续移除挂载也不会重新开放向导。

### 卡住时如何处理

| 状况 | 处理 |
|---|---|
| HTTPS 或密钥检查未通过 | 先检查域名、证书与代理转发。确认 server 容器获得 `TONGQI_SETUP_TOKEN` 和 `TONGQI_SETUP_KEY` 两个互不相同的 64 字符十六进制值。已有环境文件不会自动补字段。仅在从未启动注册的空库上，用密钥管理器分别生成两个 32 字节随机数，按十六进制格式填写缺项。用原参数重新运行 Compose 的 `up`，回到向导重新检查。 |
| 关闭窗口、取消授权、回调超时或账号不符 | 回到原标签页，选择「停止等待」作废本次挑战，再重新发起未完成的步骤。刷新或授权失效后在原 HTTPS 地址重新输入安装口令。已有待确认的注册时，用登记的个人账号继续登录，无需再建 App。 |
| GitHub 已创建应用，同契却没有显示待确认信息 | 先回到原站点刷新，重新验证安装口令。若仍停在「注册应用」，说明本站没有可恢复的凭据。核实 GitHub 中的应用后清理误建项，再从向导重新发起。不要复制回调链接、私钥或授权码。 |
| 完成登录时网络中断 | 刷新页面。若已显示正常登录页，用注册应用的个人账号重新登录，核对站长身份。若仍是向导，重新验证口令后继续。 |
| 需要更换注册人或注册名称冲突 | 命名冲突时在 GitHub 修改名称。已进入账号核对步骤时，选择「上一步」清除待确认的注册并重新注册。在 GitHub 侧核实并自行处理之前创建的 App，避免重复使用名称。清除本地待确认记录不会删除 GitHub 上的 App。 |
| 已有用户或项目、旧配置缺失或凭据解密失败 | 恢复原 JSON 文件或与当前数据库匹配的服务端密钥。不要清空数据库、重新生成密钥或尝试通过向导更换站长。 |

## 独立站点与准入

每个站点独占一套数据库、密钥和 GitHub.com App。跨个人与组织使用时，运营者选择 [Public 可见性](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private)，无需上架 Marketplace。任何人都可能在 GitHub 端安装。008 起任何通过 GitHub 验证的用户都可登录并进入看板，实际可见范围由访问模式、站点角色与仓库 ACL 决定：`public` 公开模式让新登录用户成为隐式 `user`，`approval` 审批模式与 `private` 纯私有让新登录用户成为隐式 `guest`；既有显式角色、仓库授权与 GitHub 协作者关系在模式切换时保持不变。旧的数字 ID 准入清单继续兼容，已存在于 `hub_users` 的用户成为隐式 `user`，其余已知用户成为 `guest`。数据库里已有其他 App 的准入时，服务拒绝启动。不要把同一个 App 给多个站点共用。三种模式、四种角色、仓库判定顺序、四区面板与 MCP 实时撤销详见[访问模式、站点角色与仓库规则](access-model.md)。

1. 站长（`owner`）在全新站点首次引导（向导第 4 步或看板引导）选择初始访问模式，之后由 `hub_admin`/`owner` 在「站点管理 → 访问模式」或 `PATCH /v1/site/access-mode` 调整；`private` 模式仅 `owner` 可绑定新仓库（`hub_admin` 可管理已绑定仓库的策略与名单，但不能绑定新仓库）。`owner` 唯一且不可被降级、停用或删除；只能由当前 `owner` 在「站点管理 → 站长设置」或 `POST /v1/site/ownership/transfer` 转让，转让后原站长变为 `hub_admin`。`hub_admin` 可管理访问模式、非站长角色与启停、任意已绑定仓库的策略与名单、查看迁移状态与对账；站长顶级设置、cutover/rollback 与转让仅 `owner` 可操作。站点角色与仓库协作者权限解耦：`hub_admin`/`owner` 不因站点角色自动读取仓库数据；仓库 GitHub 所有者/管理员覆盖始终保留管理访问（账号停用、仓库不可用除外）。仓库访问按**黑名单 > 白名单 > 最低角色层级**判定，`min_role` 取 `whitelist_only`（最严格）、`guest`、`user`、`hub_admin`、`owner`；白名单优先于 `min_role`，黑名单优先于白名单，普通协作者同时在两名单中被拦截；新绑定默认 `min_role=user`，旧库回填的仓库为 `whitelist_only`。旧版“管理本站准入”仍可邀请数字 ID、批准仓库（`dual_read` 下；`new_only` 下旧写入返回 `CONFLICT`），效果等同于隐式 `user`/仓库白名单；它是受信管理员在站外核验的兼容审批路径，不会重新向 GitHub 校验调用者是否为仓库所有者/管理员，`private` 下仅 `owner` 可批准新仓库。需要精细控制或 GitHub 校验时使用「我的仓库」的策略、黑名单与白名单。未获邀请的普通 GitHub 用户仍可登录，但在 `approval`/`private` 下是 `guest`，只能看到仓库规则允许的仓库。
2. 个人仓库所有者或组织管理员点击「选择仓库并安装 GitHub App」，选择目标账号和 Only select repositories。申请组织 Members 需要组织所有者处理首次安装。具体审批依 [GitHub 组织策略](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party)。普通成员无需安装。不要交付任何密钥。
3. 仓库管理者可在「我的仓库 → 绑定新仓库」按三步引导填写仓库全名、安装 ID、仓库 ID 直接绑定：服务端通过 GitHub App 校验申请人是该仓库的 GitHub 所有者或具有 `admin` 权限，且不信任客户端提供的归属 ID；`public`/`approval` 下 `user` 及以上可绑定，`private` 下仅 `owner` 可绑定，`guest` 任何模式都不能绑定；新绑定默认 `min_role=user`，复用同一仓库 ID 对应的项目 UUID。安装 ID 可在 GitHub 安装设置页面核对，仓库管理者可用自己的已认证终端运行 `gh api repos/OWNER/REPO --jq '[.owner.id,.id]'` 查看归属和仓库 ID，个人运行 `gh api user --jq .id` 核对本人 ID。也可沿用旧版逐仓批准流程：仓库管理者通过可信渠道提交安装 ID、归属账号 ID、仓库 ID，运营者核对后用 `set_hub_repository` 逐仓批准，安装与具体仓库在同一条记录中生效；没有全账号通配授权，新增仓库、重装换 ID 都要分别审核，更换绑定需先撤销旧批准。被移除/转移/卸载退役的项目保留 UUID 与历史，成为无策略的墓碑：不出现在「我的仓库」、写策略/名单返回 `404 REPO_NOT_FOUND`，不能通过写策略恢复；重新验证绑定会复用同一项目 UUID，或通过 `confirm_github_transfer` 完成转移确认。
4. 管理员点击「重新同步 GitHub 权限」（`refresh_github`）。成员以自己的账号重新登录。启用 SAML 的组织先建立有效 SSO 会话。登录仅临时使用用户令牌，按已批准的安装核验 [用户实际可访问的仓库](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-user-access-token)。核验成功的个人证明最多有效 8 小时，与目录检查分开计时。`dual_read` 阶段旧证明仍作为 HTTP REST/旧读取路径的兼容回退：仅当新策略未被显式更新（`updated_by IS NULL`）、存在当前 `members` 行、未被 `repo.whitelist.remove` 审计移除，且旧 `hub_repositories` + `hub_users` + 未过期 `hub_proofs` 组合成立时，等价于一条白名单；证明过期且没有新 ACL 授权时该仓库不可见。MCP 请求只认站点角色、仓库策略与黑白名单，从不回退旧证明；`cutover` 后所有路径均只认显式 ACL。CLI 换码、心跳和目录刷新不会续期旧证明。
5. 撤销成员范围仍影响对应归属；`set_hub_user allow=false` 会撤销该归属下的旧证明/导入白名单，并仅把由旧清单派生的隐式 `user` 降为 `guest`，显式站点角色不变。普通用户失去最后一个范围后注销全部登录和未兑换的码。撤销仓库会退役项目、撤销项目凭据与集成，保留任务、消息、历史和 UUID；008 的仓库策略、白名单、成员与 MCP 令牌同时清理，项目成为保留 UUID 的墓碑，只能经 GitHub 校验重新绑定恢复。停用整个安装需逐条撤销该安装下的仓库，或在 GitHub 卸载。管理员可以管理本站清单和确认转移，但查看项目也要满足同一套角色和 GitHub 权限检查。

旧准入清单仍由 `hub_admin`/`owner` 维护；GitHub 端安装、组织审批和协作者管理均由各自管理者操作。008 起站内还可维护访问模式、站点角色、仓库策略与黑白名单；GitHub 协作者关系仍由 GitHub 端管理，目录对账会把失权反映为 `members` 移除。当前版本没有站内委托审批或自动邀请。服务器和数据库运维者仍有基础设施级访问能力。请勿接入无法接受这一信任边界的仓库。

## 008 访问模型、迁移与回滚

完整操作步骤（预检、备份、启动迁移行为、SQL 校验、对账、cutover、回滚与旧版程序回退）见[008 迁移与回滚手册](access-model-runbook.md)；模式、角色、仓库规则、面板与 MCP 撤销语义见[访问模式、站点角色与仓库规则](access-model.md)。

- **首次安装与旧库默认**：008 的初始设置行固定写入 `approval`。全新库 `onboarding_complete=0`，首个注册应用的个人账号成为唯一 `owner` 后，必须在首次安装向导第 4 步或看板引导（`POST /v1/onboarding/access-mode`）选择模式，完成后才允许 cutover。已有 `users`、`projects`、`github_hub_admin`、`hub_users` 或 `hub_repositories` 任一数据的旧库标记 `onboarding_complete=1`，默认 `approval`，跳过模式引导；旧 `github_hub_admin` 成为唯一 `owner`。005 之前没有管理员但有数据的旧库，在迁移 008 后仍可通过 `TONGQI_GH_BOOTSTRAP_ID` 首次登录建立 `owner`（要求当前无 `owner` 且无 `github_hub_admin`），不要求重新引导。
- **回填范围**：只把 `expires > now`、且 `github_projects`/`hub_repositories`/`hub_proofs`/`hub_users` 的归属/安装/账号/旧邀请四元组全部匹配的旧证明回填为 `repo_access_entries` 白名单（`created_by IS NULL`）；跨账号、错安装、过期证明（含恰好等于迁移毫秒）不回填；不创建黑名单。旧 `hub_users` 对应 `github_users` 获隐式 `user`（`explicit_role=0`），其它已知 GitHub 用户获 `guest`；仅数字 ID、尚未登录的旧账号不生成成员行，但其有效证明会回填为 `user_id IS NULL` 的白名单；历史用户、项目、任务、消息与旧表行保留。重复执行/中断重跑幂等。回填失败时日志输出 `migration.backfill_failed`、写同操作审计、不写 `migrations` 行，服务仍以 `dual_read` 与旧回退启动；修复后重启重试。对账要求 `owners=1`、`missingUsers=0`、`missingPolicies=0`、`missingWhitelist=0`，且最近对账的 `epoch` 等于当前 `policy_epoch`、新站已完成引导；迁移后重新登录续期 8 小时的旧证明若对应白名单已被移除，会以 `missingWhitelist` 阻塞 cutover：若希望保留该用户访问，管理员需先为其添加仓库白名单，否则等待证明过期后再对账（见手册 5.3）。
- **新增与退役生命周期**：`new_only` 阶段绑定/解绑/策略/白名单/MCP 令牌/用户角色与启停/站长转让/引导/站点设置走 REST；旧 `set_hub_user`、`set_hub_repository` 等写入旧准入表返回 `409 CONFLICT`，保留的旧接口只读或用于确认转移。转移、安装/仓库移除、卸载、换归属会暂停并退役项目、清空策略/白名单/成员/项目凭据并吊销 MCP 令牌，保留 UUID 与历史；退役项目成为墓碑（无策略且非 `active`），不出现在「我的仓库」、`canManagePolicy`/`canManageApp=false`、写策略/名单返回 `404 REPO_NOT_FOUND`；重新验证绑定复用同一 UUID 并重建默认 `min_role=user` 的策略。转移确认由 `confirm_github_transfer` 在 `new_only` 下自动发现新 owner 的 App 安装后完成，无需写旧 `hub_repositories`；回滚到 `dual_read` 后，带策略的 `new_only` 绑定项目仍参与目录扫描与事件匹配。
- **回滚**：停写并备份，核对 `new_only` 期间新增/修改的授权与角色；`POST /v1/site/migration/rollback`（仅 `owner`）把 `schema_phase` 置回 `dual_read`、`legacy_fallback_enabled=1` 并递增 `policy_epoch`/`hub_policy.epoch`（`rolled_back` 枚举值保留未用）；`new_only` 期间新增的绑定/角色/名单保留在新表并继续生效，旧回退只补充新表无授权但旧证明仍有效的原有授权。若需退回旧版程序，先停写、导出并核对 cutover 后的用户与 ACL 变更，把 `new_only` 期间新增的活跃绑定补进 `hub_repositories`、为需保留的旧版登录/访问用户补齐 `hub_users` 并让其重新登录生成证明，同时吊销 MCP 令牌；旧版没有黑名单、`min_role` 与无 `members` 行的访客白名单概念。若从升级前备份恢复，开放访问前必须强制重新认证（清理 `credentials` 等，见手册 7.4）。不要直接用旧版程序连接未对齐旧表的库，也不要删除兼容表；回滚不删除任何旧表或 008 新表。

## 原有配置

已部署的只读配置继续使用原 `TONGQI_GH_CONFIG_FILE` 和 `compose.github.yaml`，不需要向导密钥。不要在同一站点混用两种配置。

1. 核对已有 GitHub.com App。用户授权回调为 Web 同源 HTTPS 的 `/github/callback`，JSON Webhook 为 `/hooks/github/app`。安装与登录分开，关闭安装期间自动申请用户授权。代理保留 Host、Origin、签名头、原始正文和 WebSocket 升级头。关闭回调查询串、认证头、请求体和响应体日志。
2. 目录同步使用只读 Metadata。组织团队事件需要只读 Members。原有 PR 补同步还使用 Pull requests、Checks、Commit statuses、Actions 只读权限。服务拒绝超出上述清单或有写权限的配置。为个人和组织分别核对安装权限及选中的仓库。参见 [GitHub 协作者接口](https://docs.github.com/en/rest/collaborators/collaborators)、[安装仓库清单](https://docs.github.com/en/rest/apps/installations)和[事件权限](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。
3. 除安装和授权生命周期外，订阅可用的 repository、member、membership、organization、team、team_add 事件。继续保留 pull_request、check_run、workflow_run、status。团队变动经协作者清单重新计算，用户可能仍有其他授权来源。
4. 沿用 `TONGQI_GH_CONFIG` 所指的只读 JSON 文件，由密钥管理器提供。值均为字符串。必填键为 `TONGQI_GH_APP_ID`、`TONGQI_GH_SLUG`、`TONGQI_GH_CLIENT_ID`、`TONGQI_GH_CLIENT_SECRET`、`TONGQI_GH_PRIVATE_KEY`、`TONGQI_GH_WEBHOOK_SECRET`、`TONGQI_GH_CALLBACK`。私钥为至少 2048 位 RSA PEM，Webhook 使用独立的至少 32 字符随机密钥。不要将文件交给浏览器或放进仓库。缺少配置时无法新登录，`TONGQI_REGISTRATION` 不再开启密码入口。

### 只读配置下建立首位可信管理员

由操作员通过受信任的独立渠道核实指定人员及其 GitHub 数字用户 ID。在上述文件增加 `TONGQI_GH_BOOTSTRAP_ID`，值为该正整数的十进制字符串。让指定人员通过 GitHub 登录：若为空库，看板会先要求选择初始访问模式；完成后首页身份条应显示「站长」与 GitHub ID。查验 `github_hub_admin` 的唯一记录、`hub_members` 中唯一的 `owner` 行、`hub_owner_guard` 的单行记录，以及 `github_audit` 中的 `admin.bootstrap`，随后移除配置中的引导项并重新加载服务。其他人先登录不会获得站长身份。更改引导值不会覆盖已有站长或管理员。未指定该项时不会自动选人。

该引导仅在没有 `owner` 且没有 `github_hub_admin` 时生效；008 之后旧库已有管理员时不会再自动选人。引导建立的用户成为唯一 `owner` 并记录 `github_hub_admin`、`hub_members` 的 owner 行/`owner_guard`、`hub_owner_guard` 与审计。项目读取、管理和签发凭据仍须通过对应仓库的访问判定与协作权限检查。`owner` 失去 GitHub 账号时，应通过 `POST /v1/site/ownership/transfer` 在单事务中转移给另一启用用户；数据库维护者在停服和备份后直接改绑时，须在同一事务中维护 `hub_members`（owner 行与 `owner_guard`）、`hub_owner_guard`、`github_hub_admin` 与 `hub_access_audit`，并始终保持恰好一个 `owner_guard=1`。切勿开放“下一位登录者接管”。

## 从 005 升级到 006

先停止所有旧服务和写入，备份并验证可恢复性。在隔离副本核对 `github_hub_admin`、`github_users`、`github_projects` 和历史归属。006 保留唯一管理员绑定和历史 UUID，将原活跃项目暂停，保留待转移状态。**不继承任何用户或仓库准入。** 旧登录、CLI 码、Agent、会话失效，未完成任务释放占用，已完成任务保留归属。迁移语句允许中断后重跑，MySQL DDL 不支持整批事务回滚。

启动新服务后原管理员重新登录，未绑定过管理员时按上节指定引导 ID。审核后重新添加用户范围及逐仓批准，重新对账、重新登录并签发新 Agent。比较迁移前后的项目 UUID、消息、完成任务和审计。回退需停写，另存新数据，恢复同一时点的旧数据库与程序，在隔离状态下作废旧凭据、限制 App 安装范围后才可重新开放。不要让旧版直接连接升级后的库。

## 早于 005 的旧库安全切换

**先停掉旧版本和所有写入，备份数据库并验证可恢复性。首次启动前完成预绑定。** 迁移 005 作废旧的人类登录和派生面板会话，清空旧密码哈希和盐，保留用户 UUID、任务、消息和历史。MySQL DDL 会独立提交，预绑定失败不会撤销已完成的 schema 迁移。

- 导出用户 UUID 与项目 UUID 清单。由维护者逐个核实账号控制权和数字 ID。邮箱、用户名、昵称和旧 PR 授权人均不能证明身份。未确认的用户保留历史且不允许登录到旧账号。同名 GitHub 用户获准登录后会获得独立 UUID。
- 单仓且已有唯一稳定 GitHub App 仓库绑定的项目自动转为暂停，等待对账。只有名称的单仓项目可人工核实后预绑定。多仓项目和重复绑定需先人工审定数据边界，保留原库记录，禁止把整份历史交给某一个仓库。未绑定的旧项目保持隔离。若先启动同步，仓库或用户可能已有新 UUID，工具会拒绝合并。
- 在受控环境用现有数据库配置运行以下命令。文件只含审核通过的 ID，保存在仓库之外。新库可跳过。示例均为合成数据。

```sh
node apps/server/migrate-identities.ts < reviewed-ids.json
```

```json
{
  "users": [
    {"userId":"00000000-0000-4000-8000-000000000001","githubId":77}
  ],
  "projects": [
    {"projectId":"00000000-0000-4000-8000-000000000002","repoId":171,"accountId":123,"appId":81,"installationId":19}
  ]
}
```

工具先应用现有迁移（包含 008 访问模型），再在单独事务中预绑定。预绑定用户首次 OAuth 前为 inactive，008 对账只统计 active 且缺 member 的用户，因此不会阻塞 cutover。相同映射可重复执行，冲突或不存在的目标会中止整批预绑定。核对 `github_audit` 的 `migration.user` 与 `migration.repository`。用户首次 OAuth 验证前为 inactive。预绑定不产生准入；008 后首次登录仍按访问模式获得隐式角色（旧库已标记完成引导，无 owner 时由引导 ID 建立 owner）。完成审批和核验后需重新签发 Agent。已撤销的凭据不复活。

切换后先核对用户 ID、仓库 ID 与项目 UUID，再核对未完成任务、历史和权限。若需回滚，停写并另存切换后数据，恢复切换前的备份及配套旧版本，重新核对凭据失效策略。旧备份可能包含过去仍有效的凭据，恢复后先作废再开放访问。不要直接用旧程序读写迁移后的库。

## 使用

- 选择“使用 GitHub 登录”。在新窗口授权，返回原标签页。中枢用一次性 state、发起页持有的独立随机值和 [PKCE](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) 校验，五分钟过期。GitHub 用户令牌和安装令牌仅在请求期间使用。网页会话默认七天，退出会注销本次登录及其面板会话。
- 在「我的仓库 → 绑定新仓库」按三步引导安装并绑定自己的仓库，或由管理员沿用旧版逐仓批准。组织安装请求未批准时，申请人仅可看到自己获邀范围内的[待审批组织](https://docs.github.com/en/rest/apps/apps#list-installation-requests-for-the-authenticated-app)。无法查询时显示未知。没有申请记录也可能是组织尚未选择该仓库。GitHub 批准后还需通过 GitHub 仓库所有者/管理员校验（或本站旧逐仓批准）和成员登录核验。
- 一个 GitHub 仓库 ID 对应一个项目 UUID。只有经 GitHub 校验（或旧版逐仓批准并成功核验）的仓库会被绑定；新绑定默认 `min_role=user`，旧库回填的仓库为 `whitelist_only`。triage、write 对应 developer，maintain、admin 对应 admin（`admin`/`maintain` 同时获得仓库所有者/管理员覆盖）。自定义角色按 GitHub 返回的基础权限判断。项目管理员可管理集成、撤销项目 Agent 和记录合入。仓库协作者变更仍在 GitHub 上操作；站内策略、黑名单与白名单在「我的仓库」管理。退役/解绑项目成为保留 UUID 的墓碑，仅能经 GitHub 校验重新绑定恢复。
- CLI 先在网页生成一次性登录码。在可信终端运行 `tongqi login --code-stdin`，通过标准输入提供登录码并结束输入。不要将码放在命令参数、日志或共享配置中。码的有效期为 60 秒，重复生成替换旧码。兑换后是独立的人类登录，可用 `tongqi logout` 注销。用 `tongqi projects` 和 `tongqi project use <projectId>` 选择项目。原有 Agent、设备、会话和 MCP 认证协议保持不变；使用设置页可创建 MCP 令牌供 `/mcp` 实时鉴权（见[访问模式、站点角色与仓库规则](access-model.md#mcp-令牌与实时撤销)）。
- 账号和仓库改名不改变 UUID。仓库归属 ID 变化会暂停项目、撤销旧成员与凭据。有权限的管理员/站长核对接收方、仓库 ID、历史共享范围及新归属 ID 后，在页面确认。服务器重新读取当前安装和角色，确认对象必须完全一致。`dual_read` 下先撤销原批准，批准新归属、安装及仓库组合，重新同步并核对转移目标；`new_only` 下旧批准写入停用，转移事件保留待转移状态与 UUID，新 owner 安装 App 后调用 `confirm_github_transfer` 即可由服务发现新安装、校验当前 owner/admin 与成员角色并激活项目。历史移交未获同意时维持隔离。App 被移除或停用时暂停项目，保留数据与审计，同归属重新获批并通过对账和个人核验后恢复，已撤销的凭据保持失效；退役项目成为墓碑，只能经 GitHub 校验重新绑定恢复。

## 对账和故障处理

启动、登录、手动刷新、签名事件和每五分钟的后台任务触发对账。启动、定时和管理员全量刷新会分页读取 App 安装元数据，未知安装只用于数字 ID 过滤，不申请安装令牌、不读仓库或协作者、不入库。登录和普通刷新限已邀请的归属，事件只刷新命中的安装与仓库。已批准安装的仓库清单可能包含其他仓库的元数据，过滤后只用单仓令牌查询获批仓库的协作者。安装、仓库、协作者和审批请求均分页。安装清单和协作者列表均须完整，重复条目、数量不符、超时、限流和无效响应不能作为撤权证据。每个仓库按已核实的最高基础权限更新，只有明确失权才移除成员。网页项目列表每分钟刷新。

校验有效期为 15 分钟。超过期限，列表隐藏项目，读取、写入、签发凭据、WebSocket 及 MCP 元数据和工具调用均拒绝。收到权限变更事件时提前令相关校验失效，等待完整重查。短暂故障不会重置有效期。恢复后检查安装范围和 App 权限，手动重查或等待下次对账。排查时仅查 `github_projects.status`、`checked_at`（毫秒）、`pending_owner` 和 `github_audit`，不要记录授权码、签名正文或凭据。

失权处理在项目锁内完成，撤销项目 Agent 和会话，释放仍由其持有的未完成任务。其他项目、已交接任务、已完成任务与历史保留。项目成员变更写入事件流。独立的 `github_audit` 不随一般活动记录过期。GitHub 用户撤销 App 授权会同时注销该用户及关联凭据。

Webhook 必须验签，同一投递 ID 重放不重复生效。独立仓库 Webhook 的业务事件必须匹配仓库数字 ID、归属数字 ID 和仓库名。安装停用后暂时封锁；明确移除、删除、卸载、转移和本站撤销还会清理项目凭据。每仓库独立记录扫描版本，旧扫描不能覆盖新的撤权。手工或后台完整扫描可以发现漏投的卸载和仓库权限变动。部分分页、超时和限流不能续期或被当作空清单。

GitHub 用户撤销授权和仓库协作者变化是独立的。用户撤权事件漏投时仓库扫描无法发现，个人证明到期才会阻断项目，其他登录能力仍受本站登录期限约束。监测 GitHub 失败投递并人工重投，紧急时撤销本站准入。本版本没有自动捞取失败投递、持久化用户令牌或后台代用户续期。网络失败期间保留未过期的旧证明，明确缺失时停止对应访问。GitHub 侧变更传播及已下载数据不受中枢控制。

## 验证

以下命令在仓库根目录执行，使用 Node 24；先准备依赖（根目录 `npm ci`，浏览器用例另需 `npm --prefix apps/web ci`），浏览器用例需要本机 Chromium 并设置 `CHROMIUM_PATH`（或 Playwright 缓存中已有匹配版本）。隔离环境需要 Docker；`npm run typecheck` 覆盖核心、CLI 与适配器类型检查。

```bash
# 根目录全量：类型检查、协议样例、全部 node --test（含 MySQL 集成与适配器回归）
npm run typecheck
npm run contract
npm test

# 访问模型测试：内存适配器（无需 Docker）
node --test tests/access-mcp.test.ts
# 访问模型测试：真实 MySQL 8.4（自动创建一次性 Docker 容器，结束后清理）
node --test tests/access-migration.test.ts tests/access-model.test.ts tests/access-legacy.test.ts tests/access-lifecycle.test.ts tests/access-security.test.ts

# 前端类型检查、契约单测、生产构建、Mock 浏览器 E2E（先 build）
npm --prefix apps/web test
npm --prefix apps/web run build
npm --prefix apps/web run test:e2e
```

- `tests/access-migration.test.ts`：全新库初始 `approval`/未完成引导、旧库回填（仅未过期且四元组匹配的证明）、重复与中断重跑（`migration.backfill_failed`、`migrations` 无 008 行、`dual_read` 回退保留、旧表逐行不变）、`owner_guard` 数据库约束与重复站长 1062、`cutover` 门禁与 `rollback`、校验和篡改拒绝启动。
- `tests/access-model.test.ts`：仓库判定全角色/全阈值/关系覆盖；REST 引导、零仓库空状态、角色/启停/软删、站长转让竞态、策略/名单、`new_only` 下旧写 `CONFLICT`、对账与 cutover/rollback。
- `tests/access-legacy.test.ts`：旧库双读回退、MCP 只认显式 ACL、cutover/rollback 保留旧数据；旧 `set_hub_user`/`set_hub_repository` 别名在 `dual_read` 可写、`new_only` 只读、回滚后恢复。
- `tests/access-lifecycle.test.ts`：退役/解绑墓碑不出现在「我的仓库」、`canManagePolicy`/`canManageApp=false`、写策略/名单返回 `404 REPO_NOT_FOUND`、有策略的暂停仓库仍可管理、重新绑定复用同一项目 UUID；`mcp.revoke` 审计的令牌所有者与前后状态、停用账号凭据持续返回 `ACCOUNT_DISABLED`。
- `tests/access-mcp.test.ts`（复用 `tests/access-mcp.ts`）：MCP 令牌摘要存储、明文仅一次、无正缓存、实时撤销映射（白名单移除/黑名单/角色阈值/暂停/退役/停用/轮换/吊销/过期/会话要求）、回执重放先鉴权、WebSocket 撤销关闭、日志与回执/审计无令牌明文。
- `tests/access-security.test.ts`：安全专项——令牌明文只返回一次且库/审计/响应/日志无明文、REST 令牌所有权与会话/仓库校验、`-320xx` 原生错误映射与 HTTP 200/401/400/业务 `isError` 分界、旧证明不授权 MCP、关系覆盖与站长保护、回执重放先鉴权、WebSocket 撤销关闭、以及 MySQL 下撤销与并发 MCP 请求的串行化/无死锁（最后一项需 Docker MySQL，其余用内存适配器）。
- `tests/setup.test.ts`、`tests/admissions.test.ts`、`tests/identity.test.ts`、`tests/contract.test.ts`、`tests/rules.test.ts` 使用内存 SQLite 适配器、进程内 HTTP、模拟 GitHub OAuth/REST、签名事件与模拟 WebSocket；不验证 MySQL 锁与 DDL。`tests/service.test.ts`、`tests/github-app.test.ts` 验证 MySQL、GitHub App 与网络行为。

真实后端 + 构建后 Web 的浏览器验证：

```bash
# 独立运行：需要 Docker（自动起一次性 MySQL）、已执行 npm --prefix apps/web run build、CHROMIUM_PATH
node apps/web/tests/install.mjs
# 可选：TONGQI_EVIDENCE_DIR=/secure/scratch/dir 保存合成截图；TONGQI_INSTALL_DEBUG=1 输出脱敏失败阶段；
# 传 Web 镜像摘要（如 compose 构建出的镜像）时改用该镜像启动 Web：node apps/web/tests/install.mjs <sha256:...>

# 一次性全栈验收（Docker Compose + CHROMIUM_PATH；只在干净构建副本运行；退出时回收自建容器/卷/镜像）
bash tests/acceptance/compose.sh

# 外部 MySQL 与内置 MySQL 两种部署验收（Docker；详见 external-mysql.md）
bash tests/acceptance/external-mysql.sh
```

`apps/web/tests/install.mjs` 以真实 `apps/server`、一次性 MySQL、构建后的 Web 与合成 GitHub 完成首次安装（4 步向导、上一步按钮、错误账号拒绝、重启恢复、模式选择），随后验证：审批模式访客零仓库空状态且不跳登录、`guest` 不可绑定/无站点管理、站长提升 `hub_admin`、`hub_admin` 无站长设置页签且不能自提为站长、公开/审批/私有模式切换与 `private` 下仅站长可绑定、仓库策略与黑白名单/黑名单优先、受保护站长行不可降级/停用、站长转让、四区导航与 375px 浅色/深色无横向溢出、日志与 URL 无令牌/密钥泄漏。`apps/web/tests/e2e.mjs` 用 Mock 中枢覆盖四区面板、三种模式、四种角色可见性、仓库判定优先级（经首页卡片与 API 结果）、零仓库不变量、`← 上一步` 步骤与草稿保留、站点管理站长专属页签、移动端与浅色/深色。`e2e` 使用 Mock，不能代替 `install.mjs`/`compose.sh` 的真实后端验证。生产服务没有测试登录入口。
