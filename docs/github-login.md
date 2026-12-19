# 同契 GitHub 登录、项目同步与迁移

本版新增迁移 `007_hub_setup.sql`，用于保存安装进度和加密的 App 配置。从 006 升级时保留已有用户、管理员和准入记录。旧文档中有关密码、手动创建项目、添加仓库和分配角色的操作在本版本停用。已通过只读 JSON 配置的实例保留原有登录与准入，请直接阅读[原有配置](#原有配置)。

## 首次安装

使用全新的专用数据库。版本包执行 `sh ./init-env.sh`，外部 MySQL 加参数 `external`。源码构建副本使用 `sh deploy/release/init-env.sh`。脚本在当前目录创建私有 `.env` 或 `.env.external`，不会覆盖原文件。部署后按以下顺序操作。

1. **检查访问地址。** 在受信任的 HTTPS 域名根路径打开 Web。反向代理保留原始 Host、Origin、签名头、请求正文和 WebSocket 升级头。让浏览器能返回同源 `/github/manifest` 与 `/github/callback`，让 GitHub 能向 `/hooks/github/app` 投递。代理、监控和错误追踪均应关闭回调查询串、请求头、请求体和响应体日志。避免录屏和公开调试输出。
2. **验证部署者。** 仅在可信设备的私有编辑器中查看环境文件，将 `TONGQI_SETUP_TOKEN` 的值填入本站向导。不要把文件、密钥或 `docker compose config` 展开内容发给他人。安装授权仅在当前页面内存中保留，有效期 30 分钟。未取得部署者授权的访客无法启动注册或认领本站。
3. **注册 GitHub App。** 用将担任中枢管理员的个人账号登录 GitHub，保留同契标签页，在新窗口按 [GitHub Manifest 流程](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)确认名称、只读权限和回调地址，在 10 分钟内返回。服务端向 GitHub 兑换并加密保存凭据，无需手动复制 App 私钥或客户端密钥。
4. **核对注册人并登录。** 返回原标签页，用同一个人账号完成 GitHub 授权。中枢核对 GitHub 返回的个人所有者数字 ID 和本次 OAuth 的用户数字 ID，相同才完成配置、建立唯一的管理员绑定并登录。向导只接受个人名下新注册的 App。组织名和组织 ID 不能证明是哪位个人完成了注册。组织仓库仍能安装这个公开 App，已有组织名下的 App 可继续用下文的只读配置。
5. **进入中枢。** 点击「进入中枢」，在空项目页核对管理员身份并按下节邀请成员和批准仓库。完成后向导关闭，可移除环境文件中的 `TONGQI_SETUP_TOKEN` 并按原参数重新运行 Compose 的 `up`。**保留服务端 `TONGQI_SETUP_KEY` 并与数据库分开备份**，重启、升级和恢复时都需要它。不要再次挂载 JSON 配置。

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
| 完成登录时网络中断 | 刷新页面。若已显示正常登录页，用注册应用的个人账号重新登录，核对管理员身份。若仍是向导，重新验证口令后继续。 |
| 需要更换注册人或注册名称冲突 | 命名冲突时在 GitHub 修改名称。已进入账号核对步骤时，选择「重新注册」可清除待确认的注册并重来。在 GitHub 侧核实并自行处理之前创建的 App，避免重复使用名称。清除本地待确认记录不会删除 GitHub 上的 App。 |
| 已有用户或项目、旧配置缺失或凭据解密失败 | 恢复原 JSON 文件或与当前数据库匹配的服务端密钥。不要清空数据库、重新生成密钥或尝试通过向导更换管理员。 |

## 独立站点与准入

每个站点独占一套数据库、密钥和 GitHub.com App。跨个人与组织使用时，运营者选择 [Public 可见性](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private)，无需上架 Marketplace。任何人都可能在 GitHub 端安装。本站仅接纳管理员明确核准的数字 ID。数据库里已有其他 App 的准入时，服务拒绝启动。不要把同一个 App 给多个站点共用。

1. 中枢管理员在空项目页或「项目与凭据」展开「管理本站准入」。以可信渠道核对用户数字 ID 和拟接入仓库所属的个人或组织数字 ID，分别邀请每个成员，包括需要协作的管理员本人。用户可以属于多个归属范围。未获邀请的普通人无法取得本站登录或 CLI 码。邀请本身不授予项目角色。
2. 个人仓库所有者或组织管理员点击「选择仓库并安装 GitHub App」，选择目标账号和 Only select repositories。申请组织 Members 需要组织所有者处理首次安装。具体审批依 [GitHub 组织策略](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party)。普通成员无需安装。不要交付任何密钥。
3. 仓库管理者通过可信渠道提交安装 ID、归属账号 ID、仓库 ID。安装 ID 可在 GitHub 安装设置页面核对，仓库管理者可用自己的已认证终端运行 `gh api repos/OWNER/REPO --jq '[.owner.id,.id]'` 查看归属和仓库 ID，个人运行 `gh api user --jq .id` 核对本人 ID。运营者核对后逐仓批准，安装与具体仓库在同一条记录中生效。没有全账号通配授权，新增仓库、重装换 ID 都要分别审核。更换绑定需先撤销旧批准。
4. 管理员点击「重新同步 GitHub 权限」。成员以自己的账号重新登录。启用 SAML 的组织先建立有效 SSO 会话。登录仅临时使用用户令牌，按已批准的安装核验 [用户实际可访问的仓库](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-user-access-token)。核验成功的个人证明最多有效 8 小时，与目录检查分开计时。证明过期后网页、CLI、Agent、MCP 及关联的事件写入均暂停，需本人再次 OAuth。CLI 换码、心跳和目录刷新不会续期。
5. 撤销成员仅影响对应归属。普通用户失去最后一个范围后注销全部登录和未兑换的码。撤销仓库会停用该项目、撤销项目凭据与集成，保留任务、消息、历史和 UUID。停用整个安装需逐条撤销该安装下的仓库，或在 GitHub 卸载。管理员可以管理本站清单和确认转移，但查看项目也要满足同一套成员和 GitHub 权限检查。

本站管理员只维护准入清单。GitHub 端安装、组织审批和协作者管理均由各自管理者操作。当前版本通过站外渠道核验申请，没有站内委托审批或自动邀请。服务器和数据库运维者仍有基础设施级访问能力。请勿接入无法接受这一信任边界的仓库。

## 原有配置

已部署的只读配置继续使用原 `TONGQI_GH_CONFIG_FILE` 和 `compose.github.yaml`，不需要向导密钥。不要在同一站点混用两种配置。

1. 核对已有 GitHub.com App。用户授权回调为 Web 同源 HTTPS 的 `/github/callback`，JSON Webhook 为 `/hooks/github/app`。安装与登录分开，关闭安装期间自动申请用户授权。代理保留 Host、Origin、签名头、原始正文和 WebSocket 升级头。关闭回调查询串、认证头、请求体和响应体日志。
2. 目录同步使用只读 Metadata。组织团队事件需要只读 Members。原有 PR 补同步还使用 Pull requests、Checks、Commit statuses、Actions 只读权限。服务拒绝超出上述清单或有写权限的配置。为个人和组织分别核对安装权限及选中的仓库。参见 [GitHub 协作者接口](https://docs.github.com/en/rest/collaborators/collaborators)、[安装仓库清单](https://docs.github.com/en/rest/apps/installations)和[事件权限](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。
3. 除安装和授权生命周期外，订阅可用的 repository、member、membership、organization、team、team_add 事件。继续保留 pull_request、check_run、workflow_run、status。团队变动经协作者清单重新计算，用户可能仍有其他授权来源。
4. 沿用 `TONGQI_GH_CONFIG` 所指的只读 JSON 文件，由密钥管理器提供。值均为字符串。必填键为 `TONGQI_GH_APP_ID`、`TONGQI_GH_SLUG`、`TONGQI_GH_CLIENT_ID`、`TONGQI_GH_CLIENT_SECRET`、`TONGQI_GH_PRIVATE_KEY`、`TONGQI_GH_WEBHOOK_SECRET`、`TONGQI_GH_CALLBACK`。私钥为至少 2048 位 RSA PEM，Webhook 使用独立的至少 32 字符随机密钥。不要将文件交给浏览器或放进仓库。缺少配置时无法新登录，`TONGQI_REGISTRATION` 不再开启密码入口。

### 只读配置下建立首位可信管理员

由操作员通过受信任的独立渠道核实指定人员及其 GitHub 数字用户 ID。在上述文件增加 `TONGQI_GH_BOOTSTRAP_ID`，值为该正整数的十进制字符串。让指定人员通过 GitHub 登录，在“项目与凭据”或空项目页核对显示的 ID 和“中枢管理员”。查验 `github_hub_admin` 的唯一记录和 `github_audit` 中的 `admin.bootstrap`，随后移除配置中的引导项并重新加载服务。其他人先登录不会获得管理员身份。更改引导值不会覆盖已有管理员。未指定该项时不会自动选人。

该角色管理本站准入清单，查看待确认的仓库 ID、目标归属 ID 并确认转移。项目读取、管理和签发凭据仍须通过对应仓库的协作权限检查。管理员失去 GitHub 账号时，应由受信任的数据库维护者在停服和备份后，核验新账号的 OAuth 记录、记录变更审计并单独交接唯一绑定。切勿开放“下一位登录者接管”。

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

工具应用现有迁移并在单独事务中预绑定。相同映射可重复执行，冲突或不存在的目标会中止整批预绑定。核对 `github_audit` 的 `migration.user` 与 `migration.repository`。用户首次 OAuth 验证前为 inactive。预绑定不产生准入。完成 006 的审批和核验后需重新签发 Agent。已撤销的凭据不复活。

切换后先核对用户 ID、仓库 ID 与项目 UUID，再核对未完成任务、历史和权限。若需回滚，停写并另存切换后数据，恢复切换前的备份及配套旧版本，重新核对凭据失效策略。旧备份可能包含过去仍有效的凭据，恢复后先作废再开放访问。不要直接用旧程序读写迁移后的库。

## 使用

- 选择“使用 GitHub 登录”。在新窗口授权，返回原标签页。中枢用一次性 state、发起页持有的独立随机值和 [PKCE](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) 校验，五分钟过期。GitHub 用户令牌和安装令牌仅在请求期间使用。网页会话默认七天，退出会注销本次登录及其面板会话。
- 在空项目页或“项目与凭据”选择仓库并安装。组织安装请求未批准时，申请人仅可看到自己获邀范围内的[待审批组织](https://docs.github.com/en/rest/apps/apps#list-installation-requests-for-the-authenticated-app)。无法查询时显示未知。没有申请记录也可能是组织尚未选择该仓库。GitHub 批准后还需完成本站逐仓批准和成员登录核验。
- 一个 GitHub 仓库 ID 对应一个项目 UUID。仅注册已批准且成功核验的新仓库。公开可见、只读或未获授权的人不能加入。triage、write 对应 developer，maintain、admin 对应 admin。自定义角色按 GitHub 返回的基础权限判断。项目管理员可管理集成、撤销项目 Agent 和记录合入。仓库及成员变更在 GitHub 上操作。
- CLI 先在网页生成一次性登录码。在可信终端运行 `tongqi login --code-stdin`，通过标准输入提供登录码并结束输入。不要将码放在命令参数、日志或共享配置中。码的有效期为 60 秒，重复生成替换旧码。兑换后是独立的人类登录，可用 `tongqi logout` 注销。用 `tongqi projects` 和 `tongqi project use <projectId>` 选择项目。原有 Agent、设备、会话和 MCP 认证协议保持不变。
- 账号和仓库改名不改变 UUID。仓库归属 ID 变化会暂停项目、撤销旧成员与凭据。中枢管理员核对接收方、仓库 ID、历史共享范围及新归属 ID 后，在页面确认。服务器重新读取当前安装和角色，确认对象必须完全一致。先撤销原批准，批准新归属、安装及仓库组合，重新同步并核对转移目标。历史移交未获同意时维持隔离。App 被移除或停用时暂停项目，保留数据与审计，同归属重新获批并通过对账和个人核验后恢复，已撤销的凭据保持失效。

## 对账和故障处理

启动、登录、手动刷新、签名事件和每五分钟的后台任务触发对账。启动、定时和管理员全量刷新会分页读取 App 安装元数据，未知安装只用于数字 ID 过滤，不申请安装令牌、不读仓库或协作者、不入库。登录和普通刷新限已邀请的归属，事件只刷新命中的安装与仓库。已批准安装的仓库清单可能包含其他仓库的元数据，过滤后只用单仓令牌查询获批仓库的协作者。安装、仓库、协作者和审批请求均分页。安装清单和协作者列表均须完整，重复条目、数量不符、超时、限流和无效响应不能作为撤权证据。每个仓库按已核实的最高基础权限更新，只有明确失权才移除成员。网页项目列表每分钟刷新。

校验有效期为 15 分钟。超过期限，列表隐藏项目，读取、写入、签发凭据、WebSocket 及 MCP 元数据和工具调用均拒绝。收到权限变更事件时提前令相关校验失效，等待完整重查。短暂故障不会重置有效期。恢复后检查安装范围和 App 权限，手动重查或等待下次对账。排查时仅查 `github_projects.status`、`checked_at`（毫秒）、`pending_owner` 和 `github_audit`，不要记录授权码、签名正文或凭据。

失权处理在项目锁内完成，撤销项目 Agent 和会话，释放仍由其持有的未完成任务。其他项目、已交接任务、已完成任务与历史保留。项目成员变更写入事件流。独立的 `github_audit` 不随一般活动记录过期。GitHub 用户撤销 App 授权会同时注销该用户及关联凭据。

Webhook 必须验签，同一投递 ID 重放不重复生效。独立仓库 Webhook 的业务事件必须匹配仓库数字 ID、归属数字 ID 和仓库名。安装停用后暂时封锁；明确移除、删除、卸载、转移和本站撤销还会清理项目凭据。每仓库独立记录扫描版本，旧扫描不能覆盖新的撤权。手工或后台完整扫描可以发现漏投的卸载和仓库权限变动。部分分页、超时和限流不能续期或被当作空清单。

GitHub 用户撤销授权和仓库协作者变化是独立的。用户撤权事件漏投时仓库扫描无法发现，个人证明到期才会阻断项目，其他登录能力仍受本站登录期限约束。监测 GitHub 失败投递并人工重投，紧急时撤销本站准入。本版本没有自动捞取失败投递、持久化用户令牌或后台代用户续期。网络失败期间保留未过期的旧证明，明确缺失时停止对应访问。GitHub 侧变更传播及已下载数据不受中枢控制。

## 验证

使用 Node 24 和隔离依赖运行 `node --test tests/setup.test.ts tests/admissions.test.ts tests/identity.test.ts tests/contract.test.ts tests/rules.test.ts`。身份测试使用内存 SQLite 适配器、进程内 HTTP、模拟 GitHub OAuth 和 REST、签名事件及模拟 WebSocket。它不验证 MySQL 的锁和 DDL。可在具备 Docker 的隔离测试环境运行 `node --test tests/service.test.ts tests/github-app.test.ts` 复核 MySQL 和网络行为。前端运行 `npm --prefix apps/web test`，本地模拟回调的浏览器用例位于 `apps/web/tests/e2e.mjs`。在有 Docker 的独立构建副本设置 `CHROMIUM_PATH` 并运行 `bash tests/acceptance/compose.sh`，通过真实 Web 首页和模拟 GitHub 检查首次安装、重启恢复、错误账号拒绝和正常登录。另可运行 `bash tests/acceptance/external-mysql.sh` 检查两种数据库部署。生产服务没有测试登录入口。
