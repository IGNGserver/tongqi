"use client";

import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Body1, Button, Subtitle2 } from "@fluentui/react-components";
import { Add20Regular, ArrowSync16Regular } from "@fluentui/react-icons";
import { AuthGate } from "@/components/shell/AuthGate";
import { AppFrame } from "@/components/shell/AppFrame";
import { RepoSidebar } from "@/components/shell/RepoSidebar";
import { ProjectsLoadingSkeleton } from "@/components/BentoSkeleton";
import {
  ACCESS_MODE_META,
  accessModePillClass,
  HUB_ROLE_META,
  hubRolePillClass
} from "@/lib/access";
import { useAuthorizedRepos } from "@/lib/repos-context";
import { loadLastRepoSlug, repoBasePath } from "@/lib/routes";

function RootRedirectContent() {
  const router = useRouter();
  const { repos, loading, error, staleRepoCount, emptyState, session, refreshAll } =
    useAuthorizedRepos();

  useEffect(() => {
    if (loading || repos.length === 0) return;
    const lastSlug = loadLastRepoSlug();
    const preferred = lastSlug
      ? repos.find((r) => r.fullName.toLowerCase() === lastSlug)
      : undefined;
    const target = preferred ?? repos[0];
    if (target) {
      router.replace(repoBasePath(target.fullName));
    }
  }, [loading, repos, router]);

  if (loading || repos.length > 0) {
    return (
      <AppFrame leftSidebar={<RepoSidebar />}>
        <ProjectsLoadingSkeleton />
      </AppFrame>
    );
  }

  const hasStale = staleRepoCount > 0;
  const canAddRepo = Boolean(session?.capabilities.canAddRepo);
  const role = session?.user.hubRole;
  const mode = session?.hubAccessMode;
  const modeGuidance = mode === "private" && !canAddRepo
    ? "仅站长可绑定新仓库。请联系站长或仓库管理员授权。"
    : role === "guest" && !canAddRepo
      ? "访客暂不可添加新仓库。请联系仓库管理员授权。"
      : emptyState?.body;
  const showBinder = canAddRepo && !error;

  return (
    <AppFrame leftSidebar={<RepoSidebar />}>
      <div className="tq-workspace-page" data-testid="panel-home">
        <div className="tq-card tq-empty-hero" data-testid="home-empty-state">
          {(role || mode) ? (
            <div className="tq-row" style={{ gap: 8, justifyContent: "flex-start", flexWrap: "wrap" }}>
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
          ) : null}

          <div className="tq-stack-xs" style={{ alignItems: "flex-start", maxWidth: 520 }}>
            <Subtitle2 as="h1" className="tq-text-main" style={{ margin: 0, fontSize: 19 }}>
              {error
                ? "暂时无法加载仓库列表"
                : hasStale
                  ? "仓库同步状态已过期"
                  : emptyState?.title ?? "还没有可用仓库"}
            </Subtitle2>
            <Body1 className="tq-secondary">
              {error || (hasStale
                ? canAddRepo ? "请同步 GitHub 安装状态。" : "请联系仓库管理员同步后刷新。"
                : modeGuidance)}
            </Body1>
          </div>

          <div className="tq-row" style={{ gap: 10, justifyContent: "flex-start" }}>
            {showBinder ? (
              <Button
                appearance="primary"
                data-testid="empty-add-repo-btn"
                icon={<Add20Regular style={{ width: 16, height: 16 }} />}
                onClick={() => router.push("/my-repos")}
              >
                {hasStale ? "前往我的仓库同步" : "绑定我的仓库"}
              </Button>
            ) : null}
            <Button
              appearance={showBinder ? "outline" : "primary"}
              icon={<ArrowSync16Regular />}
              onClick={() => void refreshAll(false)}
            >
              刷新仓库列表
            </Button>
          </div>
        </div>
      </div>
    </AppFrame>
  );
}

export default function HomePage() {
  return (
    <AuthGate>
      <RootRedirectContent />
    </AuthGate>
  );
}
