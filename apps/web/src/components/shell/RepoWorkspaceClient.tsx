"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Button,
  Caption1,
  Input,
  MessageBar,
  MessageBarBody,
  Popover,
  PopoverSurface,
  PopoverTrigger
} from "@fluentui/react-components";
import {
  ArrowSync16Regular,
  Board20Regular,
  BranchFork20Regular,
  Chat20Regular,
  Edit16Regular,
  Laptop20Regular,
  Pin16Filled,
  Pin16Regular,
  Settings20Regular,
  TaskListSquareLtr20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import { callV1, formatErrorForUser, IdempotentRequestTracker, TongqiApiError } from "@/lib/api";
import {
  ACCESS_MODE_META,
  ACCESS_REASON_META,
  accessModePillClass,
  HUB_ROLE_META,
  hubRolePillClass
} from "@/lib/access";
import { isSessionOnlineAt, ROLE_META } from "@/lib/presence";
import type {
  Binding,
  Conflict,
  Context,
  EditableProgress,
  Event,
  MessageKind,
  Scope
} from "@/lib/protocol";
import {
  mergeDedupedEvents,
  ProjectRealtimeClient,
  type SyncStatus
} from "@/lib/realtime";
import { useAuthorizedRepos } from "@/lib/repos-context";
import {
  navSectionToRepoTab,
  repoTabPath,
  saveLastRepoSlug,
  type RepoTab
} from "@/lib/routes";
import {
  clearPanelSession,
  loadAllPanelSessions,
  savePanelSession,
  type StoredPanelSession
} from "@/lib/storage";
import { useAuthSession } from "./AuthGate";
import { AppFrame } from "./AppFrame";
import { RepoSidebar } from "./RepoSidebar";
import { WorkspaceSnapshotSkeleton } from "@/components/BentoSkeleton";
import { OverviewPanel, type NavSection } from "@/components/OverviewPanel";
import { MessagesView } from "@/components/MessagesView";
import { TasksBoard } from "@/components/TasksBoard";
import { ConflictsView } from "@/components/ConflictsView";
import { DependenciesContractsView } from "@/components/DependenciesContractsView";
import { SessionsPanel } from "@/components/SessionsPanel";
import { ProjectAdminView, type OneTimeIssuedAgent } from "@/components/ProjectAdminView";

interface RepoWorkspaceClientProps {
  owner: string;
  repoName: string;
  tab: RepoTab;
}

const INITIAL_SYNC: SyncStatus = {
  state: "idle",
  cursor: 0,
  attempt: 0,
  lastSyncedAt: null,
  detail: "等待加载项目"
};

export function RepoWorkspaceClient({ owner, repoName, tab }: RepoWorkspaceClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { auth, onAuthExpired } = useAuthSession();
  const { repos, loading: loadingRepos, findRepoByFullName, refreshRepos, session, updateRepoPrefs } = useAuthorizedRepos();

  const targetRepo = findRepoByFullName(owner, repoName);
  const selectedProjectId = targetRepo?.projectId ?? null;
  const fullName = targetRepo?.fullName ?? `${decodeURIComponent(owner)}/${decodeURIComponent(repoName)}`;

  const [panelSessions, setPanelSessions] = useState<Record<string, StoredPanelSession>>(() =>
    loadAllPanelSessions()
  );
  const [snapshot, setContext] = useState<Context | null>(null);
  const [loadingContext, setLoadingContext] = useState(false);
  const [events, setEvents] = useState<Event[]>([]);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>(INITIAL_SYNC);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);
  const [staleRecoveryNotice, setStaleRecoveryNotice] = useState<string | null>(null);
  const [issuedAgentSecret, setIssuedAgentSecret] = useState<OneTimeIssuedAgent | null>(null);
  const [remarkOpen, setRemarkOpen] = useState(false);
  const [remarkDraft, setRemarkDraft] = useState("");
  const [remarkSaving, setRemarkSaving] = useState(false);
  const [remarkErr, setRemarkErr] = useState<string | null>(null);

  const idempotencyRef = useRef(new IdempotentRequestTracker());
  const realtimeRef = useRef<ProjectRealtimeClient | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeProjectIdRef = useRef<string | null>(null);
  activeProjectIdRef.current = selectedProjectId;

  const currentPanelSession = selectedProjectId ? panelSessions[selectedProjectId] ?? null : null;
  const readToken = currentPanelSession?.token ?? auth.token;
  const activeTokenRef = useRef(readToken);
  activeTokenRef.current = readToken;

  const context =
    snapshot?.project.projectId === selectedProjectId &&
    snapshot.sessionId === (currentPanelSession?.sessionId ?? null)
      ? snapshot
      : null;

  const selectedTaskId = searchParams.get("task");
  const selectedThreadId = searchParams.get("thread");

  useEffect(() => {
    if (targetRepo) {
      saveLastRepoSlug(targetRepo.fullName);
    }
  }, [targetRepo]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 10_000);
    return () => clearInterval(id);
  }, []);

  const handleApiError = useCallback(
    (err: unknown, mode: "user" | "session") => {
      if (err instanceof TongqiApiError && err.code === "UNAUTHENTICATED" && mode === "user") {
        onAuthExpired("登录已过期，请重新登录。");
        return;
      }
      setBannerError(formatErrorForUser(err, [auth.token, currentPanelSession?.token ?? ""]));
    },
    [auth.token, currentPanelSession?.token, onAuthExpired]
  );

  const fetchContext = useCallback(
    async (projectId: string, tokenToUse: string, silent = false) => {
      if (!silent) setLoadingContext(true);
      try {
        const snap = await callV1("get_context", { projectId }, { token: tokenToUse });
        if (activeProjectIdRef.current !== projectId || activeTokenRef.current !== tokenToUse) {
          return null;
        }
        setContext((prev) =>
          prev?.project.projectId === projectId &&
          prev.sessionId === snap.sessionId &&
          prev.cursor > snap.cursor
            ? prev
            : snap
        );
        setNowMs(Date.now());
        realtimeRef.current?.updateCursor(snap.cursor);
        return snap;
      } catch (err) {
        if (activeProjectIdRef.current !== projectId || activeTokenRef.current !== tokenToUse) {
          return null;
        }
        if (err instanceof TongqiApiError && err.code === "FORBIDDEN") {
          setContext(null);
          setEvents([]);
          setIssuedAgentSecret(null);
          void refreshRepos(true);
        }
        if (err instanceof TongqiApiError && err.code === "UNAUTHENTICATED" && tokenToUse !== auth.token) {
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
    [auth.token, handleApiError, refreshRepos]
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
              setStaleRecoveryNotice("网页协作连接已过期，已回到只读模式。");
            } else {
              onAuthExpired("登录已过期，请重新登录。");
            }
          } else {
            void refreshRepos(true);
            setBannerError("你已失去该仓库的访问权限。");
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
      realtimeRef.current?.stop();
      realtimeRef.current = null;
    };
  }, [
    selectedProjectId,
    readToken,
    auth.token,
    fetchContext,
    scheduleContextRefresh,
    onAuthExpired,
    refreshRepos
  ]);

  async function runIdempotentWrite<T>(
    actionKey: string,
    payload: unknown,
    mode: "user" | "session",
    fn: (requestId: string, token: string) => Promise<T>,
    successMsg?: string
  ): Promise<T | null> {
    if (!selectedProjectId) return null;
    const token = mode === "session" ? currentPanelSession?.token : auth.token;
    if (!token) {
      setBannerError("请先点击右上角“开启协作”后再执行写入操作。");
      return null;
    }
    setBusy(true);
    setBannerError(null);
    const requestId = idempotencyRef.current.getRequestId(actionKey, payload);
    try {
      const res = await fn(requestId, token);
      idempotencyRef.current.complete(actionKey);
      if (successMsg) setBannerInfo(successMsg);
      await fetchContext(selectedProjectId, readToken, true);
      return res;
    } catch (err) {
      if (err instanceof TongqiApiError && err.code !== "INTERNAL") {
        idempotencyRef.current.complete(actionKey);
      }
      handleApiError(err, mode);
      return null;
    } finally {
      setBusy(false);
    }
  }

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
      const nextSession: StoredPanelSession = {
        projectId: selectedProjectId,
        sessionId: res.session.sessionId,
        token: res.token,
        device: res.session.device,
        harness: res.session.harness
      };
      savePanelSession(nextSession);
      setPanelSessions(loadAllPanelSessions());
      setStaleRecoveryNotice(null);
      setBannerInfo("已开启网页协作会话。");
    } catch (err) {
      handleApiError(err, "user");
    } finally {
      setBusy(false);
    }
  }

  async function handleSendHeartbeat() {
    if (!selectedProjectId || !currentPanelSession) return;
    setBusy(true);
    try {
      await callV1("heartbeat", { projectId: selectedProjectId }, { token: currentPanelSession.token });
      await fetchContext(selectedProjectId, readToken, true);
    } catch (err) {
      handleApiError(err, "session");
    } finally {
      setBusy(false);
    }
  }

  async function handleRecoverSession() {
    await handleSendHeartbeat();
  }

  async function handleIssueAgent(device: string, harness: string): Promise<boolean> {
    if (!selectedProjectId) return false;
    setBusy(true);
    setBannerError(null);
    try {
      const res = await callV1(
        "issue_agent",
        { projectId: selectedProjectId, device, harness },
        { token: auth.token }
      );
      setIssuedAgentSecret(res);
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
      "已吊销设备凭证"
    );
  }

  async function handleStartTask(payload: {
    title: string;
    planned?: Scope[];
    bindings?: Binding[];
  }): Promise<string | null> {
    if (!selectedProjectId) return null;
    const res = await runIdempotentWrite(
      "start_task",
      payload,
      "session",
      (requestId, token) =>
        callV1("start_task", { projectId: selectedProjectId, requestId, ...payload }, { token }),
      "已创建任务"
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
      "已认领任务"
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
      toSessionId ? "已交接任务" : "已释放任务"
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
      `put_contract:${payload.taskId}:${payload.key}`,
      payload,
      "session",
      (requestId, token) =>
        callV1("put_contract", { projectId: selectedProjectId, requestId, ...payload }, { token }),
      "已保存接口约定"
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

  function handleNavigateSection(section: NavSection) {
    const repoTab = navSectionToRepoTab(section);
    if (repoTab) {
      router.push(repoTabPath(fullName, repoTab));
      return;
    }
    if (section === "my-repos") router.push("/my-repos");
    else if (section === "site-admin") router.push("/admin");
    else if (section === "usage") router.push("/settings");
    else router.push("/");
  }

  function handleSelectTask(taskId: string | null) {
    if (!taskId) {
      router.push(repoTabPath(fullName, "tasks"));
    } else {
      router.push(`${repoTabPath(fullName, "tasks")}?task=${encodeURIComponent(taskId)}`);
    }
  }

  const activeTaskCount = context
    ? context.tasks.filter((t) => t.progress !== "finished").length
    : 0;
  const conflictCount = context ? context.conflicts.length : 0;
  const waitingDepsCount = context
    ? context.tasks.filter((t) => t.merge === "waiting").length
    : 0;
  const onlineSessionCount = context
    ? context.sessions.filter((s) => isSessionOnlineAt(s, nowMs)).length
    : 0;
  const pendingReplyCount = context ? context.messages.filter((m) => m.needsReply).length : 0;

  const tabs: Array<{ id: RepoTab; label: string; icon: React.ReactNode; badge?: number; tone?: string }> = [
    { id: "overview", label: "动态总览", icon: <Board20Regular style={{ width: 16, height: 16 }} /> },
    {
      id: "messages",
      label: "消息与结论",
      icon: <Chat20Regular style={{ width: 16, height: 16 }} />,
      badge: pendingReplyCount > 0 ? pendingReplyCount : undefined,
      tone: "tq-pill-brand"
    },
    {
      id: "tasks",
      label: "任务",
      icon: <TaskListSquareLtr20Regular style={{ width: 16, height: 16 }} />,
      badge: activeTaskCount > 0 ? activeTaskCount : undefined
    },
    {
      id: "conflicts",
      label: "冲突",
      icon: <Warning20Regular style={{ width: 16, height: 16 }} />,
      badge: conflictCount > 0 ? conflictCount : undefined,
      tone: "tq-pill-warning"
    },
    {
      id: "dependencies",
      label: "依赖与约定",
      icon: <BranchFork20Regular style={{ width: 16, height: 16 }} />,
      badge: waitingDepsCount > 0 ? waitingDepsCount : undefined
    },
    {
      id: "sessions",
      label: "在线设备",
      icon: <Laptop20Regular style={{ width: 16, height: 16 }} />,
      badge: onlineSessionCount > 0 ? onlineSessionCount : undefined,
      tone: "tq-pill-success"
    },
    { id: "settings", label: "项目设置", icon: <Settings20Regular style={{ width: 16, height: 16 }} /> }
  ];

  const syncLabel =
    syncStatus.state === "ws_live"
      ? "实时同步"
      : syncStatus.state === "polling_fallback"
        ? "轮询同步"
        : syncStatus.state === "reconnecting" || syncStatus.state === "connecting"
          ? "连接中"
          : syncStatus.state === "auth_lost" || syncStatus.state === "forbidden"
            ? "已断开"
            : "待连接";

  const syncBadge = (
    <span
      data-testid="sync-status-badge"
      className={`tq-pill ${
        syncStatus.state === "ws_live"
          ? "tq-pill-success"
          : syncStatus.state === "auth_lost" || syncStatus.state === "forbidden"
            ? "tq-pill-danger"
            : "tq-pill-neutral"
      }`}
      title={syncStatus.detail}
    >
      {syncLabel}
    </span>
  );

  return (
    <AppFrame leftSidebar={<RepoSidebar activeFullName={fullName} />}>
      <div className="tq-workspace-page" data-testid="panel-home">
        {/* Compact Repo Header */}
        <header className="tq-repo-header">
          <div className="tq-repo-header-top">
            <div className="tq-row" style={{ gap: 10, flexWrap: "wrap", minWidth: 0 }}>
              <h1 className="tq-repo-title mono">{fullName}</h1>
              {targetRepo ? (
                <>
                  <button
                    type="button"
                    className={`tq-repo-header-pin-btn${targetRepo.prefs?.pinned ? " is-pinned" : ""}`}
                    title={targetRepo.prefs?.pinned ? "取消置顶" : "置顶仓库"}
                    aria-label={targetRepo.prefs?.pinned ? `取消置顶 ${fullName}` : `置顶 ${fullName}`}
                    data-testid="header-repo-pin-btn"
                    onClick={() => {
                      void updateRepoPrefs(targetRepo.projectId, {
                        pinned: !targetRepo.prefs?.pinned
                      }).catch(() => {});
                    }}
                  >
                    {targetRepo.prefs?.pinned ? (
                      <Pin16Filled aria-hidden="true" />
                    ) : (
                      <Pin16Regular aria-hidden="true" />
                    )}
                  </button>
                  <Popover
                    open={remarkOpen}
                    onOpenChange={(_, data) => {
                      if (data.open) {
                        setRemarkDraft(targetRepo.prefs?.remark ?? "");
                        setRemarkErr(null);
                      }
                      setRemarkOpen(data.open);
                    }}
                    positioning={{ position: "below", align: "start" }}
                    trapFocus
                  >
                    <PopoverTrigger disableButtonEnhancement>
                      <button
                        type="button"
                        className={`tq-repo-header-remark-btn${targetRepo.prefs?.remark ? " has-remark" : ""}`}
                        title={targetRepo.prefs?.remark ? `备注：${targetRepo.prefs.remark}（点击编辑）` : "添加个人备注"}
                        aria-label={`编辑 ${fullName} 的备注`}
                        data-testid="header-repo-remark-btn"
                      >
                        <Edit16Regular aria-hidden="true" />
                        <span className="tq-truncate" style={{ maxWidth: 200 }}>
                          {targetRepo.prefs?.remark?.trim() || "备注"}
                        </span>
                      </button>
                    </PopoverTrigger>
                    <PopoverSurface
                      className="tq-remark-popover"
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          setRemarkOpen(false);
                        }
                      }}
                    >
                      <div className="tq-stack-xs">
                        <span className="tq-remark-title tq-truncate">{fullName}</span>
                        <Input
                          size="small"
                          value={remarkDraft}
                          maxLength={120}
                          autoFocus
                          placeholder="输入个人备注（最多 120 字）"
                          aria-label="仓库个人备注"
                          disabled={remarkSaving}
                          onChange={(_, d) => setRemarkDraft(d.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void (async () => {
                                setRemarkSaving(true);
                                setRemarkErr(null);
                                try {
                                  await updateRepoPrefs(targetRepo.projectId, {
                                    remark: remarkDraft.trim()
                                  });
                                  setRemarkOpen(false);
                                } catch {
                                  setRemarkErr("保存失败，请重试");
                                } finally {
                                  setRemarkSaving(false);
                                }
                              })();
                            }
                          }}
                        />
                        {remarkErr ? <span className="tq-remark-err">{remarkErr}</span> : null}
                        <div className="tq-row-between" style={{ gap: 6, marginTop: 2 }}>
                          <Button
                            size="small"
                            appearance="subtle"
                            disabled={remarkSaving || !targetRepo.prefs?.remark}
                            onClick={() => {
                              void (async () => {
                                setRemarkSaving(true);
                                setRemarkErr(null);
                                try {
                                  await updateRepoPrefs(targetRepo.projectId, { remark: "" });
                                  setRemarkOpen(false);
                                } catch {
                                  setRemarkErr("保存失败，请重试");
                                } finally {
                                  setRemarkSaving(false);
                                }
                              })();
                            }}
                          >
                            清空
                          </Button>
                          <div className="tq-row" style={{ gap: 6 }}>
                            <Button
                              size="small"
                              appearance="subtle"
                              disabled={remarkSaving}
                              onClick={() => setRemarkOpen(false)}
                            >
                              取消
                            </Button>
                            <Button
                              size="small"
                              appearance="primary"
                              disabled={remarkSaving}
                              onClick={() => {
                                void (async () => {
                                  setRemarkSaving(true);
                                  setRemarkErr(null);
                                  try {
                                    await updateRepoPrefs(targetRepo.projectId, {
                                      remark: remarkDraft.trim()
                                    });
                                    setRemarkOpen(false);
                                  } catch {
                                    setRemarkErr("保存失败，请重试");
                                  } finally {
                                    setRemarkSaving(false);
                                  }
                                })();
                              }}
                            >
                              {remarkSaving ? "保存中" : "保存"}
                            </Button>
                          </div>
                        </div>
                      </div>
                    </PopoverSurface>
                  </Popover>
                </>
              ) : null}
              {syncBadge}
              {context?.project.role ? (
                <span className="tq-pill tq-pill-neutral">
                  {ROLE_META[context.project.role].label}
                </span>
              ) : null}
              {targetRepo?.hubAccess?.reason ? (
                <span className="tq-pill tq-pill-info" data-testid="repo-access-reason-badge">
                  {ACCESS_REASON_META[targetRepo.hubAccess.reason].label}
                </span>
              ) : null}
              {session?.user.hubRole ? (
                <span className={hubRolePillClass(session.user.hubRole)} data-testid="hub-role-badge">
                  {HUB_ROLE_META[session.user.hubRole].label}
                </span>
              ) : null}
              {session?.hubAccessMode ? (
                <span className={accessModePillClass(session.hubAccessMode)} data-testid="hub-mode-badge">
                  {ACCESS_MODE_META[session.hubAccessMode].label}
                </span>
              ) : null}
              {targetRepo?.stale ? (
                <span className="tq-pill tq-pill-warning">目录同步已过期</span>
              ) : null}
            </div>

            <div className="tq-row" style={{ gap: 8 }}>
              <Button
                size="small"
                appearance={currentPanelSession ? "outline" : "primary"}
                disabled={busy || !selectedProjectId}
                onClick={() => {
                  if (currentPanelSession) {
                    router.push(repoTabPath(fullName, "sessions"));
                  } else {
                    void handleOpenPanelSession("Web Console", "browser");
                  }
                }}
              >
                {currentPanelSession ? "协同中" : "开启协作"}
              </Button>
              {selectedProjectId ? (
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<ArrowSync16Regular />}
                  onClick={() => void fetchContext(selectedProjectId, readToken, false)}
                >
                  刷新
                </Button>
              ) : null}
            </div>
          </div>

          {/* Horizontal Tab Nav (Real Links) */}
          <nav className="tq-repo-tabs" aria-label="仓库导航">
            {tabs.map((t) => (
              <Link
                key={t.id}
                href={repoTabPath(fullName, t.id)}
                data-testid={`nav-${t.id === "settings" ? "admin" : t.id}`}
                className={`tq-repo-tab${tab === t.id ? " is-active" : ""}`}
                aria-current={tab === t.id ? "page" : undefined}
              >
                {t.icon}
                <span>{t.label}</span>
                {t.badge !== undefined ? (
                  <span className={`tq-pill tq-tabular ${t.tone ?? "tq-pill-neutral"}`}>
                    {t.badge}
                  </span>
                ) : null}
              </Link>
            ))}
          </nav>
        </header>

        {bannerError ? (
          <MessageBar intent="error" role="alert">
            <MessageBarBody>{bannerError}</MessageBarBody>
          </MessageBar>
        ) : null}
        {bannerInfo ? (
          <MessageBar intent="success">
            <MessageBarBody>{bannerInfo}</MessageBarBody>
          </MessageBar>
        ) : null}

        {/* Content Body */}
        {loadingRepos && !targetRepo ? (
          <WorkspaceSnapshotSkeleton />
        ) : !targetRepo ? (
          <div className="tq-card tq-empty-hero">
            <h2 className="tq-text-main" style={{ margin: 0, fontSize: 18 }}>
              未找到仓库 {fullName}
            </h2>
            <Caption1 className="tq-secondary">
              该仓库可能尚未绑定、你当前无访问权限，或目录同步已过期。
            </Caption1>
            <div className="tq-row" style={{ gap: 8 }}>
              <Button appearance="primary" onClick={() => router.push("/my-repos")}>
                前往我的仓库
              </Button>
              <Button appearance="outline" onClick={() => void refreshRepos(false)}>
                刷新列表
              </Button>
            </div>
          </div>
        ) : loadingContext && !context ? (
          <WorkspaceSnapshotSkeleton />
        ) : context ? (
          <>
            {tab === "overview" ? (
              <div className="tq-stack-md">
                {/* Compact Inline Status Strip */}
                <div className="tq-status-strip" aria-label="关键协作指标">
                  <Link href={repoTabPath(fullName, "tasks")} className="tq-status-chip">
                    <span className="tq-muted">进行中任务</span>
                    <strong className="tq-tabular">{activeTaskCount}</strong>
                  </Link>
                  <Link
                    href={repoTabPath(fullName, "conflicts")}
                    className={`tq-status-chip${conflictCount > 0 ? " is-warning" : ""}`}
                  >
                    <span className="tq-muted">改动冲突</span>
                    <strong className="tq-tabular">{conflictCount}</strong>
                  </Link>
                  <Link
                    href={repoTabPath(fullName, "sessions")}
                    className={`tq-status-chip${onlineSessionCount > 0 ? " is-success" : ""}`}
                  >
                    <span className="tq-muted">在线设备</span>
                    <strong className="tq-tabular">{onlineSessionCount}</strong>
                  </Link>
                  <Link
                    href={repoTabPath(fullName, "messages")}
                    className={`tq-status-chip${pendingReplyCount > 0 ? " is-brand" : ""}`}
                  >
                    <span className="tq-muted">待回复消息</span>
                    <strong className="tq-tabular">{pendingReplyCount}</strong>
                  </Link>
                </div>

                {/* Primary Fold: Live Threaded Agent Communication Stream */}
                <MessagesView
                  context={context}
                  nowMs={nowMs}
                  busy={busy}
                  hasActivePanelSession={Boolean(currentPanelSession)}
                  compact
                  onSendMessage={handleSendMessage}
                  onSelectTask={(tid) => handleSelectTask(tid)}
                />

                {/* Secondary Details: Project Snapshot */}
                <details className="tq-details">
                  <summary className="tq-details-summary">展开完整项目协作概览</summary>
                  <div className="tq-details-body">
                    <OverviewPanel
                      context={context}
                      events={events}
                      nowMs={nowMs}
                      onNavigate={handleNavigateSection}
                      onSelectTask={(tid) => handleSelectTask(tid)}
                    />
                  </div>
                </details>
              </div>
            ) : tab === "messages" ? (
              <MessagesView
                context={context}
                nowMs={nowMs}
                busy={busy}
                hasActivePanelSession={Boolean(currentPanelSession)}
                initialThreadId={selectedThreadId}
                onSendMessage={handleSendMessage}
                onSelectTask={(tid) => handleSelectTask(tid)}
              />
            ) : tab === "tasks" ? (
              <TasksBoard
                context={context}
                nowMs={nowMs}
                busy={busy}
                hasActivePanelSession={Boolean(currentPanelSession)}
                selectedTaskId={selectedTaskId}
                onSelectTask={handleSelectTask}
                onOpenSessions={() => router.push(repoTabPath(fullName, "sessions"))}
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
            ) : tab === "conflicts" ? (
              <ConflictsView
                context={context}
                nowMs={nowMs}
                onSelectTask={(tid) => handleSelectTask(tid)}
              />
            ) : tab === "dependencies" ? (
              <DependenciesContractsView
                context={context}
                nowMs={nowMs}
                busy={busy}
                onSelectTask={(tid) => handleSelectTask(tid)}
                onPutContract={handlePutContract}
                onRecordMerge={handleRecordMerge}
              />
            ) : tab === "sessions" ? (
              <SessionsPanel
                context={context}
                nowMs={nowMs}
                panelSession={currentPanelSession}
                staleRecoveryNotice={staleRecoveryNotice}
                busy={busy}
                onOpenPanelSession={handleOpenPanelSession}
                onSendHeartbeat={handleSendHeartbeat}
                onRecoverSession={handleRecoverSession}
                onCloseLocalPanelSession={() => {
                  if (selectedProjectId) {
                    clearPanelSession(selectedProjectId);
                    setPanelSessions(loadAllPanelSessions());
                  }
                }}
                onSelectTask={(tid) => handleSelectTask(tid)}
              />
            ) : (
              <ProjectAdminView
                userToken={auth.token}
                context={context}
                currentUserId={auth.userId}
                projectCount={repos.length}
                reloadProjects={() => refreshRepos(true)}
                busy={busy}
                issuedAgentSecret={issuedAgentSecret}
                onDismissIssuedSecret={() => setIssuedAgentSecret(null)}
                onIssueAgent={handleIssueAgent}
                onRevokeAgent={handleRevokeAgent}
              />
            )}
          </>
        ) : null}
      </div>
    </AppFrame>
  );
}
