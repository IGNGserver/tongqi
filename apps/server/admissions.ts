import type { DB } from "../../packages/database/db.ts";
import type { Admission } from "../../packages/github/directory.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import type { Call } from "./tasks.ts";
import { securityLog, syncMember } from "./access.ts";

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
export async function removeUser(db: DB, githubId: number, now: number, ownerId?: number) {
  const user = await db.one<{ user_id: string }>(
    "SELECT user_id FROM github_users WHERE github_id=?",
    githubId,
  );
  if (!user) {
    if (ownerId) await db.run("DELETE FROM hub_users WHERE github_id=? AND account_id=?", githubId, ownerId);
    return;
  }
  const rows = await db.rows<{ project_id: string; role: "admin" | "developer" | "owner" | "observer" }>(
    `SELECT m.project_id,m.role FROM members m LEFT JOIN github_projects g ON g.project_id=m.project_id
     WHERE m.user_id=? AND (? IS NULL OR g.account_id=?) ORDER BY m.project_id`,
    user.user_id,
    ownerId ?? null,
    ownerId ?? null,
  );
  for (const m of rows) {
    await db.run("SELECT id FROM projects WHERE id=? FOR UPDATE", m.project_id);
    await syncMember(db, m.project_id, user.user_id, m.role, null, now);
  }
  // Authorize locks the project before reading invitations and proofs.
  if (ownerId) await db.run("DELETE FROM hub_users WHERE github_id=? AND account_id=?", githubId, ownerId);
  if (
    ownerId &&
    (await db.one(
      "SELECT github_id FROM hub_users WHERE github_id=? UNION ALL SELECT github_id FROM github_hub_admin WHERE github_id=?",
      githubId,
      githubId,
    ))
  )
    return;
  await db.run("UPDATE github_users SET active=0 WHERE user_id=?", user.user_id);
  await db.run("DELETE FROM credentials WHERE user_id=?", user.user_id);
  await db.run("DELETE FROM hub_proofs WHERE github_id=?", githubId);
}

export async function retireProject(db: DB, key: string, now: number) {
  const members = await db.rows<{ user_id: string; role: Parameters<typeof syncMember>[3] }>(
    "SELECT user_id,role FROM members WHERE project_id=? FOR UPDATE",
    key,
  );
  for (const m of members) await syncMember(db, key, m.user_id, m.role, null, now);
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
  if (c.op === "set_hub_user") {
    const { githubId } = c.body;
    if (allow) {
      if (!(await db.one("SELECT 1 FROM hub_users WHERE github_id=? AND account_id=?", githubId, ownerId)))
        await db.run("INSERT INTO hub_users VALUES (?,?)", githubId, ownerId);
    } else {
      if (await db.one("SELECT 1 FROM hub_users WHERE github_id=? AND account_id=?", githubId, ownerId)) {
        await removeUser(db, githubId, now, ownerId);
      }
    }
  } else {
    const { repoId, installationId } = c.body;
    const old = await db.one<Admission>(
      "SELECT account_id ownerId,installation_id installationId FROM hub_repositories WHERE app_id=? AND repo_id=?",
      appId,
      repoId,
    );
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
      const p = await db.one<{ project_id: string }>(
        "SELECT project_id FROM github_projects WHERE app_id=? AND repo_id=?",
        appId,
        repoId,
      );
      if (p) {
        await db.run("SELECT id FROM projects WHERE id=? FOR UPDATE", p.project_id);
        await db.run(
          `UPDATE github_projects SET status=CASE WHEN status='transfer' THEN status ELSE 'paused' END,
          checked_at=0 WHERE project_id=?`,
          p.project_id,
        );
        await retireProject(db, p.project_id, now);
      }
      await db.run("DELETE FROM hub_repositories WHERE app_id=? AND repo_id=?", appId, repoId);
    }
  }
  await securityLog(
    db,
    now,
    c.op + (allow ? ".approved" : ".revoked"),
    null,
    actor,
    JSON.stringify({ appId, ...c.body }),
  );
}
