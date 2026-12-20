"use client";

import { useEffect, useState } from "react";
import { Body1, Button, Caption1, Input, Subtitle2 } from "@fluentui/react-components";
import {
  Add20Regular,
  ArrowRight16Regular,
  ArrowSync16Regular,
  Checkmark16Regular,
  Copy16Regular,
  Folder20Regular,
  Key20Regular,
  Search16Regular,
  Settings20Regular,
  ShieldCheckmark20Regular
} from "@fluentui/react-icons";
import {
  ACCESS_MODE_META,
  ACCESS_REASON_META,
  accessModePillClass,
  accessReasonPillClass,
  HUB_ROLE_META,
  hubRolePillClass,
  REPO_STATUS_META,
  type AuthorizedRepo,
  type RestResponse,
  type SessionInfo
} from "@/lib/access";
import { formatErrorForUser } from "@/lib/api";
import type { Context, Event } from "@/lib/protocol";
import { OverviewPanel, type NavSection } from "./OverviewPanel";

interface HomePanelProps {
  token: string;
  session: SessionInfo | null;
  repos: AuthorizedRepo[];
  emptyState: RestResponse<"repos">["emptyState"] | null;
  nextCursor: string | null;
  loadingRepos: boolean;
  reposError: string | null;
  search: string;
  onSearchChange: (next: string) => void;
  onRetryRepos: () => void;
  onLoadMoreRepos: () => Promise<void>;
  selectedProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  context: Context | null;
  events: Event[];
  nowMs: number;
  onNavigate: (section: NavSection) => void;
  onOpenBindRepo: () => void;
  onSelectTask: (taskId: string) => void;
  canViewMyRepos: boolean;
}

export function HomePanel({
  session,
  repos,
  emptyState,
  nextCursor,
  loadingRepos,
  reposError,
  search,
  onSearchChange,
  onRetryRepos,
  onLoadMoreRepos,
  selectedProjectId,
  onSelectProject,
  context,
  events,
  nowMs,
  onNavigate,
  onOpenBindRepo,
  onSelectTask,
  canViewMyRepos
}: HomePanelProps) {
  const [copiedId, setCopiedId] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  useEffect(() => {
    if (!copiedId) return;
    const t = setTimeout(() => setCopiedId(false), 2000);
    return () => clearTimeout(t);
  }, [copiedId]);

  const role = session?.user.hubRole;
  const mode = session?.hubAccessMode;
  const canAddRepo = Boolean(session?.capabilities.canAddRepo);
  const canManageSite = Boolean(session?.capabilities.canManageSite);
  const githubId = session?.user.githubId;
  const login = session?.user.login;

  async function copyGithubId() {
    if (!githubId) return;
    try {
      await navigator.clipboard.writeText(String(githubId));
      setCopiedId(true);
    } catch {
      // Ignore clipboard permission errors cleanly
    }
  }

  async function handleLoadMore() {
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      await onLoadMoreRepos();
    } catch (err) {
      setLoadMoreError(formatErrorForUser(err));
    } finally {
      setLoadingMore(false);
    }
  }

  const modeGuidance = (() => {
    if (!session) return "";
    if (canAddRepo) {
      return mode === "private"
        ? "你是站长，可在「我的仓库」绑定新仓库并设置黑白名单与最低角色层级。"
        : "你可以在「我的仓库」绑定自己拥有的 GitHub 仓库，或等待其他仓库管理员将你加入白名单。";
    }
    if (mode === "private") {
      return role === "hub_admin"
        ? "当前为「纯私有」模式，仅站长可绑定新仓库。你可在「站点管理」调整访问模式，或等待仓库管理员授权。"
        : "当前为「纯私有」模式，仅站长可绑定新仓库。请把你的 GitHub ID 发给仓库管理员以加入白名单。";
    }
    return `当前为「${mode ? ACCESS_MODE_META[mode].label : "此"}」，访客暂不可添加新仓库。请将你的 GitHub ID 发给站长或中枢管理员申请升权为「普通用户」，或由仓库管理员直接将你加入白名单。`;
  })();

  const isEmpty = !loadingRepos && !reposError && repos.length === 0;

  return (
    <div className="tq-stack-lg" data-testid="panel-home">
      {/* Top Quiet Bento Hub Identity Strip */}
      <section className="tq-card tq-stack-md" aria-label="中枢身份与模式">
        <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
          <div className="tq-stack-xs">
            <div className="tq-row" style={{ gap: 8 }}>
              <Subtitle2 as="h2" className="tq-text-main" style={{ margin: 0, fontSize: 18 }}>
                {login ? `你好，@${login}` : "欢迎回到同契"}
              </Subtitle2>
              {role ? (
                <span className={hubRolePillClass(role)} data-testid="hub-role-badge">
                  {HUB_ROLE_META[role].label}
                </span>
              ) : null}
              {mode ? (
                <span className={accessModePillClass(mode)} data-testid="hub-mode-badge">
                  {ACCESS_MODE_META[mode].label}
                </span>
              ) : null}
            </div>
            <Caption1 className="tq-secondary" style={{ lineHeight: 1.55 }}>
              {role ? HUB_ROLE_META[role].shortDesc : "正在加载站点身份…"}
              {mode ? ` · ${ACCESS_MODE_META[mode].newLoginSummary}` : ""}
            </Caption1>
          </div>

          <div className="tq-row" style={{ gap: 8 }}>
            {githubId ? (
              <Button
                size="small"
                appearance="outline"
                data-testid="copy-github-id-btn"
                icon={copiedId ? <Checkmark16Regular /> : <Copy16Regular />}
                onClick={() => void copyGithubId()}
              >
                <span className="tq-tabular">
                  {copiedId ? "已复制 ID" : `GitHub ID ${githubId}`}
                </span>
              </Button>
            ) : null}
            <Button
              size="small"
              appearance="outline"
              icon={<ArrowSync16Regular />}
              disabled={loadingRepos}
              onClick={onRetryRepos}
            >
              刷新
            </Button>
          </div>
        </div>

        <div className="tq-row" style={{ gap: 8 }}>
          <Button
            size="small"
            appearance="subtle"
            icon={<Key20Regular style={{ width: 16, height: 16 }} />}
            onClick={() => onNavigate("usage")}
          >
            使用设置与 MCP
          </Button>
          {canViewMyRepos ? (
            <Button
              size="small"
              appearance="subtle"
              icon={<Folder20Regular style={{ width: 16, height: 16 }} />}
              onClick={() => onNavigate("my-repos")}
            >
              我的仓库与权限规则
            </Button>
          ) : null}
          {canManageSite ? (
            <Button
              size="small"
              appearance="subtle"
              icon={<ShieldCheckmark20Regular style={{ width: 16, height: 16 }} />}
              onClick={() => onNavigate("site-admin")}
            >
              站点管理
            </Button>
          ) : null}
        </div>
      </section>

      {/* Authorized Repos Bento Section */}
      <section className="tq-card tq-stack-md" aria-label="可访问仓库">
        <div className="tq-row-between">
          <div className="tq-row">
            <Folder20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
            <Subtitle2 as="h2" className="tq-text-main" style={{ margin: 0 }}>
              我的可用仓库
            </Subtitle2>
            <span className="tq-pill tq-pill-neutral tq-tabular">
              {session?.authorizedRepoCount ?? repos.length}
            </span>
          </div>

          <div className="tq-row" style={{ gap: 8 }}>
            {(repos.length > 0 || search) ? (
              <Input
                value={search}
                contentBefore={<Search16Regular aria-hidden="true" />}
                placeholder="筛选仓库名…"
                aria-label="筛选可用仓库"
                onChange={(_, d) => onSearchChange(d.value)}
                style={{ minWidth: 160, maxWidth: 240 }}
              />
            ) : null}
            {canAddRepo ? (
              <Button
                size="small"
                appearance="primary"
                icon={<Add20Regular style={{ width: 16, height: 16 }} />}
                onClick={onOpenBindRepo}
              >
                绑定仓库
              </Button>
            ) : null}
          </div>
        </div>

        {reposError ? (
          <div className="tq-callout tq-callout-danger tq-row-between" role="alert">
            <span>{reposError}</span>
            <Button
              size="small"
              appearance="outline"
              data-testid="home-retry-btn"
              onClick={onRetryRepos}
            >
              重试
            </Button>
          </div>
        ) : null}

        {loadingRepos ? (
          <div className="tq-repo-grid" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="tq-inner-surface tq-stack-sm">
                <div className="tq-skeleton tq-skeleton-line" style={{ width: "60%" }} />
                <div className="tq-skeleton tq-skeleton-line" style={{ width: "40%" }} />
              </div>
            ))}
          </div>
        ) : isEmpty ? (
          <div className="tq-empty-hero" data-testid="home-empty-state">
            <div className="tq-icon-badge" style={{ width: 44, height: 44, borderRadius: 14 }}>
              <Folder20Regular style={{ color: "var(--tq-accent)", width: 22, height: 22 }} />
            </div>
            <div className="tq-stack-xs" style={{ alignItems: "center", textAlign: "center", maxWidth: 520 }}>
              <Subtitle2 as="h3" className="tq-text-main" style={{ margin: 0, fontSize: 17 }}>
                {search
                  ? "没有匹配的可用仓库"
                  : emptyState?.title ?? "还没有可用仓库"}
              </Subtitle2>
              <Body1 className="tq-secondary" style={{ fontSize: 14, lineHeight: 1.6 }}>
                {search
                  ? `未找到包含 “${search}” 的已授权仓库。可以清空筛选条件重试。`
                  : emptyState?.body ?? "你已登录。等待站点管理员授权，或在当前模式下添加自己的仓库。"}
              </Body1>
              {!search && modeGuidance ? (
                <Caption1 className="tq-muted" style={{ lineHeight: 1.55 }}>
                  {modeGuidance}
                </Caption1>
              ) : null}
            </div>

            {!search && !canAddRepo && githubId ? (
              <div className="tq-list-item-card" style={{ width: "min(100%, 420px)" }}>
                <span className="tq-tabular tq-secondary" style={{ fontSize: 13 }}>
                  我的 GitHub ID：<strong className="tq-text-main">{githubId}</strong>
                </span>
                <Button
                  size="small"
                  appearance="outline"
                  icon={copiedId ? <Checkmark16Regular /> : <Copy16Regular />}
                  onClick={() => void copyGithubId()}
                >
                  {copiedId ? "已复制" : "复制 ID"}
                </Button>
              </div>
            ) : null}

            <div className="tq-row" style={{ justifyContent: "center" }}>
              {search ? (
                <Button appearance="outline" onClick={() => onSearchChange("")}>
                  清空筛选
                </Button>
              ) : (
                <>
                  {canAddRepo ? (
                    <Button
                      appearance="primary"
                      data-testid="empty-add-repo-btn"
                      icon={<Add20Regular style={{ width: 16, height: 16 }} />}
                      onClick={onOpenBindRepo}
                    >
                      添加我的仓库
                    </Button>
                  ) : null}
                  <Button
                    appearance={canAddRepo ? "outline" : "primary"}
                    data-testid="empty-refresh-btn"
                    icon={<ArrowSync16Regular />}
                    onClick={onRetryRepos}
                  >
                    刷新仓库列表
                  </Button>
                  <Button
                    appearance="subtle"
                    icon={<Settings20Regular style={{ width: 16, height: 16 }} />}
                    onClick={() => onNavigate("usage")}
                  >
                    打开使用设置
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="tq-repo-grid">
              {repos.map((repo) => {
                const selected = repo.projectId === selectedProjectId;
                const statusMeta = REPO_STATUS_META[repo.status];
                const reasonMeta = ACCESS_REASON_META[repo.hubAccess.reason];
                return (
                  <button
                    key={repo.projectId}
                    type="button"
                    className="tq-repo-card"
                    data-testid="home-repo-card"
                    data-selected={selected ? "true" : "false"}
                    onClick={() => onSelectProject(repo.projectId)}
                  >
                    <div className="tq-row-between" style={{ width: "100%", alignItems: "flex-start" }}>
                      <strong className="mono tq-text-main" style={{ fontSize: 13.5, textAlign: "left" }}>
                        {repo.fullName}
                      </strong>
                      <span className={statusMeta.pill}>{statusMeta.label}</span>
                    </div>
                    <div className="tq-row-between" style={{ width: "100%", marginTop: "auto" }}>
                      <span className={accessReasonPillClass(repo.hubAccess.reason)}>
                        {reasonMeta.label}
                      </span>
                      <span className="tq-link-inline" style={{ fontSize: 12 }}>
                        {selected ? "当前项目" : "切换"}
                        <ArrowRight16Regular aria-hidden="true" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {loadMoreError ? (
              <div className="tq-callout tq-callout-danger" role="alert">
                {loadMoreError}
              </div>
            ) : null}

            {nextCursor ? (
              <div style={{ display: "flex", justifyContent: "center" }}>
                <Button
                  appearance="outline"
                  size="small"
                  data-testid="home-load-more-btn"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                >
                  {loadingMore ? "加载中…" : "加载更多仓库"}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </section>

      {/* Active project collaboration snapshot */}
      {context ? (
        <div className="tq-stack-sm">
          <div className="tq-row-between">
            <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>
              当前项目协作概览 · {context.project.name}
            </Caption1>
            <Button
              size="small"
              appearance="subtle"
              onClick={() => onNavigate("overview")}
            >
              打开项目总览
            </Button>
          </div>
          <OverviewPanel
            context={context}
            events={events}
            nowMs={nowMs}
            onNavigate={onNavigate}
            onSelectTask={onSelectTask}
          />
        </div>
      ) : null}
    </div>
  );
}
