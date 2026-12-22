"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Tooltip
} from "@fluentui/react-components";
import {
  Board20Regular,
  BranchFork20Regular,
  Chat20Regular,
  ChevronDown16Regular,
  Folder20Regular,
  Home20Regular,
  Key20Regular,
  Laptop20Regular,
  PlugConnected20Regular,
  Search16Regular,
  Settings20Regular,
  ShieldCheckmark20Regular,
  SignOut20Regular,
  TaskListSquareLtr20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import {
  ACCESS_MODE_META,
  completeAccessModeOnboarding,
  getSession,
  HUB_ROLE_META,
  listAuthorizedRepos,
  listMyRepos,
  type AccessMode,
  type AuthorizedRepo,
  type RestResponse,
  type SessionInfo
} from "@/lib/access";
import {
  callV1,
  checkHealth,
  formatErrorForUser,
  IdempotentRequestTracker,
  TongqiApiError,
  type HealthStatus
} from "@/lib/api";
import type {
  Binding,
  Conflict,
  Context,
  EditableProgress,
  Event,
  MessageKind,
  Project,
  Scope
} from "@/lib/protocol";
import {
  HEARTBEAT_INTERVAL_MS,
  isSessionOnlineAt,
  ROLE_META
} from "@/lib/presence";
import {
  mergeDedupedEvents,
  ProjectRealtimeClient,
  type SyncStatus
} from "@/lib/realtime";
import {
  clearPanelSession,
  loadAllPanelSessions,
  savePanelSession,
  type StoredPanelSession,
  type StoredUserAuth
} from "@/lib/storage";
import { ProjectsLoadingSkeleton, WorkspaceSnapshotSkeleton } from "./BentoSkeleton";
import { CommandPalette } from "./CommandPalette";
import { ThemeSwitcher } from "./ThemeSwitcher";
import { TqCombobox } from "@/components/ui";
import { AccessModePicker } from "./AccessModePicker";
import { HomePanel } from "./HomePanel";
import { UsageSettingsPanel } from "./UsageSettingsPanel";
import { MyReposPanel } from "./MyReposPanel";
import { SiteAdminPanel } from "./SiteAdminPanel";
import { OverviewPanel, type NavSection } from "./OverviewPanel";
import { TasksBoard } from "./TasksBoard";
import { ConflictsView } from "./ConflictsView";
import { DependenciesContractsView } from "./DependenciesContractsView";
import { SessionsPanel } from "./SessionsPanel";
import { MessagesView } from "./MessagesView";
import { ProjectAdminView, type OneTimeIssuedAgent } from "./ProjectAdminView";

interface WorkspaceShellProps {
  auth: StoredUserAuth;
  onAuthExpired: (reason: string) => void;
  onSignOut: () => void;
}

const INITIAL_SYNC: SyncStatus = {
  state: "idle",
  cursor: 0,
  attempt: 0,
  lastSyncedAt: null,
  detail: "等待加载项目"
};

const NAV_LABELS: Record<NavSection, string> = {
  home: "首页",
  usage: "使用设置",
  "my-repos": "我的仓库",
  "site-admin": "站点管理",
  overview: "项目总览",
  tasks: "任务",
  conflicts: "改动冲突",
  dependencies: "依赖与约定",
  sessions: "在线设备",
  messages: "消息与结论",
  admin: "项目设置"
};

export function WorkspaceShell({ auth, onAuthExpired, onSignOut }: WorkspaceShellProps) {
  const [sessionInfo, setSessionInfo] = useState<SessionInfo | null>(null);
  const [accountDisabled, setAccountDisabled] = useState(false);
  const [onboardingMode, setOnboardingMode] = useState<AccessMode>("public");
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [onboardingError, setOnboardingError] = useState<string | null>(null);
  const [openBindRepoFlag, setOpenBindRepoFlag] = useState(false);

  const [hubRepos, setHubRepos] = useState<AuthorizedRepo[]>([]);
  const [hubReposEmptyState, setHubReposEmptyState] = useState<RestResponse<"repos">["emptyState"] | null>(null);
  const [hubReposNextCursor, setHubReposNextCursor] = useState<string | null>(null);
  const [hubReposSearch, setHubReposSearch] = useState("");
  const [loadingHubRepos, setLoadingHubRepos] = useState(true);
  const [hubReposError, setHubReposError] = useState<string | null>(null);
  const [hasManagedRepos, setHasManagedRepos] = useState(false);

  const [projects, setProjects] = useState<Project[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [snapshot, setContext] = useState<Context | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);

  const [panelSessions, setPanelSessions] = useState<Record<string, StoredPanelSession>>(() =>
    loadAllPanelSessions()
  );
  const [nav, setNav] = useState<NavSection>("home");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [events, setEvents] = useState<Event[]>([]);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>(INITIAL_SYNC);
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const [busy, setBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);
  const [staleRecoveryNotice, setStaleRecoveryNotice] = useState<string | null>(null);
  const [issuedAgentSecret, setIssuedAgentSecret] = useState<OneTimeIssuedAgent | null>(null);

  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdAutoCli, setCmdAutoCli] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [shortcutLabel, setShortcutLabel] = useState("Ctrl K");

  const userMenuRef = useRef<HTMLDivElement | null>(null);
  const userTriggerRef = useRef<HTMLButtonElement | null>(null);
  const idempotencyRef = useRef(new IdempotentRequestTracker());
  const realtimeRef = useRef<ProjectRealtimeClient | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeProjectIdRef = useRef<string | null>(null);
  activeProjectIdRef.current = selectedProjectId;

  const currentPanelSession = selectedProjectId
    ? panelSessions[selectedProjectId] ?? null
    : null;
  const readToken = currentPanelSession?.token ?? auth.token;

  // Never reuse another project's snapshot or a previous session's private inbox.
  const context = snapshot?.project.projectId === selectedProjectId &&
    snapshot.sessionId === (currentPanelSession?.sessionId ?? null) ? snapshot : null;
  const activeTokenRef = useRef(readToken);
  activeTokenRef.current = readToken;

  // Periodic local clock tick for 90s online/lease freshness (no heartbeat spam)
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 10_000);
    return () => clearInterval(id);
  }, []);

  // Detect platform shortcut hint on client after hydration
  useEffect(() => {
    const isApple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    setShortcutLabel(isApple ? "⌘K" : "Ctrl K");
  }, []);

  // Global Cmd/Ctrl+K shortcut to toggle Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setUserMenuOpen(false);
        setCmdAutoCli(false);
        setCmdOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Close user menu on outside click, focus moving outside, or Escape
  useEffect(() => {
    if (!userMenuOpen) return;
    const menuEl = userMenuRef.current;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (userMenuRef.current && target && !userMenuRef.current.contains(target)) {
        setUserMenuOpen(false);
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      const nextTarget = e.relatedTarget as Node | null;
      if (userMenuRef.current && nextTarget && !userMenuRef.current.contains(nextTarget)) {
        setUserMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setUserMenuOpen(false);
        userTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    menuEl?.addEventListener("focusout", onFocusOut);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      menuEl?.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [userMenuOpen]);

  // Probe /health once to display mock vs real endpoint awareness
  useEffect(() => {
    const controller = new AbortController();
    void checkHealth({ signal: controller.signal }).then(setHealth);
    return () => controller.abort();
  }, []);

  const handleApiError = useCallback(
    (err: unknown, contextHint?: string) => {
      if (err instanceof TongqiApiError) {
        if (err.code === "ACCOUNT_DISABLED") {
          setAccountDisabled(true);
          return;
        }
        if (err.code === "UNAUTHENTICATED") {
          if (contextHint === "session" && activeProjectIdRef.current) {
            clearPanelSession(activeProjectIdRef.current);
            setPanelSessions(loadAllPanelSessions());
            setBannerError("网页协作连接已失效，请重新点击“开启协作”。");
            return;
          }
          onAuthExpired("登录已过期，请重新登录。");
          return;
        }
        if (err.code === "STALE_SESSION") {
          setStaleRecoveryNotice(
            "你已离线一段时间，当前任务可能需要重新认领。请先点击“恢复连接”确认最新状态。"
          );
          setNav("sessions");
        }
      }
      setBannerError(formatErrorForUser(err, [auth.token, currentPanelSession?.token ?? ""]));
    },
    [auth.token, currentPanelSession?.token, onAuthExpired]
  );

  const loadHubSession = useCallback(async () => {
    try {
      const info = await getSession({ token: auth.token });
      setAccountDisabled(false);
      setSessionInfo(info);
      setOnboardingMode(info.hubAccessMode);
      if (info.user.hubRole === "guest") {
        // Guests may still own/admin a repo overlay; probe quietly to decide whether 我的仓库 shows.
        listMyRepos({ limit: 1 }, { token: auth.token })
          .then((res) => setHasManagedRepos(res.repos.length > 0))
          .catch(() => setHasManagedRepos(false));
      } else {
        setHasManagedRepos(true);
      }
    } catch (err) {
      if (err instanceof TongqiApiError && err.code === "ACCOUNT_DISABLED") {
        setAccountDisabled(true);
        return;
      }
      if (err instanceof TongqiApiError && err.code === "UNAUTHENTICATED") {
        onAuthExpired("登录已过期，请重新登录。");
      }
      // Keep dashboard accessible even if /v1/session is temporarily unavailable or unimplemented in older servers
    }
  }, [auth.token, onAuthExpired]);

  const loadHubRepos = useCallback(
    async (searchText = hubReposSearch, silent = false) => {
      if (!silent) setLoadingHubRepos(true);
      setHubReposError(null);
      try {
        const res = await listAuthorizedRepos(
          { limit: 20, ...(searchText.trim() ? { search: searchText.trim() } : {}) },
          { token: auth.token }
        );
        setHubRepos(res.repos);
        setHubReposEmptyState(res.emptyState);
        setHubReposNextCursor(res.nextCursor);
      } catch (err) {
        if (err instanceof TongqiApiError && err.code === "ACCOUNT_DISABLED") {
          setAccountDisabled(true);
          return;
        }
        if (err instanceof TongqiApiError && err.code === "UNAUTHENTICATED") {
          onAuthExpired("登录已过期，请重新登录。");
          return;
        }
        setHubReposError(formatErrorForUser(err, [auth.token]));
      } finally {
        if (!silent) setLoadingHubRepos(false);
      }
    },
    [auth.token, hubReposSearch, onAuthExpired]
  );

  const loadMoreHubRepos = useCallback(async () => {
    if (!hubReposNextCursor) return;
    const res = await listAuthorizedRepos(
      {
        limit: 20,
        cursor: hubReposNextCursor,
        ...(hubReposSearch.trim() ? { search: hubReposSearch.trim() } : {})
      },
      { token: auth.token }
    );
    setHubRepos((prev) => [...prev, ...res.repos]);
    setHubReposNextCursor(res.nextCursor);
  }, [auth.token, hubReposNextCursor, hubReposSearch]);

  const loadProjects = useCallback(
    async (preferProjectId?: string, silent = false) => {
      if (!silent) setLoadingProjects(true);
      try {
        const res = await callV1("list_projects", {}, { token: auth.token });
        setProjects(res.projects);
        setSelectedProjectId((prev) => {
          if (preferProjectId && res.projects.some((p) => p.projectId === preferProjectId)) {
            return preferProjectId;
          }
          if (prev && res.projects.some((p) => p.projectId === prev)) {
            return prev;
          }
          return res.projects[0]?.projectId ?? null;
        });
      } catch (err) {
        handleApiError(err, "user");
      } finally {
        if (!silent) setLoadingProjects(false);
      }
    },
    [auth.token, handleApiError]
  );

  const refreshAllHubData = useCallback(async () => {
    await Promise.all([loadHubSession(), loadHubRepos(hubReposSearch, true), loadProjects(undefined, true)]);
  }, [loadHubSession, loadHubRepos, hubReposSearch, loadProjects]);

  useEffect(() => {
    void loadHubSession();
    void loadProjects();
    const timer = setInterval(() => void loadProjects(undefined, true), 60000);
    return () => clearInterval(timer);
  }, [loadHubSession, loadProjects]);

  useEffect(() => {
    void loadHubRepos(hubReposSearch);
  }, [loadHubRepos, hubReposSearch]);

  useEffect(() => {
    if (nav !== "my-repos" && openBindRepoFlag) {
      setOpenBindRepoFlag(false);
    }
  }, [nav, openBindRepoFlag]);

  const fetchContext = useCallback(
    async (projectId: string, tokenToUse: string, silent = false) => {
      if (!silent) setLoadingContext(true);
      try {
        const snap = await callV1("get_context", { projectId }, { token: tokenToUse });
        if (activeProjectIdRef.current !== projectId || activeTokenRef.current !== tokenToUse) return null;
        setContext(prev => prev?.project.projectId === projectId && prev.sessionId === snap.sessionId &&
          prev.cursor > snap.cursor ? prev : snap);
        setNowMs(Date.now());
        realtimeRef.current?.updateCursor(snap.cursor);
        return snap;
      } catch (err) {
        if (activeProjectIdRef.current !== projectId || activeTokenRef.current !== tokenToUse) return null;
        if (err instanceof TongqiApiError && err.code === "FORBIDDEN") {
          setContext(null);
          setEvents([]);
          setIssuedAgentSecret(null);
          void loadProjects();
        }
        if (err instanceof TongqiApiError && err.code === "UNAUTHENTICATED" && tokenToUse !== auth.token) {
          // Fallback cleanly if panel session token expired while user token is still valid
          clearPanelSession(projectId);
          setPanelSessions(loadAllPanelSessions());
          setStaleRecoveryNotice("网页协作连接已过期，目前为只读模式，重新点击“开启协作”即可恢复。");
          return fetchContext(projectId, auth.token, silent);
        }
        handleApiError(err, tokenToUse === auth.token ? "user" : "session");
        return null;
      } finally {
        if (!silent) setLoadingContext(false);
      }
    },
    [auth.token, handleApiError, loadProjects]
  );

  const scheduleContextRefresh = useCallback(
    (projectId: string, tokenToUse: string) => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void fetchContext(projectId, tokenToUse, true);
      }, 220);
    },
    [fetchContext]
  );

  // When selectedProjectId or active readToken changes: fetch initial context first, then subscribe /ws from its cursor!
  useEffect(() => {
    setIssuedAgentSecret(null);
    setBannerError(null);
    setEvents([]);
    setSyncStatus(INITIAL_SYNC);

    if (!selectedProjectId) {
      setContext(null);
      return;
    }

    let cancelled = false;
    const projectId = selectedProjectId;
    const tokenForProject = readToken;

    void (async () => {
      const snap = await fetchContext(projectId, tokenForProject, false);
      if (cancelled || !snap) return;

      const rt = new ProjectRealtimeClient({
        projectId,
        token: tokenForProject,
        initialCursor: snap.cursor,
        onStatusChange: (status) => {
          if (!cancelled) setSyncStatus(status);
        },
        onEvents: (incoming, cursor) => {
          if (cancelled) return;
          setEvents((prev) => mergeDedupedEvents(prev, incoming, cursor).merged);
        },
        onSnapshotNeeded: () => {
          if (!cancelled) scheduleContextRefresh(projectId, tokenForProject);
        },
        onAuthLost: (reason) => {
          if (cancelled) return;
          setContext(null);
          setEvents([]);
          setIssuedAgentSecret(null);
          if (reason === "UNAUTHENTICATED") {
            if (tokenForProject !== auth.token) {
              clearPanelSession(projectId);
              setPanelSessions(loadAllPanelSessions());
              setBannerError("协作连接已失效，请重新开启协作。");
            } else {
              onAuthExpired("登录已过期，请重新登录。");
            }
          } else {
            setContext(null);
            setBannerError("你已无权访问此项目，已停止更新。");
            void loadProjects();
          }
        }
      });

      realtimeRef.current = rt;
      rt.start();
    })();

    return () => {
      cancelled = true;
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      if (realtimeRef.current) {
        realtimeRef.current.stop();
        realtimeRef.current = null;
      }
    };
  }, [selectedProjectId, readToken, fetchContext, scheduleContextRefresh, auth.token, onAuthExpired, loadProjects]);

  // Heartbeats do not generate events. Refresh other sessions even on a quiet project.
  useEffect(() => {
    if (!selectedProjectId) return;
    const timer = setInterval(() => void fetchContext(selectedProjectId, readToken, true), 30000);
    return () => clearInterval(timer);
  }, [selectedProjectId, readToken, fetchContext]);

  // Automatic 30s heartbeat when panel session is open
  useEffect(() => {
    if (!selectedProjectId || !currentPanelSession) return;
    const projectId = selectedProjectId;
    const sessionToken = currentPanelSession.token;
    let alive = true;

    const timer = setInterval(() => {
      void callV1("heartbeat", { projectId }, { token: sessionToken })
        .then((updatedSession) => {
          if (!alive) return;
          setNowMs(Date.now());
          setContext((prev) => {
            if (!prev || prev.project.projectId !== projectId) return prev;
            const exists = prev.sessions.some((s) => s.sessionId === updatedSession.sessionId);
            return {
              ...prev,
              sessions: exists
                ? prev.sessions.map((s) =>
                    s.sessionId === updatedSession.sessionId ? updatedSession : s
                  )
                : [...prev.sessions, updatedSession]
            };
          });
        })
        .catch((err) => {
          if (!alive) return;
          if (err instanceof TongqiApiError && err.code === "UNAUTHENTICATED") {
            clearPanelSession(projectId);
            setPanelSessions(loadAllPanelSessions());
            setStaleRecoveryNotice("协作连接已失效，请重新开启协作。");
          }
        });
    }, HEARTBEAT_INTERVAL_MS);

    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [selectedProjectId, currentPanelSession]);

  // Helper for idempotent writes
  async function runIdempotentWrite<T>(
    actionKey: string,
    payloadFingerprint: unknown,
    tokenKind: "user" | "session",
    executor: (requestId: string, token: string) => Promise<T>,
    successMsg?: string
  ): Promise<T | null> {
    if (!selectedProjectId) return null;
    const token = tokenKind === "user" ? auth.token : currentPanelSession?.token;
    if (!token) {
      setBannerError("请先点击右上角“开启协作”，再进行修改。");
      return null;
    }

    setBusy(true);
    setBannerError(null);
    const requestId = idempotencyRef.current.getRequestId(
      `${selectedProjectId}:${actionKey}`,
      payloadFingerprint
    );

    try {
      const result = await executor(requestId, token);
      idempotencyRef.current.complete(`${selectedProjectId}:${actionKey}`);
      if (successMsg) setBannerInfo(successMsg);
      await fetchContext(selectedProjectId, readToken, true);
      return result;
    } catch (err) {
      // Only clear requestId on definitive 4xx/5xx server rejection; keep on network error for safe idempotent retry
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete(`${selectedProjectId}:${actionKey}`);
      }
      handleApiError(err, tokenKind);
      return null;
    } finally {
      setBusy(false);
    }
  }

  // ---- Project & Admin Actions ----
  async function handleIssueAgent(device: string, harness: string): Promise<boolean> {
    if (!selectedProjectId) return false;
    setBusy(true);
    setBannerError(null);
    try {
      // issue_agent has no requestId -> never auto-retried
      const res = await callV1(
        "issue_agent",
        { projectId: selectedProjectId, device, harness },
        { token: auth.token }
      );
      if (activeProjectIdRef.current !== selectedProjectId) return false;
      setIssuedAgentSecret(res);
      setBannerInfo(`已为 ${device} / ${harness} 生成一次性连接密钥`);
      await fetchContext(selectedProjectId, readToken, true);
      return true;
    } catch (err) {
      handleApiError(err, "user");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeAgent(agentId: string) {
    if (!selectedProjectId) return;
    await runIdempotentWrite(
      `revoke_agent:${agentId}`,
      { agentId },
      "user",
      (requestId, token) =>
        callV1("revoke_agent", { projectId: selectedProjectId, requestId, agentId }, { token }),
      "已停用该 AI 工具连接"
    );
  }

  // ---- Panel Session Lifecycle ----
  async function handleOpenPanelSession(device: string, harness: string) {
    if (!selectedProjectId) return;
    setBusy(true);
    setBannerError(null);
    try {
      const res = await callV1(
        "open_session",
        { projectId: selectedProjectId, device, harness },
        { token: auth.token }
      );
      const stored: StoredPanelSession = {
        token: res.token,
        sessionId: res.session.sessionId,
        projectId: selectedProjectId,
        device: res.session.device,
        harness: res.session.harness
      };
      savePanelSession(stored);
      setPanelSessions(loadAllPanelSessions());
      setStaleRecoveryNotice(null);
      setBannerInfo(`已开启协作（${device} / ${harness}），系统会自动保持在线。`);
    } catch (err) {
      handleApiError(err, "user");
    } finally {
      setBusy(false);
    }
  }

  async function handleSendHeartbeat() {
    if (!selectedProjectId || !currentPanelSession) return;
    setBusy(true);
    setBannerError(null);
    try {
      await callV1("heartbeat", { projectId: selectedProjectId }, { token: currentPanelSession.token });
      setBannerInfo("连接状态已刷新");
      await fetchContext(selectedProjectId, currentPanelSession.token, true);
    } catch (err) {
      handleApiError(err, "session");
    } finally {
      setBusy(false);
    }
  }

  async function handleRecoverSession() {
    if (!selectedProjectId || !currentPanelSession) return;
    setBusy(true);
    setBannerError(null);
    try {
      // docs/v1.md §3: 离线后先 heartbeat 再 get_context，核实任务归属。过期预约不自动夺回。
      await callV1("heartbeat", { projectId: selectedProjectId }, { token: currentPanelSession.token });
      await fetchContext(selectedProjectId, currentPanelSession.token, false);
      await realtimeRef.current?.reconnectNow();
      setStaleRecoveryNotice(null);
      setBannerInfo("连接已恢复，请确认自己负责的任务是否还在名下。");
    } catch (err) {
      handleApiError(err, "session");
    } finally {
      setBusy(false);
    }
  }

  function handleCloseLocalPanelSession() {
    if (!selectedProjectId) return;
    clearPanelSession(selectedProjectId);
    setPanelSessions(loadAllPanelSessions());
    setStaleRecoveryNotice(null);
    setBannerInfo("已退出本机协作，当前为只读模式。");
  }

  // ---- Task, Scope, Dependency, Contract, Message Actions ----
  async function handleStartTask(payload: {
    title: string;
    planned?: Scope[];
    bindings?: Binding[];
  }): Promise<string | null> {
    if (!selectedProjectId) return null;
    const res = await runIdempotentWrite(
      `start_task:${payload.title}`,
      payload,
      "session",
      (requestId, token) =>
        callV1("start_task", { projectId: selectedProjectId, requestId, ...payload }, { token }),
      `已创建任务“${payload.title}”`
    );
    return res?.task.taskId ?? null;
  }

  async function handleClaimTask(taskId: string) {
    if (!selectedProjectId) return;
    await runIdempotentWrite(
      `claim_task:${taskId}`,
      { taskId },
      "session",
      (requestId, token) =>
        callV1("claim_task", { projectId: selectedProjectId, requestId, taskId }, { token }),
      "已认领该任务"
    );
  }

  async function handleHandoffTask(
    taskId: string,
    note: string,
    toSessionId?: string
  ): Promise<boolean> {
    if (!selectedProjectId) return false;
    const res = await runIdempotentWrite(
      `handoff_task:${taskId}`,
      { taskId, note, toSessionId },
      "session",
      (requestId, token) =>
        callV1(
          "handoff_task",
          {
            projectId: selectedProjectId,
            requestId,
            taskId,
            note,
            ...(toSessionId ? { toSessionId } : {})
          },
          { token }
        ),
      toSessionId ? "已将任务交接给对方" : "已留下说明并释放任务"
    );
    return res !== null;
  }

  async function handleReportProgress(
    taskId: string,
    progress: EditableProgress,
    note: string,
    bindings?: Binding[]
  ): Promise<boolean> {
    if (!selectedProjectId) return false;
    const res = await runIdempotentWrite(
      `report_progress:${taskId}`,
      { taskId, progress, note, bindings },
      "session",
      (requestId, token) =>
        callV1(
          "report_progress",
          {
            projectId: selectedProjectId,
            requestId,
            taskId,
            progress,
            note,
            ...(bindings ? { bindings } : {})
          },
          { token }
        ),
      "已更新任务进度"
    );
    return res !== null;
  }

  async function handleUpdateScope(
    taskId: string,
    source: "planned" | "actual",
    scopes: Scope[]
  ): Promise<boolean> {
    if (!selectedProjectId) return false;
    const res = await runIdempotentWrite(
      `update_scope:${taskId}:${source}`,
      { taskId, source, scopes },
      "session",
      (requestId, token) =>
        callV1(
          "update_scope",
          { projectId: selectedProjectId, requestId, taskId, source, scopes },
          { token }
        ),
      `已更新${source === "planned" ? "计划" : "实际"}改动范围`
    );
    return res !== null;
  }

  async function handleCheckConflicts(taskId: string, scopes?: Scope[]): Promise<Conflict[] | null> {
    if (!selectedProjectId) return null;
    setBusy(true);
    setBannerError(null);
    try {
      const res = await callV1(
        "check_conflicts",
        { projectId: selectedProjectId, taskId, ...(scopes ? { scopes } : {}) },
        { token: readToken }
      );
      return res.conflicts;
    } catch (err) {
      handleApiError(err, readToken === auth.token ? "user" : "session");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function handleSetDependencies(taskId: string, dependsOn: string[]): Promise<boolean> {
    if (!selectedProjectId) return false;
    const res = await runIdempotentWrite(
      `set_dependencies:${taskId}`,
      { taskId, dependsOn },
      "session",
      (requestId, token) =>
        callV1(
          "set_dependencies",
          { projectId: selectedProjectId, requestId, taskId, dependsOn },
          { token }
        ),
      "已更新合并前置"
    );
    return res !== null;
  }

  async function handlePutContract(payload: {
    taskId: string;
    key: string;
    before: string;
    after: string;
    compatibility: string;
    example: string;
    evidence: string;
    expectedVersion: number;
  }): Promise<boolean> {
    if (!selectedProjectId) return false;
    const res = await runIdempotentWrite(
      `put_contract:${payload.key}:${payload.expectedVersion}`,
      payload,
      "session",
      (requestId, token) =>
        callV1("put_contract", { projectId: selectedProjectId, requestId, ...payload }, { token }),
      `已保存接口约定 ${payload.key}`
    );
    return res !== null;
  }

  async function handleSendMessage(payload: {
    kind: MessageKind;
    text: string;
    toSessionId?: string;
    taskId?: string;
    replyTo?: string;
  }): Promise<boolean> {
    if (!selectedProjectId) return false;
    const res = await runIdempotentWrite(
      `send_message:${payload.kind}`,
      payload,
      "session",
      (requestId, token) =>
        callV1(
          "send_message",
          {
            projectId: selectedProjectId,
            requestId,
            kind: payload.kind,
            text: payload.text,
            ...(payload.toSessionId ? { toSessionId: payload.toSessionId } : {}),
            ...(payload.taskId ? { taskId: payload.taskId } : {}),
            ...(payload.replyTo ? { replyTo: payload.replyTo } : {})
          },
          { token }
        ),
      payload.kind === "decision" ? "已记录结论" : "已发送消息"
    );
    return res !== null;
  }

  async function handleFinishTask(
    taskId: string,
    result: { summary: string; tests: string; handoff: string }
  ): Promise<boolean> {
    if (!selectedProjectId) return false;
    const res = await runIdempotentWrite(
      `finish_task:${taskId}`,
      { taskId, ...result },
      "session",
      (requestId, token) =>
        callV1("finish_task", { projectId: selectedProjectId, requestId, taskId, ...result }, { token }),
      "已标记开发完成"
    );
    return res !== null;
  }

  async function handleRecordMerge(taskId: string) {
    if (!selectedProjectId) return;
    await runIdempotentWrite(
      `record_merge:${taskId}`,
      { taskId },
      "user",
      (requestId, token) =>
        callV1("record_merge", { projectId: selectedProjectId, requestId, taskId }, { token }),
      "已标记为已合并"
    );
  }

  function handleJumpToTask(taskId: string) {
    setSelectedTaskId(taskId);
    setNav("tasks");
  }

  const currentPanelRecord =
    context && currentPanelSession
      ? context.sessions.find((s) => s.sessionId === currentPanelSession.sessionId) ?? null
      : null;
  const hasActivePanelSession = Boolean(
    currentPanelSession && (!currentPanelRecord || isSessionOnlineAt(currentPanelRecord, nowMs))
  );

  const syncPillClass =
    syncStatus.state === "ws_live"
      ? "tq-pill tq-pill-success tq-sync-pill-btn"
      : syncStatus.state === "connecting" || syncStatus.state === "reconnecting" || syncStatus.state === "polling_fallback"
        ? "tq-pill tq-pill-warning tq-sync-pill-btn"
        : syncStatus.state === "auth_lost" || syncStatus.state === "forbidden"
          ? "tq-pill tq-pill-danger tq-sync-pill-btn"
          : "tq-pill tq-pill-neutral tq-sync-pill-btn";

  const syncBadgeText =
    syncStatus.state === "ws_live"
      ? "已同步"
      : syncStatus.state === "polling_fallback"
        ? "自动刷新中"
        : syncStatus.state === "reconnecting"
          ? "重新连接中…"
          : syncStatus.state === "connecting"
            ? "连接中…"
            : syncStatus.state === "auth_lost"
              ? "连接已失效"
              : syncStatus.state === "forbidden"
                ? "无访问权限"
                : "未同步";

  const needsAccessModeOnboarding = Boolean(
    sessionInfo?.onboarding.required && sessionInfo.capabilities.canCompleteOnboarding
  );
  const canViewMyRepos = sessionInfo
    ? sessionInfo.user.hubRole !== "guest" || hasManagedRepos
    : false;
  const canManageSite = Boolean(sessionInfo?.capabilities.canManageSite);
  const pendingReplyCount = context?.messages.filter((m) => m.needsReply).length ?? 0;
  const activeTaskCount = context ? context.tasks.filter((t) => t.progress !== "finished").length : 0;
  const waitingDepsCount = context
    ? context.tasks.filter((t) => t.merge === "waiting").length + context.contracts.length
    : 0;
  const onlineSessionCount = context
    ? context.sessions.filter((s) => isSessionOnlineAt(s, nowMs)).length
    : 0;
  const activeNavLabel = needsAccessModeOnboarding ? "选择访问模式" : NAV_LABELS[nav];
  const userInitial = (auth.username.trim()[0] ?? "U").toUpperCase();

  const hubNavItems: Array<{
    id: NavSection;
    label: string;
    icon: React.ReactNode;
    badge?: string | number;
    badgeTone?: string;
  }> = [
    { id: "home", label: "首页", icon: <Home20Regular /> },
    { id: "usage", label: "使用设置", icon: <Key20Regular /> },
    ...(canViewMyRepos
      ? [{ id: "my-repos" as NavSection, label: "我的仓库", icon: <Folder20Regular /> }]
      : []),
    ...(canManageSite
      ? [{ id: "site-admin" as NavSection, label: "站点管理", icon: <ShieldCheckmark20Regular /> }]
      : [])
  ];

  const workspaceNavItems: Array<{
    id: NavSection;
    label: string;
    icon: React.ReactNode;
    badge?: string | number;
    badgeTone?: string;
  }> = [
    { id: "overview", label: "项目总览", icon: <Board20Regular /> },
    {
      id: "tasks",
      label: "任务",
      icon: <TaskListSquareLtr20Regular />,
      badge: activeTaskCount > 0 ? activeTaskCount : undefined
    },
    {
      id: "conflicts",
      label: "改动冲突",
      icon: <Warning20Regular />,
      badge: context && context.conflicts.length > 0 ? context.conflicts.length : undefined,
      badgeTone: "tq-pill-warning"
    },
    {
      id: "dependencies",
      label: "依赖与约定",
      icon: <BranchFork20Regular />,
      badge: waitingDepsCount > 0 ? waitingDepsCount : undefined
    },
    {
      id: "sessions",
      label: "在线设备",
      icon: <Laptop20Regular />,
      badge: onlineSessionCount > 0 ? onlineSessionCount : undefined,
      badgeTone: "tq-pill-success"
    },
    {
      id: "messages",
      label: "消息与结论",
      icon: <Chat20Regular />,
      badge: pendingReplyCount > 0 ? `待回 ${pendingReplyCount}` : undefined,
      badgeTone: "tq-pill-brand"
    },
    { id: "admin", label: "项目设置", icon: <Settings20Regular /> }
  ];

  const isProjectView =
    nav === "overview" ||
    nav === "tasks" ||
    nav === "conflicts" ||
    nav === "dependencies" ||
    nav === "sessions" ||
    nav === "messages" ||
    nav === "admin";

  // Dedicated calm screen when the account has been disabled by a site admin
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
          <Button appearance="primary" onClick={onSignOut}>
            退出登录
          </Button>
        </div>
      </main>
    );
  }

  async function handleCompleteAccessModeOnboarding() {
    setOnboardingBusy(true);
    setOnboardingError(null);
    const requestId = idempotencyRef.current.getRequestId("onboarding_access_mode", {
      mode: onboardingMode
    });
    try {
      await completeAccessModeOnboarding(onboardingMode, requestId, { token: auth.token });
      idempotencyRef.current.complete("onboarding_access_mode");
      await refreshAllHubData();
      setBannerInfo(`已保存站点访问模式：${ACCESS_MODE_META[onboardingMode].label}`);
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete("onboarding_access_mode");
      }
      setOnboardingError(formatErrorForUser(err, [auth.token]));
    } finally {
      setOnboardingBusy(false);
    }
  }

  function renderNavButton(item: {
    id: NavSection;
    label: string;
    icon: React.ReactNode;
    badge?: string | number;
    badgeTone?: string;
  }) {
    return (
      <button
        key={item.id}
        type="button"
        className="tq-nav-item"
        data-testid={`nav-${item.id}`}
        aria-current={nav === item.id ? "page" : undefined}
        onClick={() => setNav(item.id)}
      >
        <span className="tq-nav-item-main">
          {item.icon}
          <span>{item.label}</span>
        </span>
        {item.badge !== undefined ? (
          <span className={`tq-pill tq-tabular ${item.badgeTone ?? "tq-pill-neutral"}`}>
            {item.badge}
          </span>
        ) : null}
      </button>
    );
  }

  return (
    <div className="tq-shell">
      <header className="tq-topbar">
        <div className="tq-topbar-left">
          <div className="tq-breadcrumb" aria-label="当前位置">
            <span className="tq-secondary" style={{ fontWeight: 600, whiteSpace: "nowrap" }}>
              同契
            </span>
            {projects.length > 0 ? (
              <>
                <span className="tq-breadcrumb-sep" aria-hidden="true">
                  /
                </span>
                <TqCombobox
                  ariaLabel="切换当前项目"
                  className="tq-project-select"
                  value={selectedProjectId ?? ""}
                  searchPlaceholder="搜索仓库…"
                  onChange={(nextId) => {
                    setSelectedProjectId(nextId);
                    setSelectedTaskId(null);
                  }}
                  disabled={busy}
                  options={projects.map((p) => ({
                    value: p.projectId,
                    label: `${p.name} (${ROLE_META[p.role].label})`
                  }))}
                />
              </>
            ) : null}
            <span className="tq-breadcrumb-sep" aria-hidden="true">
              /
            </span>
            <h1 className="tq-breadcrumb-current">{activeNavLabel}</h1>
          </div>

          {health?.mode === "contract-mock" ? (
            <span className="tq-pill tq-pill-warning">
              演示数据模式
            </span>
          ) : null}
        </div>

        <div className="tq-topbar-right">
          {!needsAccessModeOnboarding ? (
            <button
              type="button"
              className="tq-cmd-trigger"
              data-testid="cmd-trigger-btn"
              aria-label="打开快速跳转与操作"
              onClick={() => {
                setUserMenuOpen(false);
                setCmdAutoCli(false);
                setCmdOpen(true);
              }}
            >
              <span className="tq-cmd-trigger-main">
                <Search16Regular aria-hidden="true" style={{ flex: "none" }} />
                <span className="tq-cmd-trigger-label">搜索…</span>
              </span>
              <kbd className="tq-kbd">{shortcutLabel}</kbd>
            </button>
          ) : null}

          {!needsAccessModeOnboarding && selectedProjectId ? (
            <>
              <Tooltip
                content={`${syncStatus.detail} · 快照 #${syncStatus.cursor}（点击刷新）`}
                relationship="description"
              >
                <button
                  type="button"
                  className={syncPillClass}
                  data-testid="sync-status-badge"
                  disabled={busy}
                  aria-label={`${syncBadgeText}，点击刷新`}
                  onClick={() => {
                    void realtimeRef.current?.reconnectNow();
                    if (selectedProjectId) void fetchContext(selectedProjectId, readToken, false);
                  }}
                >
                  {syncStatus.state === "ws_live" ? (
                    <span className="tq-dot tq-dot-online" aria-hidden="true" />
                  ) : null}
                  <span>{syncBadgeText}</span>
                </button>
              </Tooltip>

              <Button
                size="small"
                appearance="outline"
                data-testid="topbar-session-btn"
                icon={<PlugConnected20Regular />}
                onClick={() => setNav("sessions")}
              >
                <span className="tq-desktop-only-label">
                  {hasActivePanelSession
                    ? `协作中 · ${currentPanelSession?.device}`
                    : currentPanelSession
                      ? "已离线 · 点击恢复"
                      : "开启协作"}
                </span>
                <span className="tq-mobile-short-label">
                  {hasActivePanelSession
                    ? "协作中"
                    : currentPanelSession
                      ? "已离线"
                      : "开启"}
                </span>
              </Button>
            </>
          ) : null}

          <ThemeSwitcher />

          <div className="tq-user-menu" ref={userMenuRef}>
            <button
              ref={userTriggerRef}
              type="button"
              className="tq-user-trigger"
              data-testid="user-menu-trigger"
              aria-label="用户菜单"
              aria-haspopup="true"
              aria-expanded={userMenuOpen}
              aria-controls={userMenuOpen ? "tq-user-menu-popover" : undefined}
              onClick={() => setUserMenuOpen((prev) => !prev)}
            >
              <span className="tq-user-avatar" aria-hidden="true">
                {userInitial}
              </span>
              <span className="tq-user-name">{auth.username}</span>
              <ChevronDown16Regular
                aria-hidden="true"
                style={{
                  color: "var(--tq-text-muted)",
                  transform: userMenuOpen ? "rotate(180deg)" : undefined,
                  transition: "transform var(--tq-transition)",
                  flex: "none"
                }}
              />
            </button>

            {userMenuOpen ? (
              <div
                id="tq-user-menu-popover"
                className="tq-user-popover"
                aria-label="用户操作菜单"
              >
                <div className="tq-user-menu-head">
                  <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--tq-text)", wordBreak: "break-all" }}>
                    {auth.username}
                  </span>
                  <span className="tq-muted" style={{ fontSize: 12 }}>
                    {sessionInfo
                      ? `${HUB_ROLE_META[sessionInfo.user.hubRole].label} · ${ACCESS_MODE_META[sessionInfo.hubAccessMode].label}`
                      : selectedProjectId && context
                        ? `当前角色：${ROLE_META[context.project.role].label}`
                        : "已登录同契"}
                  </span>
                </div>

                <button
                  type="button"
                  className="tq-user-menu-item"
                  onClick={() => {
                    setUserMenuOpen(false);
                    setCmdAutoCli(false);
                    setCmdOpen(true);
                  }}
                >
                  <span className="tq-user-menu-item-main">
                    <Search16Regular aria-hidden="true" />
                    <span>快速搜索</span>
                  </span>
                  <kbd className="tq-kbd">{shortcutLabel}</kbd>
                </button>

                <button
                  type="button"
                  className="tq-user-menu-item"
                  onClick={() => {
                    setUserMenuOpen(false);
                    setCmdAutoCli(true);
                    setCmdOpen(true);
                  }}
                >
                  <span className="tq-user-menu-item-main">
                    <Key20Regular aria-hidden="true" style={{ width: 16, height: 16 }} />
                    <span>获取命令行登录码</span>
                  </span>
                </button>

                <button
                  type="button"
                  className="tq-user-menu-item tq-user-menu-item-danger"
                  data-testid="user-menu-signout"
                  onClick={() => {
                    setUserMenuOpen(false);
                    onSignOut();
                  }}
                >
                  <span className="tq-user-menu-item-main">
                    <SignOut20Regular aria-hidden="true" style={{ width: 16, height: 16 }} />
                    <span>退出登录</span>
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <div className={needsAccessModeOnboarding ? "tq-body tq-body-onboarding" : "tq-body"}>
        {!needsAccessModeOnboarding ? (
          <nav className="tq-nav" aria-label="看板导航">
            <div className="tq-nav-brand">
              <span className="tq-brand-mark" aria-hidden="true">
                <img
                  src="/brand-mark.svg"
                  alt=""
                  width={26}
                  height={26}
                  className="tq-brand-mark-img"
                />
              </span>
              <span className="tq-nav-brand-text">
                <span className="tq-nav-brand-title">同契 · Tongqi</span>
                <span className="tq-nav-brand-sub">AI 协作中枢</span>
              </span>
            </div>

            <div className="tq-nav-group">
              <span className="tq-nav-group-label">站点</span>
              {hubNavItems.map(renderNavButton)}
            </div>

            {projects.length > 0 ? (
              <div className="tq-nav-group">
                <span className="tq-nav-group-label">当前项目</span>
                {workspaceNavItems.map(renderNavButton)}
              </div>
            ) : null}
          </nav>
        ) : null}

        <main id="main-content" className="tq-main" tabIndex={-1}>
          <div
            aria-live="polite"
            className="tq-stack-sm"
            style={{
              marginBottom: bannerError || bannerInfo || staleRecoveryNotice ? 16 : 0
            }}
          >
            {staleRecoveryNotice ? (
              <MessageBar intent="warning" role="alert">
                <MessageBarBody>
                  <MessageBarTitle>需要恢复连接</MessageBarTitle>
                  {staleRecoveryNotice}{" "}
                  {currentPanelSession ? (
                    <Button size="small" appearance="primary" onClick={() => void handleRecoverSession()} style={{ marginLeft: 8 }}>
                      立即恢复连接
                    </Button>
                  ) : null}
                </MessageBarBody>
              </MessageBar>
            ) : null}

            {bannerError ? (
              <MessageBar intent="error" role="alert">
                <MessageBarBody>
                  {bannerError}
                  <Button size="small" appearance="transparent" onClick={() => setBannerError(null)} style={{ marginLeft: 8 }}>
                    关闭
                  </Button>
                </MessageBarBody>
              </MessageBar>
            ) : null}

            {bannerInfo ? (
              <MessageBar intent="success" role="status">
                <MessageBarBody>
                  {bannerInfo}
                  <Button size="small" appearance="transparent" onClick={() => setBannerInfo(null)} style={{ marginLeft: 8 }}>
                    关闭
                  </Button>
                </MessageBarBody>
              </MessageBar>
            ) : null}
          </div>

          {needsAccessModeOnboarding ? (
            <div className="tq-onboarding-wrap">
              <section className="tq-card tq-stack-lg" data-testid="access-mode-onboarding">
                <div className="tq-stack-xs">
                  <h2 style={{ margin: 0, fontSize: 22, color: "var(--tq-text)" }}>
                    选择站点初始访问模式
                  </h2>
                  <p className="tq-secondary" style={{ margin: 0, fontSize: 14, lineHeight: 1.6 }}>
                    这是全新站点首次启动。请作为站长选择默认访问模式；完成后即可进入工作台。
                  </p>
                </div>
                {onboardingError ? (
                  <div className="tq-callout tq-callout-danger" role="alert">
                    {onboardingError}
                  </div>
                ) : null}
                <AccessModePicker
                  value={onboardingMode}
                  onChange={setOnboardingMode}
                  disabled={onboardingBusy}
                />
                <div className="tq-row" style={{ justifyContent: "flex-end" }}>
                  <Button
                    appearance="primary"
                    size="large"
                    data-testid="access-mode-onboarding-submit"
                    disabled={onboardingBusy}
                    onClick={() => void handleCompleteAccessModeOnboarding()}
                  >
                    {onboardingBusy ? "正在保存…" : "确认并进入工作台"}
                  </Button>
                </div>
              </section>
            </div>
          ) : nav === "home" ? (
            <HomePanel
              token={auth.token}
              session={sessionInfo}
              repos={hubRepos}
              emptyState={hubReposEmptyState}
              nextCursor={hubReposNextCursor}
              loadingRepos={loadingHubRepos}
              reposError={hubReposError}
              search={hubReposSearch}
              onSearchChange={setHubReposSearch}
              onRetryRepos={() => void refreshAllHubData()}
              onLoadMoreRepos={loadMoreHubRepos}
              selectedProjectId={selectedProjectId}
              onSelectProject={(projectId) => {
                setSelectedProjectId(projectId);
                setSelectedTaskId(null);
              }}
              context={context}
              events={events}
              nowMs={nowMs}
              onNavigate={setNav}
              onOpenBindRepo={() => {
                setOpenBindRepoFlag(true);
                setNav("my-repos");
              }}
              onSelectTask={handleJumpToTask}
              canViewMyRepos={canViewMyRepos}
            />
          ) : nav === "usage" ? (
            <UsageSettingsPanel
              token={auth.token}
              onOpenSessions={(projectId) => {
                setSelectedProjectId(projectId);
                setSelectedTaskId(null);
                setNav("sessions");
              }}
            />
          ) : nav === "my-repos" ? (
            <MyReposPanel
              token={auth.token}
              session={sessionInfo}
              defaultOpenBinder={openBindRepoFlag}
              onReposChanged={refreshAllHubData}
            />
          ) : nav === "site-admin" ? (
            <SiteAdminPanel
              token={auth.token}
              session={sessionInfo}
              onSessionRefresh={refreshAllHubData}
            />
          ) : loadingProjects ? (
            <ProjectsLoadingSkeleton />
          ) : projects.length === 0 ? (
            <HomePanel
              token={auth.token}
              session={sessionInfo}
              repos={hubRepos}
              emptyState={hubReposEmptyState}
              nextCursor={hubReposNextCursor}
              loadingRepos={loadingHubRepos}
              reposError={hubReposError}
              search={hubReposSearch}
              onSearchChange={setHubReposSearch}
              onRetryRepos={() => void refreshAllHubData()}
              onLoadMoreRepos={loadMoreHubRepos}
              selectedProjectId={selectedProjectId}
              onSelectProject={setSelectedProjectId}
              context={null}
              events={[]}
              nowMs={nowMs}
              onNavigate={setNav}
              onOpenBindRepo={() => {
                setOpenBindRepoFlag(true);
                setNav("my-repos");
              }}
              onSelectTask={handleJumpToTask}
              canViewMyRepos={canViewMyRepos}
            />
          ) : loadingContext && !context && isProjectView ? (
            <WorkspaceSnapshotSkeleton />
          ) : context ? (
            <>
              {nav === "overview" ? (
                <OverviewPanel
                  context={context}
                  events={events}
                  nowMs={nowMs}
                  onNavigate={setNav}
                  onSelectTask={handleJumpToTask}
                />
              ) : null}

              {nav === "tasks" ? (
                <TasksBoard
                  context={context}
                  nowMs={nowMs}
                  busy={busy}
                  hasActivePanelSession={hasActivePanelSession}
                  selectedTaskId={selectedTaskId}
                  onSelectTask={setSelectedTaskId}
                  onOpenSessions={() => setNav("sessions")}
                  onStartTask={handleStartTask}
                  onClaimTask={handleClaimTask}
                  onHandoffTask={handleHandoffTask}
                  onReportProgress={handleReportProgress}
                  onUpdateScope={handleUpdateScope}
                  onCheckConflicts={handleCheckConflicts}
                  onSetDependencies={handleSetDependencies}
                  onFinishTask={handleFinishTask}
                  onRecordMerge={handleRecordMerge}
                />
              ) : null}

              {nav === "conflicts" ? (
                <ConflictsView context={context} nowMs={nowMs} onSelectTask={handleJumpToTask} />
              ) : null}

              {nav === "dependencies" ? (
                <DependenciesContractsView
                  context={context}
                  nowMs={nowMs}
                  busy={busy}
                  onSelectTask={handleJumpToTask}
                  onPutContract={handlePutContract}
                  onRecordMerge={handleRecordMerge}
                />
              ) : null}

              {nav === "sessions" ? (
                <SessionsPanel
                  context={context}
                  nowMs={nowMs}
                  panelSession={currentPanelSession}
                  staleRecoveryNotice={staleRecoveryNotice}
                  busy={busy}
                  onOpenPanelSession={handleOpenPanelSession}
                  onSendHeartbeat={handleSendHeartbeat}
                  onRecoverSession={handleRecoverSession}
                  onCloseLocalPanelSession={handleCloseLocalPanelSession}
                  onSelectTask={handleJumpToTask}
                />
              ) : null}

              {nav === "messages" ? (
                <MessagesView
                  context={context}
                  nowMs={nowMs}
                  busy={busy}
                  hasActivePanelSession={hasActivePanelSession}
                  onSendMessage={handleSendMessage}
                  onSelectTask={handleJumpToTask}
                />
              ) : null}

              {nav === "admin" ? (
                <ProjectAdminView
                  key={context.project.projectId}
                  userToken={auth.token}
                  context={context}
                  currentUserId={auth.userId}
                  projectCount={projects.length}
                  reloadProjects={loadProjects}
                  busy={busy}
                  issuedAgentSecret={issuedAgentSecret}
                  onDismissIssuedSecret={() => setIssuedAgentSecret(null)}
                  onIssueAgent={handleIssueAgent}
                  onRevokeAgent={handleRevokeAgent}
                />
              ) : null}
            </>
          ) : null}
        </main>
      </div>

      <CommandPalette
        open={cmdOpen}
        autoIssueCliCode={cmdAutoCli}
        onClose={() => {
          setCmdOpen(false);
          setCmdAutoCli(false);
        }}
        projects={projects}
        selectedProjectId={selectedProjectId}
        context={context}
        authToken={auth.token}
        canViewMyRepos={canViewMyRepos}
        canManageSite={canManageSite}
        onSelectProject={(id) => {
          setSelectedProjectId(id);
          setSelectedTaskId(null);
        }}
        onNavigate={setNav}
        onSelectTask={handleJumpToTask}
        onSyncNow={() => {
          void realtimeRef.current?.reconnectNow();
          if (selectedProjectId) void fetchContext(selectedProjectId, readToken, false);
        }}
        onSignOut={onSignOut}
      />
    </div>
  );
}
