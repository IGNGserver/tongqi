# GitHub 仓库事件与补同步

> 迁移 006 起先完成[本站准入、安装及个人授权](github-login.md)，迁移 008 起访问模式、站点角色与仓库 ACL 也可直接管理仓库可见性。下文手动登记仓库和重复绑定同一仓库的旧流程已停用。PR 连接与独立 Webhook 均不能创建项目、授予成员权限或替代目录对账。

同一项目的同一仓库可选 GitHub App 或独立仓库 Webhook。切换前先撤销原连接。仓库名相同的另一个项目必须单独连接。GitHub App 连接/同步/断开仅项目 owner/admin 的用户登录可操作；008 的仓库 App 授权可由仓库管理者或策略管理者在「我的仓库」的可选集成中发起；Agent、会话和 MCP 均无此权限。接口见 [v1 管理操作](v1.md#可选管理接口)；访问模式与仓库规则的完整语义见[访问模式、站点角色与仓库规则](access-model.md)。

## GitHub App 配置

App 默认关闭。以下配置仅用于另行授权的隔离验收环境。不要将开发机、管理端口或 MySQL 暴露给外网。

1. 由测试环境管理员准备专用 GitHub.com App。仓库权限严格限定为 Metadata、Pull requests、Checks、Commit statuses、Actions 五项只读。组织事件还可申请 Members 只读。订阅 pull_request、check_run、status、workflow_run，保留安装和用户授权生命周期事件。使用 JSON Webhook，地址为专用 HTTPS 站点的 `/hooks/github/app`。参见 [GitHub 事件说明](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。
2. App 的用户授权回调为 Web 同源 HTTPS 地址加 `/github/callback`，无尾斜杠、参数或片段。安装与用户授权分开，关闭安装期间自动请求用户授权，留空 Setup URL。网关保留 Host、Origin、WebSocket Upgrade、签名头和原始正文，仅 Webhook 接收路径需由 GitHub 访问。限制面板与回调页仅供测试人员使用。关闭请求目标和查询串、头、正文、响应、追踪及录屏记录。不得把私有地址、身份数据、载荷或凭据写入日志、代码和验收附件。
3. 在构建目录外由密钥管理器提供 JSON 文件，限制读取权限，确保容器内的 node 用户可只读。所有值为字符串。键为 `TONGQI_GH_APP_ID`（十进制）、`TONGQI_GH_SLUG`（小写）、`TONGQI_GH_CLIENT_ID`、`TONGQI_GH_CLIENT_SECRET`、`TONGQI_GH_PRIVATE_KEY`（RSA PEM，至少 2048 位）、`TONGQI_GH_WEBHOOK_SECRET`（独立随机密钥，至少 32 字符，须与 App 一致）和 `TONGQI_GH_CALLBACK`（上一步的完整回调地址）。与独立仓库 Webhook 分开用密钥，不把文件交给 Web。
4. 按 [README](../README.md) 在空白构建副本中准备独立数据库配置和未占用的环回端口。将环境变量 `TONGQI_GH_CONFIG_FILE` 指向该文件的绝对路径。仅在专用测试主机运行下列命令，保留项目名用于停止同一实例。独立运行核心时用 `TONGQI_GH_CONFIG` 指向文件。指定了无效文件时服务拒绝启动。

```bash
export COMPOSE_PROJECT_NAME="tqgh$(openssl rand -hex 6)"
docker compose -f compose.yaml -f compose.github.yaml config -q
docker compose -f compose.yaml -f compose.github.yaml up --build --wait
```

## 连接、查看和断开

- 在「我的仓库」选择已绑定的仓库，展开“可选集成：连接 GitHub App 补同步 PR 与检查”发起；或进入项目「项目设置 → 高级集成：PR 自动同步与 Webhook」。点击“在 GitHub 安装或配置 App”，仅勾选测试仓库。安装完成后回到原页面，点击“开始连接 GitHub App”，在同一浏览器的新标签页使用该仓库管理员账号授权。保留原页，五分钟内完成。取消、超时或授权失败可重新开始。参见 [安装入口](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party) 和 [用户授权流程](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)。
- 服务端校验一次性 state 和 PKCE，核对用户身份与[该用户可访问的安装仓库](https://docs.github.com/en/rest/apps/installations)，最多查 10 页，每页 100 项。以 [App JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app) 查验 App、仓库对应安装及暂停状态，按仓库数字 ID 申请[单仓库只读令牌](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)。重新核对安装、所有者、仓库 ID、全名、只读权限、授权者 ID 和[管理员身份](https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user)。连接与仓库事件入库、补同步前均检查安装和管理员权限。身份不符、重定向或无法验证时拒绝更新。
- 服务只向 GitHub.com 发起认证换令牌和只读查询。用户及安装访问令牌只在本次调用期间使用。不会创建、批准或合并 PR，也不修改安装、仓库或 CI。MySQL 仅保存必要关联、事实、审计和去重信息。连接管理事件为 start_github_app、connect_github_app、sync_github_app、disconnect_github_app，投递生效记录 github_app. 加事件名，主体为连接授权人。
- “补同步”留空按更新时间读取最近 10 个[各状态 PR](https://docs.github.com/en/rest/pulls/pulls)，填正整数可追查更早或漏投的指定 PR。对当前 head SHA 读取[提交状态](https://docs.github.com/en/rest/commits/statuses)、[最新检查](https://docs.github.com/en/rest/checks/runs)和[工作流](https://docs.github.com/en/rest/actions/workflow-runs)。每类最多 10 页，每页 100 项。读取不完整、超过时限或并发新投递改变连接版本时，放弃整批快照，稍后可按编号重试。设置页展示最近 20 条已知 PR，时间指上次成功补同步。无定时轮询，不做全库导入。
- “断开本项目连接”删除本连接及所缓存的 PR、检查和投递记录，重算任务检查。任务绑定、已记载的合入和审计保留，不卸载 GitHub 端 App。连接管理员被降权或移除时随目录对账/成员角色变更清理。收到已验签的卸载、暂停、移除仓库或撤销用户授权事件时，断开受影响连接并记录 github_app.revoked。远端撤销通知若漏投，缓存不会自行消失，尤其用户授权与安装授权相互独立。紧急停用请先在同契断开，再由管理员处理 GitHub 端授权。

## 独立仓库 Webhook

该模式只接收投递，无需 GitHub 访问令牌。漏投需从 GitHub 端重投。
1. 部署管理员在服务端配置独立随机的 `TONGQI_HOOK_KEY`，推荐 32 字节随机数的十六进制编码。未配置时禁用签发和投递。Web 服务无需拿到此值。保持该值稳定，替换会使所有既有签名失效。
2. 在项目「项目设置 → GitHub → 高级集成：PR 自动同步与 Webhook」中为已绑定仓库签发 Webhook（项目需已有绑定仓库；`new_only` 下通过 GitHub 校验的 `POST /v1/my/repos` 绑定同样适用）。由项目所有者或管理员（项目角色 `owner`/`admin`）选择“签发 Webhook”；Agent、会话和 MCP 无权限。每个项目的每个仓库最多一个有效 Hook。记录路径和一次性密钥，隐藏之后无法读取密钥。丢失可撤销后重新签发。
3. 对隔离测试仓库单独配置可达的 HTTPS 回调地址，路径为 `/hooks/github/<hookId>`。反向代理须保留原始请求体和签名头。面板显示的本地地址只供本机模拟。Content type 选 `application/json`，Secret 填该 Hook 的一次性密钥。选择 Pull requests、Statuses 和可用的 Check runs、Workflow runs。只对需要的事件授权。参见 [GitHub 验签说明](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) 和 [事件格式](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。
4. 新建绑定相同仓库、来源分支和目标分支的任务。用隔离仓库的 PR 检查编号回填、当前提交检查结果和合并依赖。查看 GitHub 投递历史和同契事件流。撤销时先在同契撤销，再移除仓库端配置。签发管理员被降权或移除也会注销该 Hook。

## 处理边界
- 服务端限制请求体为 8 MiB，先对原始字节校验 X-Hub-Signature-256，再解析 JSON。按 Hook 绑定的项目和仓库双重限定。相同 X-GitHub-Delivery 或相同请求体的重投不重复生效，同 ID 不同正文拒绝处理。只保存摘要和同步所需元数据，不落原始载荷。ping 返回成功，不改任务。
- pull_request 按仓库、来源分支、目标分支及已有 PR 编号匹配。无编号时只自动绑定开放 PR。v1 没有 fork 来源字段，因此不自动匹配跨仓库 PR。旧时间戳不能覆盖更新的 PR，已合入事实不会被后来的旧事件撤销。
- status、check_run、workflow_run 按当前 PR 的 head SHA 汇总。失败优先，其次运行中，再次未知，所有绑定有成功结果时才显示通过。新 head 不沿用旧检查。该汇总仅涵盖已收到或已查得的事实，App 只有跳过或中性的检查时显示未知，不代表 GitHub 分支保护或全部必需检查已满足。
- 所有绑定 PR 都已合入、开发状态 finished 且前置已合入时，同契才自动更新任务合入标记。外部事件不会替人完成开发、执行合并或运行命令。独立 Webhook 的审计事件类型以 github. 开头，subject 为仓库，userId 为授权签发人。

## 本机复验

使用 README 中的 Node 24 构建副本，根目录已 npm ci，Docker 可运行一次性 MySQL，CHROMIUM_PATH 指向本机 Chromium 可执行文件。以下命令使用本地 HTTP 模拟 GitHub、真实服务与数据库、生产构建的 Web 和回环浏览器回调，不需要 GitHub 凭据。

```bash
(cd apps/web && npm ci && npm test && NEXT_TELEMETRY_DISABLED=1 npm run build)
npm run typecheck && npm run contract
TONGQI_APP_BROWSER=1 node --test tests/github-app.test.ts
```

## 后续隔离托管端验收（尚未执行）

仅在获得单独授权后，由测试管理员使用独立测试组织、合成身份和可丢弃仓库操作 GitHub。使用独立的 HTTPS 测试主机和全新数据卷。每项仅记录通过与否、计数和脱敏错误类别。

1. 备好同仓库开放 PR、历史已关闭未合入 PR 和带有合成 CI 结果的已合入 PR。两个同契项目登记同一个仓库。按上文只连接项目甲，验证真实安装选择、OAuth 回调、仓库管理员授权成功、非管理员授权失败、返回的安装和仓库数字身份与 GitHub 一致。乙的连接、任务变化和投递事件应均为空。
2. 甲按来源分支、目标和 PR 编号绑定开放 PR，将任务置为 finished。留空补同步，核对开放、关闭、合入三种状态。随后按编号取回一条历史 PR。逐条比对 GitHub 上的 head SHA、提交状态、检查和工作流。没有检查时须显示未知。
3. 由测试管理员在隔离仓库触发一次新 head 的 CI，核对真实签名投递的 HTTP 成功状态、新 SHA 不继承旧检查、失败和通过的变化。重投同一事件，审计增量应为零。验收时仅现场对照，不保存投递详情。
4. 在专用测试网关临时对 App 的 pull_request 投递返回 503，由测试管理员在 GitHub 端完成测试 PR 的合入。确认托管端投递失败且同契尚未标记合入，恢复路由。在重投前按编号补同步，验证状态与任务合入标记恢复且存在 sync_github_app 审计。补送旧事件应不能推翻已合入事实。
5. 依次验证本地断开、重新连接后 GitHub 移除仓库、再次授权后撤销用户授权。每次确认连接消失、旧 linkId 失效、迟到投递不再改变任务，乙始终不受影响。复核审计，确认没有仓库写请求。停止专用项目用 `docker compose -f compose.yaml -f compose.github.yaml down`。由测试管理员按隔离环境的回收流程处置测试资源。

尚缺上述真实安装与权限、HTTPS 授权往返、GitHub 托管投递与重投、真实 PR 和 CI 对账、故意漏投后的恢复、远端撤销传播证据。本机模拟结果仅覆盖本地实现。
