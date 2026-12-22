"use client";

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Button } from "@fluentui/react-components";
import {
  ArrowSync16Regular,
  Board20Regular,
  ChevronDown16Regular,
  Folder20Regular,
  Key20Regular,
  Navigation20Regular,
  ShieldCheckmark20Regular,
  SignOut20Regular
} from "@fluentui/react-icons";
import { HUB_ROLE_META } from "@/lib/access";
import { useAuthorizedRepos } from "@/lib/repos-context";
import { repoBasePath } from "@/lib/routes";
import { useAuthSession } from "./AuthGate";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";

interface AppFrameProps {
  leftSidebar?: React.ReactNode;
  topbarExtra?: React.ReactNode;
  children: React.ReactNode;
}

const AppFrameActiveContext = createContext(false);

export function AppFrame({ leftSidebar, topbarExtra, children }: AppFrameProps) {
  const isNested = useContext(AppFrameActiveContext);
  if (isNested) return <>{children}</>;
  return (
    <AppFrameActiveContext.Provider value={true}>
      <AppFrameInner leftSidebar={leftSidebar} topbarExtra={topbarExtra}>
        {children}
      </AppFrameInner>
    </AppFrameActiveContext.Provider>
  );
}

function AppFrameInner({ leftSidebar, children }: AppFrameProps) {
  const pathname = usePathname();
  const router = useRouter();
  const { auth, signOut } = useAuthSession();
  const { session, repos, refreshing, accountDisabled, hasManagedRepos, refreshAll } =
    useAuthorizedRepos();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const userMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!userMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setUserMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [userMenuOpen]);

  if (accountDisabled) {
    return (
      <main id="main-content" className="tq-auth-wrap">
        <div className="tq-auth-card" data-testid="account-disabled-screen">
          <div className="tq-row-between">
            <span className="tq-pill tq-pill-danger">账号已停用</span>
            <ThemeSwitcher compact />
          </div>
          <h1 style={{ margin: 0, fontSize: 22, color: "var(--tq-text)" }}>
            当前账号暂时无法访问
          </h1>
          <p className="tq-secondary" style={{ margin: 0, fontSize: 14, lineHeight: 1.6 }}>
            该 GitHub 账号已被站点管理员停用，所有会话与 MCP 令牌已失效。如需恢复请联系站长或中枢管理员。
          </p>
          <Button appearance="primary" onClick={() => void signOut()}>
            退出登录
          </Button>
        </div>
      </main>
    );
  }

  const canViewMyRepos = session ? session.user.hubRole !== "guest" || hasManagedRepos : true;
  const canManageSite = Boolean(session?.capabilities.canManageSite);
  const isWorkspace = pathname === "/" || pathname.startsWith("/r/");
  const isMyRepos = pathname.startsWith("/my-repos");
  const isSettings = pathname.startsWith("/settings");
  const isAdmin = pathname.startsWith("/admin");

  const defaultWorkspaceHref = repos[0] ? repoBasePath(repos[0].fullName) : "/";
  const userInitial = (auth.username.trim()[0] ?? "U").toUpperCase();

  return (
    <div className="tq-app-shell">
      <header className="tq-topbar tq-topbar-v2">
        <div className="tq-topbar-left">
          {leftSidebar ? (
            <button
              type="button"
              className="tq-mobile-menu-btn"
              aria-label="切换仓库侧边栏"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
            >
              <Navigation20Regular />
            </button>
          ) : (
            <span className="tq-mobile-menu-spacer" aria-hidden="true" />
          )}

          <Link href="/" className="tq-brand-link">
            <span className="tq-brand-mark" aria-hidden="true">
              <img
                src="/brand-mark.svg"
                alt=""
                width={26}
                height={26}
                className="tq-brand-mark-img"
              />
            </span>
            <span className="tq-brand-name">同契</span>
          </Link>

          <nav className="tq-panel-switcher" aria-label="面板切换">
            <Link
              href={defaultWorkspaceHref}
              data-testid="nav-home"
              className={`tq-panel-link${isWorkspace ? " is-active" : ""}`}
            >
              <Board20Regular style={{ width: 16, height: 16 }} aria-hidden="true" />
              <span>工作台</span>
            </Link>
            {canViewMyRepos ? (
              <Link
                href="/my-repos"
                data-testid="nav-my-repos"
                className={`tq-panel-link${isMyRepos ? " is-active" : ""}`}
              >
                <Folder20Regular style={{ width: 16, height: 16 }} aria-hidden="true" />
                <span>我的仓库</span>
              </Link>
            ) : null}
            {canManageSite ? (
              <Link
                href="/admin"
                data-testid="nav-site-admin"
                className={`tq-panel-link${isAdmin ? " is-active" : ""}`}
              >
                <ShieldCheckmark20Regular style={{ width: 16, height: 16 }} aria-hidden="true" />
                <span>站点管理</span>
              </Link>
            ) : null}
            <Link
              href="/settings"
              data-testid="nav-usage"
              className={`tq-panel-link${isSettings ? " is-active" : ""}`}
            >
              <Key20Regular style={{ width: 16, height: 16 }} aria-hidden="true" />
              <span>使用设置</span>
            </Link>
          </nav>
        </div>

        <div className="tq-topbar-right">
          <Button
            size="small"
            appearance="subtle"
            className="tq-topbar-refresh-btn"
            icon={
              <ArrowSync16Regular
                className={refreshing ? "tq-spin" : undefined}
                aria-hidden="true"
              />
            }
            disabled={refreshing}
            aria-label="刷新仓库列表"
            onClick={() => void refreshAll(true)}
          >
            刷新
          </Button>
          <ThemeSwitcher compact />
          <div className="tq-user-menu-wrap" ref={userMenuRef}>
            <button
              type="button"
              className="tq-user-trigger"
              data-testid="user-menu-trigger"
              aria-expanded={userMenuOpen}
              onClick={() => setUserMenuOpen((prev) => !prev)}
            >
              <span className="tq-user-avatar" aria-hidden="true">
                {userInitial}
              </span>
              <span className="tq-user-name">{auth.username}</span>
              <ChevronDown16Regular aria-hidden="true" />
            </button>
            {userMenuOpen ? (
              <div className="tq-user-popover" role="menu">
                <div className="tq-user-popover-head">
                  <strong className="tq-text-main">@{auth.username}</strong>
                  {session?.user.hubRole ? (
                    <span className="tq-pill tq-pill-neutral">
                      {HUB_ROLE_META[session.user.hubRole].label}
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  role="menuitem"
                  className="tq-user-popover-item"
                  onClick={() => {
                    setUserMenuOpen(false);
                    router.push("/settings");
                  }}
                >
                  <Key20Regular style={{ width: 16, height: 16 }} />
                  <span>使用设置与 MCP</span>
                </button>
                {canViewMyRepos ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="tq-user-popover-item"
                    onClick={() => {
                      setUserMenuOpen(false);
                      router.push("/my-repos");
                    }}
                  >
                    <Folder20Regular style={{ width: 16, height: 16 }} />
                    <span>我的仓库配置</span>
                  </button>
                ) : null}
                {canManageSite ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="tq-user-popover-item"
                    onClick={() => {
                      setUserMenuOpen(false);
                      router.push("/admin");
                    }}
                  >
                    <ShieldCheckmark20Regular style={{ width: 16, height: 16 }} />
                    <span>站点管理控制台</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  className="tq-user-popover-item is-danger"
                  data-testid="user-menu-signout"
                  onClick={() => {
                    setUserMenuOpen(false);
                    void signOut();
                  }}
                >
                  <SignOut20Regular style={{ width: 16, height: 16 }} />
                  <span>退出登录</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <div className="tq-app-body">
        {leftSidebar ? (
          <aside className={`tq-repo-sidebar${mobileMenuOpen ? " is-mobile-open" : ""}`}>
            {leftSidebar}
          </aside>
        ) : null}
        {leftSidebar && mobileMenuOpen ? (
          <div
            className="tq-sidebar-backdrop"
            aria-hidden="true"
            onClick={() => setMobileMenuOpen(false)}
          />
        ) : null}
        <main id="main-content" className="tq-main-canvas">
          {children}
        </main>
      </div>
    </div>
  );
}
