import { hookManager } from "../../packages/github/webhook.ts";
import { hubUser } from "./directory.ts";
import { accessAudit, lockHub, lockRepo, repoDecision } from "./hub.ts";
import { replay, remember } from "./receipt.ts";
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
  if (c.op === "start_github_app" || c.op === "connect_github_app")
    return appRequest(pool, app, token, clock, c.body);

  const local = <T,>(fn: (db: DB, a: Actor) => Promise<T>) =>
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
    const authorizedLink = async (db: DB, id: string) => {
      const link = await lookup(db, id);
      ensure(
        await db.one(
          `SELECT 1 FROM github_projects g JOIN github_users u ON u.user_id=? AND u.active=1
        ${hookManager} AND u.github_id=?
        AND g.project_id=? AND g.app_id=? AND g.installation_id=? AND g.account_id=? AND g.repo_id=? AND g.repo=?`,
          link.owner_id,
          link.github_user,
          p,
          link.app_id,
          link.installation_id,
          link.account_id,
          link.repo_id,
          link.repo,
        ),
        "FORBIDDEN",
      );
      return link;
    };
    const link = await local((db) => authorizedLink(db, c.body.linkId));
    const read = await remote.access(link);
    const { facts, heads } = await history(read, link, c.body.pr);
    return local(async (db, a) => {
      const current = await authorizedLink(db, link.id);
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
}

type AppRequest = {
  projectId: string;
  repo?: string;
  requestId?: string;
  state?: string;
  code?: string;
};

// Legacy and REST entry points share the state binding, one-use burn and live authorization.
// A site policy manager can configure an integration but receives no pull or check data here.
export async function appRequest(
  pool: Pool,
  app: Integration | undefined,
  token: string,
  clock: () => number,
  body: AppRequest,
) {
  ensure(app, "GITHUB_UNAVAILABLE");
  const p = body.projectId;
  const key = digest(token);
  const op = body.state ? "connect_github_app" : "start_github_app";
  const receipt = body.requestId ? { ...body, requestId: body.requestId } : null;
  const local = <T,>(fn: (db: DB, a: Actor, repo: string) => Promise<T>) =>
    transaction(pool, async (db) => {
      await lockHub(db, true);
      await lockRepo(db, p);
      const now = clock();
      const user = await hubUser(db, token, now);
      const decision = await repoDecision(db, user, p, now);
      ensure("fullName" in decision, "NOT_FOUND");
      ensure(decision.reason !== "REPO_UNAVAILABLE" && (decision.manager || user.admin), "FORBIDDEN");
      ensure(body.repo === undefined || body.repo === decision.fullName, "NOT_FOUND");
      const actor = {
        userId: user.userId,
        projectId: p,
        name: decision.name,
        role: decision.role,
        sessionId: null,
        agentId: null,
        now,
      };
      return fn(db, actor, decision.fullName);
    });
  const done = async (db: DB, a: Actor, repo: string, result: object) => {
    await audit(db, a, op, repo);
    await accessAudit(db, a.now, a.userId, op, { linked: op === "connect_github_app" }, p);
    if (receipt) await remember(db, a.userId, op, receipt, result);
    return result;
  };
  const available = async (db: DB, repo: string) => {
    ensure(await db.one("SELECT repo FROM repos WHERE project_id=? AND repo=?", p, repo), "NOT_FOUND");
    ensure(
      !(await db.one("SELECT id FROM github_app_links WHERE project_id=? AND repo=?", p, repo)),
      "CONFLICT",
    );
    ensure(!(await db.one("SELECT id FROM github_hooks WHERE project_id=? AND repo=?", p, repo)), "CONFLICT");
  };
  if (op === "start_github_app")
    return local(async (db, a, repo) => {
      if (receipt) await replay(db, a.userId, op, receipt);
      await available(db, repo);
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
      return done(db, a, repo, { ...start, expiresAt: new Date(a.now + 300000).toISOString() });
    });
  // Burn the state before contacting GitHub, even if the exchange fails.
  const { state: nonce, code } = body;
  ensure(nonce && code, "INVALID");
  const pending = await local(async (db, a, repo) => {
    const cached = receipt && (await replay(db, a.userId, op, receipt));
    if (cached) return { cached };
    await available(db, repo);
    const state = await db.one<{ expires: number }>(
      `SELECT expires FROM github_app_states
      WHERE nonce=? AND digest=? AND project_id=? AND repo=? FOR UPDATE`,
      digest(nonce),
      key,
      p,
      repo,
    );
    ensure(state && state.expires > a.now, "FORBIDDEN");
    await db.run("DELETE FROM github_app_states WHERE nonce=?", digest(nonce));
    const expected = await db.one<Pick<Link, "installation_id" | "repo_id" | "account_id" | "github_user">>(
      `SELECT g.installation_id,g.repo_id,g.account_id,u.github_id github_user FROM github_projects g
       JOIN github_users u ON u.user_id=? WHERE g.project_id=? AND g.app_id=? AND g.repo=?`,
      a.userId,
      p,
      app.config.appId,
      repo,
    );
    ensure(expected, "FORBIDDEN");
    return { expiry: state.expires, expected, repo };
  });
  if ("cached" in pending) return pending.cached;
  const identity = await client(app.config, app.send).authorize(pending.repo, code, nonce, pending.expected);
  return local(async (db, a, repo) => {
    ensure(pending.expiry > a.now && pending.repo === repo, "FORBIDDEN");
    if (receipt) ensure(!(await replay(db, a.userId, op, receipt)), "CONFLICT");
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
    await available(db, repo);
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
    return done(db, a, repo, {
      linkId: id,
      repo,
      installationId: identity.installation_id,
      repositoryId: identity.repo_id,
      syncedAt: null,
      ...(receipt ? {} : { pulls: [] }),
    });
  });
}
