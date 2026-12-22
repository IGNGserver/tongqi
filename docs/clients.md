# 客户端接入指南

同契支持两种接入方式：

- **HTTP 直连（推荐起步）**：只需在 Web 创建 MCP 令牌并复制配置片段，无需安装本地 CLI。适合查询上下文、任务和冲突状态。
- **CLI stdio + Git 钩子（进阶协作）**：适合认领任务和提交代码。`post-commit` 会自动记录改动路径，心跳每 30 秒续期一次，租约有效期为 90 秒。

> 支持 `instructions` 的同契版本会在 MCP 初始化时自动下发协作说明（源文件见 [`integrations/shared/instructions.md`](../integrations/shared/instructions.md)）。如需项目级补充约定，可写入仓库根目录的 `AGENTS.md`。

## 快速接入（HTTP 直连）

四步完成接入：

1. **打开「使用设置」**：用 GitHub 登录同契 Web 控制台，确认顶部显示的 MCP 端点地址（形如 `https://<host>/mcp`）。
2. **创建 MCP 令牌**：在「令牌管理」选择作用域并创建令牌：
   - **用户级**：可直接创建，用于查询你有权访问的仓库。
   - **仓库级**：签发或轮换前，需先在目标仓库的「在线设备」点击「开启协作」，并在最近一次心跳后 90 秒内完成创建（也可在已登录并选好项目的 CLI 运行 `tongqi session open --device local --harness Codex`）。
3. **保存环境变量**：一次性明文令牌仅显示一次，隐藏或离开页面后无法再查看。将其存入客户端环境变量 `TONGQI_MCP_TOKEN`，**不要**将明文写入配置文件或提交到 Git。
4. **复制下方片段并验证**：在 Web 的 **快速接入 · Quick Connect** 面板切换标签即可复制对应配置，或使用下列模板（将 `https://<host>` 替换为你的同契地址）。

### Codex（`config.toml`）

```toml
[mcp_servers.tongqi]
url = "https://<host>/mcp"
bearer_token_env_var = "TONGQI_MCP_TOKEN"
```

### OpenCode（`opencode.json`）

```json
{
  "mcp": {
    "servers": {
      "tongqi": {
        "type": "remote",
        "url": "https://<host>/mcp",
        "oauth": false,
        "headers": {
          "Authorization": "Bearer {env:TONGQI_MCP_TOKEN}"
        }
      }
    }
  }
}
```

> 沿用旧版 OpenCode 配置格式时，将 `tongqi` 从 `mcp.servers` 移到 `mcp` 下。

### DSH（Cordis YAML）

```yaml
- id: mcp-tongqi
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: tongqi
    transport: streamable-http
    url: "https://<host>/mcp"
    expandTemplates: true
    headers:
      Authorization: 'Bearer ${credential:TONGQI_MCP_TOKEN}'
```

> 需启用 DSH 本地凭据提供方以读取环境变量 `TONGQI_MCP_TOKEN`。

### 验证连通性（`curl`）

在已设置 `TONGQI_MCP_TOKEN` 的终端运行以下命令（通过 stdin 传入请求头，避免明文出现在进程参数中）：

```bash
set +x
curl -q -sS 'https://<host>/mcp' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"quick-connect","version":"1"}}}' \
  -w '\nHTTP %{http_code}\n' -H @- <<EOF
Authorization: Bearer $TONGQI_MCP_TOKEN
EOF
```

返回 `HTTP 200` 且响应中包含 `result.serverInfo.name` 为 `"tongqi"` 即表示接入成功。

## 常见错误与恢复

| 错误 / 状态码 | 含义 | 处理步骤 |
| --- | --- | --- |
| `HTTP 401` | 缺少或无效的 `Authorization` Bearer 令牌 | 确认环境变量 `TONGQI_MCP_TOKEN` 已导出且客户端已重启；检查是否误带多余引号或空格。 |
| `-32001`（已吊销） | 令牌已被轮换或吊销 | 在 Web「使用设置 → 令牌管理」创建新令牌，更新 `TONGQI_MCP_TOKEN` 后重启客户端。 |
| `-32002`（已过期） | 凭据或会话已过期 | 更换为新签发令牌或重新打开协作会话。 |
| `-32010`（账号停用） | 同契账号已被管理员停用 | 联系站点管理员恢复账号状态。 |
| `-32020`（仓库不可用） | 目标仓库不存在、未绑定或无权访问 | 在「我的仓库」确认仓库已绑定，并核对 GitHub 协作者权限或白名单。 |
| `-32030` / `-32031` / `-32032` | 访问被撤销、命中黑名单或角色不足 | 核对令牌作用域（用户级 vs 仓库级）、仓库 `min_role` 与白名单/黑名单规则（见[访问模式文档](access-model.md)）。 |
| `-32040`（需要会话） | 当前操作需要活跃协作会话 | 在目标仓库「在线设备」点击「开启协作」，或在 CLI 运行 `tongqi session open --device local --harness Codex`，保持心跳后在 90 秒租约窗口内重试。 |

## 可选进阶：CLI stdio + Git 钩子

需要自动 `post-commit` 改动路径上报、独立会话隔离或 90 秒租约心跳时，使用本地 CLI stdio 模式。

### 客户端 stdio 配置

**Codex（`config.toml`）**

```toml
[mcp_servers.tongqi]
command = "tongqi"
args = ["mcp"]
env = { TONGQI_URL = "https://<host>" }
env_vars = ["TONGQI_STATE_DIR", "TONGQI_SESSION"]
```

**OpenCode（`opencode.json`）**

```json
{
  "mcp": {
    "servers": {
      "tongqi": {
        "type": "local",
        "command": ["tongqi", "mcp"],
        "environment": {
          "TONGQI_URL": "https://<host>"
        }
      }
    }
  }
}
```

**DSH（Cordis YAML）**

```yaml
- id: mcp-tongqi
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: tongqi
    transport: stdio
    command: tongqi
    args: ["mcp"]
    env:
      TONGQI_URL: "https://<host>"
```

### 从两个 Git 工作区协作

先按 [README](../README.md) 在隔离环境启动同契。每位成员使用自己的 OS 账号、Git 工作区和同契账号。下面使用 Bash 和 Node 24，示例仓库为虚构的 `fixture/atlas`。首次验证只在一次性仓库操作。Hub 不持有模型密钥，不会替成员执行 Git 或操作 GitHub。

#### 登录与项目

两位成员先各自在同契源码根目录执行前两行。将 CHECKOUT 设为各自的合成工作区绝对路径，再进入该目录。使用 Web 同源入口，默认环回端口为 3000。远端访问需使用受控的 HTTPS 网关和支持 Upgrade 的 WebSocket 代理。

```bash
TONGQI_CLI="$PWD/apps/cli/bin/tongqi.mjs"
tongqi() { node "$TONGQI_CLI" "$@"; }
cd "${CHECKOUT:?请先指定个人测试工作区}"
export TONGQI_URL=http://127.0.0.1:3000
export TONGQI_REPO=fixture/atlas
tongqi doctor
```

**1. 在 Web 用 GitHub 登录。** 站点需先完成首次安装（见 [GitHub 登录与迁移](github-login.md)）。两位成员各自打开 Web 面板，选择“使用 GitHub 登录”，完成 OAuth 后进入看板；任何通过 GitHub 验证的账号都能登录，默认角色由站点访问模式决定（`public` 为普通用户，`approval`/`private` 为访客）。示例中 `atlas_owner` 担任站长或中枢管理员，`atlas_dev` 为普通用户/访客；已有管理员/站长可直接登录既有站点。

**2. 绑定仓库并授权。** 仓库的 GitHub 所有者或管理员在「我的仓库 → 绑定新仓库」按三步引导填写 `fixture/atlas` 的仓库全名、安装 ID、仓库 ID；`public`/`approval` 下普通用户及以上可绑定，`private` 下仅站长可绑定。新绑定默认 `min_role=user`（旧库回填的仓库为 `whitelist_only`）。让 `atlas_dev` 可协作：

- 在 GitHub 把 `atlas_dev` 加为仓库协作者（`push`/`triage` 同步为项目 `developer`，`admin`/`maintain` 同步为项目 `admin`）；或
- 由仓库管理者在「我的仓库」把 `atlas_dev` 的 GitHub 数字 ID 加入白名单（访客需白名单；新绑定默认 `min_role=user` 下普通用户及以上本就可访问）；需要限制访问时提高 `min_role`（`whitelist_only` 最严格）或加入黑名单。规则顺序为黑名单 > 白名单 > 最低角色层级，详见[访问模式、站点角色与仓库规则](access-model.md)。

**3. 生成 CLI 登录码并兑换。** 每位成员在自己的浏览器打开「使用设置」，点击“获取命令行一次性登录码”（60 秒内有效、仅一次；重复生成替换旧码）。在可信终端关闭 shell 跟踪后经标准输入提交，不把码放进命令参数、日志或共享配置：

```bash
set +x
read -rs -p '一次性登录码 ' code
printf '\n'
printf '%s\n' "$code" | tongqi login --code-stdin
unset code
```

兑换后是独立的人类登录，令牌保存在私有状态目录的 `user.json`；`tongqi logout` 可注销。旧版的密码注册/登录与 `tongqi project create`、`tongqi repo add`、`tongqi member set` 已停用：项目与仓库在 Web 绑定，项目角色由 GitHub 协作者权限同步，站点角色由「站点管理」维护。

**4. 选择项目。** 两位成员分别执行 `tongqi projects` 与 `tongqi project use <projectId>`（如有重名或同名项目，用项目 ID；示例项目 `fixture/atlas` 由绑定生成）。两边均用 `tongqi context --json` 核对 `project.projectId`、角色和仓库；访问被拒绝时先确认站点模式、站点角色、仓库策略/白名单以及 GitHub 协作者关系。

#### 独立会话与 Git 报备

所有者执行以下命令，开发者把设备与 Harness 分别改为 `lab-b` 和 `DSH`。每个设备与 Harness 组合只需签发一次 Agent。每个对话必须新开会话。会话、Agent 和登录各有独立凭据。默认写在 Git 元数据目录内的 tongqi 子目录。用 TONGQI_STATE_DIR 覆盖时，指定工作区外的私有目录，每个账号和 Hub 单独使用。不能将目录或配置片段提交到 Git。

```bash
tongqi agent issue --device lab-a --harness Codex
tongqi session open --device lab-a --harness Codex
tongqi session status
tongqi hooks status
tongqi hooks install
```

在每个对话自己的 shell 中，把刚返回的 sessionId 设为 TONGQI_SESSION，防止第二个对话改动活动会话选择。可用以下方式读取 ID。在提示时粘贴 **ID**，不要输入令牌。另开同一工作区的终端执行 `tongqi heartbeat --loop --session` 并附该 ID，或在该 shell 中启动下方后台心跳，结束时只停止自己的进程。

```bash
read -r -p '本对话的 sessionId ' TONGQI_SESSION
export TONGQI_SESSION
tongqi heartbeat --loop &
heartbeat_pid=$!
```

所有者用 `tongqi task start --title 接口 --scope file:fixture/atlas:shared.ts` 建任务。开发者执行以下命令，先核对不同目录可并行，再核对同文件提醒。两人都可在 Web 看到变化。

```bash
tongqi task start --title 面板 --scope file:fixture/atlas:ui/view.ts
tongqi task scope --source planned --scope file:fixture/atlas:shared.ts
tongqi task conflicts
tongqi task progress --progress testing --note 联调中
```

仅在合成工作区自行提交一个改动，再用 `tongqi context --json` 核对 actual。post-commit 收集 HEAD 中的路径。离线时须能从 TONGQI_REPO 或 origin 确定仓库，才可在请求之前暂存路径。恢复后用 `tongqi hook post-checkout` 重试，或在后续 commit、checkout、merge 时重试。心跳、归属、租约全部通过才上报。计划与实际范围均为全量替换，单次最多 256 项。钩子不阻塞 Git 提交生效。多会话且未固定会话时钩子跳过。默认 Git 钩子目录在关联 worktree 间共享，安装前核对，检测到自定义钩子目录时拒绝改动。用 `tongqi hooks uninstall` 卸载。

- `tongqi task deps` 后接前置任务 ID 列表，依赖只控制合入顺序。用 `tongqi task handoff --note 待接手` 释放，再由接手人执行 `tongqi task claim` 加任务 ID。指定交接可追加 `--to` 加在线会话 ID，接手人运行 `tongqi recover`。
- `tongqi task finish --summary 已完成 --tests 验证结果 --handoff 后续事项` 提交结果。完成开发与合入分开。仅在确已合入时，由 owner/admin 在未设置 TONGQI_SESSION 和 TONGQI_AGENT 的人类终端执行 `tongqi task merge --task` 加任务 ID。此命令仅登记已发生的事实，不调用 GitHub，不推断 CI 成功。
- `tongqi watch --ws` 首次从当前快照开始，已有会话游标时从上次读取处继续。用 `--after 0` 从头查看可见事件。updates 和 watch 共享该会话的读取位置，避免同时运行多个消费者。断线后用 `tongqi recover --json` 先心跳再核对任务，再用 `tongqi updates` 读取遗漏。超过 90 秒的预约不可自动恢复，确认状态后再手动认领。
- 完成后 `kill "$heartbeat_pid"`，再 `unset TONGQI_SESSION`。人类终端可用 `tongqi agent revoke` 加 Agent ID 撤销整个 Agent 及其会话。使用 `tongqi logout` 注销当前用户登录及其派生的人类会话。独立 Agent 授权保留至撤销。断网登出无法确认时需联网重试。

#### Harness 片段渲染

固定会话后运行 `tongqi integration render codex --json`，或将 codex 换为 dsh、opencode。取返回的 snippet 字符串，放到该对话独占的临时配置。固定会话片段配合同一会话的心跳使用。另一种方式是用 `tongqi session run` 新开会话并托管心跳，此时必须让 Harness 把进程中的 TONGQI_SESSION 传给 MCP 子进程，禁止再配置旧的固定 ID。

为模型提供非秘密的 projectId 和[协作说明](../integrations/shared/instructions.md)。所有 MCP 工具都需要 projectId，写入时按[协议](v1.md)传新 requestId，重试复用原 ID 和参数。成功的 start_task、claim_task 会更新本地钩子所用的当前任务，消息内容不会选择任务或触发执行。模型需主动调用 get_context 和 get_updates。MCP 会话授权不等同于操作系统沙箱，运行不可信代码时隔离人类登录目录和其他成员的文件。

## 验收范围

- 在 README 的一次性测试脚本前设置 `TONGQI_TEST_CODEX=1` 可使用 PATH 中的 Codex App Server 读取独立 CODEX_HOME 的片段并列出工具。设置 `TONGQI_TEST_DSH_ROOT` 为已安装的受信任 DSH 软件包根目录时，用该包的 YAML 解析器和 dsh-mcp-client 的 Config、probeServer 完成协商和工具发现。设置 `TONGQI_TEST_OPENCODE=1` 可使用 PATH 中的 OpenCode 按同契生成的原片段连接 MCP。OpenCode 2.0.18 冷启动时首次 `mcp list` 可能为空；测试会短暂等待并确认 `tongqi` 已连接。三项均使用临时 HOME 与合成项目，不启动模型，不访问已有配置。
- 独立真机验收需要两台不同设备、两个测试成员、独立 Git 工作区与各自的 Harness 配置。通过受控 HTTPS/WSS 入口核对两个 Agent 和同一 Harness 的并行对话身份。在实际对话中分别发现和调用工具，检查私信隔离、提交钩子、同文件提醒、异目录并行、依赖与交接。切断一端实际网络并测试短断与超过 90 秒的长断，核对游标续读、补报、预约失效与手动认领。撤销仓库访问（移出白名单、加入黑名单、提高 `min_role`、降级角色或停用账号）或撤销 Agent 后，确认已开的订阅关闭、HTTP 与 MCP 拒绝，另一成员继续工作。重启客户端与同一测试数据卷后确认任务、契约和审计可恢复。
- GitHub 托管端需单独授权与隔离测试仓库，见[安装、真实投递和漏投复验](github.md)。仅记录脱敏的结果与计数。
