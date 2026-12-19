import { randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { transaction, type DB } from "../../packages/database/db.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import { begin, client, type AppConfig, type Link, type Transport } from "../../packages/github/client.ts";
import { history } from "../../packages/github/history.ts";
import { checkState, ingest, published, reconcile } from "../../packages/github/sync.ts";
import type { Call } from "./tasks.ts";
import { authorize, digest, management, type Actor } from "./access.ts";
import { audit } from "./events.ts";

export type Integration = { config: AppConfig; send: Transport };
export type AdminCall = Extract<
  Call,
  {
    op:
      | "list_github_apps"
      | "start_github_app"
      | "connect_github_app"
      | "sync_github_app"
      | "disconnect_github_app";
  }
>;
export function isAdminCall(c: Call): c is AdminCall {
  return [
    "list_github_apps",
    "start_github_app",
    "connect_github_app",
    "sync_github_app",
    "disconnect_github_app",
  ].includes(c.op);
}
function describe({ pulls, checks }: Awaited<ReturnType<typeof published>>, link: Link, preferred?: number) {
  return {
    linkId: link.id,
    repo: link.repo,
    installationId: link.installation_id,
    repositoryId: link.repo_id,
    syncedAt: link.synced ? new Date(link.synced).toISOString() : null,
    pulls: pulls
      .filter((r) => r.repo === link.repo)
      .sort((a, b) => Number(b.pr === preferred) - Number(a.pr === preferred) || b.updated - a.updated)
      .slice(0, 20)
      .map((r) => ({
        pr: r.pr,
        state: r.state,
        branch: r.branch,
        target: r.target,
        sha: r.sha,
        checks: checkState(checks, r),
        updatedAt: new Date(r.updated).toISOString(),
      })),
  };
}

export async function administer(
  pool: Pool,
  c: AdminCall,
  token: string,
  clock: () => number,
  app?: Integration,
) {
  const p = c.body.projectId;
  const key = digest(token);
  const local = <T>(fn: (db: DB, a: Actor) => Promise<T>) =>
    transaction(pool, async (db) => {
      const actor = await authorize(db, token, p, clock);
      ensure(management(actor), "FORBIDDEN");
      return fn(db, actor);
    });
  const lookup = async (db: DB, id: string) => {
    const link = await db.one<Link>("SELECT * FROM github_app_links WHERE project_id=? AND id=?", p, id);
    ensure(link, "NOT_FOUND");
    return link;
  };
  if (c.op === "list_github_apps")
    return local(async (db) => {
      const links = await db.rows<Link>("SELECT * FROM github_app_links WHERE project_id=? ORDER BY repo", p);
      const facts = links.length ? await published(db, p) : { pulls: [], checks: [] };
      return { slug: app?.config.slug ?? null, links: links.map((l) => describe(facts, l)) };
    });
  if (c.op === "disconnect_github_app")
    return local(async (db, a) => {
      const link = await lookup(db, c.body.linkId);
      await db.run("DELETE FROM github_app_links WHERE id=? AND project_id=?", link.id, p);
      await reconcile(db, p);
      await audit(db, a, c.op, link.repo);
      return { ok: true };
    });
  ensure(app, "FORBIDDEN");
  const remote = client(app.config, app.send);
  if (c.op === "sync_github_app") {
    const link = await local((db) => lookup(db, c.body.linkId));
    const read = await remote.access(link);
    const { facts, heads } = await history(read, link, c.body.pr);
    return local(async (db, a) => {
      const current = await lookup(db, link.id);
      // Discard the whole snapshot if a live delivery arrived during the REST reads.
      ensure(current.revision === link.revision, "CONFLICT");
      for (const sha of heads)
        await db.run("DELETE FROM github_app_checks WHERE link_id=? AND sha=?", link.id, sha);
      for (const fact of facts) await ingest(db, link.id, link.repo, fact.type, fact.raw, true);
      await db.run("UPDATE github_app_links SET synced=?,revision=revision+1 WHERE id=?", a.now, link.id);
      await reconcile(db, p);
      await audit(db, a, c.op, link.repo);
      return describe(await published(db, p), { ...link, synced: a.now }, c.body.pr);
    });
  }
  const repo = c.body.repo;
  const available = async (db: DB) => {
    ensure(await db.one("SELECT repo FROM repos WHERE project_id=? AND repo=?", p, repo), "NOT_FOUND");
    ensure(
      !(await db.one("SELECT id FROM github_app_links WHERE project_id=? AND repo=?", p, repo)),
      "CONFLICT",
    );
    ensure(!(await db.one("SELECT id FROM github_hooks WHERE project_id=? AND repo=?", p, repo)), "CONFLICT");
  };
  if (c.op === "start_github_app")
    return local(async (db, a) => {
      await available(db);
      const start = begin(app.config);
      await db.run(
        "DELETE FROM github_app_states WHERE expires<=? OR (digest=? AND project_id=? AND repo=?)",
        a.now,
        key,
        p,
        repo,
      );
      await db.run(
        "INSERT INTO github_app_states VALUES (?,?,?,?,?)",
        digest(start.state),
        key,
        p,
        repo,
        a.now + 300000,
      );
      await audit(db, a, c.op, repo);
      return start;
    });
  // Burn the state before contacting GitHub, even if the exchange fails.
  const expiry = await local(async (db, a) => {
    await available(db);
    const state = await db.one<{ expires: number }>(
      `SELECT expires FROM github_app_states
      WHERE nonce=? AND digest=? AND project_id=? AND repo=? FOR UPDATE`,
      digest(c.body.state),
      key,
      p,
      repo,
    );
    ensure(state && state.expires > a.now, "FORBIDDEN");
    await db.run("DELETE FROM github_app_states WHERE nonce=?", digest(c.body.state));
    return state.expires;
  });
  const identity = await remote.authorize(repo, c.body.code, c.body.state);
  return local(async (db, a) => {
    ensure(expiry > a.now, "FORBIDDEN");
    ensure(
      await db.one(
        `SELECT project_id FROM github_projects WHERE project_id=? AND repo_id=?
      AND installation_id=? AND account_id=? AND app_id=?`,
        p,
        identity.repo_id,
        identity.installation_id,
        identity.account_id,
        identity.app_id,
      ),
      "FORBIDDEN",
    );
    ensure(
      await db.one(
        "SELECT user_id FROM github_users WHERE user_id=? AND github_id=?",
        a.userId,
        identity.github_user,
      ),
      "FORBIDDEN",
    );
    await available(db);
    const id = randomUUID();
    await db.run(
      `INSERT INTO github_app_links
      (id,project_id,repo,owner_id,app_id,installation_id,account_id,repo_id,github_user,github_login)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id,
      p,
      repo,
      a.userId,
      identity.app_id,
      identity.installation_id,
      identity.account_id,
      identity.repo_id,
      identity.github_user,
      identity.github_login,
    );
    await db.run("DELETE FROM github_app_states WHERE project_id=? AND repo=?", p, repo);
    await reconcile(db, p);
    await audit(db, a, c.op, repo);
    return describe(await published(db, p), await lookup(db, id));
  });
}
