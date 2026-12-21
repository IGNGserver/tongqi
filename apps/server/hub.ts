import type { DB } from "../../packages/database/db.ts";
import { approvedMember, trustedIdentity } from "../../packages/database/admissions.ts";
import { bindOwnerGuard } from "../../packages/database/migration.ts";
import type { AccessMode, HubMember, HubRole, MinRole } from "../../packages/protocol/access.ts";
import type { Context } from "../../packages/protocol/v1.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import { freshness } from "../../packages/github/directory.ts";

type ProjectRole = Context["project"]["role"];
type Settings = {
  mode: AccessMode;
  schemaPhase: "dual_read" | "new_only" | "rolled_back";
  legacyFallbackEnabled: boolean;
  onboardingComplete: boolean;
  updatedAt: number;
  updatedBy: string | null;
  policyEpoch: number;
};
export async function lockHub(db: DB, write = false): Promise<Settings> {
  const row = await db.one<Settings>(
    `SELECT hub_access_mode mode, onboarding_complete onboardingComplete,
     policy_epoch policyEpoch, legacy_fallback_enabled legacyFallbackEnabled,
     schema_phase schemaPhase, updated_at updatedAt, updated_by updatedBy
     FROM hub_access_settings WHERE singleton=1 FOR ${write ? "UPDATE" : "SHARE"}`,
  );
  ensure(row, "INTERNAL");
  return { ...row, legacyFallbackEnabled: !!row.legacyFallbackEnabled, onboardingComplete: !!row.onboardingComplete };
}

export async function lockRepo(db: DB, projectId: string) {
  await db.run("SELECT id FROM projects WHERE id=? FOR UPDATE", projectId);
  await db.run("SELECT project_id FROM repo_access_policies WHERE project_id=? FOR UPDATE", projectId);
}

export async function bumpPolicy(db: DB) {
  await db.run("UPDATE hub_access_settings SET policy_epoch=policy_epoch+1 WHERE singleton=1");
  await db.run(`UPDATE hub_policy SET epoch=epoch+1 WHERE singleton=1 AND EXISTS
    (SELECT 1 FROM hub_access_settings WHERE singleton=1 AND schema_phase='dual_read')`);
}

export async function accessAudit(
  db: DB, now: number, actorId: string | null, operation: string, detail: object,
  projectId: string | null = null, subjectId: string | null = null, githubId: number | null = null,
) {
  await db.run(
    `INSERT INTO hub_access_audit(sent_at,actor_user_id,operation,project_id,subject_user_id,subject_github_id,detail)
     VALUES (?,?,?,?,?,?,?)`,
    now, actorId, operation, projectId, subjectId, githubId, JSON.stringify(detail),
  );
}

export async function hubMember(db: DB, userId: string): Promise<HubMember | undefined> {
  const row = await db.one<HubMember>(
    `SELECT u.user_id userId,u.github_id githubId,u.login,
      COALESCE(h.role,CASE WHEN a.github_id IS NULL THEN 'user' ELSE 'owner' END) hubRole,
      (u.active AND COALESCE(h.enabled,1)) enabled
     FROM github_users u LEFT JOIN hub_members h ON h.user_id=u.user_id
     LEFT JOIN github_hub_admin a ON a.github_id=u.github_id
     JOIN hub_access_settings s ON s.singleton=1
     WHERE u.user_id=? AND (h.user_id IS NOT NULL OR
       (s.schema_phase='dual_read' AND s.legacy_fallback_enabled AND ${trustedIdentity})) FOR SHARE`,
    userId,
  );
  return row && { ...row, enabled: !!row.enabled };
}

// Caller holds the settings lock. Only implicit guests can be upgraded by a public login.
export async function enroll(db: DB, userId: string, now: number, bootstrap = false) {
  const settings = await lockHub(db, true);
  const existing = await db.one("SELECT 1 FROM hub_members WHERE user_id=?", userId);
  const old = await hubMember(db, userId);
  const role = bootstrap ? "owner" : old?.hubRole ?? (settings.mode === "public" ? "user" : "guest");
  // A role that only exists through dual-read trustedIdentity (legacy hub_users or
  // github_hub_admin) is legacy-derived and therefore implicit, so revoking the legacy
  // invitation can demote it again. Explicit site roles and the owner are preserved.
  const explicit = bootstrap || !!existing || old?.hubRole === "owner";
  await db.run(
    `INSERT INTO hub_members(user_id,role,explicit_role,created_at,updated_at,last_login_at)
     VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE last_login_at=?`,
    userId, role, Number(explicit), now, now, now, now,
  );
  if (bootstrap) {
    await db.run("UPDATE hub_members SET role='owner',explicit_role=1,updated_at=? WHERE user_id=?", now, userId);
  } else if (settings.mode === "public") {
    await db.run(`UPDATE hub_members SET role='user',updated_at=?
      WHERE user_id=? AND role='guest' AND explicit_role=0 AND enabled=1`, now, userId);
  }
  const member = await hubMember(db, userId);
  ensure(member, "INTERNAL");
  if (member.hubRole === "owner") await bindOwnerGuard(db);
  await db.run("UPDATE repo_access_entries SET user_id=? WHERE github_id=? AND user_id IS NULL", userId, member.githubId);
  const collabs = await db.rows<{ project_id: string; role: string }>(
    `SELECT c.project_id,c.role
     FROM github_repo_collaborators c
     JOIN github_projects g ON g.project_id=c.project_id AND g.status='active'
     WHERE c.github_id=?`,
    member.githubId,
  );
  for (const row of collabs) {
    await db.run(
      `INSERT INTO members(project_id,user_id,role) VALUES (?,?,?)
       ON DUPLICATE KEY UPDATE role=CASE WHEN role='owner' THEN role ELSE ? END`,
      row.project_id,
      userId,
      row.role,
      row.role,
    );
  }
  if (!old || old.hubRole !== member.hubRole || bootstrap)
    await accessAudit(db, now, userId, "hub.enroll", { before:old?.hubRole ?? null, after:member.hubRole }, null, userId);
  return member;
}

export const isSiteAdmin = (role: HubRole) => role === "hub_admin" || role === "owner";
export const canBind = (role: HubRole, mode: AccessMode) =>
  role === "owner" || (role !== "guest" && mode !== "private");
const ranks = { guest: 0, user: 1, hub_admin: 2, owner: 3 };

type AccessFacts = {
  bound: boolean; status: string; ownerId: number; projectRole: ProjectRole | null;
  blacklisted: boolean; whitelisted: boolean; collaborator?: boolean; minRole: MinRole;
};

export function evaluateRepoAccess(user: HubMember | undefined, repo: AccessFacts) {
  if (!user?.enabled) return { allowed: false, reason: "ACCOUNT_DISABLED" };
  if (!repo.bound || repo.status !== "active") return { allowed: false, reason: "REPO_UNAVAILABLE" };
  if (user.githubId === repo.ownerId || repo.projectRole === "owner" || repo.projectRole === "admin")
    return { allowed: true, reason: "REPO_OWNER_OR_ADMIN" };
  if (repo.blacklisted) return { allowed: false, reason: "REPO_BLACKLISTED" };
  if (repo.whitelisted) return { allowed: true, reason: "REPO_WHITELISTED" };
  if (repo.minRole === "whitelist_only") return { allowed: false, reason: "REPO_WHITELIST_REQUIRED" };
  if (repo.collaborator) return { allowed: true, reason: "REPO_COLLABORATOR" };
  if (ranks[user.hubRole] >= ranks[repo.minRole]) return { allowed: true, reason: "MIN_ROLE_MET" };
  return { allowed: false, reason: "HUB_ROLE_TOO_LOW" };
}

type RepoRow = Omit<AccessFacts, "bound" | "collaborator"> & {
  projectId: string; name: string; fullName: string; installationId: number;
  checkedAt: number; updatedAt: number | null; legacy: number; collaborator: number;
};

export async function repoDecisions(db: DB, user: HubMember, now: number, projectId?: string, mcp = false) {
  // A removed grant must not reappear on proof renewal. Explicit policies also supersede old proofs.
  const legacy = mcp ? "0" : `(rp.updated_by IS NULL AND m.role IS NOT NULL AND
    s.schema_phase='dual_read' AND s.legacy_fallback_enabled AND NOT EXISTS
    (SELECT 1 FROM hub_access_audit a WHERE a.project_id=g.project_id AND
      a.subject_github_id=u.github_id AND a.operation='repo.whitelist.remove')
    AND EXISTS (SELECT 1 FROM github_projects g ${approvedMember}
      WHERE g.project_id=p.id AND hp.expires>?))`;
  const rows = await db.rows<RepoRow>(
    `SELECT p.id projectId,p.name,g.repo fullName,g.status,g.account_id ownerId,
      g.installation_id installationId,g.checked_at checkedAt,m.role projectRole,
      COALESCE(rp.min_role,'whitelist_only') minRole,rp.updated_at updatedAt,
      (bl.github_id IS NOT NULL) blacklisted,(wl.github_id IS NOT NULL) whitelisted,(grc.github_id IS NOT NULL) collaborator,${legacy} legacy
     FROM projects p JOIN github_projects g ON g.project_id=p.id
     JOIN github_users u ON u.user_id=? JOIN hub_access_settings s ON s.singleton=1
     LEFT JOIN members m ON m.project_id=p.id AND m.user_id=u.user_id
     LEFT JOIN repo_access_policies rp ON rp.project_id=p.id
     LEFT JOIN repo_access_entries bl ON bl.project_id=p.id AND bl.github_id=u.github_id AND bl.list_kind='blacklist'
     LEFT JOIN repo_access_entries wl ON wl.project_id=p.id AND wl.github_id=u.github_id AND wl.list_kind='whitelist'
     LEFT JOIN github_repo_collaborators grc ON grc.project_id=p.id AND grc.github_id=u.github_id
     ${projectId ? "WHERE p.id=?" : ""} ORDER BY p.id FOR SHARE`,
    ...(mcp ? [] : [now]), user.userId, ...(projectId ? [projectId] : []),
  );
  return rows.map(row => {
    const isOwner = user.githubId === row.ownerId || row.projectRole === "owner";
    const manager = isOwner || row.projectRole === "admin";
    // Retired/unbound tombstones keep their UUID for a verified re-bind, but they
    // have no policy row (retireProject deletes it) and must not be manageable.
    // A paused repo that still has a policy is merely suspended/stale and remains
    // manageable by its managers/site admins.
    const retired = row.status === "transfer" || (row.updatedAt === null && row.status !== "active");
    const isStale = !(row.checkedAt > 0 && row.checkedAt > now - freshness);
    const status = isStale ? "paused" : row.status;
    const decision = evaluateRepoAccess(user, {
      ...row, bound:true, whitelisted:!!(row.whitelisted || row.legacy), collaborator:!!row.collaborator, status,
    });
    const role: ProjectRole = isOwner ? "owner" : row.projectRole ?? "developer";
    return { ...row, status, isStale, ...decision, role, bound:true, isOwner, manager, retired };
  });
}
export async function repoDecision(db: DB, user: HubMember, projectId: string, now: number, mcp = false) {
  return (await repoDecisions(db,user,now,projectId,mcp))[0] ?? {
    allowed:false, reason:"REPO_UNAVAILABLE", bound:false, role:"observer" as ProjectRole, name:"",
  };
}
