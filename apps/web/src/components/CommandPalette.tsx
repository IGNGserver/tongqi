"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowRight16Regular,
  ArrowSync20Regular,
  BranchFork20Regular,
  Chat20Regular,
  Checkmark16Regular,
  CheckmarkCircle16Regular,
  Copy16Regular,
  Desktop20Regular,
  Dismiss20Regular,
  ErrorCircle16Regular,
  Folder20Regular,
  Home20Regular,
  Key20Regular,
  Laptop20Regular,
  Search20Regular,
  Settings20Regular,
  ShieldCheckmark20Regular,
  SignOut20Regular,
  TaskListSquareLtr20Regular,
  Warning20Regular,
  WeatherMoon20Regular,
  WeatherSunny20Regular
} from "@fluentui/react-icons";
import type { NavSection } from "./OverviewPanel";
import { useThemeMode, type ThemePreference } from "./FluentProviderShell";
import type { Context, Project } from "@/lib/protocol";
import { callV1, formatErrorForUser } from "@/lib/api";
import { CONFLICT_META, isSessionOnlineAt, PROGRESS_META, ROLE_META } from "@/lib/presence";

export interface CommandPaletteProps {
  open: boolean;
  autoIssueCliCode?: boolean;
  onClose: () => void;
  projects: Project[];
  selectedProjectId: string | null;
  context: Context | null;
  authToken: string;
  canViewMyRepos?: boolean;
  canManageSite?: boolean;
  onSelectProject: (projectId: string) => void;
  onNavigate: (section: NavSection) => void;
  onSelectTask: (taskId: string) => void;
  onSyncNow: () => void;
  onSignOut: () => void;
}

type CommandGroupId = "nav" | "projects" | "items" | "theme" | "actions";

type PillVariant = "brand" | "success" | "warning" | "danger" | "info" | "neutral";

interface PaletteItem {
  id: string;
  group: CommandGroupId;
  groupLabel: string;
  label: string;
  subtitle?: string;
  badge?: string;
  badgeVariant?: PillVariant;
  secondaryBadge?: string;
  keywords: string;
  icon: React.ReactNode;
  keepOpen?: boolean;
  action: () => void;
}

const GROUP_ORDER: ReadonlyArray<{ id: CommandGroupId; label: string }> = [
  { id: "nav", label: "页面" },
  { id: "projects", label: "切换项目" },
  { id: "items", label: "任务与冲突" },
  { id: "theme", label: "外观" },
  { id: "actions", label: "常用操作" }
];

const CLI_CODE_TTL_SEC = 60;
const DEFAULT_TASKS_LIMIT = 10;
const DEFAULT_CONFLICTS_LIMIT = 6;

const ICON_STYLE: React.CSSProperties = {
  width: 18,
  height: 18,
  flexShrink: 0
};

function conflictPillVariant(level: Context["conflicts"][number]["level"]): PillVariant {
  switch (level) {
    case "exclusive":
    case "contract":
      return "danger";
    case "coordinate":
    case "warn":
      return "warning";
    case "related":
    default:
      return "info";
  }
}

function progressPillVariant(progress: Context["tasks"][number]["progress"]): PillVariant {
  switch (progress) {
    case "active":
      return "brand";
    case "testing":
      return "info";
    case "blocked":
      return "danger";
    case "review":
      return "warning";
    case "finished":
      return "success";
  }
}

function matchesQuery(item: PaletteItem, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = `${item.label} ${item.subtitle ?? ""} ${item.badge ?? ""} ${item.keywords}`.toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

export function CommandPalette({
  open,
  autoIssueCliCode = false,
  onClose,
  projects,
  selectedProjectId,
  context,
  authToken,
  canViewMyRepos = false,
  canManageSite = false,
  onSelectProject,
  onNavigate,
  onSelectTask,
  onSyncNow,
  onSignOut
}: CommandPaletteProps) {
  const { preference, setPreference } = useThemeMode();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [cliBusy, setCliBusy] = useState(false);
  const [cliCode, setCliCode] = useState("");
  const [cliExpiresAt, setCliExpiresAt] = useState<number | null>(null);
  const [cliRemainingSec, setCliRemainingSec] = useState(0);
  const [cliError, setCliError] = useState("");
  const [cliCopied, setCliCopied] = useState(false);
  const [copyError, setCopyError] = useState("");

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(open);
  const cliBusyRef = useRef(false);
  const cliAbortRef = useRef<AbortController | null>(null);
  const cliSeqRef = useRef(0);
  const handleCloseRef = useRef<() => void>(() => {});

  const clearCliState = useCallback(() => {
    cliSeqRef.current += 1;
    if (cliAbortRef.current) {
      cliAbortRef.current.abort();
      cliAbortRef.current = null;
    }
    setCliCode("");
    setCliExpiresAt(null);
    setCliRemainingSec(0);
    setCliError("");
    setCliCopied(false);
    setCopyError("");
    setCliBusy(false);
    cliBusyRef.current = false;
  }, []);

  const handleClose = useCallback(() => {
    openRef.current = false;
    clearCliState();
    onClose();
  }, [clearCliState, onClose]);

  useEffect(() => {
    handleCloseRef.current = handleClose;
  }, [handleClose]);

  const handleIssueCliCode = useCallback(async () => {
    if (cliBusyRef.current || !openRef.current) return;
    if (!authToken) {
      setCliCode("");
      setCliExpiresAt(null);
      setCliRemainingSec(0);
      setCliError("当前未登录，暂时无法获取命令行登录码。");
      return;
    }
    if (cliAbortRef.current) {
      cliAbortRef.current.abort();
      cliAbortRef.current = null;
    }
    const controller = new AbortController();
    cliAbortRef.current = controller;
    const seq = ++cliSeqRef.current;

    cliBusyRef.current = true;
    setCliBusy(true);
    setCliError("");
    setCliCopied(false);
    setCopyError("");
    setCliCode("");
    setCliExpiresAt(null);
    setCliRemainingSec(0);
    try {
      const res = await callV1("issue_cli_code", {}, { token: authToken, signal: controller.signal });
      if (controller.signal.aborted || !openRef.current || cliSeqRef.current !== seq) return;
      const expiresAt = Date.now() + CLI_CODE_TTL_SEC * 1000;
      setCliCode(res.code);
      setCliExpiresAt(expiresAt);
      setCliRemainingSec(CLI_CODE_TTL_SEC);
    } catch (err) {
      if (
        controller.signal.aborted ||
        !openRef.current ||
        cliSeqRef.current !== seq ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        return;
      }
      setCliError(formatErrorForUser(err, authToken ? [authToken] : []));
    } finally {
      if (cliSeqRef.current === seq) {
        cliAbortRef.current = null;
        cliBusyRef.current = false;
        setCliBusy(false);
      }
    }
  }, [authToken]);

  const handleCopyCliCode = useCallback(async () => {
    if (!cliCode) return;
    setCopyError("");
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cliCode);
        setCliCopied(true);
        return;
      }
      setCopyError("浏览器不支持自动复制，请手动选中登录码复制。");
    } catch {
      setCopyError("复制失败，请手动选中登录码复制。");
    }
  }, [cliCode]);

  // Manage open/close lifecycle: focus management, scroll lock, state reset
  useEffect(() => {
    if (!open) {
      openRef.current = false;
      clearCliState();
      return;
    }

    openRef.current = true;
    lastFocusedRef.current =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    setNowMs(Date.now());
    setQuery("");
    setActiveIndex(0);
    clearCliState();

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusTimer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 0);

    if (autoIssueCliCode) {
      void handleIssueCliCode();
    }

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleCloseRef.current();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);

    return () => {
      openRef.current = false;
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", onWindowKeyDown);
      document.body.style.overflow = prevOverflow;
      clearCliState();
      if (lastFocusedRef.current && document.contains(lastFocusedRef.current)) {
        lastFocusedRef.current.focus();
      }
      lastFocusedRef.current = null;
    };
  }, [open, autoIssueCliCode, clearCliState, handleIssueCliCode]);

  // 60-second auto-clear countdown for one-time CLI login code
  useEffect(() => {
    if (!cliCode || cliExpiresAt === null) return;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((cliExpiresAt - Date.now()) / 1000));
      setCliRemainingSec(remaining);
      if (remaining <= 0) {
        setCliCode("");
        setCliExpiresAt(null);
        setCliCopied(false);
        setCopyError("");
      }
    };
    tick();
    const interval = window.setInterval(tick, 1000);
    return () => window.clearInterval(interval);
  }, [cliCode, cliExpiresAt]);

  // Reset copied confirmation indicator after a short delay
  useEffect(() => {
    if (!cliCopied) return;
    const timer = window.setTimeout(() => setCliCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [cliCopied]);

  const queryTokens = useMemo(
    () =>
      query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    [query]
  );

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    const taskCount = context?.tasks.length;
    const conflictCount = context?.conflicts.length;
    const onlineCount = context
      ? context.sessions.filter((s) => isSessionOnlineAt(s, nowMs)).length
      : undefined;
    const pendingMsgCount = context
      ? context.messages.filter((m) => m.needsReply).length
      : undefined;

    // 1. Hub 4-section pages (always available to signed-in users)
    const hubNavDefs: Array<{
      section: NavSection;
      label: string;
      subtitle: string;
      keywords: string;
      icon: React.ReactNode;
    }> = [
      {
        section: "home",
        label: "首页",
        subtitle: "查看中枢身份、访问模式与可用仓库",
        keywords: "home hub dashboard 首页 仪表盘 仓库",
        icon: <Home20Regular aria-hidden style={ICON_STYLE} />
      },
      {
        section: "usage",
        label: "使用设置",
        subtitle: "MCP 接入地址、令牌创建/轮换/吊销与 CLI 登录码",
        keywords: "usage mcp token settings 使用设置 令牌 接入 cli",
        icon: <Key20Regular aria-hidden style={ICON_STYLE} />
      },
      ...(canViewMyRepos
        ? [
            {
              section: "my-repos" as NavSection,
              label: "我的仓库",
              subtitle: "绑定仓库与管理黑白名单、最低角色层级",
              keywords: "my repos policy whitelist blacklist 我的仓库 绑定 白名单 黑名单 规则",
              icon: <Folder20Regular aria-hidden style={ICON_STYLE} />
            }
          ]
        : []),
      ...(canManageSite
        ? [
            {
              section: "site-admin" as NavSection,
              label: "站点管理",
              subtitle: "访问模式、用户角色、迁移对账与站长设置",
              keywords: "site admin mode users migration owner 站点管理 访问模式 用户 迁移 站长",
              icon: <ShieldCheckmark20Regular aria-hidden style={ICON_STYLE} />
            }
          ]
        : [])
    ];

    for (const def of hubNavDefs) {
      items.push({
        id: `nav-${def.section}`,
        group: "nav",
        groupLabel: "页面",
        label: def.label,
        subtitle: def.subtitle,
        keywords: def.keywords,
        icon: def.icon,
        action: () => {
          onNavigate(def.section);
          handleClose();
        }
      });
    }

    // 1b. Project pages (only when user has projects)
    if (projects.length > 0) {
      const navDefs: Array<{
        section: NavSection;
        label: string;
        subtitle: string;
        keywords: string;
        badge?: string;
        badgeVariant?: PillVariant;
        icon: React.ReactNode;
      }> = [
        {
          section: "overview",
          label: "总览",
          subtitle: "项目进展、在线设备、冲突与最近动态",
          keywords: "overview dashboard home kpi 总览 仪表盘 首页 概况",
          icon: <Home20Regular aria-hidden style={ICON_STYLE} />
        },
        {
          section: "tasks",
          label: "任务",
          subtitle: "任务列表、改动范围、进度与交接",
          keywords: "tasks board scope list 任务 任务与范围 范围 看板 列表",
          badge: taskCount !== undefined && taskCount > 0 ? `${taskCount}` : undefined,
          badgeVariant: "neutral",
          icon: <TaskListSquareLtr20Regular aria-hidden style={ICON_STYLE} />
        },
        {
          section: "conflicts",
          label: "改动冲突",
          subtitle: "发现改到同一文件或接口的任务",
          keywords: "conflicts radar overlap 冲突雷达 改动冲突 冲突 雷达 重叠 风险 阻塞",
          badge: conflictCount !== undefined && conflictCount > 0 ? `${conflictCount}` : undefined,
          badgeVariant: conflictCount && conflictCount > 0 ? "danger" : "neutral",
          icon: <Warning20Regular aria-hidden style={ICON_STYLE} />
        },
        {
          section: "dependencies",
          label: "依赖与约定",
          subtitle: "合并先后顺序与共享接口约定",
          keywords: "dependencies contracts api schema 依赖与契约 依赖与约定 依赖 契约 约定 接口 数据结构",
          badge:
            context && context.contracts.length > 0 ? `${context.contracts.length}` : undefined,
          badgeVariant: "neutral",
          icon: <BranchFork20Regular aria-hidden style={ICON_STYLE} />
        },
        {
          section: "sessions",
          label: "在线设备",
          subtitle: "查看当前在线成员与本机协作状态",
          keywords: "sessions devices heartbeat online 设备与会话 在线设备 设备 会话 终端 心跳 在线",
          badge: onlineCount !== undefined && onlineCount > 0 ? `${onlineCount} 在线` : undefined,
          badgeVariant: onlineCount && onlineCount > 0 ? "success" : "neutral",
          icon: <Laptop20Regular aria-hidden style={ICON_STYLE} />
        },
        {
          section: "messages",
          label: "消息与结论",
          subtitle: "团队提问、回复、同步与拍板结论",
          keywords: "messages decisions chat ask reply 沟通与决策 消息与结论 沟通 消息 决策 结论 提问 回复",
          badge:
            pendingMsgCount !== undefined && pendingMsgCount > 0
              ? `待回 ${pendingMsgCount}`
              : undefined,
          badgeVariant: pendingMsgCount && pendingMsgCount > 0 ? "warning" : "neutral",
          icon: <Chat20Regular aria-hidden style={ICON_STYLE} />
        },
        {
          section: "admin",
          label: "项目设置",
          subtitle: "成员、仓库、AI 工具连接与 GitHub 权限",
          keywords:
            "admin settings credentials admissions github webhook 项目与凭据 准入管理 项目设置 项目 凭据 准入 管理 设置 仓库 成员",
          icon: <Settings20Regular aria-hidden style={ICON_STYLE} />
        }
      ];

      for (const def of navDefs) {
        items.push({
          id: `nav-${def.section}`,
          group: "nav",
          groupLabel: "页面",
          label: def.label,
          subtitle: def.subtitle,
          badge: def.badge,
          badgeVariant: def.badgeVariant,
          keywords: def.keywords,
          icon: def.icon,
          action: () => {
            onNavigate(def.section);
            handleClose();
          }
        });
      }
    }

    // 2. Switch Project
    if (projects.length > 0) {
      for (const proj of projects) {
        const isCurrent = proj.projectId === selectedProjectId;
        const roleLabel = ROLE_META[proj.role].label;
        items.push({
          id: `project-${proj.projectId}`,
          group: "projects",
          groupLabel: "切换项目",
          label: proj.name,
          subtitle: `角色：${roleLabel}`,
          badge: isCurrent ? "当前" : roleLabel,
          badgeVariant: isCurrent ? "brand" : "neutral",
          keywords: `project switch 项目 切换 ${proj.name} ${proj.role} ${roleLabel}`,
          icon: <Folder20Regular aria-hidden style={ICON_STYLE} />,
          action: () => {
            onSelectProject(proj.projectId);
            handleClose();
          }
        });
      }
    }

    // 3. Direct jump to tasks & conflicts
    if (context) {
      const tasksById = new Map(context.tasks.map((t) => [t.taskId, t]));
      const sessionsById = new Map(context.sessions.map((s) => [s.sessionId, s]));
      const membersById = new Map(context.members.map((m) => [m.userId, m]));
      const tasksSource =
        queryTokens.length > 0 ? context.tasks : context.tasks.slice(0, DEFAULT_TASKS_LIMIT);

      for (const task of tasksSource) {
        const meta = PROGRESS_META[task.progress];
        const holder = task.sessionId ? sessionsById.get(task.sessionId) : undefined;
        const holderMember = holder ? membersById.get(holder.userId) : undefined;
        const holderSubtitle = holderMember
          ? `负责人：${holderMember.username}`
          : holder
            ? `负责人：${holder.device}`
            : "未认领";
        const bindingText = task.bindings.map((b) => `${b.repo} ${b.branch}`).join(" ");
        items.push({
          id: `task-${task.taskId}`,
          group: "items",
          groupLabel: "任务与冲突",
          label: task.title,
          subtitle: holderSubtitle,
          badge: meta.label,
          badgeVariant: progressPillVariant(task.progress),
          keywords: `task 任务 ${task.title} ${task.progress} ${meta.label} ${holderMember?.username ?? ""} ${bindingText}`,
          icon: <TaskListSquareLtr20Regular aria-hidden style={ICON_STYLE} />,
          action: () => {
            onSelectTask(task.taskId);
            handleClose();
          }
        });
      }

      const sortedConflicts = [...context.conflicts].sort(
        (a, b) => CONFLICT_META[b.level].rank - CONFLICT_META[a.level].rank
      );
      const conflictsSource =
        queryTokens.length > 0
          ? sortedConflicts
          : sortedConflicts.slice(0, DEFAULT_CONFLICTS_LIMIT);

      conflictsSource.forEach((conflict, idx) => {
        const meta = CONFLICT_META[conflict.level];
        const taskA = tasksById.get(conflict.taskId)?.title ?? "任务";
        const taskB = tasksById.get(conflict.otherTaskId)?.title ?? "任务";
        items.push({
          id: `conflict-${conflict.taskId}-${conflict.otherTaskId}-${idx}`,
          group: "items",
          groupLabel: "任务与冲突",
          label: conflict.scope.path,
          subtitle: `${taskA} ↔ ${taskB}`,
          badge: meta.shortLabel,
          badgeVariant: conflictPillVariant(conflict.level),
          keywords: `conflict 冲突 ${conflict.level} ${meta.label} ${meta.shortLabel} ${conflict.scope.repo} ${conflict.scope.path} ${conflict.scope.symbol ?? ""} ${taskA} ${taskB}`,
          icon: <Warning20Regular aria-hidden style={ICON_STYLE} />,
          action: () => {
            onNavigate("conflicts");
            handleClose();
          }
        });
      });
    }

    // 4. Theme & Appearance
    const themeDefs: Array<{
      value: ThemePreference;
      label: string;
      subtitle: string;
      keywords: string;
      icon: React.ReactNode;
    }> = [
      {
        value: "system",
        label: "跟随系统（自动）",
        subtitle: "自动同步电脑深浅外观",
        keywords: "theme auto system 主题 跟随系统 自动 外观",
        icon: <Desktop20Regular aria-hidden style={ICON_STYLE} />
      },
      {
        value: "light",
        label: "浅色模式",
        subtitle: "浅灰画布与白色卡片",
        keywords: "theme light 主题 浅色 亮色 白天 外观",
        icon: <WeatherSunny20Regular aria-hidden style={ICON_STYLE} />
      },
      {
        value: "dark",
        label: "深色模式",
        subtitle: "深炭灰低眩光外观",
        keywords: "theme dark 主题 深色 暗色 夜间 外观",
        icon: <WeatherMoon20Regular aria-hidden style={ICON_STYLE} />
      }
    ];

    for (const def of themeDefs) {
      const isCurrent = preference === def.value;
      items.push({
        id: `theme-${def.value}`,
        group: "theme",
        groupLabel: "外观",
        label: def.label,
        subtitle: def.subtitle,
        badge: isCurrent ? "当前" : undefined,
        badgeVariant: isCurrent ? "brand" : "neutral",
        keywords: def.keywords,
        icon: def.icon,
        action: () => {
          setPreference(def.value);
          handleClose();
        }
      });
    }

    // 5. Quick Actions
    if (selectedProjectId) {
      items.push({
        id: "action-sync",
        group: "actions",
        groupLabel: "常用操作",
        label: "立即刷新状态",
        subtitle: "重新拉取最新项目动态",
        keywords: "sync refresh reload 同步 刷新 更新 拉取 快照",
        icon: <ArrowSync20Regular aria-hidden style={ICON_STYLE} />,
        action: () => {
          onSyncNow();
          handleClose();
        }
      });
    }

    items.push({
      id: "action-cli-code",
      group: "actions",
      groupLabel: "常用操作",
      label: "获取命令行登录码",
      subtitle: "生成 60 秒一次性登录码，供终端登录使用",
      keywords: "cli code login token 命令行 登录码 凭据 口令 签发 生成 tongqi",
      icon: <Key20Regular aria-hidden style={ICON_STYLE} />,
      keepOpen: true,
      action: () => {
        void handleIssueCliCode();
      }
    });

    items.push({
      id: "action-signout",
      group: "actions",
      groupLabel: "常用操作",
      label: "退出登录",
      subtitle: "退出当前账号并返回登录页",
      keywords: "sign out signout logout exit 退出 登出 注销",
      icon: <SignOut20Regular aria-hidden style={ICON_STYLE} />,
      action: () => {
        onSignOut();
        handleClose();
      }
    });

    return items;
  }, [
    authToken,
    canManageSite,
    canViewMyRepos,
    context,
    handleClose,
    handleIssueCliCode,
    nowMs,
    onNavigate,
    onSelectProject,
    onSelectTask,
    onSignOut,
    onSyncNow,
    preference,
    projects,
    queryTokens.length,
    selectedProjectId,
    setPreference
  ]);

  const filteredItems = useMemo(
    () => allItems.filter((item) => matchesQuery(item, queryTokens)),
    [allItems, queryTokens]
  );

  // Clamp activeIndex when filter list shrinks
  useEffect(() => {
    if (filteredItems.length === 0) {
      setActiveIndex(0);
    } else if (activeIndex >= filteredItems.length) {
      setActiveIndex(0);
    }
  }, [filteredItems.length, activeIndex]);

  // Keep active item visible when navigating with arrow keys
  useEffect(() => {
    if (!open) return;
    const activeItem = filteredItems[activeIndex];
    if (!activeItem) return;
    const el = itemRefs.current.get(activeItem.id);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, filteredItems, open]);

  const groupedSections = useMemo(() => {
    const sections: Array<{
      id: CommandGroupId;
      label: string;
      entries: Array<{ item: PaletteItem; flatIndex: number }>;
    }> = [];
    const byGroup = new Map<CommandGroupId, Array<{ item: PaletteItem; flatIndex: number }>>();
    filteredItems.forEach((item, flatIndex) => {
      const list = byGroup.get(item.group);
      if (list) list.push({ item, flatIndex });
      else byGroup.set(item.group, [{ item, flatIndex }]);
    });
    for (const def of GROUP_ORDER) {
      const entries = byGroup.get(def.id);
      if (entries && entries.length > 0) {
        sections.push({ id: def.id, label: def.label, entries });
      }
    }
    return sections;
  }, [filteredItems]);

  function handleDialogKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      handleClose();
      return;
    }

    if (e.key === "Tab" && dialogRef.current) {
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }

    if (e.key === "ArrowDown") {
      if (filteredItems.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % filteredItems.length);
      return;
    }

    if (e.key === "ArrowUp") {
      if (filteredItems.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
      return;
    }

    if (e.key === "Enter" && document.activeElement === inputRef.current) {
      const current = filteredItems[activeIndex];
      if (!current) return;
      e.preventDefault();
      current.action();
    }
  }

  if (!open || typeof document === "undefined") return null;

  const activeItem = filteredItems[activeIndex];
  const activeOptionId = activeItem ? `tq-cmd-opt-${activeItem.id}` : undefined;

  return createPortal(
    <div
      className="tq-cmd-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        ref={dialogRef}
        className="tq-cmd-dialog"
        data-testid="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="快速跳转与操作"
        onKeyDown={handleDialogKeyDown}
      >
        <div className="tq-cmd-input-row">
          <Search20Regular
            aria-hidden
            style={{ width: 18, height: 18, flexShrink: 0, color: "var(--tq-text-muted)" }}
          />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="搜索页面、项目、任务或常用操作…"
            aria-label="搜索命令"
            role="combobox"
            aria-expanded="true"
            aria-controls="tq-cmd-listbox"
            aria-activedescendant={activeOptionId}
            autoComplete="off"
            spellCheck={false}
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",
              outline: "none",
              background: "transparent",
              color: "var(--tq-text)",
              fontSize: 15,
              lineHeight: 1.4
            }}
          />
          <button
            type="button"
            onClick={handleClose}
            aria-label="关闭快速跳转"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 28,
              height: 28,
              border: "none",
              borderRadius: "var(--tq-radius-pill)",
              background: "transparent",
              color: "var(--tq-text-muted)",
              cursor: "pointer",
              transition: "var(--tq-transition)"
            }}
          >
            <Dismiss20Regular aria-hidden style={{ width: 16, height: 16 }} />
          </button>
        </div>

        {(cliBusy || cliCode || cliError) && (
          <div
            className={cliError ? "tq-callout tq-callout-danger" : "tq-inner-surface"}
            role={cliError ? "alert" : "status"}
            aria-live="polite"
            style={{
              margin: "12px 14px 4px",
              padding: "12px 14px",
              display: "flex",
              flexDirection: "column",
              alignItems: "stretch",
              gap: 8,
              borderRadius: "var(--tq-radius-inner)",
              border: cliError ? undefined : "1px solid var(--tq-border-strong)",
              background: cliError ? undefined : "var(--tq-surface-subtle)"
            }}
          >
            {cliBusy && (
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                <Key20Regular aria-hidden style={{ width: 16, height: 16, color: "var(--tq-accent-text)" }} />
                <span>正在生成一次性登录码…</span>
              </div>
            )}

            {cliError && (
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 10,
                  fontSize: 13,
                  color: "var(--tq-pill-danger-fg)"
                }}
              >
                <div style={{ display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0 }}>
                  <ErrorCircle16Regular
                    aria-hidden
                    style={{ width: 16, height: 16, flexShrink: 0, marginTop: 2 }}
                  />
                  <span>{cliError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setCliError("")}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--tq-pill-danger-fg)",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                    flexShrink: 0
                  }}
                >
                  关闭提示
                </button>
              </div>
            )}

            {cliCode && (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap"
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 600 }}>
                    <CheckmarkCircle16Regular
                      aria-hidden
                      style={{ width: 16, height: 16, color: "var(--tq-pill-success-fg)" }}
                    />
                    <span>一次性命令行登录码</span>
                  </div>
                  <span className="tq-pill tq-pill-warning tq-tabular">
                    {cliRemainingSec}s 后自动清除
                  </span>
                </div>

                <div
                  className="mono tq-tabular"
                  data-testid="cmd-cli-code"
                  style={{
                    padding: "8px 10px",
                    borderRadius: 10,
                    background: "var(--tq-surface)",
                    border: "1px solid var(--tq-border)",
                    fontSize: 13,
                    overflowWrap: "anywhere",
                    userSelect: "all",
                    color: "var(--tq-text)"
                  }}
                >
                  {cliCode}
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                    fontSize: 12,
                    color: "var(--tq-text-secondary)"
                  }}
                >
                  <span>
                    仅供本人使用，兑换命令：<code className="mono">tongqi login --code-stdin</code>
                  </span>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      onClick={() => void handleCopyCliCode()}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "5px 11px",
                        borderRadius: "var(--tq-radius-pill)",
                        border: "1px solid var(--tq-border-strong)",
                        background: "var(--tq-surface)",
                        color: "var(--tq-text)",
                        fontSize: 12,
                        fontWeight: 500,
                        cursor: "pointer",
                        transition: "var(--tq-transition)"
                      }}
                    >
                      {cliCopied ? (
                        <>
                          <Checkmark16Regular
                            aria-hidden
                            style={{ width: 14, height: 14, color: "var(--tq-pill-success-fg)" }}
                          />
                          <span>已复制</span>
                        </>
                      ) : (
                        <>
                          <Copy16Regular aria-hidden style={{ width: 14, height: 14 }} />
                          <span>复制</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={clearCliState}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        padding: "5px 11px",
                        borderRadius: "var(--tq-radius-pill)",
                        border: "none",
                        background: "transparent",
                        color: "var(--tq-text-secondary)",
                        fontSize: 12,
                        cursor: "pointer",
                        transition: "var(--tq-transition)"
                      }}
                    >
                      隐藏
                    </button>
                  </div>
                </div>
                {copyError && (
                  <div style={{ fontSize: 12, color: "var(--tq-pill-warning-fg)" }}>{copyError}</div>
                )}
              </>
            )}
          </div>
        )}

        <div id="tq-cmd-listbox" role="listbox" aria-label="可用命令" className="tq-cmd-list">
          {groupedSections.length === 0 ? (
            <div
              style={{
                padding: "28px 16px",
                textAlign: "center",
                fontSize: 13,
                color: "var(--tq-text-muted)"
              }}
            >
              没有匹配「{query.trim()}」的页面、项目、任务或操作。
            </div>
          ) : (
            groupedSections.map((group) => (
              <div key={group.id} role="group" aria-label={group.label}>
                <div className="tq-cmd-group-label" aria-hidden="true">
                  {group.label}
                </div>
                {group.entries.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === activeIndex;
                  return (
                    <button
                      key={item.id}
                      id={`tq-cmd-opt-${item.id}`}
                      ref={(el) => {
                        itemRefs.current.set(item.id, el);
                      }}
                      type="button"
                      tabIndex={-1}
                      role="option"
                      aria-selected={isActive}
                      data-active={isActive ? "true" : "false"}
                      className="tq-cmd-item"
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={() => item.action()}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          color: isActive ? "var(--tq-accent-text)" : "var(--tq-text-secondary)",
                          flexShrink: 0
                        }}
                      >
                        {item.icon}
                      </span>
                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: "flex",
                          flexDirection: "column",
                          alignItems: "flex-start",
                          textAlign: "left",
                          gap: 1
                        }}
                      >
                        <span
                          style={{
                            fontSize: 13.5,
                            fontWeight: 500,
                            color: "var(--tq-text)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            maxWidth: "100%"
                          }}
                        >
                          {item.label}
                        </span>
                        {item.subtitle && (
                          <span
                            className="tq-tabular"
                            style={{
                              fontSize: 12,
                              color: "var(--tq-text-muted)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              maxWidth: "100%"
                            }}
                          >
                            {item.subtitle}
                          </span>
                        )}
                      </span>
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          flexShrink: 0
                        }}
                      >
                        {item.secondaryBadge && (
                          <span className="tq-pill tq-pill-brand">{item.secondaryBadge}</span>
                        )}
                        {item.badge && (
                          <span
                            className={`tq-pill tq-pill-${item.badgeVariant ?? "neutral"} tq-tabular`}
                          >
                            {item.badge}
                          </span>
                        )}
                        {isActive && (
                          <ArrowRight16Regular
                            aria-hidden
                            style={{ width: 14, height: 14, color: "var(--tq-text-muted)" }}
                          />
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            padding: "9px 14px",
            borderTop: "1px solid var(--tq-border)",
            fontSize: 12,
            color: "var(--tq-text-muted)"
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <kbd className="tq-kbd">↑↓</kbd> 选择
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <kbd className="tq-kbd">Enter</kbd> 执行
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <kbd className="tq-kbd">Esc</kbd> 关闭
            </span>
          </div>
          <span className="tq-tabular">{filteredItems.length} 项可用</span>
        </div>
      </div>
    </div>,
    document.body
  );
}
