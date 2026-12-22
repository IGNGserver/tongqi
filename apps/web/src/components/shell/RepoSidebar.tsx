"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import { Input } from "@fluentui/react-components";
import {
  Add16Regular,
  Folder16Regular,
  Key16Regular,
  Search16Regular,
  ShieldCheckmark16Regular
} from "@fluentui/react-icons";
import { REPO_STATUS_META } from "@/lib/access";
import { useAuthorizedRepos } from "@/lib/repos-context";
import { repoBasePath } from "@/lib/routes";

interface RepoSidebarProps {
  activeFullName?: string;
}

export function RepoSidebar({ activeFullName }: RepoSidebarProps) {
  const { repos, loading, error, staleRepoCount, session, hasManagedRepos } = useAuthorizedRepos();
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter((r) => r.fullName.toLowerCase().includes(q));
  }, [repos, query]);

  const canViewMyRepos = session ? session.user.hubRole !== "guest" || hasManagedRepos : false;
  const canManageSite = Boolean(session?.capabilities.canManageSite);
  const canAddRepo = Boolean(session?.capabilities.canAddRepo);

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
          placeholder="筛选仓库…"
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
          filtered.map((repo) => {
            const isActive =
              activeFullName && repo.fullName.toLowerCase() === activeFullName.toLowerCase();
            const isStale = Boolean(repo.stale);
            const [owner, name] = repo.fullName.includes("/")
              ? [repo.fullName.split("/")[0], repo.fullName.split("/").slice(1).join("/")]
              : ["", repo.fullName];

            return (
              <Link
                key={repo.projectId}
                href={repoBasePath(repo.fullName)}
                className={`tq-repo-nav-item${isActive ? " is-active" : ""}`}
                aria-current={isActive ? "page" : undefined}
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
                    <span className="tq-repo-nav-name tq-truncate">{name}</span>
                    {owner ? <span className="tq-repo-nav-owner tq-truncate">{owner}</span> : null}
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
            );
          })
        )}
      </nav>

      <div className="tq-sidebar-footer">
        {canViewMyRepos ? (
          <Link href="/my-repos" className="tq-sidebar-footer-link">
            <Folder16Regular aria-hidden="true" />
            <span>我的仓库配置</span>
          </Link>
        ) : null}
        {canManageSite ? (
          <Link href="/admin" className="tq-sidebar-footer-link">
            <ShieldCheckmark16Regular aria-hidden="true" />
            <span>站点管理</span>
          </Link>
        ) : null}
        <Link href="/settings" className="tq-sidebar-footer-link">
          <Key16Regular aria-hidden="true" />
          <span>使用设置与 MCP</span>
        </Link>
      </div>
    </div>
  );
}
