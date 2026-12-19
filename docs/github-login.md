# 同契 GitHub 登录、项目同步与迁移

本说明适用于数据库迁移 `005_github_identity.sql` 及之后的中枢。旧文档中有关密码、手动创建项目、添加仓库和分配角色的操作在本版本停用。原有部署文件、发版流程和 MySQL 连接配置保持原样。

## 上线前的准备

1. 核对已有 GitHub.com App。用户授权回调为 Web 同源 HTTPS 的 `/github/callback`，JSON Webhook 为 `/hooks/github/app`。安装与登录分开，关闭安装期间自动申请用户授权。代理保留 Host、Origin、签名头、原始正文和 WebSocket 升级头。关闭回调查询串、认证头、请求体和响应体日志。
2. 目录同步使用只读 Metadata。组织团队事件需要只读 Members。原有 PR 补同步还使用 Pull requests、Checks、Commit statuses、Actions 只读权限。服务拒绝超出上述清单或有写权限的配置。为个人和组织分别核对安装权限及选中的仓库。参见 [GitHub 协作者接口](https://docs.github.com/en/rest/collaborators/collaborators)、[安装仓库清单](https://docs.github.com/en/rest/apps/installations)和[事件权限](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。
3. 除安装和授权生命周期外，订阅可用的 repository、member、membership、organization、team、team_add 事件。继续保留 pull_request、check_run、workflow_run、status。团队变动经协作者清单重新计算，用户可能仍有其他授权来源。
4. 沿用 `TONGQI_GH_CONFIG` 所指的只读 JSON 文件，由密钥管理器提供。值均为字符串。必填键为 `TONGQI_GH_APP_ID`、`TONGQI_GH_SLUG`、`TONGQI_GH_CLIENT_ID`、`TONGQI_GH_CLIENT_SECRET`、`TONGQI_GH_PRIVATE_KEY`、`TONGQI_GH_WEBHOOK_SECRET`、`TONGQI_GH_CALLBACK`。私钥为至少 2048 位 RSA PEM，Webhook 使用独立的至少 32 字符随机密钥。不要将文件交给浏览器或放进仓库。缺少配置时无法新登录，`TONGQI_REGISTRATION` 不再开启密码入口。

### 建立首位可信管理员

由操作员通过受信任的独立渠道核实指定人员及其 GitHub 数字用户 ID。在上述文件增加 `TONGQI_GH_BOOTSTRAP_ID`，值为该正整数的十进制字符串。让指定人员通过 GitHub 登录，在“项目与凭据”或空项目页核对显示的 ID 和“中枢管理员”。查验 `github_hub_admin` 的唯一记录和 `github_audit` 中的 `admin.bootstrap`，随后移除配置中的引导项并重新加载服务。其他人先登录不会获得管理员身份。更改引导值不会覆盖已有管理员。未指定该项时不会自动选人。

该角色只能查看待确认的仓库 ID、目标归属 ID 并确认转移。项目读取、管理和签发凭据仍须通过对应仓库的协作权限检查。管理员失去 GitHub 账号时，应由受信任的数据库维护者在停服和备份后，核验新账号的 OAuth 记录、记录变更审计并单独交接唯一绑定。切勿开放“下一位登录者接管”。

## 旧库安全切换

**先停掉旧版本和所有写入，备份数据库并验证可恢复性。首次启动前完成预绑定。** 迁移 005 作废旧的人类登录和派生面板会话，清空旧密码哈希和盐，保留用户 UUID、任务、消息和历史。MySQL DDL 会独立提交，预绑定失败不会撤销已完成的 schema 迁移。

- 导出用户 UUID 与项目 UUID 清单。由维护者逐个核实账号控制权和数字 ID。邮箱、用户名、昵称和旧 PR 授权人均不能证明身份。未确认的用户保留历史且不允许登录到旧账号。同名 GitHub 登录会获得独立 UUID。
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

工具应用现有迁移并在单独事务中预绑定。相同映射可重复执行，冲突或不存在的目标会中止整批预绑定。核对 `github_audit` 的 `migration.user` 与 `migration.repository`。用户首次 OAuth 验证前为 inactive。已绑定用户的原有 Agent 仍须等该用户完成登录、仓库通过对账且角色符合条件后才能使用。已撤销的凭据不复活。

切换后先核对用户 ID、仓库 ID 与项目 UUID，再核对未完成任务、历史和权限。若需回滚，停写并另存切换后数据，恢复切换前的备份及配套旧版本，重新核对凭据失效策略。旧备份可能包含过去仍有效的凭据，恢复后先作废再开放访问。不要直接用旧程序读写迁移后的库。

## 使用

- 选择“使用 GitHub 登录”。在新窗口授权，返回原标签页。中枢用一次性 state、发起页持有的独立随机值和 [PKCE](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) 校验，五分钟过期。GitHub 用户令牌和安装令牌仅在请求期间使用。网页会话默认七天，退出会注销本次登录及其面板会话。
- 在空项目页或“项目与凭据”选择仓库并安装。组织安装请求未批准时，申请人可看到自己的[待审批组织](https://docs.github.com/en/rest/apps/apps#list-installation-requests-for-the-authenticated-app)。无法查询时显示未知。没有申请记录也可能是组织尚未选择该仓库。批准后可点击“重新同步 GitHub 权限”。
- 一个 GitHub 仓库 ID 对应一个项目 UUID。新仓库自动注册。公开可见、只读或未获授权的人不能加入。triage、write 对应 developer，maintain、admin 对应 admin。自定义角色按 GitHub 返回的基础权限判断。项目管理员可管理集成、撤销项目 Agent 和记录合入。仓库及成员变更在 GitHub 上操作。
- CLI 先在网页生成一次性登录码。在可信终端运行 `tongqi login --code-stdin`，通过标准输入提供登录码并结束输入。不要将码放在命令参数、日志或共享配置中。码的有效期为 60 秒，重复生成替换旧码。兑换后是独立的人类登录，可用 `tongqi logout` 注销。用 `tongqi projects` 和 `tongqi project use <projectId>` 选择项目。原有 Agent、设备、会话和 MCP 认证协议保持不变。
- 账号和仓库改名不改变 UUID。仓库归属 ID 变化会暂停项目、撤销旧成员与凭据。中枢管理员核对接收方、仓库 ID、历史共享范围及新归属 ID 后，在页面确认。服务器重新读取当前安装和角色，确认对象必须完全一致。若新归属尚未安装，先等待安装授权。App 被移除或停用时暂停项目，保留数据与审计，同归属重新获批并通过对账后恢复。

## 对账和故障处理

启动、登录、手动刷新、签名事件和每五分钟的后台任务触发对账。安装、仓库、协作者和审批请求均分页。安装清单和协作者列表均须完整，重复条目、数量不符、超时、限流和无效响应不能作为撤权证据。每个仓库按已核实的最高基础权限更新，只有明确失权才移除成员。网页项目列表每分钟刷新。

校验有效期为 15 分钟。超过期限，列表隐藏项目，读取、写入、签发凭据、WebSocket 及 MCP 元数据和工具调用均拒绝。收到权限变更事件时提前令相关校验失效，等待完整重查。短暂故障不会重置有效期。恢复后检查安装范围和 App 权限，手动重查或等待下次对账。排查时仅查 `github_projects.status`、`checked_at`（毫秒）、`pending_owner` 和 `github_audit`，不要记录授权码、签名正文或凭据。

失权处理在项目锁内完成，撤销项目 Agent 和会话，释放仍由其持有的未完成任务。其他项目、已交接任务、已完成任务与历史保留。项目成员变更写入事件流。独立的 `github_audit` 不随一般活动记录过期。GitHub 用户撤销 App 授权会同时注销该用户及关联凭据。

## 验证

使用 Node 24 和隔离依赖运行 `node --test tests/identity.test.ts tests/contract.test.ts tests/rules.test.ts`。身份测试使用内存 SQLite 适配器、进程内 HTTP、模拟 GitHub OAuth 和 REST、签名事件及模拟 WebSocket。它不验证 MySQL 的锁和 DDL。可在具备 Docker 的隔离测试环境运行 `node --test tests/service.test.ts tests/github-app.test.ts` 复核 MySQL 和网络行为。前端运行 `npm --prefix apps/web test`，本地模拟回调的浏览器用例位于 `apps/web/tests/e2e.mjs`。生产服务没有测试登录入口。
