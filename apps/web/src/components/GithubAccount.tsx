"use client";

import { useEffect, useState } from "react";
import { Button, Card, Body1, Caption1, Subtitle2 } from "@fluentui/react-components";
import { HubAdmissions } from "./HubAdmissions";
import { callV1 } from "@/lib/api";
import type { Response } from "@/lib/protocol";

type Status = Response<"github_status">;
export function GithubAccount({ token, reload }: { token: string; reload: () => Promise<void> }) {
  const [state, setState] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [code, setCode] = useState("");
  const load = () => callV1("github_status", {}, { token }).then(setState);
  useEffect(() => {
    void load().catch(() => setNotice("无法查询 GitHub 安装状态。"));
  }, [token]);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(""), 60000);
    return () => clearTimeout(timer);
  }, [code]);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    try {
      await action();
    } catch {
      setNotice("操作未完成，请稍后重新检查 GitHub 授权。");
    } finally {
      setBusy(false);
    }
  }
  async function refresh(transfer?: Status["transfers"][number]) {
    if (
      transfer &&
      !window.confirm(
        `已核对仓库 ${transfer.repoId} 和接收方 ${transfer.ownerId}，允许新归属的协作者访问历史数据？`,
      )
    )
      return;
    if (transfer) await callV1("confirm_github_transfer", transfer, { token });
    else if (!(await callV1("refresh_github", {}, { token })).complete)
      setNotice("部分仓库暂时无法验证。超过校验期限的项目已限制访问。");
    await reload();
    await load();
  }
  return (
    <Card style={{ padding: 18, gap: 10, marginBottom: 16 }}>
      <Subtitle2 as="h2">GitHub 仓库与权限{state?.admin ? " · 中枢管理员" : ""}</Subtitle2>
      <Body1>
        仓库管理者请在 GitHub 仅选择目标仓库，并将归属、安装和仓库数字 ID
        交给本站管理员审核。普通成员无需安装。
      </Body1>
      {state && (
        <Caption1>
          GitHub ID {state.githubId} ·{" "}
          <a href={state.installUrl} target="_blank" rel="noreferrer">
            选择仓库并安装 GitHub App ↗
          </a>
        </Caption1>
      )}
      {state?.admin && <HubAdmissions token={token} reload={reload} />}
      {state?.pending === null && <Body1>暂时无法查询组织审批状态。</Body1>}
      {state?.pending?.map((org) => (
        <Body1 key={org}>等待组织 {org} 管理员批准安装</Body1>
      ))}
      {state?.stale && (
        <Body1>部分项目已暂停或校验已过期。请检查安装并重新同步。个人授权每 8 小时需重新登录验证。</Body1>
      )}
      {state?.transfers.map((t) => (
        <div key={t.repoId}>
          仓库 ID {t.repoId} 已暂停。确认后，新归属的协作者可访问项目历史。
          <Button disabled={busy} onClick={() => void run(() => refresh(t))}>
            确认新归属 ID {t.ownerId}
          </Button>
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Button disabled={busy} onClick={() => void run(() => refresh())}>
          重新同步 GitHub 权限
        </Button>
        <Button
          disabled={busy}
          onClick={() => void run(async () => setCode((await callV1("issue_cli_code", {}, { token })).code))}
        >
          生成 CLI 登录码
        </Button>
      </div>
      {code && (
        <div>
          仅供本人使用，60 秒内用 <code>tongqi login --code-stdin</code> 兑换一次。
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{code}</pre>
          <Button onClick={() => setCode("")}>隐藏</Button>
        </div>
      )}
      {notice && <Body1 role="status">{notice}</Body1>}
    </Card>
  );
}
