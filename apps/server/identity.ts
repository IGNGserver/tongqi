import { accessAudit, bumpPolicy, enroll, hubMember, lockHub } from "./hub.ts";
import { approved, changeAdmission } from "./admissions.ts";
import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { transaction, type DB } from "../../packages/database/db.ts";
import { ensure, fail } from "../../packages/coordination/errors.ts";
import { begin, client } from "../../packages/github/client.ts";
import { freshness, pendingRequests, userRepositories } from "../../packages/github/directory.ts";
import { digest, grantLogin, securityLog } from "./access.ts";
import { hubUser, refreshSoon, synchronize } from "./directory.ts";
import type { Integration } from "./github.ts";
import type { Call } from "./tasks.ts";

type IdentityCall = Extract<
  Call,
  {
    op:
      | "list_hub_admissions"
      | "set_hub_user"
      | "set_hub_repository"
      | "start_github_login"
      | "finish_github_login"
      | "github_status"
      | "refresh_github"
      | "confirm_github_transfer"
      | "issue_cli_code"
      | "redeem_cli_code";
  }
>;
export function isIdentityCall(c: Call): c is IdentityCall {
  return [
    "list_hub_admissions",
    "set_hub_user",
    "set_hub_repository",
    "start_github_login",
    "finish_github_login",
    "github_status",
    "refresh_github",
    "confirm_github_transfer",
    "issue_cli_code",
    "redeem_cli_code",
  ].includes(c.op);
}
const secret = () => randomBytes(32).toString("base64url");

export async function bindGithubUser(
  db: DB,
  person: { id: number; login: string },
  now: number,
  bootstrap: boolean,
) {
  const settings = await lockHub(db, true);
  const existing = await db.one<{ user_id: string }>(
    "SELECT user_id FROM github_users WHERE github_id=? FOR UPDATE",
    person.id,
  );
  const userId = existing?.user_id ?? randomUUID();
  if (!existing) {
    // The private legacy username column is never used for identity resolution.
    await db.run("INSERT INTO users VALUES (?,?,'','')", userId, "gh_" + userId);
    await db.run("INSERT INTO github_users VALUES (?,?,?,1)", person.id, userId, person.login);
  } else {
    await db.run("UPDATE github_users SET login=?,active=1 WHERE github_id=?", person.login, person.id);
  }
  const member = await enroll(db, userId, now, bootstrap);
  ensure(member.enabled, "ACCOUNT_DISABLED");
  if (bootstrap) {
    if (settings.schemaPhase !== "new_only")
      await db.run("INSERT INTO github_hub_admin VALUES (1,?)", person.id);
    await securityLog(db, now, "admin.bootstrap", null, userId, "GitHub");
  }
  await accessAudit(db, now, userId, "github.login", { bootstrap, role: member.hubRole });
  return {
    userId,
    githubId: person.id,
    hubRole: member.hubRole,
    hubAccessMode: settings.mode,
    onboardingRequired: !settings.onboardingComplete,
  };
}

export async function identity(
  pool: Pool,
  app: Integration,
  c: IdentityCall,
  token: string,
  clock: () => number,
) {
  const { config, send } = app;
  if (c.op === "start_github_login") {
    const start = begin(config);
    const binding = secret();
    const expires = clock() + 300000;
    await transaction(pool, (db) =>
      db.run("INSERT INTO github_login_states VALUES (?,?,?)", digest(start.state), digest(binding), expires),
    );
    return { ...start, binding, expiresAt: new Date(expires).toISOString() };
  }
  if (c.op === "finish_github_login") {
    const { state, binding, code } = c.body;
    const { expires, epoch } = await transaction(pool, async (db) => {
      const row = await db.one<{ expires: number }>(
        `SELECT expires FROM github_login_states
        WHERE nonce=? AND binding=? FOR UPDATE`,
        digest(state),
        digest(binding),
      );
      ensure(row, "OAUTH_STATE_INVALID");
      ensure(row.expires > clock(), "OAUTH_EXPIRED");
      await db.run("DELETE FROM github_login_states WHERE nonce=?", digest(state));
      return { expires: row.expires, epoch: (await lockHub(db)).policyEpoch };
    });
    const { person, read } = await client(config, send)
      .login(code, state)
      .catch(() => fail("GITHUB_UNAVAILABLE"));
    const permits = await transaction(pool, async (db) =>
      (await lockHub(db)).schemaPhase === "new_only" ? [] : approved(db, config.appId, person.id),
    );
    const verifiedAt = clock();
    const { granted, checked } = await userRepositories(
      read,
      permits,
      config.appId,
      client(config, send).appRead,
    );
    const account = await transaction(pool, async (db) => {
      const settings = await lockHub(db, true);
      await db.run("SELECT revision FROM github_directory WHERE singleton=1 FOR UPDATE");
      const now = clock();
      ensure(now < expires, "OAUTH_EXPIRED");
      ensure(epoch === settings.policyEpoch, "OAUTH_DIRECTORY_CHANGED");
      // Bootstrap is allowed whenever the site truly has no owner yet, including a
      // populated legacy/pre-005 database whose onboarding is marked complete and
      // therefore has no fresh-site wizard. An existing owner/admin can never be
      // overwritten; only the operator-configured bootstrap GitHub ID qualifies.
      const bootstrap =
        config.bootstrapId === person.id &&
        !(await db.one("SELECT 1 FROM hub_members WHERE role='owner' FOR UPDATE")) &&
        !(await db.one("SELECT 1 FROM github_hub_admin WHERE singleton=1"));
      const profile = await bindGithubUser(db, person, now, bootstrap);
      const { userId } = profile;
      // An incomplete read cannot renew or invalidate earlier evidence.
      for (const a of permits) {
        if (!checked.has(a.installationId)) continue;
        await db.run(
          "DELETE FROM hub_proofs WHERE github_id=? AND app_id=? AND repo_id=?",
          person.id,
          config.appId,
          a.repoId,
        );
        if (granted.has(a.repoId))
          await db.run(
            "INSERT INTO hub_proofs VALUES (?,?,?,?,?)",
            person.id,
            a.ownerId,
            config.appId,
            a.repoId,
            verifiedAt + 8 * 3600_000,
          );
      }
      await securityLog(db, now, "github.login", null, userId, "GitHub");
      return { ...profile, ...(await grantLogin(db, userId, now)), username: person.login };
    });
    await refreshSoon(pool, app, clock, { githubId: person.id });
    return account;
  }
  if (c.op === "redeem_cli_code") {
    return transaction(pool, async (db) => {
      await lockHub(db);
      const key = digest(c.body.code);
      const now = clock();
      const user = await db.one<{ userId: string; username: string }>(
        `SELECT u.user_id userId,u.login username
        FROM github_cli_codes k JOIN credentials c ON c.digest=k.parent_digest
        JOIN login_grants g ON g.digest=c.digest JOIN github_users u ON u.user_id=c.user_id
        WHERE k.digest=? AND k.expires>? AND g.expires>? AND u.active=1 FOR UPDATE`,
        key,
        now,
        now,
      );
      ensure(user && (await hubMember(db, user.userId))?.enabled, "UNAUTHENTICATED");
      await db.run("DELETE FROM github_cli_codes WHERE digest=?", key);
      await securityLog(db, now, "cli.login", null, user.userId, "GitHub");
      return { ...(await grantLogin(db, user.userId, now)), username: user.username };
    });
  }
  if (c.op === "set_hub_repository" || c.op === "set_hub_user" || c.op === "list_hub_admissions") {
    return transaction(pool, async (db) => {
      const settings = await lockHub(db, true);
      await db.run("SELECT revision FROM github_directory WHERE singleton=1 FOR UPDATE");
      const actor = await hubUser(db, token, clock());
      ensure(actor.admin, "FORBIDDEN");
      if (c.op === "list_hub_admissions")
        return {
          users: await db.rows(
            "SELECT github_id githubId,account_id ownerId FROM hub_users ORDER BY account_id,github_id",
          ),
          repositories: await approved(db, config.appId),
        };
      ensure(settings.schemaPhase !== "new_only", "CONFLICT");
      if (c.op === "set_hub_repository" && c.body.allow && settings.mode === "private")
        ensure(actor.hubRole === "owner", "MODE_REPO_ADD_FORBIDDEN");
      await bumpPolicy(db);
      await changeAdmission(db, config.appId, actor.userId, c, clock());
      return { ok: true };
    });
  }
  const actor = await transaction(pool, (db) => hubUser(db, token, clock()));
  if (c.op === "issue_cli_code") {
    const code = secret();
    await transaction(pool, async (db) => {
      await hubUser(db, token, clock());
      await db.run("DELETE FROM github_cli_codes WHERE parent_digest=?", digest(token));
      await db.run(
        "INSERT INTO github_cli_codes VALUES (?,?,?)",
        digest(code),
        digest(token),
        clock() + 60000,
      );
    });
    return { code };
  }
  if (c.op === "refresh_github")
    return synchronize(pool, app, clock, undefined, actor.admin ? undefined : { githubId: actor.githubId });
  if (c.op === "confirm_github_transfer") {
    ensure(actor.admin, "FORBIDDEN");
    await synchronize(pool, app, clock, { ...c.body, token });
    return { ok: true };
  }
  const requests = await pendingRequests(config, send, actor.githubId).catch(() => null);
  return transaction(pool, async (db) => {
    const { admin, githubId } = await hubUser(db, token, clock());
    const legacy = (await lockHub(db)).schemaPhase !== "new_only";
    const invited = legacy
      ? await db.rows<{ account_id: number }>("SELECT account_id FROM hub_users WHERE github_id=?", githubId)
      : [];
    const owners = new Set(invited.map((r) => r.account_id));
    const pending = requests?.filter((r) => owners.has(r.id)).map((r) => r.login) ?? null;
    const transfers = admin
      ? await db.rows(
          `SELECT repo_id repoId,pending_owner ownerId FROM github_projects
      WHERE app_id=? AND status='transfer' AND pending_owner IS NOT NULL`,
          config.appId,
        )
      : [];
    const stale = !!(await db.one(
      `SELECT m.project_id FROM members m JOIN github_projects p ON m.project_id=p.project_id
      WHERE m.user_id=? AND (p.status<>'active' OR p.checked_at<=?) LIMIT 1`,
      actor.userId,
      clock() - freshness,
    ));
    return {
      admin,
      githubId,
      transfers,
      stale,
      pending,
      installUrl: "https://github.com/apps/" + config.slug + "/installations/new",
    };
  });
}
