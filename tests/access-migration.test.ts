import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { temporaryDatabase } from "./mysql.ts";
import { migrate, transaction, type DB } from "../packages/database/db.ts";
import { cutover, migrationStatus, reconcile, rollback } from "../packages/database/migration.ts";
import { identity } from "../apps/server/identity.ts";
import { prebind } from "../apps/server/migrate-identities.ts";
import { changeAdmission, removeUser, retireProject } from "../apps/server/admissions.ts";
import type { AppConfig, Transport } from "../packages/github/client.ts";
import type { Response as Wire } from "../packages/protocol/v1.ts";

const migration = "008_access_model.sql";
const owner = randomUUID(), invited = randomUUID(), guest = randomUUID(), project = randomUUID();
const originalTables = [
  "users", "projects", "members", "repos", "tasks", "events", "github_app_links", "github_projects",
  "github_users", "github_hub_admin", "hub_users", "hub_repositories", "hub_proofs", "hub_policy",
];

async function snapshot(db: DB) {
  const values = [];
  for (const table of originalTables) values.push(await db.rows("SELECT * FROM " + table + " ORDER BY 1,2"));
  return values;
}

async function seed(db: DB, now: number) {
  for (const [index, id] of [owner, invited, guest].entries()) {
    await db.run("INSERT INTO users VALUES (?,?,'','')", id, "fixture" + index);
    await db.run("INSERT INTO github_users VALUES (?,?,?,TRUE)", index + 1, id, "fixture" + index);
  }
  await db.run("INSERT INTO github_hub_admin VALUES (1,1)");
  await db.run("INSERT INTO projects VALUES (?,'existing')", project);
  await db.run("INSERT INTO members VALUES (?,?,'admin'),(?,?,'observer')", project, invited, project, guest);
  await db.run("INSERT INTO repos VALUES (?,'fixture/repo')", project);
  await db.run("INSERT INTO tasks VALUES (?,?,NULL,'{}')", project, randomUUID());
  await db.run(
    "INSERT INTO events(project_id,sent_at,operation,user_id,subject) VALUES (?,?,'fixture',?,'example')",
    project, now, owner,
  );
  await db.run("INSERT INTO github_projects VALUES (4,?,5,6,7,'fixture/repo','active',?,NULL)", project, now);
  await db.run(
    "INSERT INTO github_app_links VALUES (?,?,'fixture/repo',?,5,6,7,4,1,'fixture',?,0)",
    randomUUID(), project, owner, now,
  );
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
  // Fail the last import statement. No partial grants or completed migration
  // should escape, and the settings row must still permit legacy reads.
  const interrupted = {
    async getConnection() {
      const conn = await pool.getConnection();
      return new Proxy(conn, {
        get(target, prop) {
          if (prop === "execute")
            return (sql: string, args: (string | number | null)[]) => {
              if (sql.includes("INSERT INTO repo_access_entries")) throw Error("interrupted import");
              return target.execute(sql, args);
            };
          return Reflect.get(target, prop);
        },
      });
    },
  };
  const logged = t.mock.method(console, "error", () => {});
  await migrate(interrupted as typeof pool);
  assert.deepEqual(logged.mock.calls.map(c => c.arguments), [["migration.backfill_failed"]]);
  logged.mock.restore();
  await transaction(pool, async (db) => {
    assert.ok(await db.one(
      "SELECT 1 FROM hub_access_settings WHERE schema_phase='dual_read' AND legacy_fallback_enabled=TRUE",
    ));
    assert.ok(await db.one("SELECT 1 FROM hub_access_audit WHERE operation='migration.backfill_failed'"));
    assert.equal(await db.one("SELECT 1 FROM migrations WHERE name=?", migration), undefined);
    assert.equal(await db.one("SELECT 1 FROM hub_members"), undefined);
    assert.deepEqual(await snapshot(db), original);
  });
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
