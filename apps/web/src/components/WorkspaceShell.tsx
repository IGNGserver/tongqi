"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Badge,
  Button,
  Caption1,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Select,
  Tooltip
} from "@fluentui/react-components";
import {
  ArrowSync16Regular,
  Board20Regular,
  BranchFork20Regular,
  Chat20Regular,
  ChevronDown16Regular,
  DocumentText20Regular,
  Grid20Regular,
  Laptop20Regular,
  PlugConnected20Regular,
  Search16Regular,
  Settings20Regular,
  SignOut20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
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
import { OverviewPanel, type NavSection } from "./OverviewPanel";
import { TasksBoard } from "./TasksBoard";
import { ConflictsView } from "./ConflictsView";
import { DependenciesContractsView } from "./DependenciesContractsView";
import { SessionsPanel } from "./SessionsPanel";
import { MessagesView } from "./MessagesView";
import { GithubAccount } from "./GithubAccount";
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
  overview: "总览",
  tasks: "任务与范围",
  conflicts: "冲突雷达",
  dependencies: "依赖与契约",
  sessions: "设备与会话",
  messages: "沟通与决策",
  admin: "项目与凭据"
};

export function WorkspaceShell({ auth, onAuthExpired, onSignOut }: WorkspaceShellProps) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [snapshot, setContext] = useState<Context | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);

  const [panelSessions, setPanelSessions] = useState<Record<string, StoredPanelSession>>(() =>
    loadAllPanelSessions()
  );
  const [nav, setNav] = useState<NavSection>("overview");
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
        if (err.code === "UNAUTHENTICATED") {
          if (contextHint === "session" && activeProjectIdRef.current) {
            clearPanelSession(activeProjectIdRef.current);
            setPanelSessions(loadAllPanelSessions());
            setBannerError("当前项目的 Web 面板会话凭据已失效，请重新开启会话。");
            return;
          }
          onAuthExpired("服务器返回 401 UNAUTHENTICATED，已自动丢弃本地凭据，请重新登录。");
          return;
        }
        if (err.code === "STALE_SESSION") {
          setStaleRecoveryNotice(
            "当前面板会话已超时离线（409 STALE_SESSION）。请先点击“离线恢复”执行 heartbeat 并刷新快照核实任务归属，过期预约不会自动夺回。"
          );
          setNav("sessions");
        }
      }
      setBannerError(formatErrorForUser(err, [auth.token, currentPanelSession?.token ?? ""]));
    },
    [auth.token, currentPanelSession?.token, onAuthExpired]
  );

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

  useEffect(() => {
    void loadProjects();
    const timer=setInterval(()=>void loadProjects(undefined,true),60000);
    return ()=>clearInterval(timer);
  }, [loadProjects]);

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
          setStaleRecoveryNotice("本地保存的面板会话凭据已失效并已清除，已切换回用户只读视图。");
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
              setBannerError("面板会话实时流鉴权失效（4401），已清除会话凭据。");
            } else {
              onAuthExpired("实时连接收到 4401 鉴权失效，已丢弃凭据，请重新登录。");
            }
          } else {
            setContext(null);
            setBannerError("你已失去该项目的访问权限（4403），已停止实时同步。");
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
            setStaleRecoveryNotice("面板会话心跳收到 401，已清除失效会话凭据。");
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
      setBannerError("请先在“设备与会话”开启当前项目的 Web 面板会话。");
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
      setBannerInfo(`已为 ${device}/${harness} 签发一次性 Agent 凭据`);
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
      "已撤销该 Agent 凭据"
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
      setBannerInfo(`已开启 Web 面板会话（${device} / ${harness}），每 30 秒自动心跳`);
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
      setBannerInfo("心跳已更新");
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
      setBannerInfo("已完成离线恢复（heartbeat → get_context）。请核实任务归属，过期预约不会自动夺回。");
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
    setBannerInfo("已清除本标签页的面板会话凭据，切换为只读用户视角。");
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
      `已创建并认领任务“${payload.title}”`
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
      toSessionId ? "已将任务交接给目标会话" : "已留下交接说明并释放任务预约"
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
      "已更新任务进度与分支绑定"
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
      `已更新任务${source === "planned" ? "计划" : "实际"}范围`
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
      "已更新前置依赖"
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
      `已保存共享契约 ${payload.key}`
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
      payload.kind === "decision" ? "已记录协作决策" : "已发布协作记录"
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
      "已标记任务开发完成并释放租约"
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
      "已记录该任务合入事实"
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

  const syncBadgeColor =
    syncStatus.state === "ws_live"
      ? "success"
      : syncStatus.state === "connecting" || syncStatus.state === "reconnecting" || syncStatus.state === "polling_fallback"
        ? "warning"
        : syncStatus.state === "auth_lost" || syncStatus.state === "forbidden"
          ? "danger"
          : "subtle";

  const syncBadgeText =
    syncStatus.state === "ws_live"
      ? `实时同步 #${syncStatus.cursor}`
      : syncStatus.state === "polling_fallback"
        ? `轮询降级 #${syncStatus.cursor}`
        : syncStatus.state === "reconnecting"
          ? `掉线重连中 (${syncStatus.attempt})`
          : syncStatus.state === "connecting"
            ? "连接实时流…"
            : syncStatus.state === "auth_lost"
              ? "凭据失效"
              : syncStatus.state === "forbidden"
                ? "无访问权限"
                : "未同步";

  const pendingReplyCount = context?.messages.filter((m) => m.needsReply).length ?? 0;
  const activeNavLabel = projects.length === 0 && !loadingProjects ? "接入引导" : NAV_LABELS[nav];
  const userInitial = (auth.username.trim()[0] ?? "U").toUpperCase();

  const workspaceNavItems: Array<{
    id: NavSection;
    label: string;
    icon: React.ReactNode;
    badge?: string | number;
    badgeTone?: string;
  }> = [
    { id: "overview", label: "总览", icon: <Board20Regular /> },
    {
      id: "tasks",
      label: "任务与范围",
      icon: <BranchFork20Regular />,
      badge: context ? context.tasks.length : undefined
    },
    {
      id: "conflicts",
      label: "冲突雷达",
      icon: <Warning20Regular />,
      badge: context ? context.conflicts.length : undefined,
      badgeTone: context && context.conflicts.length > 0 ? "tq-pill-warning" : "tq-pill-neutral"
    },
    {
      id: "dependencies",
      label: "依赖与契约",
      icon: <DocumentText20Regular />,
      badge: context ? context.contracts.length : undefined
    },
    {
      id: "sessions",
      label: "设备与会话",
      icon: <Laptop20Regular />,
      badge: context ? context.sessions.length : undefined
    },
    {
      id: "messages",
      label: "沟通与决策",
      icon: <Chat20Regular />,
      badge: pendingReplyCount > 0 ? `待答 ${pendingReplyCount}` : undefined,
      badgeTone: "tq-pill-brand"
    }
  ];

  const adminNavItems: Array<{
    id: NavSection;
    label: string;
    icon: React.ReactNode;
  }> = [{ id: "admin", label: "项目与凭据", icon: <Settings20Regular /> }];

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
            <span style={{ fontWeight: 600, color: "var(--tq-text-secondary)", whiteSpace: "nowrap" }}>
              同契
            </span>
            {projects.length > 0 ? (
              <>
                <span className="tq-breadcrumb-sep" aria-hidden="true">
                  /
                </span>
                <Select
                  aria-label="切换当前项目"
                  className="tq-project-select"
                  value={selectedProjectId ?? ""}
                  onChange={(e) => {
                    setSelectedProjectId(e.target.value);
                    setSelectedTaskId(null);
                  }}
                  disabled={busy}
                >
                  {projects.map((p) => (
                    <option key={p.projectId} value={p.projectId}>
                      {p.name} ({ROLE_META[p.role].label})
                    </option>
                  ))}
                </Select>
              </>
            ) : null}
            <span className="tq-breadcrumb-sep" aria-hidden="true">
              /
            </span>
            <h1 className="tq-breadcrumb-current">{activeNavLabel}</h1>
          </div>

          {health?.mode === "contract-mock" ? (
            <span className="tq-pill tq-pill-warning">
              模拟契约端点
            </span>
          ) : null}
        </div>

        <div className="tq-topbar-right">
          <button
            type="button"
            className="tq-cmd-trigger"
            aria-label="打开命令面板"
            onClick={() => {
              setUserMenuOpen(false);
              setCmdOpen(true);
            }}
          >
            <span className="tq-cmd-trigger-main">
              <Search16Regular aria-hidden="true" style={{ flex: "none" }} />
              <span className="tq-cmd-trigger-label">搜索或跳转…</span>
            </span>
            <kbd className="tq-kbd">{shortcutLabel}</kbd>
          </button>

          {selectedProjectId ? (
            <>
              <Tooltip content={syncStatus.detail} relationship="description">
                <Badge
                  appearance="tint"
                  color={syncBadgeColor}
                  data-testid="sync-status-badge"
                  className="tq-tabular"
                >
                  {syncBadgeText}
                </Badge>
              </Tooltip>

              <Button
                size="small"
                appearance="subtle"
                icon={<ArrowSync16Regular />}
                aria-label="立即重连并同步最新状态"
                disabled={busy}
                onClick={() => {
                  void realtimeRef.current?.reconnectNow();
                  if (selectedProjectId) void fetchContext(selectedProjectId, readToken, false);
                }}
              >
                <span className="tq-mobile-hide-label">同步</span>
              </Button>

              <Button
                size="small"
                appearance={hasActivePanelSession ? "outline" : "primary"}
                icon={<PlugConnected20Regular />}
                onClick={() => setNav("sessions")}
              >
                <span className="tq-mobile-hide-label">
                  {hasActivePanelSession
                    ? `会话：${currentPanelSession?.device}`
                    : currentPanelSession
                      ? "会话离线 · 需恢复"
                      : "开启面板会话"}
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
                  <span style={{ fontSize: 12, color: "var(--tq-text-muted)" }}>
                    {selectedProjectId && context
                      ? `当前角色：${ROLE_META[context.project.role].label}`
                      : "已登录同契中枢"}
                  </span>
                </div>

                <button
                  type="button"
                  className="tq-user-menu-item"
                  onClick={() => {
                    setUserMenuOpen(false);
                    setCmdOpen(true);
                  }}
                >
                  <span className="tq-user-menu-item-main">
                    <Search16Regular aria-hidden="true" />
                    <span>打开命令面板</span>
                  </span>
                  <kbd className="tq-kbd">{shortcutLabel}</kbd>
                </button>

                <button
                  type="button"
                  className="tq-user-menu-item tq-user-menu-item-danger"
                  onClick={() => {
                    setUserMenuOpen(false);
                    onSignOut();
                  }}
                >
                  <span className="tq-user-menu-item-main">
                    <SignOut20Regular aria-hidden="true" style={{ width: 16, height: 16 }} />
                    <span>退出</span>
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <div className="tq-body">
        <nav className="tq-nav" aria-label="看板导航">
          <div className="tq-nav-brand">
            <span className="tq-brand-mark" aria-hidden="true">
              <Grid20Regular style={{ width: 17, height: 17 }} />
            </span>
            <span className="tq-nav-brand-text">
              <span className="tq-nav-brand-title">同契 · Tongqi</span>
              <span className="tq-nav-brand-sub">AI 协作中枢</span>
            </span>
          </div>

          <div className="tq-nav-group">
            <span className="tq-nav-group-label">工作空间</span>
            {workspaceNavItems.map(renderNavButton)}
          </div>

          <div className="tq-nav-group">
            <span className="tq-nav-group-label">管理与准入</span>
            {adminNavItems.map(renderNavButton)}
          </div>
        </nav>

        <main id="main-content" className="tq-main" tabIndex={-1}>
          <div
            aria-live="polite"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 10,
              marginBottom: bannerError || bannerInfo || staleRecoveryNotice ? 16 : 0
            }}
          >
            {staleRecoveryNotice ? (
              <MessageBar intent="warning" role="alert">
                <MessageBarBody>
                  <MessageBarTitle>会话离线恢复提醒</MessageBarTitle>
                  {staleRecoveryNotice}{" "}
                  {currentPanelSession ? (
                    <Button size="small" appearance="primary" onClick={() => void handleRecoverSession()} style={{ marginLeft: 8 }}>
                      立即执行 heartbeat + 刷新快照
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

          {loadingProjects ? (
            <ProjectsLoadingSkeleton />
          ) : projects.length === 0 ? (
            <GithubAccount token={auth.token} reload={loadProjects} hasProjects={false} projectCount={0} />
          ) : loadingContext && !context ? (
            <WorkspaceSnapshotSkeleton />
          ) : context ? (
            <>
              <div className="tq-project-summary">
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
                  <strong style={{ fontSize: 14, color: "var(--tq-text)" }}>{context.project.name}</strong>
                  <span className="tq-pill tq-pill-brand">
                    角色：{ROLE_META[context.project.role].label}
                  </span>
                  <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted)" }}>
                    已登记仓库 {context.repos.length} · 成员 {context.members.length}
                  </Caption1>
                </div>
                <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted)" }}>
                  快照游标 #{context.cursor}
                </Caption1>
              </div>

              {nav === "admin" ? (
                <div style={{ marginBottom: 16 }}>
                  <GithubAccount
                    token={auth.token}
                    reload={loadProjects}
                    hasProjects={true}
                    projectCount={projects.length}
                  />
                </div>
              ) : null}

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
        onClose={() => setCmdOpen(false)}
        projects={projects}
        selectedProjectId={selectedProjectId}
        context={context}
        authToken={auth.token}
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
