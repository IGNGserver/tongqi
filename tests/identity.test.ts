import { test } from "node:test";
import { memoryDatabase } from "./memory.ts";
import { githubFlow } from "./github-flow.ts";

import { generateKeyPairSync, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { directory } from "../packages/github/directory.ts";
import { prebind } from "../apps/server/migrate-identities.ts";
import { transaction } from "../packages/database/db.ts";

test("GitHub-only identities, installation directory, revocation and MCP", async (t) => {
  const pool = memoryDatabase();
  t.after(() => pool.end());
  await githubFlow(pool);
});

test("personal installation enumerates selected repositories past page one; incomplete pages remain unknown", async () => {
  const config = {
    appId: 1,
    slug: "example",
    clientId: randomUUID(),
    clientSecret: randomUUID(),
    webhookSecret: randomUUID(),
    callback: "https://example.invalid/github/callback",
    key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
  };
  const repos = Array.from({ length: 101 }, (_, i) => ({
    id: i + 1,
    owner: { id: 5 },
    full_name: "test/r" + i,
  }));
  let partial = false;
  const scan = () =>
    directory(
      config,
      async (target) => {
        const url = new URL(target);
        if (url.pathname === "/app")
          return Response.json({ id: 1, slug: config.slug, permissions: { metadata: "read" } });
        if (url.pathname === "/app/installations")
          return Response.json([
            {
              id: 9,
              app_id: 1,
              account: { id: 5, type: "User" },
              permissions: { metadata: "read" },
              suspended_at: null,
            },
          ]);
        if (url.pathname === "/app/installations/9/access_tokens")
          return Response.json({
            token: randomUUID(),
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            permissions: { metadata: "read" },
          });
        if (url.pathname === "/installation/repositories") {
          const last = url.searchParams.get("page") === "2";
          return Response.json({
            total_count: 101,
            repositories: last ? (partial ? [] : repos.slice(100)) : repos.slice(0, 100),
          });
        }
        if (url.pathname.endsWith("/collaborators"))
          return Response.json([
            { id: 5, permissions: { admin: true, maintain: true, push: true, pull: true, triage: true } },
          ]);
        return Response.json(repos.find((r) => url.pathname === "/repos/" + r.full_name));
      },
      repos.map((r) => ({ installationId: 9, ownerId: 5, repoId: r.id })),
    );
  const result = await scan();
  assert.equal(result.selected.size, 101);
  assert.equal(result.roles.get(101)?.get(5), "admin");
  partial = true;
  const missing = await scan();
  assert.equal(missing.selected.size, 0);
  assert.ok(missing.unavailable.has(9));
});

test("explicit offline migration preserves project ID and starts paused", async (t) => {
  const pool = memoryDatabase();
  t.after(() => pool.end());
  const projectId = randomUUID();
  const project = { projectId, repoId: 500, installationId: 33, accountId: 7, appId: 1 };
  await transaction(pool, async (db) => {
    await db.run("INSERT INTO projects VALUES (?,?)", projectId, "legacy");
    await db.run("INSERT INTO repos VALUES (?,?)", projectId, "legacy/test");
  });
  await prebind(pool, { users: [], projects: [project] });
  await assert.rejects(prebind(pool, { users: [], projects: [{ ...project, repoId: 501 }] }));
  await assert.rejects(prebind(pool, { users: [], projects: [{ ...project, installationId: 34 }] }));
  const row = await transaction(pool, (db) =>
    db.one<{ status: string }>(
      "SELECT status FROM github_projects WHERE repo_id=? AND project_id=?",
      500,
      projectId,
    ),
  );
  assert.equal(row?.status, "paused");
});
