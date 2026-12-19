"use client";

import { useEffect, useState } from "react";
import { Body1, Button, Caption1, Input, Subtitle2 } from "@fluentui/react-components";
import { callV1 } from "@/lib/api";
import type { Response } from "@/lib/protocol";

type Admissions = Response<"list_hub_admissions">;
type Scope = Admissions["users"][number] | Admissions["repositories"][number];

function numeric(value: string) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
}

export function HubAdmissions({ token, reload }: { token: string; reload: () => Promise<void> }) {
  const [data, setData] = useState<Admissions>();
  const [owner, setOwner] = useState("");
  const [user, setUser] = useState("");
  const [installation, setInstallation] = useState("");
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const ownerId = numeric(owner);
  useEffect(() => {
    const controller = new AbortController();
    void callV1("list_hub_admissions", {}, { token, signal: controller.signal })
      .then(setData)
      .catch(() => {
        if (!controller.signal.aborted) setNotice("无法读取本站准入清单，请刷新页面。");
      });
    return () => controller.abort();
  }, [token]);

  async function update(scope: Scope, allow: boolean) {
    const target =
      "githubId" in scope
        ? "用户 " + scope.githubId
        : "安装 " + scope.installationId + " 的仓库 " + scope.repoId;
    if (
      !window.confirm(
        `${allow ? "批准" : "撤销"}归属账号 ${scope.ownerId} 下的${target}？` +
          (allow ? "请先通过可信渠道核对数字 ID。" : "将立即撤销相关项目凭据，历史保留。"),
      )
    )
      return;
    setBusy(true);
    setNotice("");
    try {
      if ("githubId" in scope) await callV1("set_hub_user", { ...scope, allow }, { token });
      else await callV1("set_hub_repository", { ...scope, allow }, { token });
      setData(await callV1("list_hub_admissions", {}, { token }));
      await reload();
      setNotice(allow ? "已批准。请重新同步 GitHub 权限，并请成员重新登录以验证访问范围。" : "已撤销。");
    } catch {
      setNotice("操作或清单刷新失败，请重新载入核对。更换安装或归属前需先撤销原批准。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details>
      <summary>
        <Subtitle2>管理本站准入</Subtitle2>
      </summary>
      <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
        <Body1>
          使用 GitHub 数字 ID。先指定仓库所属的个人或组织，再分别批准成员和仓库。管理员本人也需要成员准入。
        </Body1>
        <label>
          归属账号 ID <Input value={owner} onChange={(_, v) => setOwner(v.value)} />
        </label>
        <label>
          成员用户 ID <Input value={user} onChange={(_, v) => setUser(v.value)} />
        </label>
        <Button
          disabled={busy || !data || !ownerId || !numeric(user)}
          onClick={() => void update({ ownerId, githubId: numeric(user) }, true)}
        >
          邀请该归属下的成员
        </Button>
        <label>
          安装 ID <Input value={installation} onChange={(_, v) => setInstallation(v.value)} />
        </label>
        <label>
          仓库 ID <Input value={repo} onChange={(_, v) => setRepo(v.value)} />
        </label>
        <Button
          disabled={busy || !data || !ownerId || !numeric(installation) || !numeric(repo)}
          onClick={() =>
            void update({ ownerId, installationId: numeric(installation), repoId: numeric(repo) }, true)
          }
        >
          批准此安装的指定仓库
        </Button>
        {notice && <Body1 role="status">{notice}</Body1>}
        {data && <Caption1>已批准范围 · 以 GitHub 当前有效权限为限</Caption1>}
        {data?.users.map((u) => (
          <div key={u.githubId + "-" + u.ownerId}>
            归属 {u.ownerId} · 成员 {u.githubId}{" "}
            <Button disabled={busy} onClick={() => void update(u, false)}>
              撤销成员
            </Button>
          </div>
        ))}
        {data?.repositories.map((r) => (
          <div key={r.repoId}>
            归属 {r.ownerId} · 安装 {r.installationId} · 仓库 {r.repoId}{" "}
            <Button disabled={busy} onClick={() => void update(r, false)}>
              撤销仓库
            </Button>
          </div>
        ))}
      </div>
    </details>
  );
}
