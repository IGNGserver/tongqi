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

type Admissions = Response<"list_hub_admissions">;
type Scope = Admissions["users"][number] | Admissions["repositories"][number];

function numeric(value: string) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
}

interface HubAdmissionsProps {
  token: string;
  reload: () => Promise<void>;
  id?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function HubAdmissions({
  token,
  reload,
  id,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange
}: HubAdmissionsProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  const [data, setData] = useState<Admissions>();
  const [owner, setOwner] = useState("");
  const [user, setUser] = useState("");
  const [installation, setInstallation] = useState("");
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const ownerId = numeric(owner);
  const userId = numeric(user);
  const installationId = numeric(installation);
  const repoId = numeric(repo);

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
          (allow ? "请先通过可信渠道核对数字 ID。" : "将立即撤销相关项目凭据，历史保留。")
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
      setNotice(
        allow ? "已批准。请重新同步 GitHub 权限，并请成员重新登录以验证访问范围。" : "已撤销。"
      );
    } catch {
      setNotice("操作或清单刷新失败，请重新载入核对。更换安装或归属前需先撤销原批准。");
    } finally {
      setBusy(false);
    }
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
        <Subtitle2 as="span" style={{ color: "var(--tq-text)" }}>
          管理本站准入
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
          <div
            className="tq-inner-surface"
            style={{ display: "grid", gap: 16, padding: 16, marginTop: 10 }}
          >
            <Body1 style={{ color: "var(--tq-text-secondary)", fontSize: 13.5, lineHeight: 1.6 }}>
              使用 GitHub 数字 ID。先指定仓库所属的个人或组织，再分别批准成员和仓库。管理员本人也需要成员准入。
            </Body1>

            <div className="tq-form-row" style={{ alignItems: "end" }}>
              <label
                style={{
                  display: "grid",
                  gap: 6,
                  fontSize: 13,
                  fontWeight: 500,
                  color: "var(--tq-text)"
                }}
              >
                <span>归属账号 ID</span>
                <Input
                  value={owner}
                  inputMode="numeric"
                  placeholder="个人或组织的 GitHub 数字 ID"
                  className="tq-tabular"
                  onChange={(_, v) => setOwner(v.value)}
                />
              </label>
              <Caption1
                style={{
                  color: "var(--tq-text-muted)",
                  paddingBottom: 6,
                  lineHeight: 1.5
                }}
              >
                下方「成员准入」与「仓库准入」共用此归属账号 ID。
              </Caption1>
            </div>

            <div className="tq-form-row">
              <div
                style={{
                  background: "var(--tq-surface)",
                  border: "1px solid var(--tq-border)",
                  borderRadius: "var(--tq-radius-inner)",
                  padding: 14,
                  display: "grid",
                  gap: 10,
                  alignContent: "start"
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <PersonAdd16Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
                  <Caption1 style={{ fontWeight: 600, color: "var(--tq-text)" }}>批准成员</Caption1>
                </div>
                <label
                  style={{
                    display: "grid",
                    gap: 6,
                    fontSize: 13,
                    color: "var(--tq-text-secondary)"
                  }}
                >
                  <span>成员用户 ID</span>
                  <Input
                    value={user}
                    inputMode="numeric"
                    placeholder="成员 GitHub 数字 ID"
                    className="tq-tabular"
                    onChange={(_, v) => setUser(v.value)}
                  />
                </label>
                <Button
                  appearance="primary"
                  size="small"
                  icon={<PersonAdd16Regular />}
                  disabled={busy || !data || !ownerId || !userId}
                  onClick={() => void update({ ownerId, githubId: userId }, true)}
                  style={{ justifySelf: "start" }}
                >
                  邀请该归属下的成员
                </Button>
              </div>

              <div
                style={{
                  background: "var(--tq-surface)",
                  border: "1px solid var(--tq-border)",
                  borderRadius: "var(--tq-radius-inner)",
                  padding: 14,
                  display: "grid",
                  gap: 10,
                  alignContent: "start"
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <AppsAddIn20Regular
                    style={{ color: "var(--tq-accent)", width: 16, height: 16 }}
                    aria-hidden="true"
                  />
                  <Caption1 style={{ fontWeight: 600, color: "var(--tq-text)" }}>批准仓库</Caption1>
                </div>
                <div className="tq-form-row">
                  <label
                    style={{
                      display: "grid",
                      gap: 6,
                      fontSize: 13,
                      color: "var(--tq-text-secondary)"
                    }}
                  >
                    <span>安装 ID</span>
                    <Input
                      value={installation}
                      inputMode="numeric"
                      placeholder="App Installation ID"
                      className="tq-tabular"
                      onChange={(_, v) => setInstallation(v.value)}
                    />
                  </label>
                  <label
                    style={{
                      display: "grid",
                      gap: 6,
                      fontSize: 13,
                      color: "var(--tq-text-secondary)"
                    }}
                  >
                    <span>仓库 ID</span>
                    <Input
                      value={repo}
                      inputMode="numeric"
                      placeholder="Repository ID"
                      className="tq-tabular"
                      onChange={(_, v) => setRepo(v.value)}
                    />
                  </label>
                </div>
                <Button
                  appearance="outline"
                  size="small"
                  icon={<AppsAddIn20Regular style={{ width: 16, height: 16 }} />}
                  disabled={busy || !data || !ownerId || !installationId || !repoId}
                  onClick={() => void update({ ownerId, installationId, repoId }, true)}
                  style={{ justifySelf: "start" }}
                >
                  批准此安装的指定仓库
                </Button>
              </div>
            </div>

            {notice && (
              <div role="status" className="tq-callout tq-callout-info" style={{ overflowWrap: "anywhere" }}>
                {notice}
              </div>
            )}

            {data && (
              <div style={{ display: "grid", gap: 10 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap"
                  }}
                >
                  <Caption1 style={{ fontWeight: 600, color: "var(--tq-text-secondary)" }}>
                    已批准范围 · 以 GitHub 当前有效权限为限
                  </Caption1>
                  <span className="tq-pill tq-pill-neutral tq-tabular">
                    共 {data.users.length + data.repositories.length} 条
                  </span>
                </div>

                {data.users.length === 0 && data.repositories.length === 0 ? (
                  <Caption1 style={{ color: "var(--tq-text-muted)", padding: "4px 2px" }}>
                    暂无已批准的成员或仓库记录。请先填写上方数字 ID 完成批准。
                  </Caption1>
                ) : (
                  <div style={{ display: "grid", gap: 8 }}>
                    {data.users.map((u) => (
                      <div
                        key={u.githubId + "-" + u.ownerId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          flexWrap: "wrap",
                          padding: "10px 12px",
                          background: "var(--tq-surface)",
                          border: "1px solid var(--tq-border)",
                          borderRadius: "var(--tq-radius-inner)"
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            flexWrap: "wrap",
                            fontSize: 13
                          }}
                        >
                          <span className="tq-pill tq-pill-brand">成员</span>
                          <span className="tq-tabular" style={{ color: "var(--tq-text-secondary)" }}>
                            归属 <strong style={{ color: "var(--tq-text)" }}>{u.ownerId}</strong>
                          </span>
                          <span style={{ color: "var(--tq-text-muted)" }}>·</span>
                          <span className="tq-tabular" style={{ color: "var(--tq-text-secondary)" }}>
                            成员 <strong style={{ color: "var(--tq-text)" }}>{u.githubId}</strong>
                          </span>
                        </div>
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<Delete16Regular />}
                          disabled={busy}
                          onClick={() => void update(u, false)}
                        >
                          撤销成员
                        </Button>
                      </div>
                    ))}

                    {data.repositories.map((r) => (
                      <div
                        key={r.repoId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          flexWrap: "wrap",
                          padding: "10px 12px",
                          background: "var(--tq-surface)",
                          border: "1px solid var(--tq-border)",
                          borderRadius: "var(--tq-radius-inner)"
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            flexWrap: "wrap",
                            fontSize: 13
                          }}
                        >
                          <span className="tq-pill tq-pill-success">仓库</span>
                          <span className="tq-tabular" style={{ color: "var(--tq-text-secondary)" }}>
                            归属 <strong style={{ color: "var(--tq-text)" }}>{r.ownerId}</strong>
                          </span>
                          <span style={{ color: "var(--tq-text-muted)" }}>·</span>
                          <span className="tq-tabular" style={{ color: "var(--tq-text-secondary)" }}>
                            安装 <strong style={{ color: "var(--tq-text)" }}>{r.installationId}</strong>
                          </span>
                          <span style={{ color: "var(--tq-text-muted)" }}>·</span>
                          <span className="tq-tabular" style={{ color: "var(--tq-text-secondary)" }}>
                            仓库 <strong style={{ color: "var(--tq-text)" }}>{r.repoId}</strong>
                          </span>
                        </div>
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<Delete16Regular />}
                          disabled={busy}
                          onClick={() => void update(r, false)}
                        >
                          撤销仓库
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
