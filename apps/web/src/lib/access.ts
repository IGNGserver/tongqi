import type {
  AccessMode,
  HubMember,
  HubRole,
  MinRole,
  RestResponse,
  SessionInfo
} from "@tongqi/protocol/access";
import { callRest, type CallOptions } from "./api.ts";

export type { AccessMode, HubMember, HubRole, MinRole, RestResponse, SessionInfo };
export type ListKind = "whitelist" | "blacklist";
export type AuthorizedRepo = RestResponse<"repos">["repos"][number];
export type RepoPrefs = NonNullable<AuthorizedRepo["prefs"]>;
export type ManagedRepo = RestResponse<"mine">["repos"][number];
export type RepoAccessReason = AuthorizedRepo["hubAccess"]["reason"];
export type AllowlistEntry = RestResponse<"entries">["entries"][number];
export type McpTokenMetadata = RestResponse<"tokens">["tokens"][number];
export type SiteUser = RestResponse<"users">["users"][number];
export type SchemaPhase = RestResponse<"migration">["schemaPhase"];

export const HUB_ROLES: readonly HubRole[] = ["guest", "user", "hub_admin", "owner"];
export const ACCESS_MODES: readonly AccessMode[] = ["public", "approval", "private"];
export const MIN_ROLES: readonly MinRole[] = [
  "whitelist_only",
  "guest",
  "user",
  "hub_admin",
  "owner"
];

export const HUB_ROLE_META: Record<
  HubRole,
  { label: string; description: string; shortDesc: string }
> = {
  guest: {
    label: "访客",
    shortDesc: "默认登录后身份，仅可访问获授权仓库",
    description: "可登录并进入首页，查看获仓库规则允许的仓库；不可主动添加新仓库"
  },
  user: {
    label: "普通用户",
    shortDesc: "可协作并在允许模式下添加自己的仓库",
    description: "在公开或审批模式下可添加自己拥有的 GitHub 仓库，并参与获授权仓库协作"
  },
  hub_admin: {
    label: "中枢管理员",
    shortDesc: "管理访问模式、用户与仓库策略",
    description: "可管理站点访问模式、非站长角色、仓库策略与迁移对账；不可降级或转让站长"
  },
  owner: {
    label: "站长",
    shortDesc: "站点唯一最高管理员，不可降级",
    description: "在任意模式下均可绑定仓库，管理所有顶级设置与迁移切换，并可转让站长身份"
  }
};

export function hubRolePillClass(role: HubRole): string {
  switch (role) {
    case "owner":
      return "tq-pill tq-pill-brand";
    case "hub_admin":
      return "tq-pill tq-pill-info";
    case "user":
      return "tq-pill tq-pill-success";
    case "guest":
    default:
      return "tq-pill tq-pill-neutral";
  }
}

export const ACCESS_MODE_META: Record<
  AccessMode,
  {
    label: string;
    shortBadge: string;
    description: string;
    newLoginSummary: string;
    repoAddSummary: string;
  }
> = {
  public: {
    label: "公开模式",
    shortBadge: "开放注册",
    description: "适合公开社区或团队内部开放协作，GitHub 登录后即可使用并接入自己的仓库。",
    newLoginSummary: "新登录默认成为「普通用户」",
    repoAddSummary: "普通用户 / 中枢管理员 / 站长可添加自己的仓库"
  },
  approval: {
    label: "审批模式",
    shortBadge: "默认推荐",
    description: "任何 GitHub 账号均可登录进入首页，默认是访客，经管理员升权后可添加仓库。",
    newLoginSummary: "新登录默认成为「访客」",
    repoAddSummary: "普通用户及以上可添加自己的仓库"
  },
  private: {
    label: "纯私有",
    shortBadge: "严格管控",
    description: "仅站长可绑定新仓库。已登录用户仍可进入首页，但仅能访问获授权的仓库。",
    newLoginSummary: "新登录默认成为「访客」",
    repoAddSummary: "仅「站长」可绑定新仓库"
  }
};

export function accessModePillClass(accessMode: AccessMode): string {
  switch (accessMode) {
    case "public":
      return "tq-pill tq-pill-success";
    case "approval":
      return "tq-pill tq-pill-info";
    case "private":
    default:
      return "tq-pill tq-pill-warning";
  }
}

export const MIN_ROLE_META: Record<MinRole, { label: string; description: string }> = {
  whitelist_only: {
    label: "仅白名单可访问",
    description: "除仓库所有者/管理员外，仅白名单内的账号可访问"
  },
  guest: {
    label: "访客及以上（所有已登录用户）",
    description: "所有未停用且不在黑名单内的已登录账号均可访问"
  },
  user: {
    label: "普通用户及以上",
    description: "普通用户、中枢管理员与站长可访问（访客需加入白名单）"
  },
  hub_admin: {
    label: "中枢管理员及以上",
    description: "仅中枢管理员与站长（或白名单账号）可访问"
  },
  owner: {
    label: "仅站长",
    description: "除仓库所有者/管理员与白名单账号外，仅站长可访问"
  }
};

export const ACCESS_REASON_META: Record<
  RepoAccessReason,
  { label: string; tone: "brand" | "success" | "info" | "warning" | "danger" | "neutral" }
> = {
  REPO_OWNER_OR_ADMIN: { label: "仓库所有者/管理员", tone: "brand" },
  REPO_WHITELISTED: { label: "白名单授权", tone: "success" },
  REPO_COLLABORATOR: { label: "GitHub 仓库协作者", tone: "success" },
  MIN_ROLE_MET: { label: "满足最低角色层级", tone: "info" },
  REPO_BLACKLISTED: { label: "黑名单拦截", tone: "danger" },
  REPO_WHITELIST_REQUIRED: { label: "需加入白名单", tone: "warning" },
  HUB_ROLE_TOO_LOW: { label: "角色层级不足", tone: "warning" },
  REPO_UNAVAILABLE: { label: "仓库暂不可用", tone: "neutral" },
  ACCOUNT_DISABLED: { label: "账号已停用", tone: "danger" }
};

export function accessReasonPillClass(reason: RepoAccessReason): string {
  switch (reason) {
    case "REPO_OWNER_OR_ADMIN":
      return "tq-pill tq-pill-brand";
    case "REPO_WHITELISTED":
    case "REPO_COLLABORATOR":
      return "tq-pill tq-pill-success";
    case "MIN_ROLE_MET":
      return "tq-pill tq-pill-info";
    case "REPO_BLACKLISTED":
    case "ACCOUNT_DISABLED":
      return "tq-pill tq-pill-danger";
    case "REPO_WHITELIST_REQUIRED":
    case "HUB_ROLE_TOO_LOW":
      return "tq-pill tq-pill-warning";
    case "REPO_UNAVAILABLE":
    default:
      return "tq-pill tq-pill-neutral";
  }
}

export const SCHEMA_PHASE_META: Record<SchemaPhase, { label: string; pill: string }> = {
  dual_read: { label: "双读兼容", pill: "tq-pill tq-pill-info" },
  new_only: { label: "仅新模型", pill: "tq-pill tq-pill-success" },
  rolled_back: { label: "已回滚", pill: "tq-pill tq-pill-warning" }
};

export const REPO_STATUS_META: Record<AuthorizedRepo["status"], { label: string; pill: string }> = {
  active: { label: "正常", pill: "tq-pill tq-pill-success" },
  paused: { label: "已暂停", pill: "tq-pill tq-pill-warning" },
  transfer: { label: "待确认转移", pill: "tq-pill tq-pill-info" }
};

export const PRECEDENCE_STEPS = [
  { key: "blacklist", label: "黑名单", note: "优先拦截（仓库所有者/管理员除外）" },
  { key: "whitelist", label: "白名单", note: "优先放行（含访客）" },
  { key: "minRole", label: "最低角色层级", note: "按中枢角色兜底判定" }
] as const;

// ---- 6.1 Session, dashboard & onboarding ----

export function getSession(options?: CallOptions) {
  return callRest<RestResponse<"session">>({
    method: "GET",
    path: "/v1/session",
    options
  });
}

export function completeAccessModeOnboarding(
  accessMode: AccessMode,
  requestId: string,
  options?: CallOptions
) {
  return callRest<RestResponse<"onboarding">>({
    method: "POST",
    path: "/v1/onboarding/access-mode",
    body: { mode: accessMode, requestId },
    options
  });
}

export function listAuthorizedRepos(
  query: { limit?: number; cursor?: string; search?: string } = {},
  options?: CallOptions
) {
  return callRest<RestResponse<"repos">>({
    method: "GET",
    path: "/v1/repos",
    query,
    options
  });
}

export function getAuthorizedRepo(projectId: string, options?: CallOptions) {
  return callRest<RestResponse<"repo">>({
    method: "GET",
    path: `/v1/repos/${projectId}`,
    options
  });
}

export function updateRepoPrefs(
  projectId: string,
  patch: { pinned?: boolean; remark?: string },
  options?: CallOptions
) {
  return callRest<RestResponse<"updateRepoPrefs">>({
    method: "PUT",
    path: `/v1/repos/${projectId}/prefs`,
    body: patch,
    options
  });
}

// ---- 6.2 Usage Settings & MCP tokens ----

export function getUsageSettings(
  query: { limit?: number; cursor?: string } = {},
  options?: CallOptions
) {
  return callRest<RestResponse<"usage">>({
    method: "GET",
    path: "/v1/settings/usage",
    query,
    options
  });
}

export function listMcpTokens(
  query: { limit?: number; cursor?: string } = {},
  options?: CallOptions
) {
  return callRest<RestResponse<"tokens">>({
    method: "GET",
    path: "/v1/settings/mcp/tokens",
    query,
    options
  });
}

export function createMcpToken(
  payload: {
    scope: "user" | "repo";
    projectId?: string;
    label: string;
    expiresAt?: string;
    requestId: string;
  },
  options?: CallOptions
) {
  return callRest<RestResponse<"createToken">>({
    method: "POST",
    path: "/v1/settings/mcp/tokens",
    body: payload,
    options
  });
}

export function rotateMcpToken(tokenId: string, requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"rotate">>({
    method: "POST",
    path: `/v1/settings/mcp/tokens/${tokenId}/rotate`,
    body: { requestId },
    options
  });
}

export function revokeMcpToken(tokenId: string, requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"revoke">>({
    method: "DELETE",
    path: `/v1/settings/mcp/tokens/${tokenId}`,
    body: { requestId },
    options
  });
}

// ---- 6.3 My Repos & Repo Access Rules ----

export function listMyRepos(
  query: { limit?: number; cursor?: string; search?: string } = {},
  options?: CallOptions
) {
  return callRest<RestResponse<"mine">>({
    method: "GET",
    path: "/v1/my/repos",
    query,
    options
  });
}

export function bindMyRepo(
  payload: { repo: string; installationId: number; repositoryId: number; requestId: string },
  options?: CallOptions
) {
  return callRest<RestResponse<"bind">>({
    method: "POST",
    path: "/v1/my/repos",
    body: payload,
    options
  });
}

export function syncMyRepos(requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"syncRepos">>({
    method: "POST",
    path: "/v1/my/repos/sync",
    body: { requestId },
    options
  });
}

export function updateRepoPolicy(
  projectId: string,
  minRole: MinRole,
  requestId: string,
  options?: CallOptions
) {
  return callRest<RestResponse<"policy">>({
    method: "PATCH",
    path: `/v1/my/repos/${projectId}/policy`,
    body: { minRole, requestId },
    options
  });
}

export function listRepoAllowlist(
  projectId: string,
  query: { listKind: ListKind; limit?: number; cursor?: string },
  options?: CallOptions
) {
  return callRest<RestResponse<"entries">>({
    method: "GET",
    path: `/v1/my/repos/${projectId}/allowlist`,
    query,
    options
  });
}

export function addRepoAllowlistEntry(
  projectId: string,
  payload: { listKind: ListKind; githubId: number; requestId: string },
  options?: CallOptions
) {
  return callRest<RestResponse<"add">>({
    method: "POST",
    path: `/v1/my/repos/${projectId}/allowlist`,
    body: payload,
    options
  });
}

export function removeRepoAllowlistEntry(
  projectId: string,
  listKind: ListKind,
  githubId: number,
  requestId: string,
  options?: CallOptions
) {
  return callRest<RestResponse<"remove">>({
    method: "DELETE",
    path: `/v1/my/repos/${projectId}/allowlist/${listKind}/${githubId}`,
    body: { requestId },
    options
  });
}

export function startRepoGithubApp(projectId: string, requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"start">>({
    method: "POST",
    path: `/v1/my/repos/${projectId}/github-app/start`,
    body: { requestId },
    options
  });
}

export function callbackRepoGithubApp(
  projectId: string,
  payload: { state: string; code: string; requestId: string },
  options?: CallOptions
) {
  return callRest<RestResponse<"callback">>({
    method: "POST",
    path: `/v1/my/repos/${projectId}/github-app/callback`,
    body: payload,
    options
  });
}

// ---- 6.4 Site Administration ----

export function getSiteAccessMode(options?: CallOptions) {
  return callRest<RestResponse<"mode">>({
    method: "GET",
    path: "/v1/site/access-mode",
    options
  });
}

export function setSiteAccessMode(accessMode: AccessMode, requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"setMode">>({
    method: "PATCH",
    path: "/v1/site/access-mode",
    body: { mode: accessMode, requestId },
    options
  });
}

export function listSiteUsers(
  query: {
    q?: string;
    role?: HubRole;
    enabled?: "true" | "false";
    limit?: number;
    cursor?: string;
  } = {},
  options?: CallOptions
) {
  return callRest<RestResponse<"users">>({
    method: "GET",
    path: "/v1/site/users",
    query,
    options
  });
}

export function updateSiteUserRole(
  userId: string,
  role: Exclude<HubRole, "owner">,
  requestId: string,
  options?: CallOptions
) {
  return callRest<RestResponse<"role">>({
    method: "PATCH",
    path: `/v1/site/users/${userId}/role`,
    body: { role, requestId },
    options
  });
}

export function updateSiteUserStatus(
  userId: string,
  enabled: boolean,
  requestId: string,
  options?: CallOptions
) {
  return callRest<RestResponse<"status">>({
    method: "PATCH",
    path: `/v1/site/users/${userId}/status`,
    body: { enabled, requestId },
    options
  });
}

export function deleteSiteUser(userId: string, requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"deleteUser">>({
    method: "DELETE",
    path: `/v1/site/users/${userId}`,
    body: { requestId },
    options
  });
}

export function transferSiteOwnership(
  targetUserId: string,
  requestId: string,
  options?: CallOptions
) {
  return callRest<RestResponse<"transfer">>({
    method: "POST",
    path: "/v1/site/ownership/transfer",
    body: { targetUserId, requestId },
    options
  });
}

export function getSiteSettings(options?: CallOptions) {
  return callRest<RestResponse<"settings">>({
    method: "GET",
    path: "/v1/site/settings",
    options
  });
}

export function updateSiteSettings(
  settings: { siteName?: string; legacyFallbackEnabled?: boolean },
  requestId: string,
  options?: CallOptions
) {
  return callRest<RestResponse<"setSettings">>({
    method: "PATCH",
    path: "/v1/site/settings",
    body: { settings, requestId },
    options
  });
}

export function getSiteMigration(options?: CallOptions) {
  return callRest<RestResponse<"migration">>({
    method: "GET",
    path: "/v1/site/migration",
    options
  });
}

export function reconcileSiteMigration(requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"reconcile">>({
    method: "POST",
    path: "/v1/site/migration/reconcile",
    body: { requestId },
    options
  });
}

export function cutoverSiteMigration(requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"cutover">>({
    method: "POST",
    path: "/v1/site/migration/cutover",
    body: { requestId },
    options
  });
}

export function rollbackSiteMigration(requestId: string, options?: CallOptions) {
  return callRest<RestResponse<"rollback">>({
    method: "POST",
    path: "/v1/site/migration/rollback",
    body: { requestId },
    options
  });
}
