import { z } from "zod";

export const hubRole = z.enum(["guest", "user", "hub_admin", "owner"]);
export type HubRole = z.infer<typeof hubRole>;
export const mode = z.enum(["public", "approval", "private"]);
export type AccessMode = z.infer<typeof mode>;
export const minRole = z.enum(["whitelist_only", ...hubRole.options]);
export type MinRole = z.infer<typeof minRole>;
export const listKind = z.enum(["whitelist", "blacklist"]);
export const githubId = z.int().positive();
export const hubUser = z.strictObject({
  userId: z.uuid(), githubId, login: z.string().nullable(), hubRole, enabled: z.boolean(),
});
export type HubMember = z.infer<typeof hubUser>;
export const sessionInfo = z.strictObject({
  user: hubUser,
  capabilities: z.strictObject({
    canAddRepo: z.boolean(), canManageSite: z.boolean(), canTransferOwnership: z.boolean(),
    canManageSettings: z.boolean(), canCompleteOnboarding: z.boolean(),
  }),
  hubAccessMode: mode,
  onboarding: z.strictObject({ required: z.boolean(), complete: z.boolean(), stage: z.enum(["access_mode","complete"]) }),
  authorizedRepoCount: z.int().nonnegative(),
});
export type SessionInfo = z.infer<typeof sessionInfo>;

const write = z.strictObject({ requestId: z.uuid() });
const page = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});
const search = page.extend({ search: z.string().max(160).optional() });
export const restInput = {
  session: z.strictObject({}),
  onboarding: write.extend({ mode }),
  repos: search,
  repo: z.strictObject({}),
  updateRepoPrefs: z.strictObject({
    pinned: z.boolean().optional(),
    remark: z.string().trim().max(120).optional(),
  }).refine(b => b.pinned !== undefined || b.remark !== undefined),
  usage: page,
  tokens: page,
  createToken: write.extend({
    scope: z.enum(["user","repo"]), label: z.string().trim().min(1).max(120),
    projectId: z.uuid().optional(), expiresAt: z.iso.datetime({offset:true}).optional(),
  }).refine(b => (b.scope === "repo") === !!b.projectId),
  rotate: write,
  revoke: write,
  mine: search,
  syncRepos: write,
  bind: write.extend({
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).max(160).toLowerCase(),
    installationId: githubId, repositoryId: githubId,
  }),
  policy: write.extend({ minRole }),
  entries: page.extend({ listKind }),
  add: write.extend({ listKind, githubId }),
  remove: write,
  start: write,
  callback: write.extend({ state:z.string().regex(/^[\w-]{43}$/), code:z.string().min(1).max(512) }),
  mode: z.strictObject({}),
  setMode: write.extend({ mode }),
  users: page.extend({
    q: z.string().max(100).optional(), role: hubRole.optional(), enabled:z.enum(["true","false"]).optional(),
  }),
  role: write.extend({ role: hubRole.exclude(["owner"]) }),
  status: write.extend({ enabled:z.boolean() }),
  deleteUser: write,
  transfer: write.extend({ targetUserId:z.uuid() }),
  settings: z.strictObject({}),
  setSettings: write.extend({ settings:z.strictObject({
    siteName:z.string().trim().min(1).max(80).optional(),
    legacyFallbackEnabled:z.boolean().optional(),
  }).refine(s => Object.keys(s).length > 0) }),
  migration: z.strictObject({}),
  reconcile: write,
  cutover: write,
  rollback: write,
};
export type RestRequest = {
  [K in keyof typeof restInput]: { op: K; body: z.output<(typeof restInput)[K]> }
}[keyof typeof restInput];

export const accessErrors = [
  "ACCOUNT_DISABLED","INVALID_MODE","OWNER_REQUIRED","ONBOARDING_CLOSED","INVALID_CURSOR",
  "REPO_ACCESS_DENIED","REPO_NOT_FOUND","TOKEN_NOT_FOUND","MODE_REPO_ADD_FORBIDDEN",
  "GITHUB_OWNER_REQUIRED","REPO_ALREADY_BOUND","REPO_POLICY_FORBIDDEN","INVALID_GITHUB_ID",
  "ENTRY_EXISTS","ENTRY_NOT_FOUND","SITE_ADMIN_REQUIRED","OWNER_DEMOTION_FORBIDDEN",
  "OWNER_DISABLE_FORBIDDEN","OWNER_DELETE_FORBIDDEN","MIGRATION_NOT_READY","GITHUB_UNAVAILABLE",
  "OAUTH_STATE_INVALID","OAUTH_EXPIRED","OAUTH_DIRECTORY_CHANGED",
  "MCP_TOKEN_REVOKED","MCP_TOKEN_EXPIRED","MCP_ACCOUNT_DISABLED","MCP_REPO_UNAVAILABLE",
  "MCP_REPO_ACCESS_REVOKED","MCP_REPO_BLACKLISTED","MCP_ROLE_TOO_LOW","MCP_SESSION_REQUIRED",
] as const;

export const routes = {
  session:"GET /v1/session",
  onboarding:"POST /v1/onboarding/access-mode",
  repos:"GET /v1/repos",
  repo:"GET /v1/repos/:projectId",
  updateRepoPrefs:"PUT /v1/repos/:projectId/prefs",
  usage:"GET /v1/settings/usage",
  tokens:"GET /v1/settings/mcp/tokens",
  createToken:"POST /v1/settings/mcp/tokens",
  rotate:"POST /v1/settings/mcp/tokens/:tokenId/rotate",
  revoke:"DELETE /v1/settings/mcp/tokens/:tokenId",
  mine:"GET /v1/my/repos",
  syncRepos:"POST /v1/my/repos/sync",
  bind:"POST /v1/my/repos",
  policy:"PATCH /v1/my/repos/:projectId/policy",
  entries:"GET /v1/my/repos/:projectId/allowlist",
  add:"POST /v1/my/repos/:projectId/allowlist",
  remove:"DELETE /v1/my/repos/:projectId/allowlist/:listKind/:githubId",
  start:"POST /v1/my/repos/:projectId/github-app/start",
  callback:"POST /v1/my/repos/:projectId/github-app/callback",
  mode:"GET /v1/site/access-mode",
  setMode:"PATCH /v1/site/access-mode",
  users:"GET /v1/site/users",
  role:"PATCH /v1/site/users/:userId/role",
  status:"PATCH /v1/site/users/:userId/status",
  deleteUser:"DELETE /v1/site/users/:userId",
  transfer:"POST /v1/site/ownership/transfer",
  settings:"GET /v1/site/settings",
  setSettings:"PATCH /v1/site/settings",
  migration:"GET /v1/site/migration",
  reconcile:"POST /v1/site/migration/reconcile",
  cutover:"POST /v1/site/migration/cutover",
  rollback:"POST /v1/site/migration/rollback",
} satisfies Record<RestRequest["op"],string>;

const obj = z.strictObject;
const id = z.uuid();
const ms = z.int().nonnegative();
const iso = z.iso.datetime();
const nextCursor = z.string().nullable();
const ok = obj({ok:z.literal(true)});
const policy = obj({minRole});
const repo = obj({
  projectId:id, fullName:z.string(), status:z.enum(["active","paused","transfer"]),
  hubAccess: obj({
    allowed:z.boolean(),
    reason:z.enum(["REPO_OWNER_OR_ADMIN","REPO_UNAVAILABLE","REPO_BLACKLISTED","REPO_WHITELISTED","REPO_COLLABORATOR",
      "REPO_WHITELIST_REQUIRED","MIN_ROLE_MET","HUB_ROLE_TOO_LOW","ACCOUNT_DISABLED"]),
    role:hubRole,relation:z.enum(["owner","admin","developer","observer","none"]),
  }),
  github:obj({ownerId:githubId,installationId:githubId}),
  stale:z.boolean().optional(),
  prefs:obj({pinned:z.boolean(),remark:z.string()}).optional(),
});
const detail = repo.extend({
  policy, isOwner:z.boolean(),capabilities:obj({canManagePolicy:z.boolean(),canManageApp:z.boolean()}),
});
const entry = obj({githubId,userId:id.nullable(),login:z.string().nullable(),listKind,createdAt:ms});
const tokenInfo = obj({
  tokenId:id, scope:z.enum(["user","repo"]),projectId:id.nullable(),createdAt:iso,expiresAt:iso.nullable(),
});
const tokens = obj({
  tokens:tokenInfo.extend({label:z.string(),lastUsedAt:iso.nullable(),revoked:z.boolean()}).array(),nextCursor,
});
// Retries return only metadata. Secret material is never part of a stored receipt.
const minted = tokenInfo.extend({token:z.string().min(32).optional()});
const modeInfo = obj({mode,onboardingComplete:z.boolean(),updatedAt:ms,updatedBy:id.nullable()});
const schemaPhase = z.enum(["dual_read","new_only","rolled_back"]);
const settings = obj({
  topLevel:obj({siteName:z.string().optional()}),
  legacy:obj({
    fallbackEnabled:z.boolean(),schemaPhase,legacyTables:z.string().array(),
    envFlags:obj({bootstrapConfigured:z.boolean(),appConfigured:z.boolean()}),
  }),
});
const counts = obj({
  owners:ms,members:ms,policies:ms,whitelist:ms,githubUsers:ms,missingUsers:ms,boundProjects:ms,
  missingPolicies:ms,activeProofs:ms,missingWhitelist:ms,
});
const report = obj({equivalent:z.boolean(),counts,reportId:id});
export const restOutput = {
  session:sessionInfo,
  onboarding:obj({mode,onboarding:obj({complete:z.literal(true),completedAt:ms})}),
  repos:obj({
    repos:repo.array(),nextCursor,
    staleRepoCount:z.int().nonnegative().optional(),
    emptyState:obj({show:z.boolean(),code:z.literal("NO_AUTHORIZED_REPOS"),title:z.string(),
      body:z.string(),primaryAction:z.literal("ADD_REPO").nullable()}),
  }),
  repo:detail,
  updateRepoPrefs:obj({projectId:id,pinned:z.boolean(),remark:z.string(),updatedAt:ms}),
  usage:tokens.extend({
    mcpEndpoint:z.literal("/mcp"),
    effectiveRepos:obj({projectId:id,fullName:z.string(),reason:repo.shape.hubAccess.shape.reason}).array(),
  }),
  tokens,
  createToken:minted,
  rotate:minted.extend({revokedAt:iso}),
  revoke:ok.extend({revokedAt:iso}),
  mine:obj({repos:detail.array(),nextCursor}),
  syncRepos:obj({
    bound:obj({projectId:id,repo:z.string(),status:z.enum(["active","paused"]),policy}).array(),
    alreadyBoundCount:ms,
  }),
  bind:obj({projectId:id,repo:z.string(),status:z.enum(["active","paused"]),policy}),
  policy:policy.extend({projectId:id,updatedAt:ms}),
  entries:obj({entries:entry.array(),nextCursor}),
  add:obj({entry}),
  remove:ok,
  start:obj({state:z.string().length(43),authorizeUrl:z.url(),expiresAt:iso}),
  callback:obj({linkId:id,repo:z.string(),installationId:githubId,repositoryId:githubId,syncedAt:iso.nullable()}),
  mode:modeInfo,
  setMode:modeInfo,
  users:obj({
    users:hubUser.extend({authorizedRepoCount:ms,lastLoginAt:ms.nullable()}).array(),nextCursor,
  }),
  role:obj({userId:id,hubRole}),
  status:obj({userId:id,enabled:z.boolean()}),
  deleteUser:ok,
  transfer:obj({ownerUserId:id,targetUserId:id,transferredAt:ms}),
  settings,setSettings:settings,
  migration:obj({
    schemaPhase,legacyFallbackEnabled:z.boolean(),counts,canCutover:z.boolean(),rollbackNotes:z.string(),
    lastRun:report.extend({sentAt:ms,epoch:ms}).nullable(),
  }),
  reconcile:report,
  cutover:obj({schemaPhase:z.literal("new_only"),cutoverAt:ms}),
  rollback:obj({schemaPhase:z.literal("dual_read"),rolledBackAt:ms}),
} satisfies Record<keyof typeof restInput,z.ZodType>;
export type RestResponse<K extends keyof typeof restOutput> = z.output<(typeof restOutput)[K]>;
