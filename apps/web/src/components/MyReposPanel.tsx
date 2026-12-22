"use client";

import { usePathname } from "next/navigation";
import { myReposPath } from "@/lib/routes";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Body1,
  Button,
  Caption1,
  Field,
  Input,
  Subtitle2,
  Tab,
  TabList
} from "@fluentui/react-components";
import {
  Add20Regular,
  ArrowSync16Regular,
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
  removeRepoAllowlistEntry,
  REPO_STATUS_META,
  startRepoGithubApp,
  syncMyRepos,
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
import { TqDropdown } from "@/components/ui";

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
  const pathname = usePathname();
  const requested = pathname.startsWith("/my-repos/")
    ? pathname.slice("/my-repos/".length).split("/").map(part => {
        try { return decodeURIComponent(part); } catch { return part; }
      }).join("/")
    : "";
  const [repos, setRepos] = useState<ManagedRepo[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const selectedId = requested
    ? repos.find(repo => repo.fullName.toLowerCase() === requested.toLowerCase())?.projectId
    : repos[0]?.projectId;
  const selectRepo = (name?: string) => {
    if (name !== requested) window.history.pushState(null, "", myReposPath(name));
  };
  const [installUrl, setInstallUrl] = useState<string | null>(null);

  // Secondary/advanced manual ID fallback (collapsed by default; draft preserved on toggle)
  const [showManualBinder, setShowManualBinder] = useState(false);
  const [bindRepoName, setBindRepoName] = useState("");
  const [bindInstallId, setBindInstallId] = useState("");
  const [bindRepoId, setBindRepoId] = useState("");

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
  const pendingAutoSyncRef = useRef(false);
  const syncingRef = useRef(false);
  const autoConnectRef = useRef<HTMLElement | null>(null);
  const canAddRepo = Boolean(session?.capabilities.canAddRepo);

  useEffect(() => {
    if (defaultOpenBinder && autoConnectRef.current) {
      autoConnectRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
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
        const rows: ManagedRepo[] = [];
        let cursor: string | undefined;
        do {
          const query = requested || querySearch.trim();
          const res = await listMyRepos(
            { limit: 20, ...(query ? { search: query } : {}), ...(cursor ? { cursor } : {}) },
            { token, signal }
          );
          if (signal?.aborted) return;
          rows.push(...res.repos);
          cursor = res.nextCursor ?? undefined;
        } while (requested && cursor && !rows.some(r => r.fullName.toLowerCase() === requested.toLowerCase()));
        setRepos(rows);
        setNextCursor(cursor ?? null);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        setError(formatErrorForUser(err, [token]));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [token, search, requested]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadRepos(search, controller.signal);
    return () => controller.abort();
  }, [loadRepos, search]);

  const handleSyncRepos = useCallback(
    async (options: { silentIfEmpty?: boolean } = {}) => {
      if (!canAddRepo || syncingRef.current) return;
      syncingRef.current = true;
      setSyncing(true);
      setError(null);
      if (!options.silentIfEmpty) setNotice(null);
      try {
        const res = await syncMyRepos(generateUuid(), { token });
        if (res.bound.length > 0) {
          const names = res.bound.map((r) => r.repo).join("、");
          setNotice(
            `已自动同步并接入 ${res.bound.length} 个仓库（${names}），你和仓库协作者可直接使用。`
          );
          await loadRepos(search);
          selectRepo(res.bound[0].repo);
          await onReposChanged();
        } else if (!options.silentIfEmpty) {
          if (res.alreadyBoundCount > 0) {
            setNotice(`已同步完成：当前已安装的 ${res.alreadyBoundCount} 个仓库均已接入，无需重复绑定。`);
          } else {
            setNotice("未发现新的待接入仓库。请先在 GitHub 将同契应用安装到目标仓库后再同步。");
          }
          await loadRepos(search);
          await onReposChanged();
        }
      } catch (err) {
        if (!options.silentIfEmpty) {
          setError(formatErrorForUser(err, [token]));
        }
      } finally {
        syncingRef.current = false;
        setSyncing(false);
      }
    },
    [canAddRepo, loadRepos, onReposChanged, search, token]
  );

  // Auto-sync when returning from GitHub App installation (/github/setup callback or tab focus)
  useEffect(() => {
    if (!canAddRepo) return;

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel("tongqi.github.setup");
        channel.onmessage = () => {
          pendingAutoSyncRef.current = false;
          void handleSyncRepos({ silentIfEmpty: false });
        };
      } catch {
        channel = null;
      }
    }

    const onReturn = () => {
      if (document.visibilityState === "visible" && pendingAutoSyncRef.current) {
        pendingAutoSyncRef.current = false;
        void handleSyncRepos({ silentIfEmpty: true });
      }
    };

    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
      channel?.close();
    };
  }, [canAddRepo, handleSyncRepos]);

  const selectedRepo = repos.find((r) => r.projectId === selectedId) ?? null;

  useEffect(() => {
    if (selectedRepo) {
      setDraftMinRole(selectedRepo.policy.minRole);
      setAppAuthUrl("");
      appCancelRef.current();
    }
  }, [selectedRepo?.projectId, selectedRepo?.policy.minRole]);

  const listRequest = useRef(0);
  const loadAllowlist = useCallback(
    async (targetProjectId: string, kind: ListKind, cursor?: string, append = false) => {
      const request = ++listRequest.current;
      setLoadingEntries(true);
      try {
        const res = await listRepoAllowlist(
          targetProjectId,
          { listKind: kind, limit: 20, ...(cursor ? { cursor } : {}) },
          { token }
        );
        if (request !== listRequest.current) return;
        setEntries((prev) => (append ? [...prev, ...res.entries] : res.entries));
        setEntriesCursor(res.nextCursor);
      } catch (err) {
        setError(formatErrorForUser(err, [token]));
      } finally {
        if (request === listRequest.current) setLoadingEntries(false);
      }
    },
    [token]
  );

  useEffect(() => {
    listRequest.current++;
    setEntries([]);
    setNewGithubId("");
    if (!selectedRepo) {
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
        { limit: 20, cursor: nextCursor, ...(requested || search.trim() ? { search: requested || search.trim() } : {}) },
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
      setNotice(`已成功绑定仓库 ${created.repo}，你可以继续配置访问规则。`);
      await loadRepos(search);
      setShowManualBinder(false);
      selectRepo(created.repo);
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

  return (
    <div className="tq-stack-lg" data-testid="panel-my-repos">
      {/* Header & Auto-Connect CTA */}
      <section className="tq-card tq-stack-md" ref={autoConnectRef}>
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
              访问规则变更会立即影响网页和 MCP。
            </Caption1>
          </div>

          <div className="tq-row" style={{ gap: 8, flexWrap: "wrap" }}>
            <Button
              size="small"
              appearance="outline"
              icon={<ArrowSync16Regular />}
              disabled={loading || syncing}
              onClick={() => void loadRepos(search)}
            >
              刷新
            </Button>
          </div>
        </div>

        {requested ? <Button style={{ alignSelf: "start" }} onClick={() => selectRepo()}>返回仓库列表</Button> : canAddRepo ? (
          <div className="tq-inner-surface tq-stack-sm" data-testid="auto-bind-repo-bar">
            <Body1 className="tq-secondary" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
              安装应用后返回此页，同契会自动同步仓库。
            </Body1>
            <div className="tq-row" style={{ gap: 8, flexWrap: "wrap" }}>
              {installUrl ? (
                <a
                  href={installUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="tq-primary-link-btn"
                  data-testid="onboarding-install-link"
                  onClick={() => {
                    pendingAutoSyncRef.current = true;
                  }}
                >
                  前往 GitHub 安装 / 管理仓库
                  <Open16Regular aria-hidden="true" />
                </a>
              ) : null}
              <Button
                size="small"
                appearance={installUrl ? "outline" : "primary"}
                data-testid="sync-github-repos-btn"
                icon={<ArrowSync16Regular />}
                disabled={syncing || busy}
                onClick={() => void handleSyncRepos({ silentIfEmpty: false })}
              >
                {syncing ? "正在从 GitHub 同步…" : "从 GitHub 同步仓库"}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                data-testid="toggle-bind-stepper-btn"
                icon={<Add20Regular style={{ width: 16, height: 16 }} />}
                onClick={() => setShowManualBinder((prev) => !prev)}
              >
                {showManualBinder ? "收起手动按 ID 绑定" : "高级：手动按 ID 绑定"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="tq-callout tq-callout-warning">
            <span>
              当前模式下你不能绑定新仓库（公开/审批模式需「普通用户」及以上，纯私有模式仅限「站长」绑定）。你仍可管理下方已有仓库的访问规则。
            </span>
          </div>
        )}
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

      {/* Secondary / Advanced Manual ID Binding Fallback */}
      {canAddRepo && showManualBinder ? (
        <section
          className="tq-card tq-stack-md"
          data-testid="bind-repo-stepper"
          aria-label="高级：手动按 ID 绑定仓库"
        >
          <div className="tq-row-between">
            <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0 }}>
              高级：手动按 ID 绑定仓库
            </Subtitle2>
            <Caption1 className="tq-muted">仅在自动同步不可用或离线调试时使用</Caption1>
          </div>

          <form className="tq-stack-md" onSubmit={handleBindRepo}>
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

            <div className="tq-row" style={{ gap: 8 }}>
              <Button
                type="submit"
                appearance="primary"
                data-testid="bind-repo-submit-btn"
                disabled={busy}
              >
                {busy ? "正在绑定…" : "提交绑定仓库"}
              </Button>
              <Button
                type="button"
                appearance="outline"
                disabled={busy}
                onClick={() => setShowManualBinder(false)}
              >
                收起
              </Button>
            </div>
          </form>
        </section>
      ) : null}

      {/* Managed Repos & Access Rules */}
      <div className="tq-bento-grid" data-repo-detail={!!requested}>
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
            onChange={(_, d) => { if (requested) selectRepo(); setSearch(d.value); }}
          />

          {loading ? (
            <div className="tq-stack-xs">
              <div className="tq-skeleton tq-skeleton-line" style={{ height: 48 }} />
              <div className="tq-skeleton tq-skeleton-line" style={{ height: 48 }} />
            </div>
          ) : repos.length === 0 ? (
            <div className="tq-inner-surface">
              <Body1 className="tq-muted" style={{ fontSize: 13 }}>
                暂无可管理的仓库。{canAddRepo ? "前往 GitHub 安装同契应用后点击上方「从 GitHub 同步仓库」即可接入。" : ""}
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
                    disabled={busy} onClick={() => selectRepo(r.fullName)}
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
                {loading ? "正在获取仓库…" : requested ? "仓库不存在或不可管理。" : "请选择要管理的仓库。"}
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

              <div className="tq-stack-xs" data-testid="repo-precedence-banner">
                <strong>谁能进入这个仓库？</strong>
                <span>黑名单 &gt; 白名单 &gt; 最低角色层级</span>
                <span className="tq-secondary">仓库所有者和管理员优先。普通协作者不受最低角色限制，但黑名单和仅白名单仍生效。</span>
                <details>
                  <summary>查看完整规则</summary>
                  账号必须启用，仓库必须已绑定且可用。除仓库所有者与管理员外，先拦截黑名单，再允许白名单。
                  仅白名单模式下，其他账号无法进入。其余模式允许 GitHub 协作者，再按最低中枢角色判断。
                </details>
              </div>

              {/* min_role setting */}
              <div className="tq-inner-surface tq-stack-sm">
                <div className="tq-row-between" style={{ alignItems: "flex-end" }}>
                  <Field label="最低角色层级" style={{ flex: "1 1 240px" }}>
                    <TqDropdown
                      testId="repo-min-role-select"
                      ariaLabel="最低角色层级"
                      value={draftMinRole}
                      disabled={busy || !selectedRepo.capabilities.canManagePolicy}
                      fullWidth
                      onChange={(next) => setDraftMinRole(next as MinRole)}
                      options={MIN_ROLES.map((r) => ({
                        value: r,
                        label: MIN_ROLE_META[r].label,
                        description: MIN_ROLE_META[r].description
                      }))}
                    />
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
