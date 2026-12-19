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
    label: "独占阻塞 (exclusive)",
    shortLabel: "独占阻塞",
    description: "活跃独占预约将阻止其他会话写入该资源",
    badgeColor: "danger"
  },
  contract: {
    rank: 4,
    label: "契约冲突 (contract)",
    shortLabel: "契约冲突",
    description: "多个任务触碰同一 API 或数据结构，须核对共享契约",
    badgeColor: "severe"
  },
  coordinate: {
    rank: 3,
    label: "符号/模块协调 (coordinate)",
    shortLabel: "需要协调",
    description: "触碰同一模块或符号，建议提前沟通边界",
    badgeColor: "warning"
  },
  warn: {
    rank: 2,
    label: "文件/目录重叠 (warn)",
    shortLabel: "重叠预警",
    description: "存在同文件或目录覆盖，并行开发前请留意合入顺序",
    badgeColor: "important"
  },
  related: {
    rank: 1,
    label: "同目录关联 (related)",
    shortLabel: "同目录关联",
    description: "位于同一目录范围，仅提醒参考，不阻断并行",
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
  unknown: { label: "检查未知", color: "subtle" },
  pending: { label: "检查运行中", color: "warning" },
  passed: { label: "检查通过", color: "success" },
  failed: { label: "检查失败", color: "danger" }
};

export const MERGE_META: Record<
  MergeState,
  { label: string; color: "informative" | "warning" | "success" }
> = {
  open: { label: "未合入", color: "informative" },
  waiting: { label: "等待前置合入", color: "warning" },
  merged: { label: "已合入", color: "success" }
};

export const ROLE_META: Record<Role, { label: string; description: string }> = {
  owner: { label: "所有者", description: "项目管理、全部成员与凭据管理、仓库登记与合入记录" },
  admin: { label: "管理员", description: "管理仓库集成、撤销他人 Agent、记录合入" },
  developer: { label: "开发者", description: "签发/撤销本人 Agent、开启会话并执行任务协作" },
  observer: { label: "观察者", description: "只读查看项目状态、任务、冲突与沟通记录" }
};

export const SCOPE_KIND_LABELS: Record<ScopeKind, string> = {
  file: "文件 (file)",
  dir: "目录 (dir)",
  module: "模块 (module)",
  api: "接口 (api)",
  schema: "数据结构 (schema)",
  exclusive: "独占资源 (exclusive)"
};

export const MESSAGE_KIND_META: Record<
  MessageKind,
  { label: string; color: "informative" | "warning" | "success" | "brand" }
> = {
  fyi: { label: "同步通知", color: "informative" },
  ask: { label: "协作提问", color: "warning" },
  reply: { label: "问题回复", color: "success" },
  decision: { label: "协作决策", color: "brand" }
};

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
