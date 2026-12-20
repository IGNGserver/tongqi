import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { temporaryDatabase } from "./mysql.ts";
import { migrate, transaction, type DB } from "../packages/database/db.ts";
import { cutover, migrationStatus, reconcile, rollback } from "../packages/database/migration.ts";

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
              if (sql.includes("INSERT IGNORE INTO repo_access_entries")) throw Error("interrupted import");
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
