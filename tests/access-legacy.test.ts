import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { temporaryDatabase } from "./mysql.ts";
import { migrate, transaction, type DB } from "../packages/database/db.ts";
import { digest } from "../apps/server/access.ts";
import { server } from "../apps/server/http.ts";
import { hubMember, repoDecisions } from "../apps/server/hub.ts";
import type { AppConfig, Transport } from "../packages/github/client.ts";
import type { Failure } from "../packages/protocol/v1.ts";

const migration = "008_access_model.sql";
const appId = 4;
const installationId = 6;
const accountId = 7;
const fresh = () => "fixture-" + randomUUID();
const DAY = 24 * 3600_000;
const HOUR = 3600_000;

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
before(async () => {
  db = await temporaryDatabase();
});
after(async () => {
  await db?.close();
});

// Every data table except the migration ledger and the two single-row tables
// seeded by earlier migrations, which are reset to their 005/006 baselines.
const resetTables = [
  "users", "projects", "members", "repos", "agents", "sessions", "credentials",
  "login_grants", "tasks", "contracts", "events", "receipts",
  "github_hooks", "github_deliveries", "github_pulls", "github_checks",
  "github_app_states", "github_app_links", "github_app_deliveries", "github_app_pulls",
  "github_app_checks", "github_users", "github_projects", "github_login_states",
  "github_hub_admin", "github_audit", "github_directory_deliveries", "github_cli_codes",
  "hub_users", "hub_repositories", "hub_proofs",
  "hub_access_settings", "hub_members", "hub_owner_guard", "hub_access_receipts",
  "repo_access_policies", "repo_access_entries", "hub_mcp_tokens", "hub_access_audit",
];
const preservedTables = [
  "users", "projects", "members", "repos", "agents", "sessions", "credentials",
  "login_grants", "tasks", "contracts", "events", "receipts", "github_hooks",
  "github_app_links", "github_projects", "github_users", "github_hub_admin",
  "github_audit", "github_directory", "hub_users", "hub_repositories",
];
const sealedTables = [
  "projects", "members", "repos", "tasks", "events", "receipts", "contracts",
  "github_projects", "github_users", "github_hub_admin", "github_app_links",
];

async function reset() {
  await transaction(db.pool, async (sql) => {
    await sql.run("SET FOREIGN_KEY_CHECKS=0");
    for (const table of resetTables) await sql.run("DELETE FROM " + table);
    await sql.run("DELETE FROM migrations WHERE name=?", migration);
    await sql.run("DELETE FROM hub_policy");
    await sql.run("INSERT INTO hub_policy VALUES (1,0)");
    await sql.run("DELETE FROM github_directory");
    await sql.run("INSERT INTO github_directory VALUES (1,0)");
    await sql.run("SET FOREIGN_KEY_CHECKS=1");
  });
}

async function migrateAt(now: number) {
  const original = Date.now;
  Date.now = () => now;
  try {
    await migrate(db.pool);
  } finally {
    Date.now = original;
  }
}

async function snapshot(tables: string[], sql?: DB) {
  const values: unknown[] = [];
  const read = async (conn: DB) => {
    for (const table of tables) values.push(await conn.rows("SELECT * FROM " + table + " ORDER BY 1,2"));
  };
  if (sql) await read(sql);
  else await transaction(db.pool, read);
  return values;
}

async function loginRow(sql: DB, userId: string, token: string, now: number) {
  const hash = digest(token);
  await sql.run("INSERT INTO credentials VALUES (?,?,NULL,NULL,NULL)", hash, userId);
  await sql.run("INSERT INTO login_grants VALUES (?,?,?)", hash, hash, now + 7 * DAY);
}

function taskBody(taskId: string, title: string) {
  return JSON.stringify({
    taskId, title, sessionId: null, progress: "active", note: null, result: null,
    planned: [], actual: [], bindings: [], dependsOn: [], blockers: [],
    merge: "open", checks: "unknown", leaseActive: false,
  });
}

function config(): AppConfig {
  return {
    appId,
    slug: "fixture-app",
    clientId: "fixture-client",
    clientSecret: fresh(),
    webhookSecret: fresh(),
    callback: "https://example.invalid/github/callback",
    key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
    bootstrapId: 77,
  };
}

async function httpServer(clock: () => number, transport?: Transport) {
  const app = transport ? { config: config(), send: transport } : undefined;
  const hub = server(db.pool, clock, app);
  hub.http.listen(0, "127.0.0.1");
  await once(hub.http, "listening");
  const address = hub.http.address();
  assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  const base = origin + "/v1/";
  async function call(
    token: string,
    path: string,
    method = "GET",
    body?: object,
    status = 200,
    code?: string,
  ) {
    const target = path.startsWith("/") ? origin + path : base + path;
    const response = await fetch(target, {
      method,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, method + " " + path + " " + String((data as Failure).error?.code ?? ""));
    if (code) assert.equal((data as Failure).error.code, code);
    return data;
  }
  // REST mutations require requestId; legacy POST operations use their own schemas.
  const mutate = (token: string, path: string, method: string, body: object = {}, status = 200, code?: string) =>
    call(token, path, method, { requestId: randomUUID(), ...body }, status, code);
  return { hub, call, mutate };
}

// Legacy OAuth login: the user is only reachable through hub_users/hub_repositories
// and a verified user token; no new ACL rows exist for this identity yet.
function legacyTransport(account: { user: number; clock: () => number }): Transport {
  const repo = (id: number, fullName: string) => ({ id, full_name: fullName, owner: { id: accountId } });
  return async (target) => {
    const { pathname } = new URL(target);
    if (pathname === "/login/oauth/access_token") return Response.json({ access_token: "fixture-oauth-token" });
    if (pathname === "/user") return Response.json({ id: account.user, login: "fixture" + account.user });
    if (pathname === "/app") {
      return Response.json({ id: appId, slug: "fixture-app", permissions: { metadata: "read" } });
    }
    if (pathname === "/app/installations/" + installationId) {
      return Response.json({
        id: installationId,
        app_id: appId,
        account: { id: accountId },
        suspended_at: null,
        permissions: { metadata: "read" },
      });
    }
    if (pathname === "/user/installations/" + installationId + "/repositories") {
      // The invited user can verify access to lab/legacy only, not lab/kept.
      return Response.json({ total_count: 1, repositories: [repo(5, "lab/legacy")] });
    }
    if (pathname === "/app/installations/" + installationId + "/access_tokens") {
      return Response.json({
        token: "installation-token",
        expires_at: new Date(account.clock() + HOUR).toISOString(),
        permissions: { metadata: "read" },
      });
    }
    if (pathname === "/installation/repositories") {
      return Response.json({
        total_count: 2,
        repositories: [repo(5, "lab/legacy"), repo(8, "lab/kept")],
      });
    }
    if (pathname === "/repos/lab/legacy" || pathname === "/repos/lab/kept") {
      return Response.json(repo(pathname.endsWith("legacy") ? 5 : 8, pathname.slice("/repos/".length)));
    }
    if (pathname.endsWith("/collaborators")) {
      return Response.json(
        [1, 2, 3].map((id) => ({
          id,
          permissions: { admin: id === 1, maintain: false, push: true, triage: true, pull: true },
        })),
      );
    }
    throw Error("Unexpected GitHub request " + pathname);
  };
}

test("dual-read fallback, MCP explicit-only ACL, cutover and rollback preserve legacy data", async (t) => {
  await reset();
  const now = Date.now();
  const clock = () => now;
  const owner = randomUUID(), invited = randomUUID(), kept = randomUUID();
  const ownerToken = "owner-legacy-token";
  const first = randomUUID(), second = randomUUID();
  const firstTask = randomUUID();
  const original = await transaction(db.pool, async (sql) => {
    for (const [githubId, id, name] of [[1, owner, "owner"], [2, invited, "invited"], [3, kept, "kept"]] as const) {
      await sql.run("INSERT INTO users VALUES (?,?,'','')", id, "fixture_" + name);
      await sql.run("INSERT INTO github_users VALUES (?,?,?,TRUE)", githubId, id, name);
    }
    await sql.run("INSERT INTO github_hub_admin VALUES (1,1)");
    await loginRow(sql, owner, ownerToken, now);
    await sql.run("INSERT INTO projects VALUES (?, 'lab/legacy'), (?, 'lab/kept')", first, second);
    await sql.run("INSERT INTO repos VALUES (?, 'lab/legacy'), (?, 'lab/kept')", first, second);
    await sql.run("INSERT INTO members VALUES (?,?,'admin'),(?,?,'developer'),(?,?,'developer')", first, owner, first, invited, second, kept);
    await sql.run("INSERT INTO tasks VALUES (?,?,NULL,?)", first, firstTask, taskBody(firstTask, "legacy task"));
    await sql.run("INSERT INTO events(project_id,sent_at,operation,user_id,subject) VALUES (?,?,'fixture',?,'legacy')", first, now, owner);
    await sql.run(
      `INSERT INTO github_projects VALUES
       (5,?,4,6,7,'lab/legacy','active',?,NULL),(8,?,4,6,7,'lab/kept','active',?,NULL)`,
      first, now, second, now,
    );
    await sql.run(
      "INSERT INTO github_app_links VALUES (?,?,'lab/legacy',?,4,6,7,5,1,'fixture',?,0)",
      randomUUID(), first, owner, now,
    );
    await sql.run("INSERT INTO hub_repositories VALUES (4,5,6,0,7),(4,8,6,0,7)");
    await sql.run("INSERT INTO hub_users VALUES (2,7),(3,7)");
    // Invited user's proof is expired at migration time (no whitelist row imported);
    // kept user's proof is active (imported as a whitelist row).
    await sql.run("INSERT INTO hub_proofs VALUES (2,7,4,5,?),(3,7,4,8,?)", now - 1, now + 1);
    return snapshot([
      "users", "projects", "members", "repos", "tasks", "events", "receipts", "contracts",
      "github_projects", "github_users", "github_hub_admin", "github_app_links",
      "hub_users", "hub_repositories", "hub_proofs", "hub_policy",
    ], sql);
  });
  await migrateAt(now);
  await transaction(db.pool, async (sql) => {
    const row = await sql.one<{
      hub_access_mode: string; onboarding_complete: number; schema_phase: string; legacy_fallback_enabled: number;
    }>("SELECT hub_access_mode,onboarding_complete,schema_phase,legacy_fallback_enabled FROM hub_access_settings WHERE singleton=1");
    assert.deepEqual(row, {
      hub_access_mode: "approval", onboarding_complete: 1, schema_phase: "dual_read", legacy_fallback_enabled: 1,
    });
    const members = await sql.rows<{ user_id: string; role: string; explicit_role: number }>(
      "SELECT user_id,role,explicit_role FROM hub_members",
    );
    assert.deepEqual(Object.fromEntries(members.map((m) => [m.user_id, [m.role, m.explicit_role]])), {
      [owner]: ["owner", 1], [invited]: ["user", 0], [kept]: ["user", 0],
    });
    // Only the active proof was imported; the expired proof left no row behind.
    assert.deepEqual(
      await sql.rows("SELECT project_id,github_id,user_id,list_kind FROM repo_access_entries ORDER BY github_id"),
      [{ project_id: second, github_id: 3, user_id: kept, list_kind: "whitelist" }],
    );
    assert.ok(await sql.one("SELECT 1 FROM hub_owner_guard WHERE singleton=1"));
    // 008 never edits legacy tables.
    assert.deepEqual(
      await snapshot([
        "users", "projects", "members", "repos", "tasks", "events", "receipts", "contracts",
        "github_projects", "github_users", "github_hub_admin", "github_app_links",
        "hub_users", "hub_repositories", "hub_proofs", "hub_policy",
      ], sql),
      original,
    );
  });

  const account = { user: 2, clock };
  const { hub, call, mutate } = await httpServer(clock, legacyTransport(account));
  t.after(() => hub.close());

  // Seeded pre-migration login grant keeps working after 008.
  const ownerSession = await call(ownerToken, "session");
  assert.equal(ownerSession.user.hubRole, "owner");
  assert.equal(ownerSession.onboarding.complete, true);

  // A legacy invited user's OAuth login uses approved()/approvedRepository to
  // obtain permits, verifies the GitHub user token and renews hub_proofs.
  const started = await call("", "start_github_login", "POST", {});
  const finish = await call("", "finish_github_login", "POST", {
    state: started.state, binding: started.binding, code: "fixture-code",
  });
  assert.equal(finish.hubRole, "user");
  assert.equal(finish.hubAccessMode, "approval");
  assert.equal(finish.onboardingRequired, false);
  const userToken = finish.token;
  assert.match(userToken, /^[\w-]+$/);
  await transaction(db.pool, async (sql) => {
    const proofs = await sql.rows<{ github_id: number; account_id: number; app_id: number; repo_id: number; expires: number }>(
      "SELECT github_id,account_id,app_id,repo_id,expires FROM hub_proofs ORDER BY github_id,repo_id",
    );
    assert.deepEqual(proofs, [
      { github_id: 2, account_id: 7, app_id: 4, repo_id: 5, expires: now + 8 * HOUR },
      { github_id: 3, account_id: 7, app_id: 4, repo_id: 8, expires: now + 1 },
    ]);
    assert.ok(await sql.one(
      "SELECT 1 FROM members WHERE project_id=? AND user_id=? AND role='developer'", first, invited,
    ));
  });

  // REST, old POST reads and the legacy list/projects path all honour the
  // approvedMember fallback while dual_read is active and no whitelist row exists.
  assert.equal((await call(userToken, "session")).authorizedRepoCount, 1);
  const repos = await call(userToken, "repos");
  assert.deepEqual(repos.repos.map((r: { projectId: string }) => r.projectId), [first]);
  assert.equal(repos.repos[0].hubAccess.allowed, true);
  assert.equal(repos.repos[0].hubAccess.reason, "REPO_WHITELISTED");
  assert.equal(repos.emptyState.show, false);
  assert.equal((await call(userToken, "repos/" + first)).hubAccess.reason, "REPO_WHITELISTED");
  assert.deepEqual((await call(userToken, "list_projects", "POST", {})).projects.map((p: { projectId: string }) => p.projectId), [first]);
  assert.equal((await call(userToken, "get_context", "POST", { projectId: first })).project.projectId, first);

  // A project session can be opened through the fallback, but MCP never trusts
  // hub_proofs/approvedMember: it evaluates explicit ACLs only (docs/github-login.md).
  const opened = await call(userToken, "open_session", "POST", { projectId: first, device: "test", harness: "test" });
  const mcp = async (token: string, params?: object) => call(token, "/mcp", "POST", {
    jsonrpc: "2.0", id: 1, method: params ? "tools/call" : "tools/list", params,
  });
  const contextTool = { name: "get_context", arguments: { projectId: first } };
  // User-scoped tokens can list the static catalog; every repo target is then
  // evaluated against explicit ACLs only, never against hub_proofs.
  const minted = await mutate(userToken, "settings/mcp/tokens", "POST", { scope: "user", label: "fixture" }, 201);
  assert.ok((await mcp(minted.token)).result.tools.length > 0);
  const proofOnly = await mcp(minted.token, contextTool);
  assert.equal(proofOnly.error.code, -32030);
  assert.equal(proofOnly.error.data.code, "MCP_REPO_ACCESS_REVOKED");
  const sessionProofOnly = await mcp(opened.token, contextTool);
  assert.equal(sessionProofOnly.error.code, -32030);
  assert.equal(sessionProofOnly.error.data.code, "MCP_REPO_ACCESS_REVOKED");

  // Reconcile counts the renewed proof that has no explicit whitelist entry.
  const pendingReport = await mutate(ownerToken, "site/migration/reconcile", "POST", {}, 202);
  assert.equal(pendingReport.equivalent, false);
  assert.deepEqual(
    {
      owners: pendingReport.counts.owners,
      boundProjects: pendingReport.counts.boundProjects,
      missingPolicies: pendingReport.counts.missingPolicies,
      activeProofs: pendingReport.counts.activeProofs,
      missingWhitelist: pendingReport.counts.missingWhitelist,
    },
    { owners: 1, boundProjects: 2, missingPolicies: 0, activeProofs: 2, missingWhitelist: 1 },
  );
  await mutate(ownerToken, "site/migration/cutover", "POST", {}, 409, "MIGRATION_NOT_READY");

  // Runtime fallback switch disables the approvedMember fallback in both directions.
  await mutate(ownerToken, "site/settings", "PATCH", { settings: { legacyFallbackEnabled: false } });
  assert.equal((await call(ownerToken, "site/settings")).legacy.fallbackEnabled, false);
  assert.deepEqual((await call(userToken, "repos")).repos, []);
  assert.equal((await call(userToken, "session")).authorizedRepoCount, 0);
  await call(userToken, "repos/" + first, "GET", undefined, 403, "REPO_ACCESS_DENIED");
  assert.deepEqual((await call(userToken, "list_projects", "POST", {})).projects, []);
  await mutate(ownerToken, "site/settings", "PATCH", { settings: { legacyFallbackEnabled: true } });
  assert.equal((await call(userToken, "repos/" + first)).hubAccess.reason, "REPO_WHITELISTED");

  // An explicit whitelist entry lets MCP work; deleting it writes an audit row
  // that keeps the removed grant from reappearing through proof renewal.
  await mutate(ownerToken, "my/repos/" + first + "/allowlist", "POST", { listKind: "whitelist", githubId: 2 }, 201);
  const explicit = await mcp(minted.token, contextTool);
  assert.equal(explicit.result.isError, false);
  assert.equal(JSON.parse(explicit.result.content[0].text).project.projectId, first);
  await mutate(ownerToken, "my/repos/" + first + "/allowlist/whitelist/2", "DELETE", {});
  const removed = await mcp(minted.token, contextTool);
  assert.equal(removed.error.code, -32030);
  assert.equal(removed.error.data.code, "MCP_REPO_ACCESS_REVOKED");
  assert.deepEqual((await call(userToken, "repos")).repos, []);
  assert.deepEqual((await call(userToken, "list_projects", "POST", {})).projects, []);

  // With the revoked grant audited, reconcile is equivalent and cutover succeeds.
  const report = await mutate(ownerToken, "site/migration/reconcile", "POST", {}, 202);
  assert.equal(report.equivalent, true);
  assert.deepEqual(
    {
      activeProofs: report.counts.activeProofs,
      missingWhitelist: report.counts.missingWhitelist,
      boundProjects: report.counts.boundProjects,
      missingPolicies: report.counts.missingPolicies,
    },
    { activeProofs: 1, missingWhitelist: 0, boundProjects: 2, missingPolicies: 0 },
  );
  assert.equal((await call(ownerToken, "site/migration")).canCutover, true);
  const preserved = await snapshot(preservedTables);
  const epochs = await transaction(db.pool, (sql) =>
    sql.one<{ policy: number; legacy: number }>(
      `SELECT s.policy_epoch policy,h.epoch legacy FROM hub_access_settings s CROSS JOIN hub_policy h WHERE s.singleton=1`,
    ),
  );
  assert.deepEqual(await mutate(ownerToken, "site/migration/cutover", "POST", {}), {
    schemaPhase: "new_only", cutoverAt: now,
  });
  const settings = await call(ownerToken, "site/settings");
  assert.equal(settings.legacy.schemaPhase, "new_only");
  assert.equal(settings.legacy.fallbackEnabled, false);
  assert.equal((await call(ownerToken, "site/migration")).legacyFallbackEnabled, false);

  // In new_only, even a fresh active legacy proof does not authorize REST or the
  // list path. P was explicitly removed, Q was never whitelisted for this user.
  await transaction(db.pool, (sql) =>
    sql.run("INSERT INTO hub_proofs VALUES (2,7,4,8,?)", now + 8 * HOUR),
  );
  assert.deepEqual((await call(userToken, "repos")).repos, []);
  assert.equal((await call(userToken, "session")).authorizedRepoCount, 0);
  await call(userToken, "repos/" + second, "GET", undefined, 403, "REPO_ACCESS_DENIED");
  assert.deepEqual((await call(userToken, "list_projects", "POST", {})).projects, []);

  // Rollback restores dual_read and the approvedMember fallback without touching
  // legacy rows or dropping any new tables.
  assert.deepEqual(await mutate(ownerToken, "site/migration/rollback", "POST", {}), {
    schemaPhase: "dual_read", rolledBackAt: now,
  });
  const rolledBack = await call(ownerToken, "site/settings");
  assert.equal(rolledBack.legacy.schemaPhase, "dual_read");
  assert.equal(rolledBack.legacy.fallbackEnabled, true);
  const restored = await call(userToken, "repos");
  assert.deepEqual(restored.repos.map((r: { projectId: string }) => r.projectId), [second]);
  assert.equal(restored.repos[0].hubAccess.reason, "REPO_WHITELISTED");
  assert.equal((await call(userToken, "repos/" + second)).hubAccess.allowed, true);
  assert.deepEqual(
    (await call(userToken, "list_projects", "POST", {})).projects.map((p: { projectId: string }) => p.projectId),
    [second],
  );
  assert.equal((await call(userToken, "session")).authorizedRepoCount, 1);

  // Old tables and new tables are all still present and intact after rollback.
  assert.deepEqual(await snapshot(preservedTables), preserved);
  await transaction(db.pool, async (sql) => {
    assert.deepEqual(
      await sql.rows("SELECT github_id,account_id FROM hub_users ORDER BY github_id"),
      [{ github_id: 2, account_id: 7 }, { github_id: 3, account_id: 7 }],
    );
    assert.deepEqual(
      await sql.rows("SELECT app_id,repo_id,installation_id,account_id FROM hub_repositories ORDER BY repo_id"),
      [
        { app_id: 4, repo_id: 5, installation_id: 6, account_id: 7 },
        { app_id: 4, repo_id: 8, installation_id: 6, account_id: 7 },
      ],
    );
    assert.deepEqual(
      await sql.rows("SELECT github_id,repo_id,expires FROM hub_proofs ORDER BY github_id,repo_id"),
      [
        { github_id: 2, repo_id: 5, expires: now + 8 * HOUR },
        { github_id: 2, repo_id: 8, expires: now + 8 * HOUR },
        { github_id: 3, repo_id: 8, expires: now + 1 },
      ],
    );
    assert.deepEqual(
      await sql.rows("SELECT project_id,github_id,user_id,list_kind FROM repo_access_entries ORDER BY github_id"),
      [{ project_id: second, github_id: 3, user_id: kept, list_kind: "whitelist" }],
    );
    const policies = await sql.rows<{ project_id: string; min_role: string; updated_by: string | null }>(
      "SELECT project_id,min_role,updated_by FROM repo_access_policies",
    );
    assert.deepEqual(Object.fromEntries(policies.map((p) => [p.project_id, [p.min_role, p.updated_by]])), {
      [first]: ["whitelist_only", null], [second]: ["whitelist_only", null],
    });
    assert.ok(await sql.one("SELECT 1 FROM hub_access_audit WHERE operation='migration.cutover' AND detail->>'$.after'='new_only'"));
    assert.ok(await sql.one("SELECT 1 FROM hub_access_audit WHERE operation='migration.rollback' AND detail->>'$.after'='dual_read'"));
    assert.ok(await sql.one(
      "SELECT 1 FROM hub_access_audit WHERE operation='repo.whitelist.remove' AND project_id=? AND subject_github_id=2",
      first,
    ));
    const after = await sql.one<{ policy: number; legacy: number }>(
      `SELECT s.policy_epoch policy,h.epoch legacy FROM hub_access_settings s CROSS JOIN hub_policy h WHERE s.singleton=1`,
    );
    assert.ok(after && epochs && after.policy > epochs.policy && after.legacy > epochs.legacy);
    assert.equal((await sql.rows("SELECT * FROM hub_mcp_tokens")).length, 1);
    // Audit rows never contain bearer tokens.
    const audit = await sql.rows("SELECT * FROM hub_access_audit");
    const githubAudit = await sql.rows("SELECT * FROM github_audit");
    for (const secret of [ownerToken, userToken, opened.token, minted.token])
      assert.ok(!JSON.stringify([audit, githubAudit]).includes(secret));
    // Old tables were not dropped and old rows are still readable.
    assert.equal((await sql.rows("SELECT * FROM hub_proofs")).length, 3);
    assert.equal((await sql.rows("SELECT * FROM users")).length, 3);
    assert.equal((await sql.rows("SELECT * FROM tasks")).length, 1);
    assert.equal((await sql.rows("SELECT * FROM events")).length > 0, true);
  });
});

test("legacy POST admission aliases work in dual_read, are read-only in new_only and resume after rollback", async (t) => {
  await reset();
  const now = Date.now();
  const clock = () => now;
  const owner = randomUUID(), invited = randomUUID(), guest = randomUUID();
  const other = randomUUID(), pending = randomUUID(), later = randomUUID();
  const ownerToken = "owner-alias-token", invitedToken = "invited-alias-token";
  const project = randomUUID(), taskId = randomUUID(), sessionId = randomUUID(), agentId = randomUUID();
  const githubAppLink = randomUUID();
  const revoked = randomUUID(), revokeTask = randomUUID(), revokeLink = randomUUID();
  const seeded = await transaction(db.pool, async (sql) => {
    for (const [githubId, id, name] of [
      [1, owner, "owner"], [2, invited, "invited"], [4, other, "other"], [9, guest, "guest"], [10, later, "later"],
    ] as const) {
      await sql.run("INSERT INTO users VALUES (?,?,'','')", id, "fixture_" + name);
      await sql.run("INSERT INTO github_users VALUES (?,?,?,TRUE)", githubId, id, name);
    }
    await sql.run("INSERT INTO github_hub_admin VALUES (1,1)");
    await loginRow(sql, owner, ownerToken, now);
    await loginRow(sql, invited, invitedToken, now);
    await sql.run("INSERT INTO projects VALUES (?, 'lab/alias'), (?, 'lab/revoked')", project, revoked);
    await sql.run("INSERT INTO repos VALUES (?, 'lab/alias'), (?, 'lab/revoked')", project, revoked);
    await sql.run("INSERT INTO members VALUES (?,?,'owner'),(?,?,'admin'),(?,?,'admin')", project, owner, project, invited, revoked, other);
    await sql.run("INSERT INTO tasks VALUES (?,?,NULL,?)", project, taskId, taskBody(taskId, "alias task"));
    await sql.run("INSERT INTO tasks VALUES (?,?,NULL,?)", revoked, revokeTask, taskBody(revokeTask, "revoked task"));
    await sql.run(
      "INSERT INTO contracts VALUES (?, 'docs/a.md', ?, ?)", project, taskId,
      JSON.stringify({
        key: "docs/a.md", before: "old", after: "new", compatibility: "compatible",
        example: "example", evidence: "fixture", taskId, version: 1, sessionId,
      }),
    );
    await sql.run("INSERT INTO events(project_id,sent_at,operation,user_id,subject) VALUES (?,?,'fixture',?,'alias')", project, now, owner);
    await sql.run("INSERT INTO events(project_id,sent_at,operation,user_id,subject) VALUES (?,?,'fixture',?,'revoked')", revoked, now, other);
    await sql.run(
      "INSERT INTO receipts VALUES (?,?,?,?, '{}')", project, "f".repeat(64), randomUUID(), "e".repeat(64),
    );
    await sql.run(
      `INSERT INTO github_projects VALUES
       (5,?,4,6,7,'lab/alias','active',?,NULL),(13,?,4,6,7,'lab/revoked','active',?,NULL)`,
      project, now, revoked, now,
    );
    await sql.run(
      "INSERT INTO github_app_links VALUES (?,?,'lab/alias',?,4,6,7,5,1,'fixture',?,0)",
      githubAppLink, project, owner, now,
    );
    await sql.run(
      "INSERT INTO github_app_links VALUES (?,?,'lab/revoked',?,4,6,7,13,4,'fixture',?,0)",
      revokeLink, revoked, other, now,
    );
    await sql.run("INSERT INTO hub_repositories VALUES (4,5,6,0,7),(4,13,6,0,7)");
    await sql.run("INSERT INTO hub_users VALUES (2,7),(4,7)");
    await sql.run("INSERT INTO hub_proofs VALUES (2,7,4,5,?),(4,7,4,13,?)", now + 8 * HOUR, now + 8 * HOUR);
    // Agent/session credentials for the invited user must be revoked when the
    // legacy invitation is removed, with no task/history loss.
    await sql.run("INSERT INTO agents VALUES (?,?,?,?,?,0)", project, agentId, invited, "dev", "harness");
    await sql.run("INSERT INTO sessions VALUES (?,?,?,NULL,'dev','harness',?,0)", project, sessionId, invited, now);
    const sessionDigest = digest("invited-session-token");
    await sql.run("INSERT INTO credentials VALUES (?,?,?,NULL,?)", sessionDigest, invited, project, sessionId);
    return snapshot([
      "projects", "members", "repos", "tasks", "contracts", "events", "receipts",
      "github_projects", "github_users", "github_hub_admin", "github_app_links",
    ], sql);
  });
  await migrateAt(now);
  await transaction(db.pool, async (sql) => {
    const initial = await sql.one<{ policy: number; legacy: number }>(
      "SELECT s.policy_epoch policy,h.epoch legacy FROM hub_access_settings s CROSS JOIN hub_policy h WHERE s.singleton=1",
    );
    assert.deepEqual(initial, { policy: 0, legacy: 0 });
    assert.deepEqual(
      await sql.rows("SELECT project_id,github_id,user_id,list_kind FROM repo_access_entries ORDER BY github_id"),
      [
        { project_id: project, github_id: 2, user_id: invited, list_kind: "whitelist" },
        { project_id: revoked, github_id: 4, user_id: other, list_kind: "whitelist" },
      ],
    );
    const members = await sql.rows<{ user_id: string; role: string; explicit_role: number }>(
      "SELECT user_id,role,explicit_role FROM hub_members",
    );
    assert.deepEqual(Object.fromEntries(members.map((m) => [m.user_id, [m.role, m.explicit_role]])), {
      [owner]: ["owner", 1], [invited]: ["user", 0], [other]: ["user", 0],
      [guest]: ["guest", 0], [later]: ["guest", 0],
    });
  });
  const transport: Transport = async (target) => {
    const { pathname } = new URL(target);
    if (pathname === "/app/installation-requests") return Response.json([]);
    throw Error("Unexpected GitHub request " + pathname);
  };
  const { hub, call, mutate } = await httpServer(clock, transport);
  t.after(() => hub.close());
  const epochs = () => transaction(db.pool, (sql) =>
    sql.one<{ policy: number; legacy: number }>(
      "SELECT s.policy_epoch policy,h.epoch legacy FROM hub_access_settings s CROSS JOIN hub_policy h WHERE s.singleton=1",
    ),
  );
  const step = async (action: () => Promise<unknown>, delta = 1) => {
    const before = await epochs();
    await action();
    const after = await epochs();
    assert.deepEqual(after, {
      policy: (before?.policy ?? 0) + delta, legacy: (before?.legacy ?? 0) + delta,
    });
  };

  // Reads and writes work in dual_read. The legacy operation is the only way to
  // add numeric IDs that never had a GitHub login.
  const listed = await call(ownerToken, "list_hub_admissions", "POST", {});
  assert.deepEqual(listed.users, [{ githubId: 2, ownerId: 7 }, { githubId: 4, ownerId: 7 }]);
  assert.deepEqual(listed.repositories, [
    { installationId: 6, ownerId: 7, repoId: 5 }, { installationId: 6, ownerId: 7, repoId: 13 },
  ]);
  const ownerSession = await call(ownerToken, "session");
  assert.equal(ownerSession.user.hubRole, "owner");

  await step(() => call(ownerToken, "set_hub_user", "POST", { githubId: 9, ownerId: 7, allow: true }));
  await transaction(db.pool, async (sql) => {
    assert.ok(await sql.one("SELECT 1 FROM hub_users WHERE github_id=9 AND account_id=7"));
    assert.deepEqual(
      await sql.one("SELECT role,explicit_role FROM hub_members WHERE user_id=?", guest),
      { role: "user", explicit_role: 0 },
    );
    assert.ok(await sql.one(
      `SELECT 1 FROM hub_access_audit WHERE operation='set_hub_user' AND subject_github_id=9
       AND actor_user_id=? AND detail->>'$.after'='true'`, owner,
    ));
    assert.ok(await sql.one("SELECT 1 FROM github_audit WHERE operation='set_hub_user.approved' AND user_id=?", owner));
  });
  // Pending numeric IDs are retained with no fabricated account.
  await step(() => call(ownerToken, "set_hub_user", "POST", { githubId: 5, ownerId: 7, allow: true }));
  await transaction(db.pool, async (sql) => {
    assert.ok(await sql.one("SELECT 1 FROM hub_users WHERE github_id=5 AND account_id=7"));
    assert.equal(await sql.one("SELECT 1 FROM hub_members WHERE user_id=?", pending), undefined);
    assert.equal(await sql.one("SELECT 1 FROM github_users WHERE github_id=5"), undefined);
  });
  await step(() => call(ownerToken, "set_hub_repository", "POST", {
    installationId: 6, ownerId: 7, repoId: 8, allow: true,
  }));
  await transaction(db.pool, async (sql) => {
    assert.ok(await sql.one("SELECT 1 FROM hub_repositories WHERE app_id=4 AND repo_id=8 AND installation_id=6 AND account_id=7"));
    assert.ok(await sql.one("SELECT 1 FROM hub_access_audit WHERE operation='set_hub_repository' AND subject_github_id IS NULL AND detail->>'$.repoId'='8'"));
    assert.ok(await sql.one("SELECT 1 FROM github_audit WHERE operation='set_hub_repository.approved' AND user_id=?", owner));
  });
  // Conflicting installation/owner tuples are rejected without epoch/audit noise.
  const conflict = await call(ownerToken, "set_hub_repository", "POST", {
    installationId: 9, ownerId: 7, repoId: 5, allow: true,
  }, 409, "CONFLICT");
  assert.equal(conflict.error.code, "CONFLICT");
  assert.deepEqual(await epochs(), { policy: 3, legacy: 3 });
  // Revoking a legacy approved repository retires the bound project, cleans its
  // new ACL/credential rows and keeps the project UUID, tasks and events.
  await step(() => call(ownerToken, "set_hub_repository", "POST", {
    installationId: 6, ownerId: 7, repoId: 13, allow: false,
  }));
  const sealed = await snapshot([
    "projects", "members", "repos", "tasks", "contracts", "events", "receipts",
    "github_projects", "github_users", "github_hub_admin", "github_app_links",
  ]);
  await transaction(db.pool, async (sql) => {
    assert.equal(await sql.one("SELECT 1 FROM hub_repositories WHERE repo_id=13"), undefined);
    assert.equal(await sql.one("SELECT 1 FROM hub_proofs WHERE github_id=4 AND repo_id=13"), undefined);
    assert.equal(await sql.one("SELECT 1 FROM repo_access_policies WHERE project_id=?", revoked), undefined);
    assert.deepEqual(await sql.rows("SELECT * FROM repo_access_entries WHERE project_id=?", revoked), []);
    assert.deepEqual(
      await sql.one("SELECT status,checked_at FROM github_projects WHERE project_id=?", revoked),
      { status: "paused", checked_at: 0 },
    );
    assert.deepEqual(await sql.rows("SELECT * FROM members WHERE project_id=?", revoked), []);
    assert.equal(await sql.one("SELECT 1 FROM github_app_links WHERE project_id=?", revoked), undefined);
    assert.equal((await sql.rows("SELECT * FROM projects WHERE id=?", revoked)).length, 1);
    assert.equal((await sql.rows("SELECT * FROM repos WHERE project_id=?", revoked)).length, 1);
    assert.equal((await sql.rows("SELECT * FROM tasks WHERE project_id=?", revoked)).length, 1);
    const events = await sql.rows<{ operation: string }>("SELECT operation FROM events WHERE project_id=? ORDER BY seq", revoked);
    assert.ok(events.some((e) => e.operation === "fixture"));
    assert.ok(events.some((e) => e.operation === "github.member.removed"));
    assert.ok(await sql.one(
      `SELECT 1 FROM hub_access_audit WHERE operation='set_hub_repository' AND project_id=?
       AND subject_github_id IS NULL AND detail->>'$.repoId'='13' AND detail->>'$.after'='false'`, revoked,
    ));
    assert.ok(await sql.one("SELECT 1 FROM github_audit WHERE operation='set_hub_repository.revoked' AND user_id=?", owner));
    // The other legacy project and its approval are untouched.
    assert.ok(await sql.one("SELECT 1 FROM hub_repositories WHERE repo_id=5"));
    assert.ok(await sql.one("SELECT 1 FROM hub_proofs WHERE github_id=2 AND repo_id=5"));
    assert.ok(await sql.one("SELECT 1 FROM repo_access_entries WHERE project_id=? AND github_id=2", project));
    assert.ok(await sql.one("SELECT 1 FROM github_app_links WHERE project_id=?", project));
  });
  // Removing the legacy invitation revokes proofs/imported whitelist and project
  // credentials, demotes only the implicit role, and keeps project history.
  await step(() => call(ownerToken, "set_hub_user", "POST", { githubId: 2, ownerId: 7, allow: false }));
  await transaction(db.pool, async (sql) => {
    assert.equal(await sql.one("SELECT 1 FROM hub_users WHERE github_id=2 AND account_id=7"), undefined);
    assert.equal(await sql.one("SELECT 1 FROM hub_proofs WHERE github_id=2"), undefined);
    assert.equal(await sql.one("SELECT 1 FROM repo_access_entries WHERE github_id=2"), undefined);
    assert.deepEqual(
      await sql.one("SELECT role,explicit_role FROM hub_members WHERE user_id=?", invited),
      { role: "guest", explicit_role: 0 },
    );
    assert.ok(await sql.one(
      `SELECT 1 FROM hub_access_audit WHERE operation='site.role' AND subject_user_id=?
       AND detail->>'$.after'='guest' AND detail->>'$.reason'='legacy.invite.revoked'`, invited,
    ));
    assert.ok(await sql.one("SELECT 1 FROM github_audit WHERE operation='set_hub_user.revoked' AND user_id=?", owner));
    const agent = await sql.one<{ revoked: number }>("SELECT revoked FROM agents WHERE id=?", agentId);
    assert.equal(agent?.revoked, 1);
    const session = await sql.one<{ revoked: number }>("SELECT revoked FROM sessions WHERE id=?", sessionId);
    assert.equal(session?.revoked, 1);
    assert.equal(await sql.one("SELECT 1 FROM credentials WHERE user_id=?", invited), undefined);
    assert.equal(await sql.one("SELECT 1 FROM login_grants WHERE digest=?", digest(invitedToken)), undefined);
    assert.deepEqual(await snapshot([
      "projects", "members", "repos", "tasks", "contracts", "events", "receipts",
      "github_projects", "github_users", "github_hub_admin", "github_app_links",
    ], sql), sealed);
  });
  // Old login token is dead; old login grants are not resurrected by re-approval.
  await call(invitedToken, "session", "GET", undefined, 401, "UNAUTHENTICATED");

  // Reconcile/cutover: revoked user's renewed proof is gone, so coverage is clean.
  const report = await mutate(ownerToken, "site/migration/reconcile", "POST", {}, 202);
  assert.equal(report.equivalent, true);
  assert.deepEqual(
    {
      owners: report.counts.owners,
      boundProjects: report.counts.boundProjects,
      missingPolicies: report.counts.missingPolicies,
      activeProofs: report.counts.activeProofs,
      missingWhitelist: report.counts.missingWhitelist,
      missingUsers: report.counts.missingUsers,
    },
    { owners: 1, boundProjects: 1, missingPolicies: 0, activeProofs: 0, missingWhitelist: 0, missingUsers: 0 },
  );
  assert.equal((await call(ownerToken, "site/migration")).canCutover, true);
  await mutate(ownerToken, "site/migration/cutover", "POST", {});

  // new_only keeps the legacy read aliases working, including the legacy list
  // and context paths, but rejects legacy admission writes with CONFLICT.
  assert.deepEqual((await call(ownerToken, "list_hub_admissions", "POST", {})).users, [
    { githubId: 4, ownerId: 7 }, { githubId: 5, ownerId: 7 }, { githubId: 9, ownerId: 7 },
  ]);
  assert.deepEqual((await call(ownerToken, "list_hub_admissions", "POST", {})).repositories, [
    { installationId: 6, ownerId: 7, repoId: 5 }, { installationId: 6, ownerId: 7, repoId: 8 },
  ]);
  assert.deepEqual(
    (await call(ownerToken, "list_projects", "POST", {})).projects.map((p: { projectId: string }) => p.projectId),
    [project],
  );
  assert.equal((await call(ownerToken, "get_context", "POST", { projectId: project })).project.projectId, project);
  const status = await call(ownerToken, "github_status", "POST", {});
  assert.equal(status.admin, true);
  const beforeCutover = await epochs();
  for (const [op, body] of [
    ["set_hub_user", { githubId: 10, ownerId: 7, allow: true }],
    ["set_hub_repository", { installationId: 6, ownerId: 7, repoId: 11, allow: true }],
    ["set_hub_repository", { installationId: 6, ownerId: 7, repoId: 8, allow: false }],
    ["set_hub_user", { githubId: 9, ownerId: 7, allow: false }],
  ] as const) {
    const refused = await call(ownerToken, op, "POST", body, 409, "CONFLICT");
    assert.equal(refused.error.code, "CONFLICT");
  }
  assert.deepEqual(await epochs(), beforeCutover);
  await transaction(db.pool, async (sql) => {
    assert.equal(await sql.one("SELECT 1 FROM hub_users WHERE github_id=10"), undefined);
    assert.equal(await sql.one("SELECT 1 FROM hub_repositories WHERE repo_id=11"), undefined);
    assert.ok(await sql.one("SELECT 1 FROM hub_repositories WHERE repo_id=8"));
    assert.ok(await sql.one("SELECT 1 FROM github_projects WHERE project_id=?", project));
    assert.equal((await sql.one<{ status: string }>("SELECT status FROM github_projects WHERE project_id=?", project))?.status, "active");
    assert.equal((await sql.one<{ status: string }>("SELECT status FROM github_projects WHERE project_id=?", revoked))?.status, "paused");
    assert.equal((await sql.rows("SELECT * FROM github_audit WHERE operation='set_hub_user.approved'")).length, 2);
    assert.equal((await sql.rows("SELECT * FROM github_audit WHERE operation='set_hub_repository.approved'")).length, 1);
    assert.equal((await sql.rows("SELECT * FROM github_audit WHERE operation='set_hub_repository.revoked'")).length, 1);
    // Removed operations still fail as FORBIDDEN and do not mutate history.
    assert.equal(await sql.one("SELECT 1 FROM projects WHERE name='forbidden'"), undefined);
  });
  for (const [op, body] of [
    ["create_project", { name: "forbidden" }],
    ["add_repo", { projectId: project, requestId: randomUUID(), repo: "evil/repo" }],
    ["set_member", { projectId: project, requestId: randomUUID(), username: "fixture_guest", role: "developer" }],
    ["register", { username: "fixture_new", password: "fixture-password-123" }],
  ] as const) {
    const response = await call(ownerToken, op, "POST", body, 403, "FORBIDDEN");
    assert.equal(response.error.code, "FORBIDDEN");
  }

  // Rollback returns to dual_read; writes through the aliases work again.
  await mutate(ownerToken, "site/migration/rollback", "POST", {});
  assert.equal((await call(ownerToken, "site/settings")).legacy.fallbackEnabled, true);
  const postRollback = await epochs();
  await step(() => call(ownerToken, "set_hub_user", "POST", { githubId: 10, ownerId: 7, allow: true }));
  await step(() => call(ownerToken, "set_hub_repository", "POST", {
    installationId: 6, ownerId: 7, repoId: 11, allow: true,
  }));
  await transaction(db.pool, async (sql) => {
    assert.ok(await sql.one("SELECT 1 FROM hub_users WHERE github_id=10 AND account_id=7"));
    assert.deepEqual(
      await sql.one("SELECT role,explicit_role FROM hub_members WHERE user_id=?", later),
      { role: "user", explicit_role: 0 },
    );
    assert.ok(await sql.one("SELECT 1 FROM hub_repositories WHERE repo_id=11 AND account_id=7"));
    assert.ok(await sql.one("SELECT 1 FROM hub_access_audit WHERE operation='site.role' AND subject_user_id=? AND detail->>'$.reason'='legacy.invite.approved'", later));
    assert.ok(await sql.one("SELECT 1 FROM hub_access_audit WHERE operation='migration.rollback' AND detail->>'$.after'='dual_read'"));
    assert.deepEqual((await sql.rows<{ github_id: number }>("SELECT github_id FROM hub_users ORDER BY github_id")).map((r) => r.github_id), [4, 5, 9, 10]);
    assert.deepEqual((await sql.rows<{ repo_id: number }>("SELECT repo_id FROM hub_repositories ORDER BY repo_id")).map((r) => r.repo_id), [5, 8, 11]);
    assert.ok(await sql.one("SELECT 1 FROM repo_access_policies WHERE project_id=?", project));
    assert.equal(await sql.one("SELECT 1 FROM repo_access_policies WHERE project_id=?", revoked), undefined);
    // Legacy audit/uniqueness invariants and untouched project history.
    assert.equal(await sql.one("SELECT 1 FROM hub_owner_guard WHERE singleton=1") !== undefined, true);
    assert.equal((await sql.rows("SELECT * FROM hub_members WHERE role='owner'")).length, 1);
    const after = await epochs();
    assert.ok(after && postRollback && after.policy > postRollback.policy && after.legacy > postRollback.legacy);
    const audit = await sql.rows("SELECT * FROM hub_access_audit");
    assert.ok(!JSON.stringify(audit).includes(ownerToken));
    assert.ok(!JSON.stringify(audit).includes(invitedToken));
    assert.ok(audit.some((a) => (a as { operation: string }).operation === "set_hub_user"));
    assert.ok(audit.some((a) => (a as { operation: string }).operation === "set_hub_repository"));
    assert.deepEqual(await snapshot([
      "projects", "members", "repos", "tasks", "contracts", "events", "receipts",
      "github_projects", "github_users", "github_hub_admin", "github_app_links",
    ], sql), sealed);
  });
});
