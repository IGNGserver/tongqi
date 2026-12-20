"use client";

import { useEffect, useRef, useState } from "react";
import { Body1, Button, Caption1, Subtitle2 } from "@fluentui/react-components";
import {
  ArrowSync16Regular,
  BranchFork20Regular,
  Checkmark16Regular,
  CheckmarkCircle16Regular,
  Copy16Regular,
  EyeOff16Regular,
  Info20Regular,
  Key16Regular,
  Open16Regular,
  ShieldCheckmark20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import { HubAdmissions } from "./HubAdmissions";
import { callV1 } from "@/lib/api";
import type { Response } from "@/lib/protocol";

type Status = Response<"github_status">;

interface GithubAccountProps {
  token: string;
  reload: () => Promise<void>;
  hasProjects?: boolean;
  projectCount?: number;
}

export function GithubAccount({
  token,
  reload,
  hasProjects = true,
  projectCount
}: GithubAccountProps) {
  const [state, setState] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [admissionsOpen, setAdmissionsOpen] = useState(false);
  const admissionsAnchorRef = useRef<HTMLDivElement | null>(null);

  const load = (signal?: AbortSignal) => callV1("github_status", {}, { token, signal }).then(setState);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(() => {
      if (!controller.signal.aborted) setNotice("无法查询 GitHub 安装状态。");
    });
    return () => controller.abort();
  }, [token]);

  useEffect(() => {
    if (!code) {
      setCopied(false);
      return;
    }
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
        `已核对仓库 ${transfer.repoId} 和接收方 ${transfer.ownerId}，允许新归属的协作者访问历史数据？`
      )
    )
      return;
    if (transfer) await callV1("confirm_github_transfer", transfer, { token });
    else if (!(await callV1("refresh_github", {}, { token })).complete)
      setNotice("部分仓库暂时无法验证。超过校验期限的项目已限制访问。");
    await reload();
    await load();
  }

  async function copyCode() {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setNotice("未能自动复制，请手动选择登录码复制。");
    }
  }

  function focusAdmissions() {
    setAdmissionsOpen(true);
    requestAnimationFrame(() => {
      admissionsAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  const pendingCount = state?.pending?.length ?? 0;
  const hasTransfers = (state?.transfers.length ?? 0) > 0;
  const stepDone1 = hasProjects;
  const stepDone2 = hasProjects;
  const stepDone3 = hasProjects && !state?.stale && !hasTransfers;

  const callouts = (
    <>
      {state?.pending === null && (
        <div className="tq-callout tq-callout-warning" style={{ overflowWrap: "anywhere" }}>
          <Warning20Regular aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>暂时无法查询组织审批状态。</span>
        </div>
      )}

      {state?.pending?.map((org) => (
        <div key={org} className="tq-callout tq-callout-warning" style={{ overflowWrap: "anywhere" }}>
          <Warning20Regular aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>等待组织 {org} 管理员批准安装</span>
        </div>
      ))}

      {state?.stale && (
        <div className="tq-callout tq-callout-warning" style={{ overflowWrap: "anywhere" }}>
          <Warning20Regular aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>部分项目已暂停或校验已过期。请检查安装并重新同步。个人授权每 8 小时需重新登录验证。</span>
        </div>
      )}

      {state?.transfers.map((t) => (
        <div
          key={t.repoId}
          className="tq-inner-surface"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            padding: "12px 14px",
            borderColor: "var(--tq-border-strong)"
          }}
        >
          <Body1 style={{ fontSize: 13, color: "var(--tq-text)" }}>
            仓库 ID <strong className="tq-tabular">{t.repoId}</strong> 已暂停。确认后，新归属的协作者可访问项目历史。
          </Body1>
          <Button
            size="small"
            appearance="outline"
            disabled={busy}
            onClick={() => void run(() => refresh(t))}
          >
            确认新归属 ID {t.ownerId}
          </Button>
        </div>
      ))}
    </>
  );

  const cliCodeBox = code ? (
    <div
      className="tq-inner-surface"
      style={{
        display: "grid",
        gap: 10,
        padding: 14
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap"
        }}
      >
        <Caption1 style={{ color: "var(--tq-text-secondary)", fontWeight: 500 }}>
          仅供本人使用，60 秒内用 <code className="mono">tongqi login --code-stdin</code> 兑换一次。
        </Caption1>
        <span className="tq-pill tq-pill-warning tq-tabular">一次性有效 · 60s</span>
      </div>
      <pre
        className="mono tq-tabular"
        style={{
          margin: 0,
          padding: "10px 12px",
          background: "var(--tq-surface)",
          border: "1px solid var(--tq-border)",
          borderRadius: 10,
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
          fontSize: 13,
          color: "var(--tq-text)"
        }}
      >
        {code}
      </pre>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Button
          size="small"
          appearance="outline"
          icon={copied ? <Checkmark16Regular /> : <Copy16Regular />}
          onClick={() => void copyCode()}
        >
          {copied ? "已复制" : "复制登录码"}
        </Button>
        <Button
          size="small"
          appearance="subtle"
          icon={<EyeOff16Regular />}
          onClick={() => setCode("")}
        >
          隐藏
        </Button>
      </div>
    </div>
  ) : null;

  const statusNotice = notice ? (
    <div role="status" className="tq-callout tq-callout-info" style={{ overflowWrap: "anywhere" }}>
      {notice}
    </div>
  ) : null;

  if (!hasProjects) {
    return (
      <section
        className="tq-card"
        style={{
          padding: "clamp(20px, 3vw, 28px)",
          display: "grid",
          gap: 18,
          marginBottom: 16
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap"
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 12,
                background: "var(--tq-accent-soft)",
                color: "var(--tq-accent)",
                display: "grid",
                placeItems: "center",
                flexShrink: 0
              }}
              aria-hidden="true"
            >
              <BranchFork20Regular />
            </div>
            <div style={{ display: "grid", gap: 3 }}>
              <Subtitle2 as="h2" style={{ color: "var(--tq-text)" }}>
                GitHub 仓库与权限{state?.admin ? " · 中枢管理员" : ""}
              </Subtitle2>
              <Caption1 style={{ color: "var(--tq-text-muted)" }}>
                按下方 3 步完成仓库接入与权限核验后即可开始协作。
              </Caption1>
            </div>
          </div>

          {state && (
            <span className="tq-pill tq-pill-neutral tq-tabular">
              GitHub ID {state.githubId}
            </span>
          )}
        </div>

        <div className="tq-callout tq-callout-info" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
          <Info20Regular aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            没有可访问的项目。请确认成员及仓库准入、GitHub 分诊以上权限和组织 SSO，获批后请重新登录。
          </span>
        </div>

        <div className="tq-bento-grid" aria-label="仓库接入引导步骤">
          <div
            className="tq-col-4 tq-inner-surface"
            style={{
              padding: 16,
              display: "flex",
              flexDirection: "column",
              gap: 10,
              minWidth: 0
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span
                className="tq-pill tq-pill-brand tq-tabular"
                style={{ fontWeight: 600 }}
              >
                步骤 1
              </span>
              {pendingCount > 0 ? (
                <span className="tq-pill tq-pill-warning tq-tabular">
                  {pendingCount} 个组织待批
                </span>
              ) : (
                <span className="tq-pill tq-pill-neutral">安装 App</span>
              )}
            </div>
            <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0, color: "var(--tq-text)" }}>
              安装 App
            </Subtitle2>
            <Body1 style={{ fontSize: 13, lineHeight: 1.6, color: "var(--tq-text-secondary)", flex: 1 }}>
              仓库管理者请在 GitHub 仅选择目标仓库。普通成员无需安装。
              {state ? (
                <>
                  {" "}
                  当前账号 <strong className="tq-tabular">GitHub ID {state.githubId}</strong>。
                </>
              ) : null}
            </Body1>
            {state ? (
              <a
                href={state.installUrl}
                target="_blank"
                rel="noreferrer"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 13,
                  fontWeight: 600,
                  color: "var(--tq-accent-text)",
                  textDecoration: "none",
                  width: "fit-content"
                }}
              >
                选择仓库并安装 GitHub App
                <Open16Regular aria-hidden="true" />
              </a>
            ) : (
              <Caption1 style={{ color: "var(--tq-text-muted)" }}>正在读取安装地址…</Caption1>
            )}
          </div>

          <div
            className="tq-col-4 tq-inner-surface"
            style={{
              padding: 16,
              display: "flex",
              flexDirection: "column",
              gap: 10,
              minWidth: 0
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span className="tq-pill tq-pill-brand tq-tabular" style={{ fontWeight: 600 }}>
                步骤 2
              </span>
              <span className="tq-pill tq-pill-neutral">
                {state?.admin ? "管理员操作" : "提交审核"}
              </span>
            </div>
            <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0, color: "var(--tq-text)" }}>
              审核准入
            </Subtitle2>
            <Body1 style={{ fontSize: 13, lineHeight: 1.6, color: "var(--tq-text-secondary)", flex: 1 }}>
              {state?.admin
                ? "在下方准入面板中按归属账号分别批准成员（包含本人）与指定仓库。"
                : "请将你的 GitHub ID、归属账号 ID、安装 ID 和仓库 ID 交给本站管理员完成审核。"}
            </Body1>
            {state?.admin ? (
              <Button
                size="small"
                appearance="outline"
                icon={<ShieldCheckmark20Regular style={{ width: 16, height: 16 }} />}
                onClick={focusAdmissions}
                style={{ alignSelf: "flex-start" }}
              >
                {admissionsOpen ? "已展开准入面板" : "展开准入面板"}
              </Button>
            ) : (
              <Caption1 style={{ color: "var(--tq-text-muted)" }}>等待管理员批准后继续下一步</Caption1>
            )}
          </div>

          <div
            className="tq-col-4 tq-inner-surface"
            style={{
              padding: 16,
              display: "flex",
              flexDirection: "column",
              gap: 10,
              minWidth: 0
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span className="tq-pill tq-pill-brand tq-tabular" style={{ fontWeight: 600 }}>
                步骤 3
              </span>
              <span className="tq-pill tq-pill-neutral">校验权限</span>
            </div>
            <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0, color: "var(--tq-text)" }}>
              同步仓库
            </Subtitle2>
            <Body1 style={{ fontSize: 13, lineHeight: 1.6, color: "var(--tq-text-secondary)", flex: 1 }}>
              确认拥有 GitHub 分诊以上权限并完成组织 SSO 授权后，点击同步拉取可访问项目。
            </Body1>
            <Button
              appearance="primary"
              size="small"
              icon={<ArrowSync16Regular />}
              disabled={busy}
              onClick={() => void run(() => refresh())}
              style={{ alignSelf: "flex-start" }}
            >
              重新同步 GitHub 权限
            </Button>
          </div>
        </div>

        {callouts}

        {state?.admin && (
          <div ref={admissionsAnchorRef}>
            <HubAdmissions
              token={token}
              reload={reload}
              open={admissionsOpen}
              onOpenChange={setAdmissionsOpen}
            />
          </div>
        )}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            paddingTop: 6,
            borderTop: "1px solid var(--tq-border)"
          }}
        >
          <Caption1 style={{ color: "var(--tq-text-muted)" }}>
            如需在终端登录同契 CLI，可生成 60 秒一次性登录码。
          </Caption1>
          <Button
            appearance="outline"
            size="small"
            icon={<Key16Regular />}
            disabled={busy}
            onClick={() =>
              void run(async () => setCode((await callV1("issue_cli_code", {}, { token })).code))
            }
          >
            生成 CLI 登录码
          </Button>
        </div>

        {cliCodeBox}
        {statusNotice}
      </section>
    );
  }

  return (
    <section
      className="tq-card"
      style={{
        padding: 20,
        display: "grid",
        gap: 14,
        marginBottom: 16
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap"
        }}
      >
        <div style={{ display: "grid", gap: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <BranchFork20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
            <Subtitle2 as="h2" style={{ color: "var(--tq-text)" }}>
              GitHub 仓库与权限{state?.admin ? " · 中枢管理员" : ""}
            </Subtitle2>
            {typeof projectCount === "number" && (
              <span className="tq-pill tq-pill-success tq-tabular">
                {projectCount} 个项目可访问
              </span>
            )}
          </div>
          <Body1 style={{ fontSize: 13, color: "var(--tq-text-secondary)" }}>
            仓库管理者请在 GitHub 仅选择目标仓库，并将归属、安装和仓库数字 ID 交给本站管理员审核。普通成员无需安装。
          </Body1>
        </div>

        {state && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="tq-pill tq-pill-neutral tq-tabular">GitHub ID {state.githubId}</span>
            <a
              href={state.installUrl}
              target="_blank"
              rel="noreferrer"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 13,
                fontWeight: 500,
                color: "var(--tq-accent-text)",
                textDecoration: "none"
              }}
            >
              选择仓库并安装 GitHub App
              <Open16Regular aria-hidden="true" />
            </a>
          </div>
        )}
      </div>

      {/* Compact 3-step horizontal status rail */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
          gap: 8
        }}
        aria-label="GitHub 接入状态"
      >
        {[
          { num: 1, title: "安装 App", done: stepDone1, detail: pendingCount > 0 ? `${pendingCount} 待批` : "已配置" },
          { num: 2, title: "审核准入", done: stepDone2, detail: state?.admin ? "可管理" : "已通过" },
          {
            num: 3,
            title: "同步仓库",
            done: stepDone3,
            detail: state?.stale ? "需重新校验" : hasTransfers ? "待确认转移" : "已同步"
          }
        ].map((step) => (
          <div
            key={step.num}
            className="tq-inner-surface"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "9px 12px"
            }}
          >
            <span
              className={`tq-pill tq-tabular ${step.done ? "tq-pill-success" : "tq-pill-warning"}`}
              style={{ padding: "2px 8px", minWidth: 26, justifyContent: "center" }}
            >
              {step.done ? <CheckmarkCircle16Regular aria-hidden="true" /> : step.num}
            </span>
            <div style={{ display: "grid", gap: 1, minWidth: 0 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--tq-text)" }}>
                {step.num}. {step.title}
              </span>
              <Caption1 style={{ color: "var(--tq-text-muted)" }}>{step.detail}</Caption1>
            </div>
          </div>
        ))}
      </div>

      {state?.admin && (
        <div ref={admissionsAnchorRef}>
          <HubAdmissions
            token={token}
            reload={reload}
            open={admissionsOpen}
            onOpenChange={setAdmissionsOpen}
          />
        </div>
      )}

      {callouts}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <Button
          appearance="primary"
          size="small"
          icon={<ArrowSync16Regular />}
          disabled={busy}
          onClick={() => void run(() => refresh())}
        >
          重新同步 GitHub 权限
        </Button>
        <Button
          appearance="outline"
          size="small"
          icon={<Key16Regular />}
          disabled={busy}
          onClick={() =>
            void run(async () => setCode((await callV1("issue_cli_code", {}, { token })).code))
          }
        >
          生成 CLI 登录码
        </Button>
      </div>

      {cliCodeBox}
      {statusNotice}
    </section>
  );
}
