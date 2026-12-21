"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Body1,
  Button,
  Caption1,
  Field,
  Input,
  Select,
  Subtitle2,
  Tab,
  TabList
} from "@fluentui/react-components";
import {
  Add20Regular,
  ArrowLeft16Regular,
  ArrowRight16Regular,
  ArrowSync16Regular,
  Checkmark16Regular,
  Delete16Regular,
  Folder20Regular,
  Link20Regular,
  Open16Regular,
  Search16Regular,
  ShieldCheckmark20Regular
} from "@fluentui/react-icons";
import {
  addRepoAllowlistEntry,
  bindMyRepo,
  callbackRepoGithubApp,
  listMyRepos,
  listRepoAllowlist,
  MIN_ROLE_META,
  MIN_ROLES,
  PRECEDENCE_STEPS,
  removeRepoAllowlistEntry,
  REPO_STATUS_META,
  startRepoGithubApp,
  updateRepoPolicy,
  type AllowlistEntry,
  type ListKind,
  type ManagedRepo,
  type MinRole,
  type SessionInfo
} from "@/lib/access";
import {
  callV1,
  formatErrorForUser,
  generateUuid,
  IdempotentRequestTracker,
  TongqiApiError
} from "@/lib/api";

interface MyReposPanelProps {
  token: string;
  session: SessionInfo | null;
  defaultOpenBinder?: boolean;
  onReposChanged: () => Promise<void>;
}

function parsePositiveInt(raw: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return 0;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : 0;
}

export function MyReposPanel({
  token,
  session,
  defaultOpenBinder = false,
  onReposChanged
}: MyReposPanelProps) {
  const [repos, setRepos] = useState<ManagedRepo[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [installUrl, setInstallUrl] = useState<string | null>(null);

  // Bind-repo 3-step guided stepper (preserves ← 上一步 UX from 33207cb)
  const [showBinder, setShowBinder] = useState(defaultOpenBinder);
  const [activeStep, setActiveStep] = useState<1 | 2 | 3>(1);
  const [step1Done, setStep1Done] = useState(false);
  const [bindRepoName, setBindRepoName] = useState("");
  const [bindInstallId, setBindInstallId] = useState("");
  const [bindRepoId, setBindRepoId] = useState("");
  const [bindDoneName, setBindDoneName] = useState<string | null>(null);

  // Policy editor state
  const [draftMinRole, setDraftMinRole] = useState<MinRole>("whitelist_only");
  const [listKind, setListKind] = useState<ListKind>("whitelist");
  const [entries, setEntries] = useState<AllowlistEntry[]>([]);
  const [entriesCursor, setEntriesCursor] = useState<string | null>(null);
  const [loadingEntries, setLoadingEntries] = useState(false);
  const [newGithubId, setNewGithubId] = useState("");
  const [appAuthUrl, setAppAuthUrl] = useState<string>("");

  const idempotencyRef = useRef(new IdempotentRequestTracker());
  const appCancelRef = useRef<() => void>(() => {});
  const canAddRepo = Boolean(session?.capabilities.canAddRepo);

  useEffect(() => {
    if (defaultOpenBinder) setShowBinder(true);
  }, [defaultOpenBinder]);

  useEffect(() => () => appCancelRef.current(), []);

  useEffect(() => {
    const controller = new AbortController();
    void callV1("github_status", {}, { token, signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setInstallUrl(res.installUrl);
      })
      .catch(() => {
        // Optional helper URL; ignore if GitHub App is not configured in mock mode
      });
    return () => controller.abort();
  }, [token]);

  const loadRepos = useCallback(
    async (querySearch = search, signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await listMyRepos(
          { limit: 20, ...(querySearch.trim() ? { search: querySearch.trim() } : {}) },
          { token, signal }
        );
        setRepos(res.repos);
        setNextCursor(res.nextCursor);
        setSelectedId((prev) => {
          if (prev && res.repos.some((r) => r.projectId === prev)) return prev;
          return res.repos[0]?.projectId ?? null;
        });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        setError(formatErrorForUser(err, [token]));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [token, search]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadRepos(search, controller.signal);
    return () => controller.abort();
  }, [loadRepos, search]);

  const selectedRepo = repos.find((r) => r.projectId === selectedId) ?? null;

  useEffect(() => {
    if (selectedRepo) {
      setDraftMinRole(selectedRepo.policy.minRole);
      setAppAuthUrl("");
      appCancelRef.current();
    }
  }, [selectedRepo?.projectId, selectedRepo?.policy.minRole]);

  const loadAllowlist = useCallback(
    async (targetProjectId: string, kind: ListKind, cursor?: string, append = false) => {
      setLoadingEntries(true);
      try {
        const res = await listRepoAllowlist(
          targetProjectId,
          { listKind: kind, limit: 20, ...(cursor ? { cursor } : {}) },
          { token }
        );
        setEntries((prev) => (append ? [...prev, ...res.entries] : res.entries));
        setEntriesCursor(res.nextCursor);
      } catch (err) {
        setError(formatErrorForUser(err, [token]));
      } finally {
        setLoadingEntries(false);
      }
    },
    [token]
  );

  useEffect(() => {
    if (!selectedRepo) {
      setEntries([]);
      setEntriesCursor(null);
      return;
    }
    void loadAllowlist(selectedRepo.projectId, listKind);
  }, [selectedRepo?.projectId, listKind, loadAllowlist]);

  async function handleLoadMoreRepos() {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const res = await listMyRepos(
        { limit: 20, cursor: nextCursor, ...(search.trim() ? { search: search.trim() } : {}) },
        { token }
      );
      setRepos((prev) => [...prev, ...res.repos]);
      setNextCursor(res.nextCursor);
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleBindRepo(e: React.FormEvent) {
    e.preventDefault();
    const repo = bindRepoName.trim().toLowerCase();
    const installationId = parsePositiveInt(bindInstallId);
    const repositoryId = parsePositiveInt(bindRepoId);
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      setError("仓库名称请使用 owner/repo 格式（如 octocat/hello-world）。");
      return;
    }
    if (!installationId || !repositoryId) {
      setError("安装 ID 和仓库 ID 须为正整数。");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const actionKey = `bind:${repo}:${installationId}:${repositoryId}`;
    const requestId = idempotencyRef.current.getRequestId(actionKey, {
      repo,
      installationId,
      repositoryId
    });
    try {
      const created = await bindMyRepo({ repo, installationId, repositoryId, requestId }, { token });
      idempotencyRef.current.complete(actionKey);
      setBindDoneName(created.repo);
      setNotice(`已成功绑定仓库 ${created.repo}，你可以继续配置访问规则。`);
      await loadRepos(search);
      setSelectedId(created.projectId);
      await onReposChanged();
      setActiveStep(3);
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete(actionKey);
      }
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleSavePolicy() {
    if (!selectedRepo) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const actionKey = `policy:${selectedRepo.projectId}`;
    const requestId = idempotencyRef.current.getRequestId(actionKey, { minRole: draftMinRole });
    try {
      const updated = await updateRepoPolicy(selectedRepo.projectId, draftMinRole, requestId, { token });
      idempotencyRef.current.complete(actionKey);
      setRepos((prev) =>
        prev.map((r) =>
          r.projectId === selectedRepo.projectId
            ? { ...r, policy: { minRole: updated.minRole } }
            : r
        )
      );
      setNotice(`已更新最低角色层级为「${MIN_ROLE_META[updated.minRole].label}」，对网页和 MCP 立即生效。`);
      await onReposChanged();
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete(actionKey);
      }
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleAddEntry(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedRepo) return;
    const gid = parsePositiveInt(newGithubId);
    if (!gid) {
      setError("请输入有效的 GitHub 数字 ID（正整数）。");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const actionKey = `allowlist:add:${selectedRepo.projectId}:${listKind}:${gid}`;
    const requestId = idempotencyRef.current.getRequestId(actionKey, { listKind, githubId: gid });
    try {
      await addRepoAllowlistEntry(selectedRepo.projectId, { listKind, githubId: gid, requestId }, { token });
      idempotencyRef.current.complete(actionKey);
      setNewGithubId("");
      setNotice(
        listKind === "blacklist"
          ? `已将 GitHub ID ${gid} 加入黑名单（对非仓库所有者/管理员立即拦截）。`
          : `已将 GitHub ID ${gid} 加入白名单（含访客均可立即访问）。`
      );
      await loadAllowlist(selectedRepo.projectId, listKind);
      await onReposChanged();
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete(actionKey);
      }
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveEntry(entry: AllowlistEntry) {
    if (!selectedRepo) return;
    const listName = entry.listKind === "blacklist" ? "黑名单" : "白名单";
    if (!window.confirm(`确定从${listName}移除 ${entry.login ? `@${entry.login} (` : ""}${entry.githubId}${entry.login ? ")" : ""}？`)) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const requestId = generateUuid();
    try {
      await removeRepoAllowlistEntry(selectedRepo.projectId, entry.listKind, entry.githubId, requestId, { token });
      setNotice(`已从${listName}移除 GitHub ID ${entry.githubId}。`);
      await loadAllowlist(selectedRepo.projectId, listKind);
      await onReposChanged();
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  async function handleStartGithubApp() {
    if (!selectedRepo) return;
    appCancelRef.current();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const start = await startRepoGithubApp(selectedRepo.projectId, generateUuid(), { token });
      const auth = new URL(start.authorizeUrl);
      if (
        auth.origin !== "https://github.com" ||
        auth.pathname !== "/login/oauth/authorize" ||
        auth.searchParams.get("state") !== start.state ||
        auth.searchParams.get("redirect_uri") !== location.origin + "/github/callback"
      ) {
        throw Error("回调地址校验失败，请检查反向代理配置。");
      }
      const channel = new BroadcastChannel("tongqi.github." + start.state);
      const timer = setTimeout(() => {
        appCancelRef.current();
        setNotice("授权已超时，请重试。");
      }, 300_000);
      appCancelRef.current = () => {
        clearTimeout(timer);
        channel.close();
        setAppAuthUrl("");
      };
      channel.onmessage = async ({ data }) => {
        appCancelRef.current();
        if (!data || data.state !== start.state || !data.code) {
          setNotice("授权未完成，未连接仓库。");
          return;
        }
        setBusy(true);
        try {
          await callbackRepoGithubApp(
            selectedRepo.projectId,
            { state: start.state, code: data.code, requestId: generateUuid() },
            { token }
          );
          setNotice("已验证并连接仓库 GitHub App。");
        } catch (err) {
          setError(formatErrorForUser(err, [token]));
        } finally {
          setBusy(false);
        }
      };
      setAppAuthUrl(start.authorizeUrl);
    } catch (err) {
      setError(formatErrorForUser(err, [token]));
    } finally {
      setBusy(false);
    }
  }

  const step1Status = activeStep === 1 ? "active" : step1Done || bindDoneName ? "done" : "pending";
  const step2Status = activeStep === 2 ? "active" : bindDoneName ? "done" : "pending";
  const step3Status = activeStep === 3 ? "active" : "pending";

  return (
    <div className="tq-stack-lg" data-testid="panel-my-repos">
      {/* Header & Bind CTA */}
      <section className="tq-card tq-stack-md">
        <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
          <div className="tq-stack-xs">
            <div className="tq-row">
              <Folder20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" className="tq-text-main" style={{ margin: 0, fontSize: 18 }}>
                我的仓库
              </Subtitle2>
              <span className="tq-pill tq-pill-neutral tq-tabular">{repos.length} 个可管理</span>
            </div>
            <Caption1 className="tq-secondary" style={{ lineHeight: 1.55 }}>
              绑定 GitHub 仓库并独立管理协作者访问规则。仓库权限与站点中枢角色解耦，变更对网页和 MCP 即刻生效。
            </Caption1>
          </div>

          <div className="tq-row" style={{ gap: 8 }}>
            {canAddRepo ? (
              <Button
                size="small"
                appearance={showBinder ? "outline" : "primary"}
                data-testid="toggle-bind-stepper-btn"
                icon={<Add20Regular style={{ width: 16, height: 16 }} />}
                onClick={() => setShowBinder((prev) => !prev)}
              >
                {showBinder ? "收起绑定引导" : "绑定新仓库"}
              </Button>
            ) : null}
            <Button
              size="small"
              appearance="outline"
              icon={<ArrowSync16Regular />}
              disabled={loading}
              onClick={() => void loadRepos(search)}
            >
              刷新
            </Button>
          </div>
        </div>

        {!canAddRepo ? (
          <div className="tq-callout tq-callout-warning">
            <span>
              当前模式下你不能绑定新仓库（公开/审批模式需「普通用户」及以上，纯私有模式仅限「站长」绑定）。你仍可管理下方已有仓库的访问规则。
            </span>
          </div>
        ) : null}
      </section>

      {error ? (
        <div className="tq-callout tq-callout-danger tq-row-between" role="alert">
          <span>{error}</span>
          <Button size="small" appearance="outline" onClick={() => setError(null)}>
            关闭
          </Button>
        </div>
      ) : null}

      {notice ? (
        <div className="tq-callout tq-callout-success" role="status">
          {notice}
        </div>
      ) : null}

      {/* Guided 3-step Bind Repo Stepper preserving ← 上一步 from v1.0.0-rc.7 */}
      {canAddRepo && showBinder ? (
        <section
          className="tq-card tq-stack-md"
          data-testid="bind-repo-stepper"
          aria-label="绑定仓库引导步骤"
        >
          <div className="tq-row-between">
            <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0 }}>
              引导绑定新仓库（3 步）
            </Subtitle2>
            <Caption1 className="tq-muted">返回上一步会保留表单草稿</Caption1>
          </div>

          <div className="tq-steps-vertical">
            {/* Step 1 */}
            <div className="tq-step" data-status={step1Status} data-testid="onboarding-step-1">
              <div className="tq-step-header">
                <div className="tq-step-title-group">
                  <span className="tq-step-num">
                    {step1Status === "done" ? <Checkmark16Regular aria-label="已完成" /> : "1"}
                  </span>
                  <Subtitle2 as="h4" style={{ fontSize: 15, margin: 0 }}>
                    第 1 步 · 在 GitHub 安装同契应用
                  </Subtitle2>
                </div>
                {activeStep !== 1 ? (
                  <Button size="small" appearance="subtle" onClick={() => setActiveStep(1)}>
                    展开修改
                  </Button>
                ) : null}
              </div>

              {activeStep === 1 ? (
                <div className="tq-step-body">
                  <Body1 className="tq-secondary" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
                    前往 GitHub 将同契应用安装到你要接入的仓库或组织，并记下地址栏中的安装 ID 与仓库数字 ID。
                  </Body1>
                  <div className="tq-row">
                    {installUrl ? (
                      <a
                        href={installUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="tq-primary-link-btn"
                        data-testid="onboarding-install-link"
                      >
                        前往 GitHub 选择仓库并安装
                        <Open16Regular aria-hidden="true" />
                      </a>
                    ) : null}
                    <Button
                      appearance="outline"
                      data-testid="onboarding-step-1-next"
                      icon={<ArrowRight16Regular />}
                      iconPosition="after"
                      onClick={() => {
                        setStep1Done(true);
                        setActiveStep(2);
                      }}
                    >
                      我已安装完成，下一步
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Step 2 */}
            <div className="tq-step" data-status={step2Status} data-testid="onboarding-step-2">
              <div className="tq-step-header">
                <div className="tq-step-title-group">
                  <span className="tq-step-num">
                    {step2Status === "done" ? <Checkmark16Regular aria-label="已完成" /> : "2"}
                  </span>
                  <Subtitle2 as="h4" style={{ fontSize: 15, margin: 0 }}>
                    第 2 步 · 填写仓库信息并绑定
                  </Subtitle2>
                </div>
                {activeStep !== 2 ? (
                  <div className="tq-row">
                    {bindDoneName ? (
                      <span className="tq-pill tq-pill-success mono">{bindDoneName}</span>
                    ) : null}
                    <Button size="small" appearance="subtle" onClick={() => setActiveStep(2)}>
                      展开修改
                    </Button>
                  </div>
                ) : null}
              </div>

              {activeStep === 2 ? (
                <form className="tq-step-body" onSubmit={handleBindRepo}>
                  <details className="tq-details">
                    <summary className="tq-details-summary">如何查找安装 ID 和仓库 ID？</summary>
                    <div className="tq-details-body">
                      <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
                        • <strong>安装 ID</strong>：在 GitHub 完成应用安装后，地址栏末尾{" "}
                        <code className="mono">.../installations/数字</code> 即为安装 ID。
                      </Caption1>
                      <Caption1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
                        • <strong>仓库 ID</strong>：打开{" "}
                        <code className="mono">https://api.github.com/repos/所属账号/仓库名</code>，查看开头的{" "}
                        <code className="mono">id</code> 数字。
                      </Caption1>
                    </div>
                  </details>

                  <div className="tq-form-row">
                    <Field label="仓库名称 (owner/repo)" required>
                      <Input
                        data-testid="bind-repo-name-input"
                        value={bindRepoName}
                        placeholder="例如：org/tongqi-demo"
                        disabled={busy}
                        onChange={(_, d) => setBindRepoName(d.value)}
                      />
                    </Field>
                    <Field label="应用安装 ID" required>
                      <Input
                        data-testid="bind-install-id-input"
                        value={bindInstallId}
                        inputMode="numeric"
                        className="tq-tabular"
                        placeholder="安装后地址栏末尾的数字"
                        disabled={busy}
                        onChange={(_, d) => setBindInstallId(d.value)}
                      />
                    </Field>
                    <Field label="仓库数字 ID" required>
                      <Input
                        data-testid="bind-repo-id-input"
                        value={bindRepoId}
                        inputMode="numeric"
                        className="tq-tabular"
                        placeholder="GitHub 仓库的数字 ID"
                        disabled={busy}
                        onChange={(_, d) => setBindRepoId(d.value)}
                      />
                    </Field>
                  </div>

                  <div>
                    <Button
                      type="submit"
                      appearance="outline"
                      data-testid="bind-repo-submit-btn"
                      disabled={busy}
                    >
                      {busy ? "正在绑定…" : "提交绑定仓库"}
                    </Button>
                  </div>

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
                      下一步
                    </Button>
                  </div>
                </form>
              ) : null}
            </div>

            {/* Step 3 */}
            <div className="tq-step" data-status={step3Status} data-testid="onboarding-step-3">
              <div className="tq-step-header">
                <div className="tq-step-title-group">
                  <span className="tq-step-num">3</span>
                  <Subtitle2 as="h4" style={{ fontSize: 15, margin: 0 }}>
                    第 3 步 · 配置访问规则并刷新
                  </Subtitle2>
                </div>
                {activeStep !== 3 ? (
                  <Button size="small" appearance="subtle" onClick={() => setActiveStep(3)}>
                    展开
                  </Button>
                ) : null}
              </div>

              {activeStep === 3 ? (
                <div className="tq-step-body">
                  <Body1 className="tq-secondary" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
                    在下方选择已绑定的仓库，设置「最低角色层级」和「黑白名单」。点击刷新即可同步首页列表。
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
                      onClick={() =>
                        void (async () => {
                          await loadRepos(search);
                          await onReposChanged();
                          setShowBinder(false);
                        })()
                      }
                    >
                      刷新仓库列表
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}

      {/* Managed Repos & Access Rules */}
      <div className="tq-bento-grid">
        {/* Repo List Column */}
        <section className="tq-card tq-col-4 tq-stack-md" style={{ alignSelf: "start" }}>
          <div className="tq-row-between">
            <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0 }}>
              可管理的仓库
            </Subtitle2>
          </div>
          <Input
            value={search}
            contentBefore={<Search16Regular aria-hidden="true" />}
            placeholder="搜索仓库名…"
            aria-label="搜索可管理仓库"
            onChange={(_, d) => setSearch(d.value)}
          />

          {loading ? (
            <div className="tq-stack-xs">
              <div className="tq-skeleton tq-skeleton-line" style={{ height: 48 }} />
              <div className="tq-skeleton tq-skeleton-line" style={{ height: 48 }} />
            </div>
          ) : repos.length === 0 ? (
            <div className="tq-inner-surface">
              <Body1 className="tq-muted" style={{ fontSize: 13 }}>
                暂无可管理的仓库。{canAddRepo ? "点击上方「绑定新仓库」即可开始。" : ""}
              </Body1>
            </div>
          ) : (
            <div className="tq-stack-xs">
              {repos.map((r) => {
                const selected = r.projectId === selectedId;
                return (
                  <button
                    key={r.projectId}
                    type="button"
                    className="tq-task-row-btn"
                    data-testid="my-repo-item"
                    data-selected={selected ? "true" : "false"}
                    onClick={() => setSelectedId(r.projectId)}
                  >
                    <div className="tq-row-between" style={{ width: "100%" }}>
                      <strong className="mono tq-text-main" style={{ fontSize: 13 }}>
                        {r.fullName}
                      </strong>
                      <span className={REPO_STATUS_META[r.status].pill}>
                        {REPO_STATUS_META[r.status].label}
                      </span>
                    </div>
                    <div className="tq-row" style={{ gap: 6 }}>
                      <span className="tq-pill tq-pill-neutral">
                        {MIN_ROLE_META[r.policy.minRole].label}
                      </span>
                      {r.isOwner ? <span className="tq-pill tq-pill-brand">仓库所有者</span> : null}
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {nextCursor ? (
            <Button
              size="small"
              appearance="outline"
              disabled={loadingMore}
              onClick={() => void handleLoadMoreRepos()}
            >
              {loadingMore ? "加载中…" : "加载更多"}
            </Button>
          ) : null}
        </section>

        {/* Policy & Allowlist Editor Column */}
        <section
          className="tq-card tq-col-8 tq-stack-md"
          data-testid="repo-policy-editor"
          style={{ alignSelf: "start" }}
        >
          {!selectedRepo ? (
            <div className="tq-inner-surface">
              <Body1 className="tq-muted" style={{ fontSize: 13.5 }}>
                请先在左侧选择一个仓库，查看或修改访问规则与黑白名单。
              </Body1>
            </div>
          ) : (
            <>
              <div className="tq-row-between">
                <div className="tq-stack-xs" style={{ gap: 2 }}>
                  <div className="tq-row">
                    <ShieldCheckmark20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
                    <Subtitle2 as="h3" className="mono tq-text-main" style={{ margin: 0 }}>
                      {selectedRepo.fullName}
                    </Subtitle2>
                  </div>
                  <Caption1 className="tq-muted">
                    安装 ID <span className="tq-tabular">{selectedRepo.github.installationId}</span> · 归属 ID{" "}
                    <span className="tq-tabular">{selectedRepo.github.ownerId}</span>
                  </Caption1>
                </div>
                <span className={REPO_STATUS_META[selectedRepo.status].pill}>
                  {REPO_STATUS_META[selectedRepo.status].label}
                </span>
              </div>

              {/* Explicit precedence banner per SPEC.md §4 */}
              <div className="tq-inner-surface tq-stack-sm" data-testid="repo-precedence-banner">
                <Caption1 className="tq-text-main" style={{ fontWeight: 600 }}>
                  规则判定优先级（严格顺序）：黑名单 &gt; 白名单 &gt; 最低角色层级
                </Caption1>
                <div className="tq-precedence-flow">
                  {PRECEDENCE_STEPS.map((step, idx) => (
                    <div key={step.key} className="tq-precedence-step">
                      <span
                        className={`tq-pill ${
                          step.key === "blacklist"
                            ? "tq-pill-danger"
                            : step.key === "whitelist"
                              ? "tq-pill-success"
                              : "tq-pill-info"
                        }`}
                      >
                        {idx + 1}. {step.label}
                      </span>
                      <Caption1 className="tq-secondary" style={{ fontSize: 12 }}>
                        {step.note}
                      </Caption1>
                    </div>
                  ))}
                </div>
                <Caption1 className="tq-muted" style={{ lineHeight: 1.5 }}>
                  仓库协作者权限与站点中枢角色解耦：<strong>仓库所有者/管理员始终保留管理访问</strong>（账号停用或仓库解绑/暂停除外）；同时在黑名单和白名单中的普通协作者按黑名单拦截。
                </Caption1>
              </div>

              {/* min_role setting */}
              <div className="tq-inner-surface tq-stack-sm">
                <div className="tq-row-between" style={{ alignItems: "flex-end" }}>
                  <Field label="最低角色层级" style={{ flex: "1 1 240px" }}>
                    <Select
                      data-testid="repo-min-role-select"
                      value={draftMinRole}
                      disabled={busy || !selectedRepo.capabilities.canManagePolicy}
                      onChange={(e) => setDraftMinRole(e.target.value as MinRole)}
                    >
                      {MIN_ROLES.map((r) => (
                        <option key={r} value={r}>
                          {MIN_ROLE_META[r].label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Button
                    appearance="primary"
                    data-testid="save-repo-policy-btn"
                    disabled={
                      busy ||
                      !selectedRepo.capabilities.canManagePolicy ||
                      draftMinRole === selectedRepo.policy.minRole
                    }
                    onClick={() => void handleSavePolicy()}
                  >
                    保存最低角色层级
                  </Button>
                </div>
                <Caption1 className="tq-muted">
                  {MIN_ROLE_META[draftMinRole].description}
                </Caption1>
              </div>

              {/* Whitelist / Blacklist */}
              <div className="tq-stack-sm">
                <TabList
                  className="tq-tab-list"
                  selectedValue={listKind}
                  onTabSelect={(_, d) => setListKind(d.value as ListKind)}
                  aria-label="仓库黑白名单"
                >
                  <Tab value="whitelist" data-testid="allowlist-tab-whitelist">
                    白名单
                  </Tab>
                  <Tab value="blacklist" data-testid="allowlist-tab-blacklist">
                    黑名单
                  </Tab>
                </TabList>

                <form onSubmit={handleAddEntry} className="tq-inner-surface tq-stack-sm">
                  <Caption1 className="tq-secondary" style={{ lineHeight: 1.5 }}>
                    {listKind === "blacklist"
                      ? "黑名单优先级最高：会拦截普通协作者（含白名单与高角色），但不拦截该仓库的 GitHub 所有者/管理员。"
                      : "白名单优先于最低角色层级：可将特定访客或尚未登录的 GitHub 数字 ID 预先放行。"}
                  </Caption1>
                  <div className="tq-row" style={{ alignItems: "flex-end" }}>
                    <Field label="GitHub 数字 ID" style={{ flex: "1 1 200px" }}>
                      <Input
                        data-testid="allowlist-github-id-input"
                        value={newGithubId}
                        inputMode="numeric"
                        className="tq-tabular"
                        placeholder="输入正整数 GitHub ID（支持待登录账号）"
                        disabled={busy || !selectedRepo.capabilities.canManagePolicy}
                        onChange={(_, d) => setNewGithubId(d.value)}
                      />
                    </Field>
                    <Button
                      type="submit"
                      appearance={listKind === "blacklist" ? "outline" : "primary"}
                      data-testid="allowlist-add-btn"
                      disabled={busy || !selectedRepo.capabilities.canManagePolicy}
                    >
                      {listKind === "blacklist" ? "加入黑名单" : "加入白名单"}
                    </Button>
                  </div>
                </form>

                {loadingEntries ? (
                  <div className="tq-skeleton tq-skeleton-line" style={{ height: 42 }} />
                ) : entries.length === 0 ? (
                  <div className="tq-inner-surface">
                    <Caption1 className="tq-muted">
                      当前{listKind === "blacklist" ? "黑名单" : "白名单"}为空。
                    </Caption1>
                  </div>
                ) : (
                  <div className="tq-stack-xs">
                    {entries.map((entry) => (
                      <div
                        key={`${entry.listKind}-${entry.githubId}`}
                        className="tq-list-item-card"
                        data-testid="allowlist-entry-row"
                      >
                        <div className="tq-row" style={{ gap: 8 }}>
                          <span
                            className={`tq-pill ${
                              entry.listKind === "blacklist" ? "tq-pill-danger" : "tq-pill-success"
                            }`}
                          >
                            {entry.listKind === "blacklist" ? "黑名单" : "白名单"}
                          </span>
                          <strong className="tq-text-main" style={{ fontSize: 13.5 }}>
                            {entry.login ? `@${entry.login}` : "待首次登录绑定"}
                          </strong>
                          <span className="tq-pill tq-pill-neutral tq-tabular">
                            ID {entry.githubId}
                          </span>
                        </div>
                        <Button
                          size="small"
                          appearance="subtle"
                          data-testid="allowlist-remove-btn"
                          icon={<Delete16Regular />}
                          disabled={busy || !selectedRepo.capabilities.canManagePolicy}
                          onClick={() => void handleRemoveEntry(entry)}
                        >
                          移除
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                {entriesCursor ? (
                  <Button
                    size="small"
                    appearance="outline"
                    disabled={loadingEntries}
                    onClick={() =>
                      void loadAllowlist(selectedRepo.projectId, listKind, entriesCursor, true)
                    }
                    style={{ alignSelf: "flex-start" }}
                  >
                    加载更多名单
                  </Button>
                ) : null}
              </div>

              {/* Optional GitHub App PR sync link */}
              {selectedRepo.capabilities.canManageApp ? (
                <details className="tq-details">
                  <summary className="tq-details-summary">
                    可选集成：连接 GitHub App 补同步 PR 与检查
                  </summary>
                  <div className="tq-details-body">
                    <Caption1 className="tq-secondary" style={{ lineHeight: 1.55 }}>
                      用于将此仓库的 PR 状态与 CI 检查结果同步到看板，不影响上面的访问规则判定。
                    </Caption1>
                    {appAuthUrl ? (
                      <div className="tq-row">
                        <a
                          href={appAuthUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="tq-link-inline"
                        >
                          在 GitHub 授权并连接 {selectedRepo.fullName}
                          <Open16Regular aria-hidden="true" />
                        </a>
                        <Button
                          size="small"
                          appearance="subtle"
                          onClick={() => appCancelRef.current()}
                        >
                          取消
                        </Button>
                      </div>
                    ) : (
                      <Button
                        size="small"
                        appearance="outline"
                        icon={<Link20Regular style={{ width: 16, height: 16 }} />}
                        disabled={busy}
                        onClick={() => void handleStartGithubApp()}
                        style={{ alignSelf: "flex-start" }}
                      >
                        开始连接 GitHub App
                      </Button>
                    )}
                  </div>
                </details>
              ) : null}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
