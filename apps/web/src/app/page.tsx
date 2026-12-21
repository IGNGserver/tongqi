"use client";

import React, { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Body1, Button, Caption1, Subtitle2 } from "@fluentui/react-components";
import { Add20Regular, ArrowSync16Regular, Folder20Regular, Warning20Regular } from "@fluentui/react-icons";
import { AuthGate } from "@/components/shell/AuthGate";
import { AppFrame } from "@/components/shell/AppFrame";
import { RepoSidebar } from "@/components/shell/RepoSidebar";
import { ProjectsLoadingSkeleton } from "@/components/BentoSkeleton";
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

  return (
    <AppFrame leftSidebar={<RepoSidebar />}>
      <div className="tq-workspace-page">
        <div className="tq-card tq-empty-hero" data-testid="root-empty-state">
          <div className="tq-icon-badge" style={{ width: 48, height: 48, borderRadius: 16 }}>
            {hasStale ? (
              <Warning20Regular style={{ color: "var(--tq-pill-warning-fg)", width: 24, height: 24 }} />
            ) : (
              <Folder20Regular style={{ color: "var(--tq-accent)", width: 24, height: 24 }} />
            )}
          </div>

          <div className="tq-stack-xs" style={{ alignItems: "center", textAlign: "center", maxWidth: 520 }}>
            <Subtitle2 as="h1" className="tq-text-main" style={{ margin: 0, fontSize: 19 }}>
              {error
                ? "暂时无法加载仓库列表"
                : hasStale
                  ? "仓库同步状态已过期"
                  : emptyState?.title ?? "还没有可用仓库"}
            </Subtitle2>
            <Body1 className="tq-secondary" style={{ lineHeight: 1.6 }}>
              {error
                ? error
                : hasStale
                  ? `检测到 ${staleRepoCount} 个关联仓库因超过同步有效期而暂时暂停。请点击刷新或前往「我的仓库」同步 GitHub 安装状态。`
                  : emptyState?.body ?? "你已登录。可以绑定自己的 GitHub 仓库，或等待站点管理员授权。"}
            </Body1>
            <Caption1 className="tq-muted">
              同契用于呈现 AI 编程助手之间的协作沟通；绑定至少一个仓库后，首页将自动打开最新仓库对话流。
            </Caption1>
          </div>

          <div className="tq-row" style={{ gap: 10, justifyContent: "center" }}>
            {canAddRepo || hasStale ? (
              <Button
                appearance="primary"
                icon={<Add20Regular style={{ width: 16, height: 16 }} />}
                onClick={() => router.push("/my-repos")}
              >
                {hasStale ? "前往我的仓库同步" : "绑定我的仓库"}
              </Button>
            ) : null}
            <Button
              appearance={canAddRepo || hasStale ? "outline" : "primary"}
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
