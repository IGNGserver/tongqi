"use client";

import { useEffect, useRef, useState } from "react";
import { Body1, Button, Caption1, Subtitle2 } from "@fluentui/react-components";
import {
  ArrowLeft16Regular,
  ArrowRight16Regular,
  ArrowSync16Regular,
  BranchFork20Regular,
  Checkmark16Regular,
  Copy16Regular,
  EyeOff16Regular,
  Key16Regular,
  Open16Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import { HubAdmissions, type Admissions, type AdmissionsDraft } from "./HubAdmissions";
import { callV1 } from "@/lib/api";
import type { Response } from "@/lib/protocol";

type Status = Response<"github_status">;

const STEP1_STORAGE_PREFIX = "tongqi.web.onboarding.step1Done.v1:";

function readStep1Done(githubId: number): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(`${STEP1_STORAGE_PREFIX}${githubId}`) === "1";
  } catch {
    return false;
  }
}

function writeStep1Done(githubId: number) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(`${STEP1_STORAGE_PREFIX}${githubId}`, "1");
  } catch {
    // ignore storage errors
  }
}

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
  const [admissions, setAdmissions] = useState<Admissions>();
  const [admissionDraft, setAdmissionDraft] = useState<AdmissionsDraft>({
    owner: "",
    user: "",
    installation: "",
    repo: ""
  });
  const [activeStep, setActiveStep] = useState<1 | 2 | 3>(1);
  const [step1Done, setStep1Done] = useState(false);
  const initialAutoAdvancedRef = useRef(false);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [copiedId, setCopiedId] = useState(false);

  const load = (signal?: AbortSignal) =>
    callV1("github_status", {}, { token, signal }).then(setState);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(() => {
      if (!controller.signal.aborted) setNotice("无法查询 GitHub 连接状态，请稍后重试。");
    });
    return () => controller.abort();
  }, [token]);

  useEffect(() => {
    if (!state?.admin || hasProjects) return;
    const controller = new AbortController();
    void callV1("list_hub_admissions", {}, { token, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setAdmissions(res);
        if (!initialAutoAdvancedRef.current) {
          initialAutoAdvancedRef.current = true;
          const hasSelf = res.users.some((u) => u.githubId === state.githubId);
          const hasRepo = res.repositories.length > 0;
          const savedStep1 = readStep1Done(state.githubId);
          if (savedStep1) setStep1Done(true);
          if (hasSelf && hasRepo) {
            setStep1Done(true);
            setActiveStep(3);
          } else if (savedStep1 || hasSelf || hasRepo) {
            setStep1Done(true);
            setActiveStep(2);
          } else {
            setActiveStep(1);
          }
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          const savedStep1 = readStep1Done(state.githubId);
          if (savedStep1) {
            setStep1Done(true);
            if (!initialAutoAdvancedRef.current) {
              initialAutoAdvancedRef.current = true;
              setActiveStep(2);
            }
          }
        }
      });
    return () => controller.abort();
  }, [state?.admin, state?.githubId, hasProjects, token]);

  useEffect(() => {
    if (!code) {
      setCopied(false);
      return;
    }
    const timer = setTimeout(() => setCode(""), 60000);
    return () => clearTimeout(timer);
  }, [code]);

  useEffect(() => {
    if (!copiedId) return;
    const timer = setTimeout(() => setCopiedId(false), 2000);
    return () => clearTimeout(timer);
  }, [copiedId]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    try {
      await action();
    } catch {
      setNotice("操作未完成，请稍后重试或检查 GitHub 授权。");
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
      setNotice("部分仓库暂时无法验证，超过期限的项目会暂停访问。");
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

  async function copyMyId() {
    if (!state) return;
    try {
      await navigator.clipboard.writeText(String(state.githubId));
      setCopiedId(true);
    } catch {
      setNotice("未能自动复制，请手动复制你的 GitHub ID。");
    }
  }

  function advanceFromStep1() {
    if (state) writeStep1Done(state.githubId);
    setStep1Done(true);
    setActiveStep(2);
  }

  const pendingCount = state?.pending?.length ?? 0;
  const hasSelfMember = Boolean(
    state && admissions?.users.some((u) => u.githubId === state.githubId)
  );
  const hasAnyRepo = Boolean(admissions && admissions.repositories.length > 0);
  const step2Ready = hasSelfMember && hasAnyRepo;

  const callouts = (
    <>
      {state?.pending === null ? (
        <div className="tq-callout tq-callout-warning" style={{ overflowWrap: "anywhere" }}>
          <Warning20Regular aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>暂时无法查询组织审批状态。</span>
        </div>
      ) : null}

      {state?.pending?.map((org) => (
        <div key={org} className="tq-callout tq-callout-warning" style={{ overflowWrap: "anywhere" }}>
          <Warning20Regular aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>等待组织 {org} 管理员批准安装</span>
        </div>
      ))}

      {state?.stale ? (
        <div className="tq-callout tq-callout-warning" style={{ overflowWrap: "anywhere" }}>
          <Warning20Regular aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>部分项目已暂停或授权已过期。请刷新仓库列表；个人授权每 8 小时需重新登录验证。</span>
        </div>
      ) : null}

      {state?.transfers.map((t) => (
        <div key={t.repoId} className="tq-list-item-card">
          <Body1 style={{ fontSize: 13, color: "var(--tq-text)" }}>
            仓库 <strong className="tq-tabular">{t.repoId}</strong> 已暂停。确认后，新归属的协作者可继续访问历史记录。
          </Body1>
          <Button
            size="small"
            appearance="outline"
            disabled={busy}
            onClick={() => void run(() => refresh(t))}
          >
            确认转移给 {t.ownerId}
          </Button>
        </div>
      ))}
    </>
  );

  const cliCodeBox = code ? (
    <div className="tq-inner-surface tq-stack-sm" style={{ padding: 14 }}>
      <div className="tq-row-between">
        <Caption1 className="tq-secondary" style={{ fontWeight: 500 }}>
          仅供本人使用，60 秒内用 <code className="mono">tongqi login --code-stdin</code> 兑换一次。
        </Caption1>
        <span className="tq-pill tq-pill-warning tq-tabular">一次性有效 · 60s</span>
      </div>
      <pre className="mono tq-tabular tq-code-box">{code}</pre>
      <div className="tq-row">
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

  // ---- No-project Single-Focus Onboarding ----
  if (!hasProjects) {
    // Regular invited member view (2 simple steps)
    if (state && !state.admin) {
      return (
        <div className="tq-onboarding-wrap">
          <section
            className="tq-card tq-stack-lg"
            style={{ padding: "clamp(20px, 3vw, 28px)" }}
          >
            <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
              <div className="tq-row" style={{ gap: 12 }}>
                <div
                  className="tq-icon-badge"
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 12,
                    background: "var(--tq-accent-soft)",
                    color: "var(--tq-accent)",
                    borderColor: "transparent"
                  }}
                  aria-hidden="true"
                >
                  <BranchFork20Regular />
                </div>
                <div className="tq-stack-xs" style={{ gap: 2 }}>
                  <Subtitle2 as="h2" data-testid="onboarding-heading" className="tq-text-main">
                    等待管理员为你开通项目权限
                  </Subtitle2>
                  <Caption1 className="tq-muted">
                    你已成功登录。完成以下 2 步即可开始协作。
                  </Caption1>
                </div>
              </div>
              <span className="tq-pill tq-pill-neutral tq-tabular">
                GitHub ID {state.githubId}
              </span>
            </div>

            <div className="tq-steps-vertical">
              <div className="tq-step" data-status="done">
                <div className="tq-step-header">
                  <div className="tq-step-title-group">
                    <span className="tq-step-num">1</span>
                    <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0 }}>
                      把你的 GitHub ID 发给站点管理员
                    </Subtitle2>
                  </div>
                </div>
                <div className="tq-list-item-card">
                  <span className="tq-tabular" style={{ fontSize: 14 }}>
                    我的 GitHub ID：<strong>{state.githubId}</strong>
                  </span>
                  <Button
                    size="small"
                    appearance="outline"
                    icon={copiedId ? <Checkmark16Regular /> : <Copy16Regular />}
                    onClick={() => void copyMyId()}
                  >
                    {copiedId ? "已复制" : "复制"}
                  </Button>
                </div>
              </div>

              <div className="tq-step" data-status="active">
                <div className="tq-step-header">
                  <div className="tq-step-title-group">
                    <span className="tq-step-num">2</span>
                    <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0 }}>
                      管理员开通后，点击刷新
                    </Subtitle2>
                  </div>
                </div>
                <div className="tq-step-body">
                  <Body1 className="tq-secondary" style={{ fontSize: 13.5 }}>
                    管理员把你和目标仓库加入允许名单后，点击下方按钮即可进入项目看板。
                  </Body1>
                  <Button
                    appearance="primary"
                    data-testid="onboarding-sync-btn"
                    icon={<ArrowSync16Regular />}
                    disabled={busy}
                    onClick={() => void run(() => refresh())}
                    style={{ alignSelf: "flex-start" }}
                  >
                    刷新项目列表
                  </Button>
                </div>
              </div>
            </div>

            {callouts}
            {statusNotice}

            <details className="tq-details">
              <summary className="tq-details-summary">仍看不到项目？常见原因排查</summary>
              <div className="tq-details-body">
                <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
                  • 请确认管理员已经将你的 GitHub ID 和对应仓库加入允许名单。
                </Caption1>
                <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
                  • 请确认你在 GitHub 上拥有该仓库的协作权限（如所属组织开启了 SSO，请先完成授权）。
                </Caption1>
                <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
                  • 权限刚刚开通时，可退出后重新登录一次再刷新列表。
                </Caption1>
              </div>
            </details>
          </section>
        </div>
      );
    }

    // Admin 3-step single-focus vertical stepper
    const step1Status = activeStep === 1 ? "active" : step1Done || step2Ready ? "done" : "pending";
    const step2Status = activeStep === 2 ? "active" : step2Ready ? "done" : "pending";
    const step3Status = activeStep === 3 ? "active" : "pending";

    return (
      <div className="tq-onboarding-wrap">
        <section
          className="tq-card tq-stack-lg"
          style={{ padding: "clamp(20px, 3vw, 28px)" }}
        >
          <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
            <div className="tq-row" style={{ gap: 12 }}>
              <div
                className="tq-icon-badge"
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 12,
                  background: "var(--tq-accent-soft)",
                  color: "var(--tq-accent)",
                  borderColor: "transparent"
                }}
                aria-hidden="true"
              >
                <BranchFork20Regular />
              </div>
              <div className="tq-stack-xs" style={{ gap: 2 }}>
                <Subtitle2 as="h2" data-testid="onboarding-heading" className="tq-text-main">
                  接入你的第一个项目
                </Subtitle2>
                <Caption1 className="tq-muted">
                  只需 3 步，把 GitHub 仓库接到同契看板。
                </Caption1>
              </div>
            </div>

            {state ? (
              <span className="tq-pill tq-pill-neutral tq-tabular">
                GitHub ID {state.githubId}
              </span>
            ) : null}
          </div>

          <div className="tq-steps-vertical" aria-label="仓库接入引导步骤">
            {/* Step 1 */}
            <div
              className="tq-step"
              data-status={step1Status}
              data-testid="onboarding-step-1"
            >
              <div className="tq-step-header">
                <div className="tq-step-title-group">
                  <span className="tq-step-num">
                    {step1Status === "done" ? <Checkmark16Regular aria-label="已完成" /> : "1"}
                  </span>
                  <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0 }}>
                    第 1 步 · 在 GitHub 安装同契应用
                  </Subtitle2>
                </div>
                <div className="tq-row">
                  {pendingCount > 0 ? (
                    <span className="tq-pill tq-pill-warning tq-tabular">
                      {pendingCount} 个组织待批
                    </span>
                  ) : null}
                  {activeStep !== 1 ? (
                    <>
                      {step1Status === "done" ? (
                        <span className="tq-pill tq-pill-success">已完成</span>
                      ) : null}
                      <Button
                        size="small"
                        appearance="subtle"
                        onClick={() => setActiveStep(1)}
                      >
                        展开修改
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>

              {activeStep === 1 ? (
                <div className="tq-step-body">
                  <Body1 className="tq-secondary" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
                    前往 GitHub 选择要接入的目标仓库并完成安装。只需要勾选你想在同契协作的仓库即可。
                  </Body1>
                  <div className="tq-row">
                    {state ? (
                      <a
                        href={state.installUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="tq-primary-link-btn"
                        data-testid="onboarding-install-link"
                      >
                        前往 GitHub 选择仓库并安装
                        <Open16Regular aria-hidden="true" />
                      </a>
                    ) : (
                      <Caption1 className="tq-muted">正在读取安装地址…</Caption1>
                    )}
                    <Button
                      appearance="outline"
                      data-testid="onboarding-step-1-next"
                      icon={<ArrowRight16Regular />}
                      iconPosition="after"
                      onClick={advanceFromStep1}
                    >
                      我已安装完成，下一步
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Step 2 */}
            <div
              className="tq-step"
              data-status={step2Status}
              data-testid="onboarding-step-2"
            >
              <div className="tq-step-header">
                <div className="tq-step-title-group">
                  <span className="tq-step-num">
                    {step2Status === "done" ? <Checkmark16Regular aria-label="已完成" /> : "2"}
                  </span>
                  <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0 }}>
                    第 2 步 · 批准可访问的成员和仓库
                  </Subtitle2>
                </div>
                {activeStep !== 2 ? (
                  <div className="tq-row">
                    {admissions ? (
                      <span className={`tq-pill tq-tabular ${step2Ready ? "tq-pill-success" : "tq-pill-neutral"}`}>
                        成员 {admissions.users.length} · 仓库 {admissions.repositories.length}
                      </span>
                    ) : null}
                    <Button
                      size="small"
                      appearance="subtle"
                      onClick={() => setActiveStep(2)}
                    >
                      展开修改
                    </Button>
                  </div>
                ) : null}
              </div>

              {activeStep === 2 ? (
                <div className="tq-step-body">
                  {state?.admin ? (
                    <HubAdmissions
                      inline
                      token={token}
                      reload={reload}
                      myGithubId={state.githubId}
                      data={admissions}
                      onDataChange={setAdmissions}
                      draft={admissionDraft}
                      onDraftChange={setAdmissionDraft}
                    />
                  ) : (
                    <Caption1 className="tq-muted">正在读取管理权限…</Caption1>
                  )}

                  {step2Ready ? (
                    <div className="tq-callout tq-callout-success">
                      已添加本人账号和仓库，可以进入下一步同步了。
                    </div>
                  ) : null}

                  <div className="tq-row-between" style={{ paddingTop: 4 }}>
                    <Button
                      appearance="outline"
                      data-testid="onboarding-step-2-prev"
                      icon={<ArrowLeft16Regular />}
                      onClick={() => setActiveStep(1)}
                    >
                      上一步
                    </Button>
                    <Button
                      appearance="primary"
                      data-testid="onboarding-step-2-next"
                      icon={<ArrowRight16Regular />}
                      iconPosition="after"
                      onClick={() => setActiveStep(3)}
                    >
                      我已添加完成，下一步
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Step 3 */}
            <div
              className="tq-step"
              data-status={step3Status}
              data-testid="onboarding-step-3"
            >
              <div className="tq-step-header">
                <div className="tq-step-title-group">
                  <span className="tq-step-num">3</span>
                  <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0 }}>
                    第 3 步 · 同步仓库并进入看板
                  </Subtitle2>
                </div>
                {activeStep !== 3 ? (
                  <div className="tq-row">
                    <Caption1 className="tq-muted">完成前两步后即可同步</Caption1>
                    <Button
                      size="small"
                      appearance="subtle"
                      onClick={() => setActiveStep(3)}
                    >
                      直接去同步
                    </Button>
                  </div>
                ) : null}
              </div>

              {activeStep === 3 ? (
                <div className="tq-step-body">
                  <Body1 className="tq-secondary" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
                    点击下方按钮拉取已批准的仓库，完成后会自动进入协作看板。
                  </Body1>
                  <div className="tq-row-between">
                    <Button
                      appearance="outline"
                      data-testid="onboarding-step-3-prev"
                      icon={<ArrowLeft16Regular />}
                      disabled={busy}
                      onClick={() => setActiveStep(2)}
                    >
                      上一步
                    </Button>
                    <Button
                      appearance="primary"
                      data-testid="onboarding-sync-btn"
                      icon={<ArrowSync16Regular />}
                      disabled={busy}
                      onClick={() => void run(() => refresh())}
                    >
                      同步仓库并进入看板
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {callouts}
          {statusNotice}

          <details className="tq-details">
            <summary className="tq-details-summary">看不到仓库？常见原因排查</summary>
            <div className="tq-details-body">
              <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
                • 请确认在第 2 步中已经添加<strong>你自己</strong>的账号 ID 以及至少 1 个目标仓库。
              </Caption1>
              <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
                • 请确认你在 GitHub 上拥有该仓库的协作成员权限。
              </Caption1>
              <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
                • 如果仓库属于启用了 SSO 的组织，请在 GitHub 完成授权后再同步；必要时退出后重新登录一次。
              </Caption1>
            </div>
          </details>
        </section>
      </div>
    );
  }

  // ---- Compact Settings Mode (ProjectAdminView Tab 3) ----
  return (
    <section className="tq-card tq-stack-md" style={{ padding: 20 }}>
      <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
        <div className="tq-stack-xs">
          <div className="tq-row">
            <BranchFork20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
            <Subtitle2 as="h2" className="tq-text-main">
              GitHub 与权限
            </Subtitle2>
            {typeof projectCount === "number" ? (
              <span className="tq-pill tq-pill-success tq-tabular">
                {projectCount} 个项目可访问
              </span>
            ) : null}
          </div>
          <Caption1 className="tq-secondary">
            成员和仓库权限以 GitHub 为准。添加新仓库或调整成员后，点击刷新即可同步。
          </Caption1>
        </div>

        {state ? (
          <div className="tq-row">
            <span className="tq-pill tq-pill-neutral tq-tabular">GitHub ID {state.githubId}</span>
            <a
              href={state.installUrl}
              target="_blank"
              rel="noreferrer"
              className="tq-link-inline"
            >
              管理 GitHub 应用安装
              <Open16Regular aria-hidden="true" />
            </a>
          </div>
        ) : null}
      </div>

      {state?.admin ? (
        <HubAdmissions
          token={token}
          reload={reload}
          myGithubId={state.githubId}
        />
      ) : null}

      {callouts}

      <div className="tq-row">
        <Button
          appearance="primary"
          size="small"
          data-testid="refresh-github-btn"
          icon={<ArrowSync16Regular />}
          disabled={busy}
          onClick={() => void run(() => refresh())}
        >
          刷新仓库列表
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
          获取命令行登录码
        </Button>
      </div>

      {cliCodeBox}
      {statusNotice}
    </section>
  );
}
