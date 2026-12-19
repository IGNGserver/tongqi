import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { transaction } from "../../packages/database/db.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import { begin, client } from "../../packages/github/client.ts";
import { freshness, pendingRequests } from "../../packages/github/directory.ts";
import { digest, grantLogin, securityLog } from "./access.ts";
import { hubUser, refreshSoon, synchronize } from "./directory.ts";
import type { Integration } from "./github.ts";
import type { Call } from "./tasks.ts";

type IdentityCall = Extract<
  Call,
  {
    op:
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
    await transaction(pool, (db) =>
      db.run(
        "INSERT INTO github_login_states VALUES (?,?,?)",
        digest(start.state),
        digest(binding),
        clock() + 300000,
      ),
    );
    return { ...start, binding };
  }
  if (c.op === "finish_github_login") {
    const { state, binding, code } = c.body;
    const expires = await transaction(pool, async (db) => {
      const row = await db.one<{ expires: number }>(
        `SELECT expires FROM github_login_states
        WHERE nonce=? AND binding=? FOR UPDATE`,
        digest(state),
        digest(binding),
      );
      ensure(row && row.expires > clock(), "UNAUTHENTICATED");
      await db.run("DELETE FROM github_login_states WHERE nonce=?", digest(state));
      return row.expires;
    });
    const person = await client(config, send).login(code, state);
    const account = await transaction(pool, async (db) => {
      await db.run("SELECT revision FROM github_directory WHERE singleton=1 FOR UPDATE");
      const now = clock();
      ensure(now < expires, "UNAUTHENTICATED");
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
      if (
        config.bootstrapId === person.id &&
        !(await db.one("SELECT github_id FROM github_hub_admin WHERE singleton=1"))
      ) {
        await db.run("INSERT INTO github_hub_admin VALUES (1,?)", person.id);
        await securityLog(db, now, "admin.bootstrap", null, userId, String(person.id));
      }
      await securityLog(db, now, "github.login", null, userId, String(person.id));
      return { ...(await grantLogin(db, userId, now)), username: person.login };
    });
    await refreshSoon(pool, app, clock);
    return account;
  }
  if (c.op === "redeem_cli_code") {
    return transaction(pool, async (db) => {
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
      ensure(user, "UNAUTHENTICATED");
      await db.run("DELETE FROM github_cli_codes WHERE digest=?", key);
      await securityLog(db, now, "cli.login", null, user.userId, "GitHub");
      return { ...(await grantLogin(db, user.userId, now)), username: user.username };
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
  if (c.op === "refresh_github") return synchronize(pool, app, clock);
  if (c.op === "confirm_github_transfer") {
    ensure(actor.admin, "FORBIDDEN");
    await synchronize(pool, app, clock, { ...c.body, token });
    return { ok: true };
  }
  const pending = await pendingRequests(config, send, actor.githubId).catch(() => null);
  return transaction(pool, async (db) => {
    const { admin, githubId } = await hubUser(db, token, clock());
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
