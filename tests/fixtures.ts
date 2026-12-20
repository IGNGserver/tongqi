import { randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { transaction } from "../packages/database/db.ts";
import { grantLogin, syncMember } from "../apps/server/access.ts";

// Seed a verified snapshot for coordination and PR history tests. The login,
// installation and collaborator flow is exercised separately in github-flow.ts.
let next = 50000;
export function fixtures(pool: Pool, clock: () => number) {
  const account = (githubId = ++next) =>
    transaction(pool, async (db) => {
      const username = "lab_" + randomUUID().slice(0, 10);
      const id = randomUUID();
      await db.run("INSERT INTO users VALUES (?,?,'','')", id, username);
      await db.run("INSERT INTO github_users VALUES (?,?,?,1)", githubId, id, username);
      await db.run("INSERT INTO hub_users VALUES (?,42)", githubId);
      return { ...(await grantLogin(db, id, clock())), username, githubId };
    });
  const proof = async (db: import("../packages/database/db.ts").DB, projectId: string, userId: string) => {
    await db.run(
      `INSERT INTO hub_proofs SELECT u.github_id,42,45,g.repo_id,?
      FROM github_projects g JOIN github_users u ON u.user_id=? WHERE g.project_id=?
      ON DUPLICATE KEY UPDATE expires=?`,
      clock() + 8 * 3600_000,
      userId,
      projectId,
      clock() + 8 * 3600_000,
    );
  };
  const project = (userId: string, repo: string, repoId = ++next) =>
    transaction(pool, async (db) => {
      const projectId = randomUUID();
      await db.run("INSERT INTO projects VALUES (?,?)", projectId, repo);
      await db.run("INSERT INTO repos VALUES (?,?)", projectId, repo);
      await db.run("INSERT INTO members VALUES (?,?,'admin')", projectId, userId);
      await db.run(
        `INSERT INTO github_projects(repo_id,project_id,app_id,installation_id,account_id,repo,status,checked_at)
      VALUES (?,?,45,198,42,?,'active',?)`,
        repoId,
        projectId,
        repo,
        clock(),
      );
      await db.run(
        "INSERT INTO hub_repositories(app_id,repo_id,installation_id,account_id) VALUES (45,?,198,42)",
        repoId,
      );
      await proof(db, projectId, userId);
      return { projectId };
    });
  const role = (p: { projectId: string }, userId: string, role: "admin" | "developer" | null) =>
    transaction(pool, async (db) => {
      await db.run("SELECT id FROM projects WHERE id=? FOR UPDATE", p.projectId);
      const old = await db.one<{ role: "admin" | "developer" }>(
        "SELECT role FROM members WHERE project_id=? AND user_id=?",
        p.projectId,
        userId,
      );
      if (role) await proof(db, p.projectId, userId);
      await syncMember(db, p.projectId, userId, old?.role ?? null, role, clock());
    });
  // Imported whitelist grant mirroring the migration backfill for an existing proof.
  const access = (p: { projectId: string }, githubId: number) =>
    transaction(pool, async (db) => {
      await db.run(
        `INSERT INTO repo_access_entries(project_id,list_kind,github_id,user_id,created_at)
         SELECT ?, 'whitelist', gu.github_id, gu.user_id, ? FROM github_users gu WHERE gu.github_id=?`,
        p.projectId,
        clock(),
        githubId,
      );
    });
  return { account, project, role, access };
}
