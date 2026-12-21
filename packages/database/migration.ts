import { randomUUID } from "node:crypto";
import { ensure } from "../coordination/errors.ts";
import type { DB } from "./db.ts";

// The guard FK pins the generated value 1, not a particular user. Transferring
// the owner row to another user leaves it pinned for the whole transaction.
export async function bindOwnerGuard(db: DB) {
  // A single upsert avoids the empty-table gap-lock deadlock of SELECT-then-INSERT.
  await db.run(
    "INSERT INTO hub_owner_guard(singleton) VALUES (1) ON DUPLICATE KEY UPDATE singleton=singleton",
  );
}

type Phase = "dual_read" | "new_only" | "rolled_back";

async function state(db: DB, write = false) {
  const row = await db.one<{ phase: Phase; fallback: number; epoch: number; onboarding: number }>(
    `SELECT schema_phase phase,legacy_fallback_enabled fallback,policy_epoch epoch,
       onboarding_complete onboarding
     FROM hub_access_settings WHERE singleton=1 FOR ${write ? "UPDATE" : "SHARE"}`,
  );
  ensure(row, "MIGRATION_NOT_READY");
  return row;
}

// Coverage must hold per identity, active repository and effective legacy proof.
// Total counts alone could hide a missing grant behind an unrelated identity.
// Explicit edits since the import take precedence over compatibility data.
async function coverage(db: DB, now: number) {
  // Inactive prebound identities (pre-005 offline prebind) become members on first
  // verified login; they cannot access the site before then and must not block cutover.
  const identities = await db.one<{ users: number; missing: number }>(
    `SELECT COUNT(*) users,COUNT(CASE WHEN u.active=1 AND (m.user_id IS NULL OR (
        m.role='guest' AND m.enabled=TRUE
        AND EXISTS (SELECT 1 FROM hub_users h WHERE h.github_id=u.github_id)
        AND NOT EXISTS (SELECT 1 FROM hub_access_audit a
          WHERE a.subject_user_id=u.user_id AND a.operation='site.role')
      )) THEN 1 END) missing
     FROM github_users u LEFT JOIN hub_members m ON m.user_id=u.user_id`,
  );
  // Retired tombstones keep github_projects/hub_repositories rows while their policy
  // and entries are removed. Count live bindings: a policy-backed project, or an
  // active legacy-approved project that still needs its policy.
  const repos = await db.one<{ bound: number; covered: number }>(
    `SELECT COUNT(*) bound,COUNT(p.project_id) covered
     FROM github_projects g
     LEFT JOIN hub_repositories h ON h.app_id=g.app_id AND h.repo_id=g.repo_id
     LEFT JOIN repo_access_policies p ON p.project_id=g.project_id
     WHERE p.project_id IS NOT NULL OR (g.status='active' AND h.repo_id IS NOT NULL)`,
  );
  // Active proofs are the legacy grants that reconciliation must preserve. Only
  // count proofs whose legacy invitation/approval tuples match the project, and
  // ignore ones deliberately removed from the whitelist with an audited delete.
  const grants = await db.one<{ active: number; covered: number }>(
    `SELECT COUNT(*) active,COUNT(e.github_id) covered
     FROM github_projects g
     JOIN hub_repositories hr ON hr.app_id=g.app_id AND hr.repo_id=g.repo_id
       AND hr.account_id=g.account_id AND hr.installation_id=g.installation_id
     JOIN hub_proofs h ON h.app_id=g.app_id AND h.repo_id=g.repo_id AND h.account_id=g.account_id
     JOIN hub_users hu ON hu.github_id=h.github_id AND hu.account_id=g.account_id
     LEFT JOIN repo_access_entries e
       ON e.project_id=g.project_id AND e.github_id=h.github_id AND e.list_kind='whitelist'
     WHERE h.expires>? AND g.status='active'
       AND NOT EXISTS (
         SELECT 1 FROM hub_access_audit a WHERE a.project_id=g.project_id
          AND a.subject_github_id=h.github_id AND a.operation='repo.whitelist.remove'
       )`,
    now,
  );
  const totals = await db.one<{ owners: number; members: number; policies: number; whitelist: number }>(
    `SELECT
       (SELECT COUNT(*) FROM hub_members m JOIN hub_owner_guard k ON k.singleton=m.owner_guard
          JOIN github_users u ON u.user_id=m.user_id
          JOIN github_hub_admin a ON a.github_id=u.github_id AND a.singleton=1
          WHERE m.enabled=TRUE) owners,
       (SELECT COUNT(*) FROM hub_members) members,
       (SELECT COUNT(*) FROM repo_access_policies) policies,
       (SELECT COUNT(*) FROM repo_access_entries WHERE list_kind='whitelist') whitelist`,
  );
  ensure(identities && repos && grants && totals, "MIGRATION_NOT_READY");
  return {
    equivalent:
      totals.owners === 1 && identities.missing === 0 &&
      repos.bound === repos.covered && grants.active === grants.covered,
    counts: {
      ...totals,
      githubUsers: identities.users,
      missingUsers: identities.missing,
      boundProjects: repos.bound,
      missingPolicies: repos.bound - repos.covered,
      activeProofs: grants.active,
      missingWhitelist: grants.active - grants.covered,
    },
  };
}

export async function migrationStatus(db: DB, now: number) {
  const { phase, fallback, epoch, onboarding } = await state(db);
  const { equivalent, counts } = await coverage(db, now);
  const previous = await db.one<{
    sent_at: number;
    detail: { reportId: string; equivalent: boolean; epoch: number };
  }>("SELECT sent_at,detail FROM hub_access_audit WHERE operation='migration.report' ORDER BY seq DESC LIMIT 1");
  return {
    schemaPhase: phase,
    legacyFallbackEnabled: Boolean(fallback),
    counts,
    lastRun: previous ? { ...previous.detail, sentAt: previous.sent_at } : null,
    // Fresh sites must finish the mandatory access-mode onboarding before cutover.
    canCutover:
      phase === "dual_read" && Boolean(onboarding) && equivalent &&
      previous?.detail.epoch === epoch && previous.detail.equivalent,
    rollbackNotes: "先暂停写入并核对新增授权，再恢复 dual_read，确认旧表可用后回滚服务。",
  };
}

export async function reconcile(db: DB, userId: string, now: number) {
  const { epoch } = await state(db, true);
  const result = { ...await coverage(db, now), reportId: randomUUID() };
  await db.run(
    "INSERT INTO hub_access_audit(sent_at,actor_user_id,operation,detail) VALUES (?,?,'migration.report',?)",
    now, userId, JSON.stringify({ ...result, epoch }),
  );
  return result;
}

async function changePhase(db: DB, userId: string, now: number, phase: Phase) {
  await db.run(
    `UPDATE hub_access_settings SET schema_phase=?,legacy_fallback_enabled=?,
       policy_epoch=policy_epoch+1,updated_at=?,updated_by=? WHERE singleton=1`,
    phase, Number(phase === "dual_read"), now, userId,
  );
  await db.run("UPDATE hub_policy SET epoch=epoch+1 WHERE singleton=1");
}

export async function cutover(db: DB, userId: string, now: number) {
  await state(db, true);
  ensure((await migrationStatus(db, now)).canCutover, "MIGRATION_NOT_READY");
  await changePhase(db, userId, now, "new_only");
  return { schemaPhase: "new_only", cutoverAt: now };
}

export async function rollback(db: DB, userId: string, now: number) {
  await state(db, true);
  await changePhase(db, userId, now, "dual_read");
  return { schemaPhase: "dual_read", rolledBackAt: now };
}
