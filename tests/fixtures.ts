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
      return { ...(await grantLogin(db, id, clock())), username, githubId };
    });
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
      await syncMember(db, p.projectId, userId, old?.role ?? null, role, clock());
    });
  return { account, project, role };
}
