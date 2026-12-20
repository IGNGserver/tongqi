import type {
  Agent,
  AssignableRole,
  CheckState,
  ConflictLevel,
  MergeState,
  MessageKind,
  Role,
  Scope,
  ScopeKind,
  Session,
  Task,
  TaskProgress
} from "./protocol.ts";

export const HEARTBEAT_INTERVAL_MS = 30_000;
export const SESSION_OFFLINE_MS = 90_000;

/**
 * docs/v1.md: sessions heartbeat every 30s, expire offline after 90s,
 * and UI refreshes online/lease expiry by local clock without heartbeat spam.
 */
export function isSessionOnlineAt(session: Session, nowMs: number): boolean {
  if (!session.online) return false;
  const lastSeenMs = Date.parse(session.lastSeen);
  if (Number.isNaN(lastSeenMs)) return session.online;
  return nowMs - lastSeenMs < SESSION_OFFLINE_MS;
}

export function isTaskLeaseActiveAt(
  task: Task,
  sessionsById: ReadonlyMap<string, Session>,
  nowMs: number
): boolean {
  if (!task.leaseActive || !task.sessionId) return false;
  const holder = sessionsById.get(task.sessionId);
  if (!holder) return task.leaseActive;
  return isSessionOnlineAt(holder, nowMs);
}

export function formatRelativeTime(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.round((nowMs - ts) / 1000);
  if (diffSec < 5) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return formatUtcTime(iso);
}

export function formatUtcTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

export const CONFLICT_META: Record<
  ConflictLevel,
  {
    rank: number;
    label: string;
    shortLabel: string;
    description: string;
    badgeColor: "danger" | "severe" | "warning" | "important" | "informative";
  }
> = {
  exclusive: {
    rank: 5,
    label: "独占锁",
    shortLabel: "独占锁",
    description: "正在被独占修改，会阻止其他人同时保存",
    badgeColor: "danger"
  },
  contract: {
    rank: 4,
    label: "接口冲突",
    shortLabel: "接口冲突",
    description: "多个任务改到同一接口或数据结构，请先核对约定",
    badgeColor: "severe"
  },
  coordinate: {
    rank: 3,
    label: "需要协调",
    shortLabel: "需要协调",
    description: "改到同一模块，建议先和对方确认边界",
    badgeColor: "warning"
  },
  warn: {
    rank: 2,
    label: "重叠预警",
    shortLabel: "重叠预警",
    description: "改到同一文件或目录，请留意合并顺序",
    badgeColor: "important"
  },
  related: {
    rank: 1,
    label: "同目录关联",
    shortLabel: "同目录关联",
    description: "位于同一目录，仅作提醒，不影响同时开发",
    badgeColor: "informative"
  }
};

export const PROGRESS_META: Record<
  TaskProgress,
  { label: string; color: "brand" | "informative" | "danger" | "warning" | "success" }
> = {
  active: { label: "开发中", color: "brand" },
  testing: { label: "测试中", color: "informative" },
  blocked: { label: "已受阻", color: "danger" },
  review: { label: "待评审", color: "warning" },
  finished: { label: "开发完成", color: "success" }
};

export const CHECKS_META: Record<
  CheckState,
  { label: string; color: "subtle" | "warning" | "success" | "danger" }
> = {
  unknown: { label: "无检查", color: "subtle" },
  pending: { label: "检查中", color: "warning" },
  passed: { label: "检查通过", color: "success" },
  failed: { label: "检查失败", color: "danger" }
};

export const MERGE_META: Record<
  MergeState,
  { label: string; color: "informative" | "warning" | "success" }
> = {
  open: { label: "未合并", color: "informative" },
  waiting: { label: "等待前置", color: "warning" },
  merged: { label: "已合并", color: "success" }
};

export const ROLE_META: Record<Role, { label: string; description: string }> = {
  owner: { label: "所有者", description: "可管理项目成员、仓库、AI 工具连接并记录合并" },
  admin: { label: "管理员", description: "可管理仓库集成、停用 AI 工具连接并记录合并" },
  developer: { label: "开发者", description: "可开启协作、管理自己的 AI 工具连接并推进任务" },
  observer: { label: "观察者", description: "只读查看项目进展、改动冲突与团队结论" }
};

export const SCOPE_KIND_LABELS: Record<ScopeKind, string> = {
  file: "文件",
  dir: "目录",
  module: "模块",
  api: "接口",
  schema: "数据结构",
  exclusive: "独占锁"
};

export const MESSAGE_KIND_META: Record<
  MessageKind,
  { label: string; color: "informative" | "warning" | "success" | "brand" }
> = {
  fyi: { label: "同步一下", color: "informative" },
  ask: { label: "提问", color: "warning" },
  reply: { label: "回复", color: "success" },
  decision: { label: "拍板结论", color: "brand" }
};

export function conflictPillClass(level: ConflictLevel): string {
  if (level === "exclusive" || level === "contract") return "tq-pill tq-pill-danger";
  if (level === "coordinate" || level === "warn") return "tq-pill tq-pill-warning";
  return "tq-pill tq-pill-info";
}

export function progressPillClass(progress: TaskProgress): string {
  switch (progress) {
    case "active":
      return "tq-pill tq-pill-brand";
    case "testing":
      return "tq-pill tq-pill-info";
    case "blocked":
      return "tq-pill tq-pill-danger";
    case "review":
      return "tq-pill tq-pill-warning";
    case "finished":
      return "tq-pill tq-pill-success";
  }
}

export function checksPillClass(checks: CheckState): string {
  switch (checks) {
    case "passed":
      return "tq-pill tq-pill-success";
    case "failed":
      return "tq-pill tq-pill-danger";
    case "pending":
      return "tq-pill tq-pill-warning";
    case "unknown":
    default:
      return "tq-pill tq-pill-neutral";
  }
}

export function mergePillClass(merge: MergeState): string {
  switch (merge) {
    case "merged":
      return "tq-pill tq-pill-success";
    case "waiting":
      return "tq-pill tq-pill-warning";
    case "open":
    default:
      return "tq-pill tq-pill-info";
  }
}

export function messageKindPillClass(kind: MessageKind): string {
  switch (kind) {
    case "decision":
      return "tq-pill tq-pill-brand";
    case "ask":
      return "tq-pill tq-pill-warning";
    case "reply":
      return "tq-pill tq-pill-success";
    case "fyi":
    default:
      return "tq-pill tq-pill-info";
  }
}

export function rolePillClass(role: Role): string {
  if (role === "owner") return "tq-pill tq-pill-brand";
  if (role === "admin") return "tq-pill tq-pill-info";
  if (role === "observer") return "tq-pill tq-pill-neutral";
  return "tq-pill tq-pill-success";
}

const EVENT_TYPE_LABELS: Record<string, string> = {
  start_task: "新建了任务",
  claim_task: "认领了任务",
  report_progress: "更新了任务进度",
  update_scope: "更新了改动范围",
  handoff_task: "交接了任务",
  finish_task: "完成了开发",
  record_merge: "记录了已合并",
  set_dependencies: "调整了合并顺序",
  put_contract: "更新了接口约定",
  send_message: "发送了消息或结论",
  issue_agent: "新增了 AI 工具连接",
  revoke_agent: "停用了 AI 工具连接",
  issue_webhook: "开启了 Webhook",
  revoke_webhook: "停用了 Webhook",
  set_member: "更新了成员权限",
  add_repo: "接入了仓库"
};

export function describeEventType(type: string): string {
  if (type.startsWith("github.")) return "同步了 GitHub 状态";
  return EVENT_TYPE_LABELS[type] ?? "更新了项目动态";
}

export function canWriteCollaboration(role: Role): boolean {
  return role !== "observer";
}

export function canManageRepos(role: Role): boolean {
  return role === "owner" || role === "admin";
}

export function canRecordMerge(role: Role): boolean {
  return role === "owner" || role === "admin";
}

export function assignableRolesFor(actorRole: Role): AssignableRole[] {
  if (actorRole === "owner") return ["admin", "developer", "observer"];
  if (actorRole === "admin") return ["developer", "observer"];
  return [];
}

export function canModifyMember(actorRole: Role, targetRole: Role): boolean {
  if (targetRole === "owner") return false;
  if (actorRole === "owner") return true;
  if (actorRole === "admin") return targetRole === "developer" || targetRole === "observer";
  return false;
}

export function canRevokeAgent(actorRole: Role, actorUserId: string, agent: Agent): boolean {
  if (agent.revoked) return false;
  if (actorRole === "owner" || actorRole === "admin") return true;
  if (actorRole === "developer") return agent.userId === actorUserId;
  return false;
}

export function scopeKey(scope: Scope): string {
  return `${scope.repo}::${scope.kind}::${scope.path}::${scope.symbol ?? ""}`;
}

export interface ScopeDiff {
  matched: Scope[];
  plannedOnly: Scope[];
  unplannedActual: Scope[];
}

export function computeScopeDiff(planned: readonly Scope[], actual: readonly Scope[]): ScopeDiff {
  const plannedKeys = new Set(planned.map(scopeKey));
  const actualKeys = new Set(actual.map(scopeKey));

  const matched = actual.filter((s) => plannedKeys.has(scopeKey(s)));
  const plannedOnly = planned.filter((s) => !actualKeys.has(scopeKey(s)));
  const unplannedActual = actual.filter((s) => !plannedKeys.has(scopeKey(s)));

  return { matched, plannedOnly, unplannedActual };
}
