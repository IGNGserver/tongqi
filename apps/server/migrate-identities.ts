import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Pool } from "mysql2/promise";
import { connect, migrate, transaction } from "../../packages/database/db.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import { securityLog } from "./access.ts";
import { revision } from "./directory.ts";

const numeric = z.int().positive();
const plan = z.strictObject({
  users: z.array(z.strictObject({ userId: z.uuid(), githubId: numeric })),
  projects: z.array(
    z.strictObject({
      projectId: z.uuid(),
      repoId: numeric,
      accountId: numeric,
      appId: numeric,
      installationId: numeric,
    }),
  ),
});

// Operator-only offline prebinding. No HTTP entry point, credential issuance,
// textual identity matching or privilege inheritance.
export async function prebind(pool: Pool, input: unknown) {
  const { users, projects } = plan.parse(input);
  await transaction(pool, async (db) => {
    await revision(db);
    const now = Date.now();
    for (const { userId, githubId } of users) {
      ensure(await db.one("SELECT id FROM users WHERE id=? FOR UPDATE", userId), "NOT_FOUND");
      const prior = await db.one<{ user_id: string; github_id: number }>(
        "SELECT user_id,github_id FROM github_users WHERE user_id=? OR github_id=? FOR UPDATE",
        userId,
        githubId,
      );
      if (prior) {
        ensure(prior.user_id === userId && prior.github_id === githubId, "CONFLICT");
        continue;
      }
      await db.run("INSERT INTO github_users VALUES (?,?,NULL,0)", githubId, userId);
      await securityLog(db, now, "migration.user", null, userId, String(githubId));
    }
    for (const { projectId, repoId, accountId, appId, installationId } of projects) {
      const repos = await db.rows<{ repo: string }>(
        "SELECT repo FROM repos WHERE project_id=? FOR UPDATE",
        projectId,
      );
      ensure(repos.length === 1, "CONFLICT");
      const prior = await db.one<{
        project_id: string;
        repo_id: number;
        account_id: number;
        app_id: number;
        installation_id: number;
      }>("SELECT * FROM github_projects WHERE project_id=? OR repo_id=? FOR UPDATE", projectId, repoId);
      if (prior) {
        ensure(
          prior.project_id === projectId &&
            prior.repo_id === repoId &&
            prior.account_id === accountId &&
            prior.app_id === appId &&
            prior.installation_id === installationId,
          "CONFLICT",
        );
        continue;
      }
      ensure(
        !(await db.one("SELECT id FROM github_app_links WHERE project_id=? OR repo_id=?", projectId, repoId)),
        "CONFLICT",
      );
      await db.run(
        `INSERT INTO github_projects(repo_id,project_id,app_id,installation_id,account_id,repo,status)
        VALUES (?,?,?,?,?,?,'paused')`,
        repoId,
        projectId,
        appId,
        installationId,
        accountId,
        repos[0].repo,
      );
      await securityLog(db, now, "migration.repository", projectId, null, String(repoId));
    }
  });
}

if (import.meta.main) {
  if (!process.env.DATABASE_URL) throw Error("Missing database configuration");
  const pool = connect(process.env.DATABASE_URL);
  try {
    const input = plan.parse(JSON.parse(readFileSync(0, "utf8")));
    await migrate(pool);
    await prebind(pool, input);
    console.log("GitHub prebindings verified", input.users.length, input.projects.length);
  } catch {
    console.error("Migration failed. Check IDs, existing bindings, schema and database availability.");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
