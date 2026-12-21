import type { DB } from "../../packages/database/db.ts";
import type { Admission } from "../../packages/github/directory.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import type { Call } from "./tasks.ts";
import { release, securityLog, syncMember } from "./access.ts";
import { accessAudit, lockHub, lockRepo } from "./hub.ts";

export type AdmissionCall = Extract<Call, { op: "set_hub_user" | "set_hub_repository" }>;

export async function approved(db: DB, appId: number, githubId?: number) {
  return db.rows<Admission>(
    `SELECT r.installation_id installationId,r.account_id ownerId,r.repo_id repoId
     FROM hub_repositories r WHERE r.app_id=? AND (? IS NULL OR EXISTS (
       SELECT 1 FROM hub_users h WHERE h.account_id=r.account_id AND h.github_id=?))
     ORDER BY r.repo_id`,
    appId,
    githubId ?? null,
    githubId ?? null,
  );
}

// The caller holds the directory lock. Lock projects in the same order as scans.
export async function removeUser(
  db: DB,
  githubId: number,
  now: number,
  ownerId?: number,
  actor: string | null = null,
) {
  const legacy = (await lockHub(db)).schemaPhase !== "new_only";
  const user = await db.one<{ user_id: string }>(
    "SELECT user_id FROM github_users WHERE github_id=?",
    githubId,
  );
  // Revoking a legacy invitation always drops the imported proof grants for that
  // account, including pending numeric IDs that never logged in (no github_users row).
  if (ownerId) {
    await db.run("DELETE FROM hub_users WHERE github_id=? AND account_id=?", githubId, ownerId);
    await db.run(
      `DELETE FROM repo_access_entries WHERE github_id=? AND list_kind='whitelist'
       AND created_by IS NULL AND project_id IN (SELECT project_id FROM github_projects WHERE account_id=?)`,
      githubId,
      ownerId,
    );
  }
  if (!user) return;
  const rows = await db.rows<{ project_id: string; role: "admin" | "developer" | "owner" | "observer" }>(
    `SELECT m.project_id,m.role FROM members m LEFT JOIN github_projects g ON g.project_id=m.project_id
     WHERE m.user_id=? AND (? IS NULL OR g.account_id=?) ORDER BY m.project_id`,
    user.user_id,
    ownerId ?? null,
    ownerId ?? null,
  );
  for (const m of rows) {
    await lockRepo(db, m.project_id);
    // Revoking an invitation cannot rewrite a verified GitHub relationship.
    if (ownerId) await release(db, m.project_id, user.user_id);
    else await syncMember(db, m.project_id, user.user_id, m.role, null, now);
  }
  // Authorize locks the project before reading invitations and proofs.
  if (
    ownerId &&
    (await db.one(
      "SELECT github_id FROM hub_users WHERE github_id=? UNION ALL SELECT github_id FROM github_hub_admin WHERE github_id=?",
      githubId,
      githubId,
    ))
  )
    return;
  if (!ownerId) {
    await db.run("UPDATE github_users SET active=0 WHERE user_id=?", user.user_id);
    await db.run(
      "UPDATE hub_mcp_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL",
      now,
      user.user_id,
    );
  } else {
    // The legacy invitation was the only source of an implicit legacy-derived `user`
    // tier (backfill or set_hub_user allow=true). Explicit site roles are never demoted.
    const member = await db.one<{ role: string; explicit_role: number }>(
      "SELECT role,explicit_role FROM hub_members WHERE user_id=? FOR UPDATE",
      user.user_id,
    );
    if (member?.role === "user" && !member.explicit_role) {
      await db.run("UPDATE hub_members SET role='guest',updated_at=? WHERE user_id=?", now, user.user_id);
      await accessAudit(
        db,
        now,
        actor,
        "site.role",
        { before: "user", after: "guest", reason: "legacy.invite.revoked" },
        null,
        user.user_id,
      );
    }
  }
  await db.run("DELETE FROM credentials WHERE user_id=?", user.user_id);
  if (legacy) await db.run("DELETE FROM hub_proofs WHERE github_id=?", githubId);
}

export async function retireProject(db: DB, key: string, now: number) {
  const members = await db.rows<{ user_id: string; role: Parameters<typeof syncMember>[3] }>(
    "SELECT user_id,role FROM members WHERE project_id=? FOR UPDATE",
    key,
  );
  for (const m of members) await syncMember(db, key, m.user_id, m.role, null, now);
  await db.run("DELETE FROM github_repo_collaborators WHERE project_id=?", key);
  await db.run("DELETE FROM repo_access_entries WHERE project_id=?", key);
  await db.run("DELETE FROM repo_access_policies WHERE project_id=?", key);
  // Logical unbinding retains a tombstone for MCP_REPO_UNAVAILABLE. A physical
  // project deletion removes these rows via the foreign key.
  await db.run(
    "UPDATE hub_mcp_tokens SET revoked_at=?,generation=-1 WHERE project_id=? AND revoked_at IS NULL",
    now,
    key,
  );
  await db.run("DELETE FROM github_hooks WHERE project_id=?", key);
  await db.run("DELETE FROM github_app_states WHERE project_id=?", key);
  await db.run("DELETE FROM github_app_links WHERE project_id=?", key);
  await db.run("DELETE FROM credentials WHERE project_id=?", key);
  await db.run("UPDATE agents SET revoked=1 WHERE project_id=?", key);
  await db.run("UPDATE sessions SET revoked=1 WHERE project_id=?", key);
}

// Called only by an authenticated human hub administrator under the directory lock.
export async function changeAdmission(db: DB, appId: number, actor: string, c: AdmissionCall, now: number) {
  const { allow, ownerId } = c.body;
  let before = false;
  let project: string | null = null;
  if (c.op === "set_hub_user") {
    const { githubId } = c.body;
    before = !!(await db.one(
      "SELECT 1 FROM hub_users WHERE github_id=? AND account_id=?",
      githubId,
      ownerId,
    ));
    if (allow && !before) {
      await db.run("INSERT INTO hub_users VALUES (?,?)", githubId, ownerId);
      const implicit = await db.one<{ user_id: string }>(
        `SELECT h.user_id FROM hub_members h JOIN github_users u ON u.user_id=h.user_id
         WHERE u.github_id=? AND h.role='guest' AND h.explicit_role=0 FOR UPDATE`,
        githubId,
      );
      if (implicit) {
        await db.run(
          "UPDATE hub_members SET role='user',explicit_role=0,updated_at=? WHERE user_id=?",
          now,
          implicit.user_id,
        );
        await accessAudit(
          db,
          now,
          actor,
          "site.role",
          { before: "guest", after: "user", reason: "legacy.invite.approved" },
          null,
          implicit.user_id,
        );
      }
    } else if (!allow && before) {
      await removeUser(db, githubId, now, ownerId, actor);
    }
  } else {
    const { repoId, installationId } = c.body;
    const existingProject = await db.one<{ project_id: string }>(
      "SELECT project_id FROM github_projects WHERE app_id=? AND repo_id=?",
      appId,
      repoId,
    );
    project = existingProject?.project_id ?? null;
    const old = await db.one<Admission>(
      "SELECT account_id ownerId,installation_id installationId FROM hub_repositories WHERE app_id=? AND repo_id=?",
      appId,
      repoId,
    );
    before = !!old;
    ensure(!old || (old.ownerId === ownerId && old.installationId === installationId), "CONFLICT");
    if (allow && !old) {
      ensure(
        !(await db.one(
          `SELECT 1 FROM hub_repositories WHERE app_id=? AND installation_id=? AND account_id<>?`,
          appId,
          installationId,
          ownerId,
        )),
        "CONFLICT",
      );
      await db.run(
        "INSERT INTO hub_repositories(app_id,repo_id,installation_id,account_id) VALUES (?,?,?,?)",
        appId,
        repoId,
        installationId,
        ownerId,
      );
    } else if (!allow && old) {
      if (project) {
        await lockRepo(db, project);
        await db.run(
          `UPDATE github_projects SET status=CASE WHEN status='transfer' THEN status ELSE 'paused' END,
          checked_at=0 WHERE project_id=?`,
          project,
        );
        await retireProject(db, project, now);
      }
      await db.run("DELETE FROM hub_repositories WHERE app_id=? AND repo_id=?", appId, repoId);
    }
  }
  await accessAudit(
    db,
    now,
    actor,
    c.op,
    {
      before,
      after: allow,
      ownerId,
      ...("repoId" in c.body ? { repoId: c.body.repoId } : {}),
    },
    project,
    null,
    "githubId" in c.body ? c.body.githubId : null,
  );
  await securityLog(
    db,
    now,
    c.op + (allow ? ".approved" : ".revoked"),
    null,
    actor,
    JSON.stringify({ appId, ...c.body }),
  );
}
