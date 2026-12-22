"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import {
  Button,
  Input,
  Popover,
  PopoverSurface,
  PopoverTrigger
} from "@fluentui/react-components";
import {
  Add16Regular,
  Edit16Regular,
  Pin16Filled,
  Pin16Regular,
  Search16Regular
} from "@fluentui/react-icons";
import { REPO_STATUS_META, type AuthorizedRepo } from "@/lib/access";
import { useAuthorizedRepos } from "@/lib/repos-context";
import { repoBasePath } from "@/lib/routes";

interface RepoSidebarProps {
  activeFullName?: string;
}

function RepoRemarkPopover({
  repo,
  onSave
}: {
  repo: AuthorizedRepo;
  onSave: (remark: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(repo.prefs?.remark ?? "");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const handleOpenChange = (_: unknown, data: { open: boolean }) => {
    if (data.open) {
      setDraft(repo.prefs?.remark ?? "");
      setErr(null);
    }
    setOpen(data.open);
  };

  const commit = async (next: string) => {
    setSaving(true);
    setErr(null);
    try {
      await onSave(next.trim());
      setOpen(false);
    } catch {
      setErr("保存失败，请重试");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      positioning={{ position: "after", align: "top" }}
      trapFocus
    >
      <PopoverTrigger disableButtonEnhancement>
        <button
          type="button"
          className="tq-repo-action-btn"
          title={repo.prefs?.remark ? "编辑备注" : "添加备注"}
          aria-label={`编辑 ${repo.fullName} 的备注`}
          data-testid={`repo-remark-btn-${repo.fullName}`}
          onClick={(e) => e.stopPropagation()}
        >
          <Edit16Regular aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverSurface
        className="tq-remark-popover"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <div className="tq-stack-xs">
          <span className="tq-remark-title tq-truncate">{repo.fullName}</span>
          <Input
            size="small"
            value={draft}
            maxLength={120}
            autoFocus
            placeholder="输入个人备注（最多 120 字）"
            aria-label="仓库个人备注"
            disabled={saving}
            onChange={(_, d) => setDraft(d.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void commit(draft);
              }
            }}
          />
          {err ? <span className="tq-remark-err">{err}</span> : null}
          <div className="tq-row-between" style={{ gap: 6, marginTop: 2 }}>
            <Button
              size="small"
              appearance="subtle"
              disabled={saving || !repo.prefs?.remark}
              onClick={() => void commit("")}
            >
              清空
            </Button>
            <div className="tq-row" style={{ gap: 6 }}>
              <Button size="small" appearance="subtle" disabled={saving} onClick={() => setOpen(false)}>
                取消
              </Button>
              <Button
                size="small"
                appearance="primary"
                disabled={saving}
                onClick={() => void commit(draft)}
              >
                {saving ? "保存中" : "保存"}
              </Button>
            </div>
          </div>
        </div>
      </PopoverSurface>
    </Popover>
  );
}

export function RepoSidebar({ activeFullName }: RepoSidebarProps) {
  const { repos, loading, error, staleRepoCount, session, updateRepoPrefs } = useAuthorizedRepos();
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter((r) => {
      if (r.fullName.toLowerCase().includes(q)) return true;
      return (r.prefs?.remark ?? "").toLowerCase().includes(q);
    });
  }, [repos, query]);

  const canAddRepo = Boolean(session?.capabilities.canAddRepo);
  const pinnedRepos = useMemo(() => filtered.filter((r) => Boolean(r.prefs?.pinned)), [filtered]);
  const unpinnedRepos = useMemo(() => filtered.filter((r) => !r.prefs?.pinned), [filtered]);

  const renderRepoRow = (repo: AuthorizedRepo) => {
    const isActive =
      activeFullName && repo.fullName.toLowerCase() === activeFullName.toLowerCase();
    const isStale = Boolean(repo.stale);
    const isPinned = Boolean(repo.prefs?.pinned);
    const remark = repo.prefs?.remark?.trim() ?? "";
    const [owner, name] = repo.fullName.includes("/")
      ? [repo.fullName.split("/")[0], repo.fullName.split("/").slice(1).join("/")]
      : ["", repo.fullName];
    const tooltip = remark ? `${repo.fullName} — ${remark}` : repo.fullName;

    return (
      <div
        key={repo.projectId}
        className={`tq-repo-nav-row${isActive ? " is-active" : ""}${isPinned ? " is-pinned" : ""}`}
      >
        <Link
          href={repoBasePath(repo.fullName)}
          className={`tq-repo-nav-item${isActive ? " is-active" : ""}`}
          aria-current={isActive ? "page" : undefined}
          title={tooltip}
          data-testid={`sidebar-repo-${repo.fullName}`}
        >
          <div className="tq-repo-nav-main">
            <span
              className={`tq-status-dot${
                isStale ? " is-warning" : repo.status === "active" ? " is-online" : ""
              }`}
              aria-hidden="true"
            />
            <div className="tq-repo-nav-text">
              <span className="tq-repo-nav-name-row">
                <span className="tq-repo-nav-name tq-truncate">{name}</span>
                {isPinned ? (
                  <Pin16Filled className="tq-repo-pin-badge" aria-label="已置顶" />
                ) : null}
              </span>
              {remark ? (
                <span className="tq-repo-nav-remark tq-truncate">{remark}</span>
              ) : owner ? (
                <span className="tq-repo-nav-owner tq-truncate">{owner}</span>
              ) : null}
            </div>
          </div>
          {isStale ? (
            <span className="tq-pill tq-pill-warning" style={{ fontSize: 10 }}>
              过期
            </span>
          ) : repo.status !== "active" ? (
            <span className={REPO_STATUS_META[repo.status].pill} style={{ fontSize: 10 }}>
              {REPO_STATUS_META[repo.status].label}
            </span>
          ) : null}
        </Link>

        <div className="tq-repo-nav-actions">
          <button
            type="button"
            className={`tq-repo-action-btn${isPinned ? " is-pinned" : ""}`}
            title={isPinned ? "取消置顶" : "置顶仓库"}
            aria-label={isPinned ? `取消置顶 ${repo.fullName}` : `置顶 ${repo.fullName}`}
            data-testid={`repo-pin-btn-${repo.fullName}`}
            onClick={(e) => {
              e.stopPropagation();
              void updateRepoPrefs(repo.projectId, { pinned: !isPinned }).catch(() => {});
            }}
          >
            {isPinned ? <Pin16Filled aria-hidden="true" /> : <Pin16Regular aria-hidden="true" />}
          </button>
          <RepoRemarkPopover
            repo={repo}
            onSave={async (nextRemark) => {
              await updateRepoPrefs(repo.projectId, { remark: nextRemark });
            }}
          />
        </div>
      </div>
    );
  };

  return (
    <div className="tq-sidebar-inner" data-testid="repo-sidebar">
      <div className="tq-sidebar-top">
        <div className="tq-row-between" style={{ padding: "0 4px" }}>
          <span className="tq-sidebar-heading">
            仓库列表
            <span className="tq-pill tq-pill-neutral tq-tabular" style={{ marginLeft: 6 }}>
              {repos.length}
            </span>
          </span>
          {canAddRepo ? (
            <Link href="/my-repos" className="tq-sidebar-icon-btn" title="绑定新仓库">
              <Add16Regular aria-hidden="true" />
            </Link>
          ) : null}
        </div>

        <Input
          value={query}
          size="small"
          contentBefore={<Search16Regular aria-hidden="true" />}
          placeholder="筛选仓库或备注…"
          aria-label="筛选左侧仓库列表"
          onChange={(_, d) => setQuery(d.value)}
          style={{ width: "100%" }}
        />

        {staleRepoCount > 0 ? (
          <div className="tq-sidebar-stale-note">
            有 {staleRepoCount} 个仓库同步已过期，请前往「我的仓库」刷新。
          </div>
        ) : null}
      </div>

      <nav className="tq-sidebar-list" aria-label="已授权仓库">
        {loading && repos.length === 0 ? (
          <div className="tq-stack-xs" style={{ padding: "8px 4px" }}>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="tq-skeleton tq-skeleton-line" style={{ height: 32 }} />
            ))}
          </div>
        ) : error && repos.length === 0 ? (
          <div className="tq-sidebar-empty">{error}</div>
        ) : filtered.length === 0 ? (
          <div className="tq-sidebar-empty">
            {query ? "没有匹配的仓库" : "暂无已授权仓库"}
          </div>
        ) : (
          <>
            {pinnedRepos.map(renderRepoRow)}
            {pinnedRepos.length > 0 && unpinnedRepos.length > 0 ? (
              <div className="tq-sidebar-divider" aria-hidden="true" />
            ) : null}
            {unpinnedRepos.map(renderRepoRow)}
          </>
        )}
      </nav>
    </div>
  );
}
