import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { temporaryDatabase } from "./mysql.ts";
import { transaction } from "../packages/database/db.ts";
import { bindGithubUser } from "../apps/server/identity.ts";
import { grantLogin } from "../apps/server/access.ts";
import { retireProject } from "../apps/server/admissions.ts";
import { bindRepository } from "../apps/server/directory.ts";
import { reconcile } from "../packages/database/migration.ts";
import { server } from "../apps/server/http.ts";

// Retired/unbound projects keep their UUID as a tombstone so a verified re-bind
// can reactivate them. They must not be treated as manageable repositories:
// policy/list writes on a tombstone used to create a policy row, which hid the
// tombstone from re-binding (REPO_ALREADY_BOUND) and let an unbound repo appear in
// "my repos" with fabricated policy/capability data.
test("retired repo tombstones are not manageable and stay re-bindable", async (t) => {
  const { pool, close } = await temporaryDatabase();
  t.after(close);
  const now = Date.now();
  const clock = () => now;
  const login = (id: number, bootstrap = false) =>
    transaction(pool, async (db) => {
      const profile = await bindGithubUser(db, { id, login: "fixture" + id }, now, bootstrap);
      return { ...profile, ...(await grantLogin(db, profile.userId, now)) };
    });
  const owner = await login(1, true);
  const user = await login(2);
  const app = server(pool, clock);
  app.http.listen(0, "127.0.0.1");
  await once(app.http, "listening");
  t.after(() => app.close());
  const address = app.http.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/v1/";
  type Session = { token: string; userId: string; githubId: number };
  async function call(session: Session, path: string, method = "GET", body?: object, expect = 200) {
    const payload = body && (path === "open_session" ? body : { requestId: randomUUID(), ...body });
    const response = await fetch(url + path, {
      method,
      headers: { Authorization: "Bearer " + session.token, "Content-Type": "application/json" },
      body: payload && JSON.stringify(payload),
    });
    const data = await response.json();
    assert.equal(response.status, expect, `${method} ${path} -> ${response.status} ${JSON.stringify(data)}`);
    return data;
  }
  await call(owner, "site/users/" + user.userId + "/role", "PATCH", { role: "user" });

  const createBound = async (repoId: number, repoName: string) => {
    const projectId = randomUUID();
    await transaction(pool, async (db) => {
      await db.run("INSERT INTO projects VALUES (?,?)", projectId, repoName);
      await db.run("INSERT INTO repos VALUES (?,?)", projectId, repoName);
      await db.run(
        `INSERT INTO github_projects(repo_id,project_id,app_id,installation_id,account_id,repo,status,checked_at)
         VALUES (?,?,45,9001,?,?,'active',?)`,
        repoId, projectId, user.githubId, repoName, now,
      );
      await db.run(
        "INSERT INTO repo_access_policies(project_id,min_role,created_at,updated_at,updated_by) VALUES (?,'user',?,?,?)",
        projectId, now, now, owner.userId,
      );
    });
    return projectId;
  };

  // 1. A live bound repo owned by a Hub `user` is manageable and visible.
  const retiredId = await createBound(7001, "fixture/retired");
  const userMine = await call(user, "my/repos");
  assert.deepEqual(userMine.repos.map((r: { projectId: string }) => r.projectId), [retiredId]);
  assert.equal(userMine.repos[0].capabilities.canManagePolicy, true);
  assert.equal(userMine.repos[0].policy.minRole, "user");

  // 2. Retire it (same state as a removed/unbound repo: paused tombstone, no policy).
  await transaction(pool, async (db) => {
    await retireProject(db, retiredId, now);
    await db.run(
      "UPDATE github_projects SET status='paused',checked_at=0 WHERE project_id=?",
      retiredId,
    );
  });
  assert.equal(
    (await call(user, "my/repos")).repos.length,
    0,
    "retired tombstone must not appear in a repo owner's manageable repos",
  );
  assert.equal(
    (await call(owner, "my/repos")).repos.length,
    0,
    "retired tombstone must not appear in a site admin's manageable repos",
  );
  for (const [session, method, path, body] of [
    [user, "PATCH", "my/repos/" + retiredId + "/policy", { minRole: "user" }],
    [owner, "PATCH", "my/repos/" + retiredId + "/policy", { minRole: "user" }],
    [user, "POST", "my/repos/" + retiredId + "/allowlist", { listKind: "whitelist", githubId: 99 }],
    [owner, "POST", "my/repos/" + retiredId + "/allowlist", { listKind: "whitelist", githubId: 99 }],
    [user, "GET", "my/repos/" + retiredId + "/allowlist?listKind=whitelist", undefined],
    [user, "DELETE", "my/repos/" + retiredId + "/allowlist/whitelist/99", {}],
  ] as const) {
    const data = await call(session, path, method, body, 404);
    assert.equal(data.error.code, "REPO_NOT_FOUND", `${method} ${path}`);
  }
  await transaction(pool, async (db) => {
    assert.equal(await db.one("SELECT 1 FROM repo_access_policies WHERE project_id=?", retiredId), undefined);
    assert.equal(await db.one("SELECT 1 FROM repo_access_entries WHERE project_id=?", retiredId), undefined);
    const report = await reconcile(db, owner.userId, now);
    assert.equal(report.counts.policies, 0);
    assert.equal(report.counts.boundProjects, 0);
  });
  // The tombstone still answers as unavailable for ordinary repo reads.
  const detail = await call(user, "repos/" + retiredId, "GET", undefined, 403);
  assert.equal(detail.error.code, "REPO_ACCESS_DENIED");

  // 3. private mode: policy writes cannot be used as a binding bypass.
  await call(owner, "site/access-mode", "PATCH", { mode: "private" });
  const addDenied = await call(user, "my/repos", "POST", {
    repo: "fixture/retired",
    installationId: 9001,
    repositoryId: 7001,
  }, 403);
  assert.equal(addDenied.error.code, "MODE_REPO_ADD_FORBIDDEN");
  const bypass = await call(user, "my/repos/" + retiredId + "/policy", "PATCH", { minRole: "user" }, 404);
  assert.equal(bypass.error.code, "REPO_NOT_FOUND");
  await transaction(pool, async (db) => {
    assert.equal(await db.one("SELECT 1 FROM repo_access_policies WHERE project_id=?", retiredId), undefined);
  });

  // 4. A paused repo that still has a policy row (suspension/stale scan) remains
  // manageable by its owner/repo admin and site admins.
  const suspendedId = await createBound(7002, "fixture/suspended");
  await transaction(pool, (db) =>
    db.run("UPDATE github_projects SET status='paused',checked_at=0 WHERE project_id=?", suspendedId),
  );
  const ownerMine = await call(owner, "my/repos");
  const suspended = ownerMine.repos.find((r: { projectId: string }) => r.projectId === suspendedId);
  assert.ok(suspended, "paused repo with a policy stays manageable");
  assert.equal(suspended.status, "paused");
  assert.equal(suspended.capabilities.canManagePolicy, true);
  assert.equal(suspended.policy.minRole, "user");
  await call(owner, "my/repos/" + suspendedId + "/policy", "PATCH", { minRole: "guest" });
  await call(user, "my/repos/" + suspendedId + "/allowlist", "POST", {
    listKind: "blacklist",
    githubId: 88,
  }, 201);

  // 5. With no policy resurrected, a verified re-bind reactivates the same UUID.
  const verified = {
    repo: { id: 7001, full_name: "fixture/retired", owner: { id: user.githubId }, installationId: 9001 },
    roles: new Map(),
  };
  const rebound = await transaction(pool, (db) =>
    bindRepository(db, 45, verified as unknown as Parameters<typeof bindRepository>[2], now),
  );
  assert.equal(rebound.projectId, retiredId);
  assert.equal(rebound.status, "active");
  assert.equal(rebound.policy.minRole, "user");
  const afterRebind = await call(user, "my/repos");
  const reboundRepo = afterRebind.repos.find((r: { projectId: string }) => r.projectId === retiredId);
  assert.ok(reboundRepo, "re-bound repo reappears in manageable repos");
  assert.equal(reboundRepo.status, "active");
  assert.equal(reboundRepo.capabilities.canManagePolicy, true);

  // 6. MCP token revocation audits carry the token owner and before/after state:
  // self-revocation targets the caller; an admin revoking a disabled user's token
  // must point at that user, not the admin.
  const firstToken = await call(user, "settings/mcp/tokens", "POST", {
    scope: "user",
    label: "audit-self",
  }, 201);
  await call(user, "settings/mcp/tokens/" + firstToken.tokenId, "DELETE", {});
  const selfAudit = await transaction(pool, (db) => db.one<{
    subject_user_id: string | null;
    detail: { before: string; after: string; tokenId: string };
  }>(
    `SELECT subject_user_id,detail FROM hub_access_audit
     WHERE operation='mcp.revoke' AND actor_user_id=? AND detail->>'$.tokenId'=? ORDER BY seq DESC LIMIT 1`,
    user.userId,
    firstToken.tokenId,
  ));
  assert.equal(selfAudit?.subject_user_id, user.userId);
  assert.equal(selfAudit?.detail.before, "active");
  assert.equal(selfAudit?.detail.after, "revoked");

  // A repo-scoped token revoke also records the project scope on the audit row.
  await call(user, "open_session", "POST", {
    projectId: retiredId,
    device: "audit",
    harness: "test",
  });
  const repoToken = await call(user, "settings/mcp/tokens", "POST", {
    scope: "repo",
    projectId: retiredId,
    label: "audit-repo",
  }, 201);
  await call(user, "settings/mcp/tokens/" + repoToken.tokenId, "DELETE", {});
  const repoAudit = await transaction(pool, (db) => db.one<{
    project_id: string | null;
    subject_user_id: string | null;
    detail: { before: string; after: string; tokenId: string };
  }>(
    `SELECT project_id,subject_user_id,detail FROM hub_access_audit
     WHERE operation='mcp.revoke' AND actor_user_id=? AND detail->>'$.tokenId'=? ORDER BY seq DESC LIMIT 1`,
    user.userId,
    repoToken.tokenId,
  ));
  assert.equal(repoAudit?.project_id, retiredId);
  assert.equal(repoAudit?.subject_user_id, user.userId);
  assert.equal(repoAudit?.detail.before, "active");
  assert.equal(repoAudit?.detail.after, "revoked");

  const secondToken = await call(user, "settings/mcp/tokens", "POST", {
    scope: "user",
    label: "audit-admin",
  }, 201);
  // Disabling the account revokes its tokens; an admin may then re-revoke by id.
  await call(owner, "site/users/" + user.userId + "/status", "PATCH", { enabled: false });
  await call(owner, "settings/mcp/tokens/" + secondToken.tokenId, "DELETE", {});
  const adminAudit = await transaction(pool, (db) => db.one<{
    subject_user_id: string | null;
    detail: { before: string; after: string; tokenId: string };
  }>(
    `SELECT subject_user_id,detail FROM hub_access_audit
     WHERE operation='mcp.revoke' AND actor_user_id=? AND detail->>'$.tokenId'=? ORDER BY seq DESC LIMIT 1`,
    owner.userId,
    secondToken.tokenId,
  ));
  assert.equal(adminAudit?.subject_user_id, user.userId);
  assert.equal(adminAudit?.detail.before, "revoked");
  assert.equal(adminAudit?.detail.after, "revoked");
  // Disabled account's login credential keeps reporting ACCOUNT_DISABLED.
  const disabled = await call(user, "session", "GET", undefined, 403);
  assert.equal(disabled.error.code, "ACCOUNT_DISABLED");
});
