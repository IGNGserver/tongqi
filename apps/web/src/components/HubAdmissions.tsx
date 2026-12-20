"use client";

import { useEffect, useState } from "react";
import { Body1, Button, Caption1, Input, Subtitle2 } from "@fluentui/react-components";
import {
  AppsAddIn20Regular,
  ChevronRight20Regular,
  Delete16Regular,
  PersonAdd16Regular,
  ShieldCheckmark20Regular
} from "@fluentui/react-icons";
import { callV1 } from "@/lib/api";
import type { Response } from "@/lib/protocol";

export type Admissions = Response<"list_hub_admissions">;
export interface AdmissionsDraft {
  owner: string;
  user: string;
  installation: string;
  repo: string;
}
type Scope = Admissions["users"][number] | Admissions["repositories"][number];

function numeric(value: string) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
}

interface HubAdmissionsProps {
  token: string;
  reload: () => Promise<void>;
  id?: string;
  inline?: boolean;
  myGithubId?: number;
  data?: Admissions;
  onDataChange?: (next: Admissions) => void;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  draft?: AdmissionsDraft;
  onDraftChange?: (draft: AdmissionsDraft) => void;
}

export function HubAdmissions({
  token,
  reload,
  id,
  inline = false,
  myGithubId,
  data: controlledData,
  onDataChange,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  draft: controlledDraft,
  onDraftChange
}: HubAdmissionsProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isOpen = inline || (controlledOpen ?? internalOpen);
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  const [internalData, setInternalData] = useState<Admissions>();
  const data = controlledData ?? internalData;
  const setData = (next: Admissions) => {
    if (controlledData === undefined) setInternalData(next);
    onDataChange?.(next);
  };

  const [internalDraft, setInternalDraft] = useState<AdmissionsDraft>({
    owner: "",
    user: "",
    installation: "",
    repo: ""
  });
  const draft = controlledDraft ?? internalDraft;
  const updateDraft = (patch: Partial<AdmissionsDraft>) => {
    const next = { ...draft, ...patch };
    if (controlledDraft === undefined) setInternalDraft(next);
    onDraftChange?.(next);
  };
  const { owner, user, installation, repo } = draft;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const ownerId = numeric(owner);
  const userId = numeric(user);
  const installationId = numeric(installation);
  const repoId = numeric(repo);

  useEffect(() => {
    if (controlledData !== undefined) return;
    const controller = new AbortController();
    void callV1("list_hub_admissions", {}, { token, signal: controller.signal })
      .then((res) => {
        setInternalData(res);
        onDataChange?.(res);
      })
      .catch(() => {
        if (!controller.signal.aborted) setNotice("无法读取允许名单，请刷新页面重试。");
      });
    return () => controller.abort();
  }, [token, controlledData, onDataChange]);

  async function update(scope: Scope, allow: boolean) {
    const target =
      "githubId" in scope
        ? `成员 ${scope.githubId}`
        : `仓库 ${scope.repoId}（安装 ${scope.installationId}）`;
    const confirmText = allow
      ? `确定添加归属账号 ${scope.ownerId} 下的${target}？添加后，该账号或仓库即可在同契中同步协作。`
      : `确定移除归属账号 ${scope.ownerId} 下的${target}？移除后相关访问将停止，已有历史记录会保留。`;
    if (!window.confirm(confirmText)) return;

    setBusy(true);
    setNotice("");
    try {
      if ("githubId" in scope) await callV1("set_hub_user", { ...scope, allow }, { token });
      else await callV1("set_hub_repository", { ...scope, allow }, { token });
      const next = await callV1("list_hub_admissions", {}, { token });
      setData(next);
      await reload();
      setNotice(
        allow
          ? "已添加。完成成员和仓库添加后，继续下一步同步仓库即可。"
          : "已从允许名单中移除。"
      );
    } catch {
      setNotice("操作未完成，请刷新核对名单。更换安装或归属前请先移除原记录。");
    } finally {
      setBusy(false);
    }
  }

  const hasSelf = Boolean(myGithubId && data?.users.some((u) => u.githubId === myGithubId));
  const repoCount = data?.repositories.length ?? 0;

  const content = (
    <div className="tq-stack-md" data-testid="hub-admissions">
      <Body1 className="tq-secondary" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
        把你本人、协作成员和目标仓库加入允许名单。先填仓库所属的个人或组织数字 ID，再分别添加成员和仓库。
      </Body1>

      <details className="tq-details" data-testid="id-lookup-guide">
        <summary className="tq-details-summary">如何找到账号 ID、安装 ID 和仓库 ID？</summary>
        <div className="tq-details-body">
          <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
            • <strong>个人账号 ID</strong>：页面右上角已显示你的数字 ID，也可点下方「一键填入我的账号 ID」。
          </Caption1>
          <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
            • <strong>组织账号 ID</strong>：在浏览器打开{" "}
            <code className="mono">https://api.github.com/orgs/组织名</code>，查看开头的{" "}
            <code className="mono">id</code> 数字。
          </Caption1>
          <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
            • <strong>应用安装 ID</strong>：在 GitHub 完成应用安装后，地址栏末尾{" "}
            <code className="mono">.../installations/数字</code> 中的数字就是安装 ID。
          </Caption1>
          <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
            • <strong>仓库 ID</strong>：在浏览器打开{" "}
            <code className="mono">https://api.github.com/repos/所属账号/仓库名</code>，查看开头的{" "}
            <code className="mono">id</code> 数字。
          </Caption1>
        </div>
      </details>

      <div className="tq-inner-surface tq-stack-sm">
        <div className="tq-row-between">
          <label
            htmlFor="tq-admission-owner-id"
            style={{ fontSize: 13, fontWeight: 600, color: "var(--tq-text)" }}
          >
            仓库所属账号 ID
          </label>
          {myGithubId ? (
            <Button
              size="small"
              appearance="outline"
              data-testid="fill-my-owner-id"
              disabled={busy}
              onClick={() => updateDraft({ owner: String(myGithubId) })}
            >
              一键填入我的账号 ID
            </Button>
          ) : null}
        </div>
        <Input
          id="tq-admission-owner-id"
          value={owner}
          inputMode="numeric"
          placeholder="个人或组织的数字 ID"
          className="tq-tabular"
          onChange={(_, v) => updateDraft({ owner: v.value })}
        />
        <Caption1 className="tq-muted">
          下方「添加成员」和「添加仓库」共用这个所属账号 ID。
        </Caption1>
      </div>

      <div className="tq-form-row">
        <div
          className="tq-stack-sm"
          style={{
            background: "var(--tq-surface)",
            border: "1px solid var(--tq-border)",
            borderRadius: "var(--tq-radius-inner)",
            padding: 14,
            alignContent: "start"
          }}
        >
          <div className="tq-row-between">
            <div className="tq-row">
              <PersonAdd16Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Caption1 className="tq-text-main" style={{ fontWeight: 600 }}>
                添加成员（包含你自己）
              </Caption1>
            </div>
            {myGithubId ? (
              <Button
                size="small"
                appearance="subtle"
                data-testid="fill-my-user-id"
                disabled={busy}
                onClick={() => updateDraft({ user: String(myGithubId) })}
              >
                填入我自己
              </Button>
            ) : null}
          </div>
          <label className="tq-stack-xs tq-secondary" style={{ fontSize: 13 }}>
            <span>成员的 GitHub ID</span>
            <Input
              value={user}
              inputMode="numeric"
              placeholder="成员的 GitHub 数字 ID"
              className="tq-tabular"
              onChange={(_, v) => updateDraft({ user: v.value })}
            />
          </label>
          <Button
            appearance="outline"
            size="small"
            data-testid="add-member-btn"
            icon={<PersonAdd16Regular />}
            disabled={busy || !data || !ownerId || !userId}
            onClick={() => void update({ ownerId, githubId: userId }, true)}
            style={{ alignSelf: "flex-start" }}
          >
            添加成员
          </Button>
        </div>

        <div
          className="tq-stack-sm"
          style={{
            background: "var(--tq-surface)",
            border: "1px solid var(--tq-border)",
            borderRadius: "var(--tq-radius-inner)",
            padding: 14,
            alignContent: "start"
          }}
        >
          <div className="tq-row">
            <AppsAddIn20Regular
              style={{ color: "var(--tq-accent)", width: 16, height: 16 }}
              aria-hidden="true"
            />
            <Caption1 className="tq-text-main" style={{ fontWeight: 600 }}>
              添加仓库
            </Caption1>
          </div>
          <div className="tq-form-row">
            <label className="tq-stack-xs tq-secondary" style={{ fontSize: 13 }}>
              <span>应用安装 ID</span>
              <Input
                value={installation}
                inputMode="numeric"
                placeholder="安装后地址栏末尾的数字"
                className="tq-tabular"
                onChange={(_, v) => updateDraft({ installation: v.value })}
              />
            </label>
            <label className="tq-stack-xs tq-secondary" style={{ fontSize: 13 }}>
              <span>仓库 ID</span>
              <Input
                value={repo}
                inputMode="numeric"
                placeholder="GitHub 仓库的数字 ID"
                className="tq-tabular"
                onChange={(_, v) => updateDraft({ repo: v.value })}
              />
            </label>
          </div>
          <Button
            appearance="outline"
            size="small"
            data-testid="add-repo-btn"
            icon={<AppsAddIn20Regular style={{ width: 16, height: 16 }} />}
            disabled={busy || !data || !ownerId || !installationId || !repoId}
            onClick={() => void update({ ownerId, installationId, repoId }, true)}
            style={{ alignSelf: "flex-start" }}
          >
            添加仓库
          </Button>
        </div>
      </div>

      {notice ? (
        <div role="status" className="tq-callout tq-callout-info" style={{ overflowWrap: "anywhere" }}>
          {notice}
        </div>
      ) : null}

      {data ? (
        <div className="tq-stack-sm">
          <div className="tq-row-between">
            <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>
              已添加清单
            </Caption1>
            <div className="tq-row">
              {myGithubId ? (
                <span className={`tq-pill ${hasSelf ? "tq-pill-success" : "tq-pill-neutral"}`}>
                  {hasSelf ? "✓ 本人账号已加入" : "还未添加本人账号"}
                </span>
              ) : null}
              <span className={`tq-pill tq-tabular ${repoCount > 0 ? "tq-pill-success" : "tq-pill-neutral"}`}>
                {repoCount > 0 ? `✓ 已添加 ${repoCount} 个仓库` : "还未添加仓库"}
              </span>
            </div>
          </div>

          {data.users.length === 0 && data.repositories.length === 0 ? (
            <Caption1 className="tq-muted" style={{ padding: "4px 2px" }}>
              还没有添加成员或仓库。填好上方数字 ID 后点击添加即可。
            </Caption1>
          ) : (
            <div className="tq-stack-xs">
              {data.users.map((u) => (
                <div key={`${u.githubId}-${u.ownerId}`} className="tq-list-item-card">
                  <div className="tq-row" style={{ fontSize: 13 }}>
                    <span className="tq-pill tq-pill-brand">成员</span>
                    <span className="tq-tabular tq-secondary">
                      归属 <strong className="tq-text-main">{u.ownerId}</strong>
                    </span>
                    <span className="tq-muted">·</span>
                    <span className="tq-tabular tq-secondary">
                      用户 <strong className="tq-text-main">{u.githubId}</strong>
                    </span>
                    {myGithubId && u.githubId === myGithubId ? (
                      <span className="tq-pill tq-pill-success">我</span>
                    ) : null}
                  </div>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<Delete16Regular />}
                    disabled={busy}
                    onClick={() => void update(u, false)}
                  >
                    移除
                  </Button>
                </div>
              ))}

              {data.repositories.map((r) => (
                <div key={r.repoId} className="tq-list-item-card">
                  <div className="tq-row" style={{ fontSize: 13 }}>
                    <span className="tq-pill tq-pill-success">仓库</span>
                    <span className="tq-tabular tq-secondary">
                      归属 <strong className="tq-text-main">{r.ownerId}</strong>
                    </span>
                    <span className="tq-muted">·</span>
                    <span className="tq-tabular tq-secondary">
                      安装 <strong className="tq-text-main">{r.installationId}</strong>
                    </span>
                    <span className="tq-muted">·</span>
                    <span className="tq-tabular tq-secondary">
                      仓库 <strong className="tq-text-main">{r.repoId}</strong>
                    </span>
                  </div>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<Delete16Regular />}
                    disabled={busy}
                    onClick={() => void update(r, false)}
                  >
                    移除
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );

  if (inline) {
    return <div id={id}>{content}</div>;
  }

  return (
    <div className="tq-drawer" id={id}>
      <button
        type="button"
        className="tq-drawer-trigger"
        aria-expanded={isOpen}
        aria-controls="hub-admissions-panel"
        data-open={isOpen ? "true" : "false"}
        onClick={() => setOpen(!isOpen)}
      >
        <ChevronRight20Regular className="tq-drawer-chevron" aria-hidden="true" />
        <ShieldCheckmark20Regular
          aria-hidden="true"
          style={{ color: "var(--tq-accent)", flexShrink: 0 }}
        />
        <Subtitle2 as="span" className="tq-text-main">
          允许访问的成员和仓库
        </Subtitle2>
        <span
          className="tq-pill tq-pill-neutral tq-tabular"
          style={{ marginLeft: "auto", flexShrink: 0 }}
        >
          {data ? `成员 ${data.users.length} · 仓库 ${data.repositories.length}` : "读取中…"}
        </span>
      </button>

      <div
        id="hub-admissions-panel"
        className="tq-drawer-panel"
        data-open={isOpen ? "true" : "false"}
        aria-hidden={!isOpen}
        inert={!isOpen}
      >
        <div className="tq-drawer-inner">
          <div className="tq-inner-surface" style={{ padding: 16, marginTop: 10 }}>
            {content}
          </div>
        </div>
      </div>
    </div>
  );
}
