import { lockHub, repoDecisions } from "./hub.ts";
import { identity, isIdentityCall } from "./identity.ts";
import { randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { transaction, type DB } from "../../packages/database/db.ts";
import { input, output, tools, type Operation } from "../../packages/protocol/v1.ts";
import { ensure, fail, Fault } from "../../packages/coordination/errors.ts";
import {
  authorize,
  digest,
  identify,
  issue,
  live,
  management,
  open,
  revokeAgent,
  type Actor,
} from "./access.ts";
import { audit, send, updates } from "./events.ts";
import { enabled, provision } from "../../packages/github/webhook.ts";
import { administer, isAdminCall, type Integration } from "./github.ts";
import { logout } from "./lifecycle.ts";
import { coordinate, context, type Call } from "./tasks.ts";

async function dispatch(db: DB, a: Actor, c: Call) {
  const { projectId, userId } = a;
  switch (c.op) {
    case "get_context":
      return context(db, a, c.body);
    case "get_updates":
      return updates(db, a, c.body.after);
    case "list_webhooks":
      ensure(management(a), "FORBIDDEN");
      return {
        enabled: enabled(),
        hooks: await db.rows("SELECT id hookId,repo FROM github_hooks WHERE project_id=?", projectId),
      };
    case "issue_webhook": {
      ensure(management(a), "FORBIDDEN");
      const hook = await provision(db, projectId, c.body.repo, userId);
      await audit(db, a, c.op, hook.repo);
      return hook;
    }
    case "revoke_webhook": {
      ensure(management(a), "FORBIDDEN");
      const hook = await db.one<{ repo: string }>(
        "SELECT repo FROM github_hooks WHERE project_id=? AND id=?",
        projectId,
        c.body.hookId,
      );
      ensure(hook, "NOT_FOUND");
      await db.run("DELETE FROM github_hooks WHERE project_id=? AND id=?", projectId, c.body.hookId);
      await audit(db, a, c.op, hook.repo);
      return { ok: true };
    }
    case "issue_agent": {
      ensure(!a.sessionId && !a.agentId && a.role !== "observer", "FORBIDDEN");
      const { device, harness } = c.body;
      const agentId = randomUUID();
      await db.run("INSERT INTO agents VALUES (?,?,?,?,?,0)", projectId, agentId, userId, device, harness);
      await audit(db, a, c.op, agentId);
      return {
        token: await issue(db, userId, projectId, agentId),
        agent: { agentId, userId, device, harness, revoked: false },
      };
    }
    case "revoke_agent":
      await revokeAgent(db, a, c.body.agentId);
      await audit(db, a, c.op, c.body.agentId);
      return { ok: true };
    case "open_session": {
      const result = await open(db, a, c.body);
      await audit(db, a, c.op, result.session.sessionId);
      return result;
    }
    case "heartbeat":
      return live(db, a, true);
    case "check_conflicts":
    case "record_merge":
      return coordinate(db, a, c);
    default:
      await live(db, a, false);
      if (c.op === "send_message") return send(db, a, c.body);
      return coordinate(db, a, c);
  }
}

async function execute(db: DB, c: Call, token: string, mcp: boolean, clock: () => number) {
  if (
    isIdentityCall(c) ||
    c.op === "login" ||
    c.op === "register" ||
    c.op === "create_project" ||
    c.op === "set_member" ||
    c.op === "add_repo"
  )
    fail("FORBIDDEN");
  if (c.op === "logout") return logout(db, digest(token));
  if (c.op === "list_projects") {
    await lockHub(db);
    const { user } = await identify(db, token, clock());
    const rows = await repoDecisions(db, user, clock());
    return {
      projects: rows.filter(r => r.allowed).map(({projectId, name, role}) => ({projectId, name, role}))
        .sort((a,b) => a.name.localeCompare(b.name)),
    };
  }
  const b = c.body;
  const a = await authorize(db, token, b.projectId, clock);
  if (mcp) ensure(a.sessionId, "FORBIDDEN");
  return executeActor(db, a, c, digest(token));
}

export async function executeActor(db: DB, a: Actor, c: Call, credentialDigest: string) {
  const b = c.body;
  if (c.op === "record_merge" || c.op === "revoke_webhook") ensure(management(a), "FORBIDDEN");
  if (!("requestId" in b)) return dispatch(db, a, c);
  const key = [a.projectId, credentialDigest, b.requestId];
  const fingerprint = digest(JSON.stringify([c.op, b]));
  const receipt = await db.one<{ fingerprint: string; response: unknown }>(
    "SELECT fingerprint,response FROM receipts WHERE project_id=? AND digest=? AND request_id=?",
    ...key,
  );
  if (receipt) {
    ensure(receipt.fingerprint === fingerprint, "CONFLICT");
    return receipt.response;
  }
  const response = await dispatch(db, a, c);
  await db.run("INSERT INTO receipts VALUES (?,?,?,?,?)", ...key, fingerprint, JSON.stringify(response));
  return response;
}

export function service(pool: Pool, clock: () => number = Date.now, app?: Integration) {
  return async (op: string, raw: unknown, token: string, mcp = false) => {
    ensure(Object.hasOwn(input, op), "NOT_FOUND");
    if (mcp)
      ensure(
        tools.some((t) => t === op),
        "FORBIDDEN",
      );
    const parsed = input[op as Operation].safeParse(raw);
    ensure(parsed.success, "INVALID");
    const call = { op, body: parsed.data } as Call;
    try {
      if (isIdentityCall(call)) {
        if (!app && (call.op === "start_github_login" || call.op === "finish_github_login")) {
          const unavailable = new Fault("GITHUB_UNAVAILABLE");
          if (call.op === "start_github_login") unavailable.status = 503;
          throw unavailable;
        }
        ensure(app, "FORBIDDEN");
        return output[call.op].parse(await identity(pool, app, call, token, clock));
      }
      if (isAdminCall(call)) return output[call.op].parse(await administer(pool, call, token, clock, app));
      return await transaction(pool, async (db) => {
        const result = await execute(db, call, token, mcp, clock);
        return output[call.op].parse(result);
      });
    } catch (e) {
      if (e instanceof Fault) throw e;
      if ((e as { code?: string }).code === "ER_DUP_ENTRY") fail("CONFLICT");
      console.error("Service failure", op);
      fail("INTERNAL");
    }
  };
}
export type Service = ReturnType<typeof service>;
