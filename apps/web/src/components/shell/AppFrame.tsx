"use client";

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { Button, OverlayDrawer, Popover, PopoverSurface, PopoverTrigger } from "@fluentui/react-components";
import { ArrowSync16Regular, ChevronDown16Regular, Navigation20Regular, Search16Regular } from "@fluentui/react-icons";
import { HUB_ROLE_META } from "@/lib/access";
import { useAuthorizedRepos } from "@/lib/repos-context";
import { navSectionToRepoTab, repoBasePath, repoTabPath, loadLastRepoSlug } from "@/lib/routes";
import type { Context } from "@/lib/protocol";
import { useAuthSession } from "./AuthGate";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";
import { useNarrow } from "./useNarrow";
import styles from "./Frame.module.css";

const Commands = dynamic(() => import("../CommandPalette").then(m => m.CommandPalette), { ssr: false });
const CommandContext = createContext<(() => void) | null>(null);

export function WorkspaceCommands({ context }: { context: Context | null }) {
  const close = useContext(CommandContext);
  const { auth, signOut } = useAuthSession();
  const router = useRouter();
  const { session, repos, projects, refreshAll, hasManagedRepos } = useAuthorizedRepos();
  if (!close) return null;
  const current = repos.find(r => r.projectId === context?.project.projectId)
    ?? repos.find(r => r.fullName.toLowerCase() === loadLastRepoSlug()) ?? repos[0];
  return <Commands open onClose={close}
    projects={projects} selectedProjectId={current?.projectId ?? null} context={context}
    authToken={auth.token} canManageSite={session?.capabilities.canManageSite}
    canViewMyRepos={!!session && (session.user.hubRole !== "guest" || hasManagedRepos)}
    onSelectProject={id => {
      const repo = repos.find(r => r.projectId === id);
      if (repo) router.push(repoBasePath(repo.fullName));
    }}
    onNavigate={section => {
      const tab = navSectionToRepoTab(section);
      if (tab && current) router.push(repoTabPath(current.fullName, tab));
      else router.push(section === "my-repos" ? "/my-repos" : section === "site-admin" ? "/admin" : section === "usage" ? "/settings" : "/");
    }}
    onSelectTask={id => {
      if (current) router.push(repoTabPath(current.fullName, "tasks") + "?task=" + encodeURIComponent(id));
    }}
    onSyncNow={() => void refreshAll(true)} onSignOut={() => void signOut()} />;
}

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

function AppFrameInner({ leftSidebar, topbarExtra, children }: AppFrameProps) {
  const pathname = usePathname();
  const { auth, signOut } = useAuthSession();
  const { session, refreshing, accountDisabled, hasManagedRepos, refreshAll } = useAuthorizedRepos();
  const [drawer, setDrawer] = useState(false);
  const [switcher, setSwitcher] = useState(false);
  const [commands, setCommands] = useState(false);
  const mobile = useNarrow();
  const compact = useNarrow(900);
  const main = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!compact) setDrawer(false);
    if (!mobile) setSwitcher(false);
  }, [compact, mobile]);

  useEffect(() => {
    setDrawer(false);
    setSwitcher(false);
    setCommands(false);
    main.current?.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [pathname]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!event.isComposing && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommands(value => !value);
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => {
      window.removeEventListener("keydown", shortcut);
    };
  }, []);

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

  const links = [
    { href: "/", id: "nav-home", title: "工作台" },
    ...(session && (session.user.hubRole !== "guest" || hasManagedRepos)
      ? [{ href: "/my-repos", id: "nav-my-repos", title: "我的仓库" }] : []),
    ...(session?.capabilities.canManageSite
      ? [{ href: "/admin", id: "nav-site-admin", title: "站点管理" }] : []),
    { href: "/settings", id: "nav-usage", title: "使用设置" }
  ];
  const current = links.find(l => l.href !== "/" && pathname.startsWith(l.href)) ?? links[0];
  const navigation = (
    <nav aria-label="面板切换" className={mobile ? styles.menu : styles.panels}>
      {links.map(link => <Link key={link.id} href={link.href} data-testid={link.id}
        aria-current={current === link ? "page" : undefined}
        onClick={() => setSwitcher(false)}>{link.title}</Link>)}
    </nav>
  );

  return (
    <CommandContext.Provider value={commands ? () => setCommands(false) : null}>
      <div className="tq-app-shell">
        <header className={styles.bar}>
          {leftSidebar && compact && <button className={styles.icon} type="button"
            aria-label="切换仓库侧边栏" aria-expanded={drawer} onClick={() => setDrawer(true)}>
            <Navigation20Regular />
          </button>}
          <Link href="/" className={styles.brand}>
            <img src="/brand-mark.svg" width={26} height={26} alt="" />同契
          </Link>
          {mobile ? (
            <Popover open={switcher} onOpenChange={(_, d) => setSwitcher(d.open)}>
              <PopoverTrigger disableButtonEnhancement>
                <button className={styles.icon} type="button" data-testid="panel-switcher-trigger">
                  {current.title}<ChevronDown16Regular />
                </button>
              </PopoverTrigger>
              <PopoverSurface>{navigation}</PopoverSurface>
            </Popover>
          ) : navigation}
          <div className={styles.tools}>
            {topbarExtra}
            {!leftSidebar && !mobile && <button className={styles.icon} type="button" aria-label="刷新仓库列表"
              disabled={refreshing} onClick={() => void refreshAll(true)}><ArrowSync16Regular /></button>}
            {!mobile && <button className={styles.icon} type="button" data-testid="cmd-trigger-btn"
              aria-label="快速跳转与操作" onClick={() => setCommands(true)}><Search16Regular />⌘ K</button>}
            <ThemeSwitcher compact />
            <Popover positioning="below-end">
              <PopoverTrigger disableButtonEnhancement>
                <button type="button" className={styles.account} aria-label="账户菜单" data-testid="user-menu-trigger">
                  {auth.username.trim()[0]?.toUpperCase() || "U"}
                </button>
              </PopoverTrigger>
              <PopoverSurface>
                <div className={styles.menu}>
                  <strong>{auth.username}</strong>
                  {session && <span>{HUB_ROLE_META[session.user.hubRole].label}</span>}
                  {mobile && !leftSidebar && <Button onClick={() => void refreshAll(true)}>刷新仓库列表</Button>}
                  <Button data-testid="user-menu-signout" onClick={() => void signOut()}>退出登录</Button>
                </div>
              </PopoverSurface>
            </Popover>
          </div>
        </header>
        <div className="tq-app-body">
          {leftSidebar && (compact ? (
            <OverlayDrawer position="start" open={drawer} aria-label="仓库列表"
              style={{ width: "min(340px, 94vw)" }} onOpenChange={(_, data) => setDrawer(data.open)}>
              <Button appearance="subtle" onClick={() => setDrawer(false)}>关闭仓库列表</Button>
              <div className={styles.drawer} onClick={e => {
                if ((e.target as Element).closest("a")) setDrawer(false);
              }}>{leftSidebar}</div>
            </OverlayDrawer>
          ) : <aside className="tq-repo-sidebar">{leftSidebar}</aside>)}
          <main ref={main} tabIndex={-1} id="main-content" className="tq-main-canvas">
            {!pathname.startsWith("/r/") && <WorkspaceCommands context={null} />}
            {children}
          </main>
        </div>
      </div>
    </CommandContext.Provider>
  );
}
