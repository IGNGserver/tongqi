import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { temporaryDatabase } from "./mysql.ts";
import { migrate, transaction, type DB } from "../packages/database/db.ts";
import { cutover, migrationStatus, reconcile, rollback } from "../packages/database/migration.ts";
import { identity } from "../apps/server/identity.ts";
import { prebind } from "../apps/server/migrate-identities.ts";
import { changeAdmission, removeUser, retireProject } from "../apps/server/admissions.ts";
import { enroll, hubMember, repoDecisions } from "../apps/server/hub.ts";
import type { AppConfig, Transport } from "../packages/github/client.ts";
import type { Response as Wire } from "../packages/protocol/v1.ts";

const migration = "008_access_model.sql";
const owner = randomUUID(), invited = randomUUID(), guest = randomUUID(), project = randomUUID();
// Every table created by 001-007, so a migration that mutates or drops legacy
// history is caught by the snapshot. 008's own tables are checked separately.
const originalTables = [
  "users", "projects", "members", "repos", "agents", "sessions", "credentials", "login_grants",
  "tasks", "contracts", "events", "receipts", "github_hooks", "github_deliveries", "github_pulls",
  "github_checks", "github_app_states", "github_app_links", "github_app_deliveries",
  "github_app_pulls", "github_app_checks", "github_users", "github_projects", "github_login_states",
  "github_hub_admin", "github_audit", "github_directory", "github_directory_deliveries",
  "github_cli_codes", "hub_users", "hub_repositories", "hub_proofs", "hub_policy", "hub_setup",
];
// 008 data tables that are reset between legacy snapshots of the same container.
const backfillTables = [
  "hub_access_settings", "hub_members", "hub_owner_guard", "hub_access_receipts",
  "repo_access_policies", "repo_access_entries", "hub_mcp_tokens", "hub_access_audit",
];

async function snapshot(db: DB) {
  const values = [];
  for (const table of originalTables) values.push(await db.rows("SELECT * FROM " + table + " ORDER BY 1,2"));
  return values;
}

async function snapshotNew(db: DB) {
  const values = [];
  for (const table of [
    "hub_access_settings", "hub_owner_guard", "hub_access_receipts", "hub_mcp_tokens",
    "repo_access_policies", "repo_access_entries",
  ]) values.push(await db.rows("SELECT * FROM " + table + " ORDER BY 1"));
  return values;
}

async function resetForMigration(db: DB) {
  await db.run("SET FOREIGN_KEY_CHECKS=0");
  for (const table of [...originalTables, ...backfillTables]) await db.run("DELETE FROM " + table);
  await db.run("DELETE FROM migrations WHERE name=?", migration);
  await db.run("DELETE FROM hub_policy");
  await db.run("INSERT INTO hub_policy VALUES (1,0)");
  await db.run("DELETE FROM github_directory");
  await db.run("INSERT INTO github_directory VALUES (1,0)");
  await db.run("INSERT INTO hub_setup(singleton,stage) VALUES (1,'empty')");
  await db.run("SET FOREIGN_KEY_CHECKS=1");
}

async function seed(db: DB, now: number) {
  const taskId = randomUUID(), agentId = randomUUID(), sessionId = randomUUID();
  const loginDigest = "a".repeat(64), sessionDigest = "b".repeat(64);
  const hookId = randomUUID(), linkId = randomUUID();
  for (const [index, id] of [owner, invited, guest].entries()) {
    await db.run("INSERT INTO users VALUES (?,?,'','')", id, "fixture" + index);
    await db.run("INSERT INTO github_users VALUES (?,?,?,TRUE)", index + 1, id, "fixture" + index);
  }
  await db.run("INSERT INTO github_hub_admin VALUES (1,1)");
  await db.run("INSERT INTO projects VALUES (?,'existing')", project);
  await db.run("INSERT INTO members VALUES (?,?,'admin'),(?,?,'observer')", project, invited, project, guest);
  await db.run("INSERT INTO repos VALUES (?,'fixture/repo')", project);
  await db.run("INSERT INTO tasks VALUES (?,?,NULL,'{}')", project, taskId);
  await db.run("INSERT INTO contracts VALUES (?,'fixture/resource',?,'{}')", project, taskId);
  await db.run(
    "INSERT INTO events(project_id,sent_at,operation,user_id,subject) VALUES (?,?,'fixture',?,'example')",
    project, now, owner,
  );
  await db.run(
    "INSERT INTO receipts VALUES (?,?,?,?, '{}')",
    project, "c".repeat(64), randomUUID(), "d".repeat(64),
  );
  await db.run("INSERT INTO agents VALUES (?,?,?,'fixture-device','fixture-harness',0)", project, agentId, owner);
  await db.run(
    "INSERT INTO sessions VALUES (?,?,?,NULL,'fixture-device','fixture-harness',?,0)",
    project, sessionId, owner, now,
  );
  await db.run("INSERT INTO credentials VALUES (?,?,NULL,NULL,NULL)", loginDigest, owner);
  await db.run("INSERT INTO credentials VALUES (?,?,?,NULL,?)", sessionDigest, owner, project, sessionId);
  await db.run("INSERT INTO login_grants VALUES (?,?,?)", loginDigest, loginDigest, now + 7 * 24 * 3600_000);
  await db.run("INSERT INTO login_grants VALUES (?,?,?)", sessionDigest, loginDigest, now + 7 * 24 * 3600_000);
  await db.run("INSERT INTO github_projects VALUES (4,?,5,6,7,'fixture/repo','active',?,NULL)", project, now);
  await db.run(
    "INSERT INTO github_app_links VALUES (?,?,'fixture/repo',?,5,6,7,4,1,'fixture',?,0)",
    linkId, project, owner, now,
  );
  await db.run("INSERT INTO github_hooks VALUES (?,?,'fixture/repo',?)", hookId, project, owner);
  await db.run("INSERT INTO github_deliveries VALUES (?,'fixture-delivery',?)", hookId, "e".repeat(64));
  await db.run(
    "INSERT INTO github_pulls VALUES (?,'fixture/repo',1,'feature/fixture','main',?,'open',?)",
    project, "f".repeat(40), now,
  );
  await db.run(
    "INSERT INTO github_checks VALUES (?,'fixture/repo',?,'fixture','passed',?,101)",
    project, "1".repeat(40), now,
  );
  await db.run("INSERT INTO github_app_states VALUES (?,?,?,'fixture/repo',?)", "2".repeat(64), sessionDigest, project, now + 600_000);
  await db.run("INSERT INTO github_app_deliveries VALUES (?,'fixture-app-delivery',?)", linkId, "3".repeat(64));
  await db.run(
    "INSERT INTO github_app_pulls VALUES (?,'fixture/repo',2,'feature/other','main',?,'open',?)",
    linkId, "4".repeat(40), now,
  );
  await db.run(
    "INSERT INTO github_app_checks VALUES (?,'fixture/repo',?,'fixture','passed',?,202)",
    linkId, "5".repeat(40), now,
  );
  await db.run("INSERT INTO github_login_states VALUES (?,?,?)", "6".repeat(64), "7".repeat(64), now + 300_000);
  await db.run("INSERT INTO github_cli_codes VALUES (?,?,?)", "8".repeat(64), loginDigest, now + 60_000);
  await db.run("INSERT INTO github_audit(sent_at,operation,project_id,user_id,detail) VALUES (?, 'fixture.login', ?, ?, 'fixture')", now, project, owner);
  await db.run("INSERT INTO github_directory_deliveries VALUES (4,'fixture-directory-delivery',?)", "9".repeat(64));
  await db.run("INSERT INTO hub_repositories VALUES (5,4,6,0,7)");
  await db.run("INSERT INTO hub_users VALUES (1,7),(2,7),(8,7)");
  await db.run(
    "INSERT INTO hub_proofs VALUES (1,7,5,4,?),(2,7,5,4,?),(8,7,5,4,?)",
    now - 1, now + 60_000, now + 60_000,
  );
}

test("008 on MySQL preserves legacy history, imports only active proofs and gates cutover", async (t) => {
  const { pool, close } = await temporaryDatabase();
  t.after(close);
  const now = Date.now();
  const original = await transaction(pool, async (db) => {
    const row = await db.one<{ hub_access_mode: string; onboarding_complete: number }>(
      "SELECT * FROM hub_access_settings WHERE singleton=1",
    );
    assert.equal(row?.hub_access_mode, "approval");
    assert.equal(row.onboarding_complete, 0);
    // Simulate interrupted startup after all additive DDL and before any data import.
    await db.run("DELETE FROM migrations WHERE name=?", migration);
    await db.run("DELETE FROM hub_access_settings");
    await seed(db, now);
    return snapshot(db);
  });
  // Fail a middle import statement first (after owner/member/guard inserts) and
  // then the final statement. No partial grants or completed migration should
  // escape, and the dual_read settings row must still permit legacy reads.
  const interrupted = (marker: string) => ({
    async getConnection() {
      const conn = await pool.getConnection();
      return new Proxy(conn, {
        get(target, prop) {
          if (prop === "execute")
            return (sql: string, args: (string | number | null)[]) => {
              if (sql.includes(marker)) throw Error("interrupted import");
              return target.execute(sql, args);
            };
          return Reflect.get(target, prop);
        },
      });
    },
  });
  const logged = t.mock.method(console, "error", () => {});
  await migrate(interrupted("INSERT INTO repo_access_policies") as typeof pool);
  await migrate(interrupted("INSERT INTO repo_access_entries") as typeof pool);
  assert.deepEqual(logged.mock.calls.map(c => c.arguments), [
    ["migration.backfill_failed"], ["migration.backfill_failed"],
  ]);
  logged.mock.restore();
  await transaction(pool, async (db) => {
    assert.deepEqual(
      await db.rows("SELECT schema_phase,legacy_fallback_enabled,onboarding_complete FROM hub_access_settings"),
      [{ schema_phase: "dual_read", legacy_fallback_enabled: 1, onboarding_complete: 1 }],
    );
    assert.equal((await db.rows("SELECT * FROM hub_access_audit WHERE operation='migration.backfill_failed'")).length, 2);
    assert.equal(await db.one("SELECT 1 FROM migrations WHERE name=?", migration), undefined);
    // Every transactional import statement rolled back together, on both attempts.
    for (const table of ["hub_members", "hub_owner_guard", "repo_access_policies", "repo_access_entries",
      "hub_access_receipts", "hub_mcp_tokens"]) {
      assert.equal(await db.one("SELECT 1 FROM " + table), undefined, table + " must be empty after rollback");
    }
    assert.deepEqual(await snapshot(db), original);
    // Even with no new rows imported, dual_read keeps legacy identities and the
    // approvedMember fallback usable, and a normal login can enroll as guest.
    assert.equal((await hubMember(db, owner))?.hubRole, "owner");
    const legacy = await hubMember(db, invited);
    assert.equal(legacy?.hubRole, "user");
    assert.equal(legacy?.enabled, true);
    const decisions = await repoDecisions(db, legacy!, now);
    // Project admin overlay already allows the user; legacy=1 proves the
    // approvedMember fallback matched independently of the new ACL tables.
    assert.deepEqual(decisions.map((r) => [r.projectId, r.allowed, r.reason, r.legacy]), [
      [project, true, "REPO_OWNER_OR_ADMIN", 1],
    ]);
    assert.equal((await enroll(db, guest, now)).hubRole, "guest");
    assert.equal((await hubMember(db, guest))?.hubRole, "guest");
  });
  let imported: unknown[] | undefined;
  for (let pass = 0; pass < 2; pass++) {
    await migrate(pool);
    await transaction(pool, async (db) => {
      assert.deepEqual(await snapshot(db), original);
      const row = await db.one<{ hub_access_mode: string; onboarding_complete: number }>(
        "SELECT * FROM hub_access_settings WHERE singleton=1",
      );
      assert.equal(row?.hub_access_mode, "approval");
      assert.equal(row.onboarding_complete, 1);
      const members = await db.rows<{ user_id: string; role: string }>("SELECT user_id,role FROM hub_members");
      assert.deepEqual(Object.fromEntries(members.map(m => [m.user_id, m.role])), {
        [owner]: "owner", [invited]: "user", [guest]: "guest",
      });
      const entries = await db.rows(
        "SELECT github_id,user_id,list_kind FROM repo_access_entries WHERE project_id=? ORDER BY github_id",
        project,
      );
      assert.deepEqual(entries, [
        { github_id: 2, user_id: invited, list_kind: "whitelist" },
        { github_id: 8, user_id: null, list_kind: "whitelist" },
      ]);
      assert.ok(await db.one(
        "SELECT 1 FROM repo_access_policies WHERE project_id=? AND min_role='whitelist_only'", project,
      ));
      assert.ok(await db.one("SELECT 1 FROM hub_owner_guard WHERE singleton=1"));
      assert.equal((await db.rows("SELECT * FROM hub_access_audit WHERE operation='migration.backfill_failed'")).length, 2);
      assert.equal((await db.rows("SELECT * FROM hub_access_audit WHERE operation='hub.enroll'")).length, 1);
      // Re-running the backfill on an already imported database changes nothing:
      // settings, owner guard, members, policies, entries and audits stay identical.
      const current = await snapshotNew(db);
      if (imported) assert.deepEqual(current, imported);
      else imported = current;
      if (!pass) await db.run("DELETE FROM migrations WHERE name=?", migration);
    });
  }
  await transaction(pool, async (db) => {
    await assert.rejects(db.run("DELETE FROM hub_members WHERE user_id=?", owner), { errno: 1451 });
    await assert.rejects(db.run("UPDATE hub_members SET role='user' WHERE user_id=?", owner), { errno: 1451 });
    await assert.rejects(db.run("UPDATE hub_members SET enabled=FALSE WHERE user_id=?", owner), { errno: 3819 });
    await assert.rejects(db.run("UPDATE hub_members SET role='owner' WHERE user_id=?", guest), { errno: 1062 });
    await assert.rejects(cutover(db, owner, now), { code: "MIGRATION_NOT_READY" });
    assert.equal((await reconcile(db, owner, now)).equivalent, true);
    assert.equal((await migrationStatus(db, now)).canCutover, true);
    // Swapping identities keeps the same count but must fail the live coverage check.
    await db.run("UPDATE repo_access_entries SET github_id=9 WHERE github_id=8");
    await assert.rejects(cutover(db, owner, now), { code: "MIGRATION_NOT_READY" });
    await db.run("UPDATE repo_access_entries SET github_id=8 WHERE github_id=9");
    assert.equal((await cutover(db, owner, now)).schemaPhase, "new_only");
    assert.equal((await migrationStatus(db, now)).legacyFallbackEnabled, false);
    assert.equal((await rollback(db, owner, now)).schemaPhase, "dual_read");
    assert.equal((await migrationStatus(db, now)).canCutover, false);
    // A manual transaction that bypasses the guard (delete guard row + demote the
    // owner) leaves zero owners; live coverage must block cutover until restored.
    await db.run("DELETE FROM hub_owner_guard");
    await db.run("UPDATE hub_members SET role='user' WHERE user_id=?", owner);
    const ownerless = await reconcile(db, owner, now);
    assert.equal(ownerless.equivalent, false);
    assert.equal(ownerless.counts.owners, 0);
    await assert.rejects(cutover(db, owner, now), { code: "MIGRATION_NOT_READY" });
    await db.run("UPDATE hub_members SET role='owner' WHERE user_id=?", owner);
    await db.run("INSERT INTO hub_owner_guard VALUES (1)");
    assert.equal((await reconcile(db, owner, now)).equivalent, true);
    assert.equal((await migrationStatus(db, now)).canCutover, true);
    await db.run("DELETE FROM hub_members WHERE user_id=?", invited);
    await db.run("UPDATE hub_members SET user_id=? WHERE user_id=?", invited, owner);
    assert.ok(await db.one("SELECT 1 FROM hub_members WHERE user_id=? AND owner_guard=1", invited));
    await db.run("UPDATE migrations SET checksum=REPEAT('0',64) WHERE name=?", migration);
  });
  await assert.rejects(migrate(pool), /Applied migration changed: 008_access_model.sql/);
});

test("ownerless legacy DB bootstraps an owner, ignores inactive prebind rows and requires onboarding", async (t) => {
  const { pool, close } = await temporaryDatabase();
  t.after(close);
  const now = Date.now();
  await transaction(pool, async (db) => {
    await db.run("DELETE FROM migrations WHERE name=?", migration);
    await db.run("DELETE FROM hub_access_settings");
    await db.run("DELETE FROM hub_members");
    await db.run("DELETE FROM hub_owner_guard");
    await db.run("DELETE FROM repo_access_policies");
    await db.run("DELETE FROM repo_access_entries");
    await db.run("DELETE FROM hub_access_audit");
    // Only a legacy repository approval exists: populated detection must include it.
    await db.run("INSERT INTO hub_repositories(app_id,repo_id,installation_id,account_id) VALUES (81,171,19,123)");
  });
  await migrate(pool);
  const initial = await transaction(pool, (db) =>
    db.one<{ hub_access_mode: string; onboarding_complete: number }>(
      "SELECT hub_access_mode,onboarding_complete FROM hub_access_settings WHERE singleton=1",
    ),
  );
  assert.equal(initial?.hub_access_mode, "approval");
  assert.equal(initial?.onboarding_complete, 1);
  assert.equal(
    await transaction(pool, (db) => db.one("SELECT 1 FROM hub_members WHERE role='owner'")),
    undefined,
  );
  const legacyUser = randomUUID();
  await transaction(pool, (db) =>
    db.run("INSERT INTO users VALUES (?,?,'','')", legacyUser, "legacy_actor"),
  );
  assert.equal((await transaction(pool, (db) => reconcile(db, legacyUser, now))).equivalent, false);

  const config: AppConfig = {
    appId: 81,
    slug: "fixture",
    clientId: "fixture-client",
    clientSecret: randomUUID(),
    webhookSecret: randomUUID(),
    callback: "https://example.invalid/github/callback",
    key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
    bootstrapId: 77,
  };
  const send: Transport = async (target) => {
    const { pathname } = new URL(target);
    if (pathname === "/login/oauth/access_token") return Response.json({ access_token: "fixture-token" });
    if (pathname === "/user") return Response.json({ id: 77, login: "lead" });
    throw Error("Unexpected GitHub request " + pathname);
  };
  const app = { config, send };
  const started = (await identity(
    pool, app, { op: "start_github_login", body: {} }, "", () => now,
  )) as Wire<"start_github_login">;
  const account = (await identity(
    pool,
    app,
    { op: "finish_github_login", body: { state: started.state, binding: started.binding, code: "fixture" } },
    "",
    () => now,
  )) as Wire<"finish_github_login">;
  assert.equal(account.hubRole, "owner");
  assert.equal(account.hubAccessMode, "approval");
  assert.equal(account.onboardingRequired, false);
  assert.equal(
    (await transaction(pool, (db) =>
      db.one<{ github_id: number }>("SELECT github_id FROM github_hub_admin WHERE singleton=1"),
    ))?.github_id,
    77,
  );
  assert.ok(await transaction(pool, (db) => db.one("SELECT 1 FROM hub_owner_guard WHERE singleton=1")));

  // Pre-005 offline prebind creates an inactive github_users row with no member row.
  await prebind(pool, { users: [{ userId: legacyUser, githubId: 88 }], projects: [] });
  const report = await transaction(pool, (db) => reconcile(db, account.userId, now));
  assert.equal(report.equivalent, true);
  assert.equal(report.counts.missingUsers, 0);
  assert.equal(report.counts.owners, 1);
  assert.equal((await transaction(pool, (db) => migrationStatus(db, now))).canCutover, true);
  assert.equal((await transaction(pool, (db) => cutover(db, account.userId, now))).schemaPhase, "new_only");
});

test("008 rejects mismatched legacy tuples, retires cleanly and revokes pending/implicit legacy grants", async (t) => {
  const { pool, close } = await temporaryDatabase();
  t.after(close);
  const now = Date.now();
  const owner = randomUUID(), invited = randomUUID(), legacyUser = randomUUID();
  const first = randomUUID(), second = randomUUID();
  await transaction(pool, async (db) => {
    await db.run("DELETE FROM migrations WHERE name=?", migration);
    await db.run("DELETE FROM hub_access_settings");
    await db.run("DELETE FROM hub_members");
    await db.run("DELETE FROM hub_owner_guard");
    await db.run("DELETE FROM repo_access_policies");
    await db.run("DELETE FROM repo_access_entries");
    await db.run("DELETE FROM hub_access_audit");
    for (const [githubId, id, name] of [[1, owner, "owner"], [2, invited, "invited"], [4, legacyUser, "legacy"]] as const) {
      await db.run("INSERT INTO users VALUES (?,?,'','')", id, "fixture_" + name);
      await db.run("INSERT INTO github_users VALUES (?,?,?,TRUE)", githubId, id, "fixture_" + name);
    }
    await db.run("INSERT INTO github_hub_admin VALUES (1,1)");
    await db.run("INSERT INTO projects VALUES (?, 'lab/one'), (?, 'lab/two')", first, second);
    await db.run("INSERT INTO repos VALUES (?, 'lab/one'), (?, 'lab/two')", first, second);
    await db.run(
      "INSERT INTO members VALUES (?,?,'owner'),(?,?,'admin'),(?,?,'developer')",
      first, owner, first, invited, first, legacyUser,
    );
    await db.run(
      `INSERT INTO github_projects VALUES
       (4,?,5,6,7,'lab/one','active',?,NULL),(5,?,5,6,7,'lab/two','active',?,NULL)`,
      first, now, second, now,
    );
    await db.run("INSERT INTO hub_repositories VALUES (5,4,6,0,7),(5,5,6,0,7)");
    await db.run("INSERT INTO hub_users VALUES (1,7),(2,42),(3,7),(4,7)");
    // 2 belongs to a different account than the project; 3 is a pending numeric
    // identity; 1 and 4 are verified legacy collaborator proofs.
    await db.run(
      "INSERT INTO hub_proofs VALUES (1,7,5,4,?),(2,42,5,4,?),(3,7,5,4,?),(4,7,5,4,?)",
      now + 60000, now + 60000, now + 60000, now + 60000,
    );
  });
  await migrate(pool);
  await transaction(pool, async (db) => {
    assert.deepEqual(
      await db.rows<{ github_id: number }>(
        "SELECT github_id FROM repo_access_entries WHERE project_id=? ORDER BY github_id", first,
      ),
      [{ github_id: 1 }, { github_id: 3 }, { github_id: 4 }],
    );
    const members = await db.rows<{ user_id: string; role: string; explicit_role: number }>(
      "SELECT user_id,role,explicit_role FROM hub_members ORDER BY role,user_id",
    );
    assert.deepEqual(
      members.filter((m) => m.user_id === invited || m.user_id === legacyUser)
        .map((m) => [m.role, m.explicit_role]),
      [["user", 0], ["user", 0]],
    );
    assert.equal((await reconcile(db, owner, now)).equivalent, true);

    // Uninviting a pending numeric identity removes its imported proof grant.
    await removeUser(db, 3, now, 7, owner);
    assert.equal(await db.one("SELECT 1 FROM hub_users WHERE github_id=3 AND account_id=7"), undefined);
    assert.equal(await db.one("SELECT 1 FROM hub_proofs WHERE github_id=3"), undefined);
    assert.equal(await db.one("SELECT 1 FROM repo_access_entries WHERE github_id=3"), undefined);

    // A retired/unbound project no longer requires a policy for reconciliation.
    await db.run("UPDATE github_projects SET status='paused',checked_at=0 WHERE project_id=?", second);
    await retireProject(db, second, now);
    const retired = await reconcile(db, owner, now);
    assert.equal(retired.equivalent, true);
    assert.equal(retired.counts.boundProjects, 1);

    // Revoking the legacy invitation demotes only the implicit legacy-derived user.
    await changeAdmission(db, 5, owner, { op: "set_hub_user", body: { githubId: 4, ownerId: 7, allow: false } }, now);
    assert.deepEqual(
      await db.one<{ role: string; explicit_role: number }>(
        "SELECT role,explicit_role FROM hub_members WHERE user_id=?", legacyUser,
      ),
      { role: "guest", explicit_role: 0 },
    );
    assert.equal(await db.one("SELECT 1 FROM repo_access_entries WHERE github_id=4"), undefined);
    assert.ok(await db.one(
      "SELECT 1 FROM hub_access_audit WHERE operation='site.role' AND subject_user_id=? AND detail->>'$.after'='guest'",
      legacyUser,
    ));
    await changeAdmission(db, 5, owner, { op: "set_hub_user", body: { githubId: 4, ownerId: 7, allow: true } }, now);
    assert.deepEqual(
      await db.one<{ role: string; explicit_role: number }>(
        "SELECT role,explicit_role FROM hub_members WHERE user_id=?", legacyUser,
      ),
      { role: "user", explicit_role: 0 },
    );
    assert.equal((await reconcile(db, owner, now)).equivalent, true);
  });
});

test("008 backfill enforces the exact expiry boundary, strict legacy tuples and idempotent re-runs", async (t) => {
  const { pool, close } = await temporaryDatabase();
  t.after(close);
  const fixed = Date.now();
  const owner = randomUUID(), u2 = randomUUID(), u4 = randomUUID(), u5 = randomUUID(), u6 = randomUUID();
  const u7 = randomUUID(), u8 = randomUUID(), u9 = randomUUID(), u10 = randomUUID(), u12 = randomUUID();
  const p1 = randomUUID(), p2 = randomUUID(), p3 = randomUUID(), p4 = randomUUID(), p5 = randomUUID();
  await transaction(pool, async (db) => {
    await resetForMigration(db);
    for (const [githubId, id, login] of [
      [1, owner, "owner"], [2, u2, "u2"], [4, u4, "u4"], [5, u5, "u5"], [6, u6, "u6"],
      [7, u7, "u7"], [8, u8, "u8"], [9, u9, "u9"], [10, u10, "u10"],
    ] as const) {
      await db.run("INSERT INTO users VALUES (?,?,'','')", id, "fixture_" + login);
      await db.run("INSERT INTO github_users VALUES (?,?,?,TRUE)", githubId, id, login);
    }
    await db.run("INSERT INTO github_hub_admin VALUES (1,1)");
    for (const [id, name] of [
      [p1, "lab/one"], [p2, "lab/two"], [p3, "lab/three"], [p4, "lab/four"], [p5, "lab/five"],
    ] as const) {
      await db.run("INSERT INTO projects VALUES (?,?)", id, name);
      await db.run("INSERT INTO repos VALUES (?,?)", id, name);
    }
    // p1 valid (app 4, repo 5, install 6, account 7); p2 valid under account 42;
    // p3 installation mismatch; p4 ownership mismatch; p5 paused/retired tombstone.
    await db.run(
      `INSERT INTO github_projects VALUES
       (5,?,4,6,7,'lab/one','active',?,NULL),
       (6,?,5,66,42,'lab/two','active',?,NULL),
       (8,?,4,6,7,'lab/three','active',?,NULL),
       (9,?,4,6,7,'lab/four','active',?,NULL),
       (10,?,4,6,7,'lab/five','paused',?,NULL)`,
      p1, fixed, p2, fixed, p3, fixed, p4, fixed, p5, fixed,
    );
    // repo 8/9 rows carry the wrong installation/owner tuple; repo 11 has no
    // github_projects binding at all (unbound legacy approval + proof).
    await db.run(
      `INSERT INTO hub_repositories VALUES
       (4,5,6,0,7),(5,6,66,0,42),(4,8,9,0,7),(4,9,6,0,8),(4,10,6,0,7),(4,11,6,0,7)`,
    );
    await db.run(
      `INSERT INTO hub_users VALUES
       (2,7),(3,7),(4,7),(5,7),(6,7),(7,7),(10,7),(11,7),(8,8),(9,8),(2,42),(7,42)`,
    );
    // User 4 expires exactly at :now (must be excluded); user 5 expired one ms
    // earlier; user 6 active one ms later. Users 2,3,6 are imported on p1 and
    // users 2,7 on p2 (same github_id in two accounts/installations).
    await db.run(
      `INSERT INTO hub_proofs VALUES
       (2,7,4,5,?),(3,7,4,5,?),(4,7,4,5,?),(5,7,4,5,?),(6,7,4,5,?),
       (2,42,5,6,?),(7,42,5,6,?),
       (8,8,4,8,?),(9,8,4,9,?),(10,7,4,10,?),(11,7,4,11,?)`,
      fixed + 60_000, fixed + 60_000, fixed, fixed - 1, fixed + 1,
      fixed + 60_000, fixed + 60_000,
      fixed + 60_000, fixed + 60_000, fixed + 60_000, fixed + 60_000,
    );
  });
  const migrateAt = async (now: number) => {
    const original = Date.now;
    Date.now = () => now;
    try {
      await migrate(pool);
    } finally {
      Date.now = original;
    }
  };
  await migrateAt(fixed);
  await transaction(pool, async (db) => {
    assert.deepEqual(
      await db.rows("SELECT schema_phase,legacy_fallback_enabled,onboarding_complete FROM hub_access_settings"),
      [{ schema_phase: "dual_read", legacy_fallback_enabled: 1, onboarding_complete: 1 }],
    );
    const entries = await db.rows<{ project_id: string; github_id: number; user_id: string | null; list_kind: string }>(
      "SELECT project_id,github_id,user_id,list_kind FROM repo_access_entries ORDER BY project_id,github_id",
    );
    const byProject = (id: string) => entries.filter((e) => e.project_id === id);
    // Exact boundary: expires == :now is excluded; expires == :now+1 is included.
    assert.deepEqual(
      byProject(p1).map((e) => [e.github_id, e.user_id, e.list_kind]),
      [[2, u2, "whitelist"], [3, null, "whitelist"], [6, u6, "whitelist"]],
    );
    // The same github_id may hold one whitelist row per project/account; pending
    // numeric IDs stay user_id NULL and have no fabricated member/account.
    assert.deepEqual(
      byProject(p2).map((e) => [e.github_id, e.user_id, e.list_kind]),
      [[2, u2, "whitelist"], [7, u7, "whitelist"]],
    );
    assert.equal(entries.filter((e) => e.github_id === 2).length, 2);
    // Paused legacy tombstone with a matching tuple is imported, but coverage
    // ignores its active proof. Mismatched tuples and unbound proofs import nothing.
    assert.deepEqual(byProject(p5).map((e) => [e.github_id, e.user_id]), [[10, u10]]);
    for (const id of [p3, p4]) assert.deepEqual(byProject(id), []);
    assert.equal(entries.some((e) => e.github_id === 11), false);
    assert.deepEqual(
      await db.rows<{ project_id: string; min_role: string }>(
        "SELECT project_id,min_role FROM repo_access_policies ORDER BY min_role",
      ).then((rows) => Object.fromEntries(rows.map((r) => [r.project_id, r.min_role]))),
      { [p1]: "whitelist_only", [p2]: "whitelist_only", [p5]: "whitelist_only" },
    );
    const members = await db.rows<{ user_id: string; role: string; explicit_role: number }>(
      "SELECT user_id,role,explicit_role FROM hub_members",
    );
    assert.deepEqual(
      Object.fromEntries(members.map((m) => [m.user_id, [m.role, m.explicit_role]])),
      {
        [owner]: ["owner", 1],
        [u2]: ["user", 0], [u4]: ["user", 0], [u5]: ["user", 0], [u6]: ["user", 0],
        [u7]: ["user", 0], [u8]: ["user", 0], [u9]: ["user", 0], [u10]: ["user", 0],
      },
    );
    assert.equal(members.length, 9);
    assert.ok(await db.one("SELECT 1 FROM hub_owner_guard WHERE singleton=1"));

    // Mismatched tuples are excluded from the backfill but still block cutover:
    // active projects with hub_repositories rows need a policy.
    const blocked = await reconcile(db, owner, fixed);
    assert.equal(blocked.equivalent, false);
    assert.deepEqual(blocked.counts, {
      owners: 1, members: 9, policies: 3, whitelist: 6, githubUsers: 9, missingUsers: 0,
      boundProjects: 5, missingPolicies: 2, activeProofs: 5, missingWhitelist: 0,
    });
    await assert.rejects(cutover(db, owner, fixed), { code: "MIGRATION_NOT_READY" });

    // Removing the mismatched legacy approvals (their proofs cascade) clears the
    // policy gap; paused/unbound rows do not block reconciliation.
    await db.run("DELETE FROM hub_repositories WHERE app_id=4 AND repo_id IN (8,9)");
    const clean = await reconcile(db, owner, fixed);
    assert.equal(clean.equivalent, true);
    assert.deepEqual(clean.counts, {
      owners: 1, members: 9, policies: 3, whitelist: 6, githubUsers: 9, missingUsers: 0,
      boundProjects: 3, missingPolicies: 0, activeProofs: 5, missingWhitelist: 0,
    });
    assert.equal((await migrationStatus(db, fixed)).canCutover, true);

    // A legacy identity/proof that appears while dual_read is live already shows
    // as missing coverage until the idempotent backfill is re-run.
    await db.run("INSERT INTO users VALUES (?,?,'','')", u12, "fixture_u12");
    await db.run("INSERT INTO github_users VALUES (12,?,'u12',TRUE)", u12);
    await db.run("INSERT INTO hub_users VALUES (12,7)");
    await db.run("INSERT INTO hub_proofs VALUES (12,7,4,5,?)", fixed + 60_000);
    const pending = await reconcile(db, owner, fixed);
    assert.equal(pending.equivalent, false);
    assert.deepEqual(
      {
        missingUsers: pending.counts.missingUsers,
        missingWhitelist: pending.counts.missingWhitelist,
        activeProofs: pending.counts.activeProofs,
        githubUsers: pending.counts.githubUsers,
      },
      { missingUsers: 1, missingWhitelist: 1, activeProofs: 6, githubUsers: 10 },
    );
    await assert.rejects(cutover(db, owner, fixed), { code: "MIGRATION_NOT_READY" });

    // Re-running 008 (migration ledger row removed) backfills only what is
    // missing, without duplicating existing entries or policies.
    await db.run("DELETE FROM migrations WHERE name=?", migration);
  });
  await migrateAt(fixed);
  await transaction(pool, async (db) => {
    assert.deepEqual(
      await db.rows<{ github_id: number; user_id: string | null }>(
        "SELECT github_id,user_id FROM repo_access_entries WHERE project_id=? ORDER BY github_id", p1,
      ),
      [
        { github_id: 2, user_id: u2 }, { github_id: 3, user_id: null },
        { github_id: 6, user_id: u6 }, { github_id: 12, user_id: u12 },
      ],
    );
    assert.equal((await db.rows("SELECT * FROM repo_access_entries")).length, 7);
    assert.equal((await db.rows("SELECT * FROM repo_access_policies")).length, 3);
    assert.equal((await db.rows("SELECT * FROM hub_members WHERE user_id=?", u12)).length, 1);
    assert.equal(
      (await db.one<{ role: string }>("SELECT role FROM hub_members WHERE user_id=?", u12))?.role, "user",
    );
    assert.equal((await db.rows("SELECT * FROM hub_proofs")).length, 10);
    assert.equal((await db.rows("SELECT * FROM migrations WHERE name=?", migration)).length, 1);
    const recovered = await reconcile(db, owner, fixed);
    assert.equal(recovered.equivalent, true);
    assert.deepEqual(recovered.counts, {
      owners: 1, members: 10, policies: 3, whitelist: 7, githubUsers: 10, missingUsers: 0,
      boundProjects: 3, missingPolicies: 0, activeProofs: 6, missingWhitelist: 0,
    });
    assert.equal((await migrationStatus(db, fixed)).canCutover, true);
    assert.equal((await cutover(db, owner, fixed)).schemaPhase, "new_only");
  });
  // A forced re-run in new_only is a no-op: phase, ACL rows and old tables stay put.
  await transaction(pool, (db) => db.run("DELETE FROM migrations WHERE name=?", migration));
  await migrateAt(fixed);
  await migrateAt(fixed);
  await transaction(pool, async (db) => {
    assert.deepEqual(
      await db.rows("SELECT schema_phase,legacy_fallback_enabled FROM hub_access_settings"),
      [{ schema_phase: "new_only", legacy_fallback_enabled: 0 }],
    );
    assert.equal((await db.rows("SELECT * FROM repo_access_entries")).length, 7);
    assert.equal((await db.rows("SELECT * FROM repo_access_policies")).length, 3);
    assert.equal((await db.rows("SELECT * FROM hub_members")).length, 10);
    assert.equal((await db.rows("SELECT * FROM hub_owner_guard")).length, 1);
    assert.equal((await db.rows("SELECT * FROM hub_proofs")).length, 10);
    assert.equal((await db.rows("SELECT * FROM migrations WHERE name=?", migration)).length, 1);
    assert.equal((await db.rows("SELECT * FROM hub_access_receipts")).length, 0);
    assert.equal((await db.rows("SELECT * FROM hub_mcp_tokens")).length, 0);
  });
});
