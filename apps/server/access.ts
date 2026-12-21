import { hubMember, lockHub, lockRepo, repoDecision } from "./hub.ts";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import type { DB } from "../../packages/database/db.ts";
import type { Context, Request, Session } from "../../packages/protocol/v1.ts";
import { ensure, fail } from "../../packages/coordination/errors.ts";
import { ttl } from "../../packages/coordination/rules.ts";

import { reconcile } from "../../packages/github/sync.ts";
import { days } from "./lifecycle.ts";

type Role = Context["project"]["role"];
type Credential = {
  userId: string;
  projectId: string | null;
  agentId: string | null;
  sessionId: string | null;
  parent?: string;
  expires?: number;
};
export type Actor = Credential & { projectId: string; role: Role; name: string; now: number };
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const management = (a: Actor) => !a.agentId && !a.sessionId && ["admin", "owner"].includes(a.role);

export async function grantLogin(db: DB, userId: string, now: number) {
  const token = await issue(db, userId);
  const duration = days("TONGQI_LOGIN_DAYS", 7);
  ensure(duration, "INVALID");
  await db.run("INSERT INTO login_grants VALUES (?,?,?)", digest(token), digest(token), now + duration);
  return { userId, token };
}

export async function issue(
  db: DB,
  userId: string,
  projectId: string | null = null,
  agentId: string | null = null,
  sessionId: string | null = null,
) {
  const token = randomBytes(32).toString("base64url");
  await db.run(
    "INSERT INTO credentials VALUES (?,?,?,?,?)",
    digest(token),
    userId,
    projectId,
    agentId,
    sessionId,
  );
  return token;
}

export async function identify(
  db: DB,
  token: string,
  now: number,
  projectId?: string,
  humanOnly = false,
) {
  ensure(token, "UNAUTHENTICATED");
  const actor = await db.one<Credential>(
    `SELECT c.user_id userId, c.project_id projectId, c.agent_id agentId, c.session_id sessionId,
      g.parent_digest parent,g.expires FROM credentials c JOIN github_users u ON u.user_id=c.user_id AND u.active=1 LEFT JOIN login_grants g ON g.digest=c.digest
      WHERE c.digest=? AND (c.agent_id IS NOT NULL OR g.expires>?) FOR SHARE`,
    digest(token),
    now,
  );
  if (!actor) {
    // Disabled accounts must report ACCOUNT_DISABLED for their existing login
    // credential even after the login grant was revoked on disable; once the
    // account is re-enabled that old token is permanently UNAUTHENTICATED.
    const stale = await db.one<{ active: number; memberEnabled: number | null }>(
      `SELECT u.active, h.enabled memberEnabled
       FROM credentials c JOIN github_users u ON u.user_id=c.user_id
       LEFT JOIN hub_members h ON h.user_id=c.user_id
       WHERE c.digest=? FOR SHARE`,
      digest(token),
    );
    if (stale && (stale.active === 0 || stale.memberEnabled === 0)) fail("ACCOUNT_DISABLED");
    fail("UNAUTHENTICATED");
  }
  // REST human endpoints authenticate as 401 before the generic project-scope check.
  if (humanOnly) ensure(!actor.projectId && !actor.agentId && !actor.sessionId, "UNAUTHENTICATED");
  ensure(!actor.projectId || actor.projectId === projectId, "FORBIDDEN");
  const user = await hubMember(db, actor.userId);
  ensure(user, "UNAUTHENTICATED");
  ensure(user.enabled, "ACCOUNT_DISABLED");
  return { ...actor, user };
}

export async function authorize(
  db: DB,
  token: string,
  projectId: string,
  clock: () => number,
): Promise<Actor> {
  await lockHub(db);
  await lockRepo(db, projectId);
  const { user, ...actor } = await identify(db, token, clock(), projectId);
  const decision = await repoDecision(db, user, projectId, clock());
  ensure(decision.allowed, "FORBIDDEN");
  return { ...actor, projectId, role: decision.role, name: decision.name, now: clock() };
}

export async function syncMember(
  db: DB,
  projectId: string,
  userId: string,
  previous: Role | null,
  role: "admin" | "developer" | null,
  now: number,
) {
  if (previous === role) return;
  if ((previous === "admin" || previous === "owner") && role !== "admin") {
    await db.run(
      "DELETE FROM github_app_states WHERE project_id=? AND digest IN (SELECT digest FROM credentials WHERE user_id=?)",
      projectId,
      userId,
    );
    await db.run("DELETE FROM github_app_links WHERE project_id=? AND owner_id=?", projectId, userId);
    await reconcile(db, projectId);
    await db.run("DELETE FROM github_hooks WHERE project_id=? AND owner_id=?", projectId, userId);
  }
  if (!role) {
    await release(db, projectId, userId);
    // Imported legacy proof grants are tied to the verified collaborator relation;
    // explicit Hub ACL entries (created_by set) keep their own lifetime.
    await db.run(
      `DELETE FROM repo_access_entries
       WHERE project_id=? AND user_id=? AND list_kind='whitelist' AND created_by IS NULL`,
      projectId,
      userId,
    );
    await db.run("DELETE FROM members WHERE project_id=? AND user_id=?", projectId, userId);
  } else {
    await db.run(
      "INSERT INTO members VALUES (?,?,?) ON DUPLICATE KEY UPDATE role=?",
      projectId,
      userId,
      role,
      role,
    );
  }
  const action = role ? "github.member." + role : "github.member.removed";
  await db.run(
    "INSERT INTO events(project_id,sent_at,operation,user_id,subject) VALUES (?,?,?,?,?)",
    projectId,
    now,
    action,
    userId,
    userId,
  );
  await securityLog(db, now, action, projectId, userId, previous ?? "none");
}

export async function securityLog(
  db: DB,
  now: number,
  operation: string,
  projectId: string | null,
  userId: string | null,
  detail: string,
) {
  await db.run(
    "INSERT INTO github_audit(sent_at,operation,project_id,user_id,detail) VALUES (?,?,?,?,?)",
    now,
    operation,
    projectId,
    userId,
    detail,
  );
}

export async function release(db: DB, projectId: string, userId: string) {
  await db.run(
    `UPDATE tasks SET session_id=NULL WHERE project_id=? AND
    session_id IN (SELECT id FROM sessions WHERE project_id=? AND user_id=?)
    AND JSON_UNQUOTE(body->'$.progress') <> 'finished'`,
    projectId,
    projectId,
    userId,
  );
  await revoke(db, projectId, "user_id", userId);
}

async function revoke(db: DB, p: string, field: "user_id" | "agent_id", id: string) {
  await db.run(
    `UPDATE agents SET revoked=1 WHERE project_id=? AND ${field === "user_id" ? field : "id"}=?`,
    p,
    id,
  );
  await db.run(`UPDATE sessions SET revoked=1 WHERE project_id=? AND ${field}=?`, p, id);
  await db.run(`DELETE FROM credentials WHERE project_id=? AND ${field}=?`, p, id);
}

export async function revokeAgent(db: DB, a: Actor, id: string) {
  ensure(!a.sessionId && !a.agentId, "FORBIDDEN");
  const agent = await db.one<{ user_id: string }>(
    "SELECT user_id FROM agents WHERE project_id=? AND id=?",
    a.projectId,
    id,
  );
  ensure(agent, "NOT_FOUND");
  ensure(management(a) || agent.user_id === a.userId, "FORBIDDEN");
  await revoke(db, a.projectId, "agent_id", id);
}

export async function open(db: DB, a: Actor, { device, harness }: Request<"open_session">) {
  ensure(!a.sessionId && a.role !== "observer", "FORBIDDEN");
  if (a.agentId) {
    const agent = await db.one<{ device: string; harness: string }>(
      "SELECT device,harness FROM agents WHERE project_id=? AND id=? AND revoked=0",
      a.projectId,
      a.agentId,
    );
    ensure(agent && agent.device === device && agent.harness === harness, "FORBIDDEN");
  }
  const sessionId = randomUUID();
  const session: Session = {
    sessionId,
    device,
    harness,
    userId: a.userId,
    agentId: a.agentId,
    online: true,
    lastSeen: new Date(a.now).toISOString(),
  };
  await db.run(
    "INSERT INTO sessions VALUES (?,?,?,?,?,?,?,0)",
    a.projectId,
    sessionId,
    a.userId,
    a.agentId,
    device,
    harness,
    a.now,
  );
  const token = await issue(db, a.userId, a.projectId, a.agentId, sessionId);
  if (!a.agentId) {
    ensure(a.parent && a.expires, "UNAUTHENTICATED");
    await db.run("INSERT INTO login_grants VALUES (?,?,?)", digest(token), a.parent, a.expires);
  }
  return { token, session };
}

export async function sessions(db: DB, a: Actor): Promise<Session[]> {
  const rows = await db.rows<Omit<Session, "lastSeen" | "online"> & { seen: number; revoked: number }>(
    `SELECT s.id sessionId,s.user_id userId,s.agent_id agentId,s.device,s.harness,s.seen,
      (s.revoked OR c.digest IS NULL OR (s.agent_id IS NULL AND COALESCE(g.expires,0)<=?)) revoked
      FROM sessions s LEFT JOIN credentials c ON c.project_id=s.project_id AND c.session_id=s.id
      LEFT JOIN login_grants g ON g.digest=c.digest WHERE s.project_id=?`,
    a.now,
    a.projectId,
  );
  return rows.map(({ seen, revoked, ...s }) => ({
    ...s,
    lastSeen: new Date(seen).toISOString(),
    online: !revoked && a.now - seen < ttl,
  }));
}

export async function live(db: DB, a: Actor, renew: boolean) {
  ensure(a.sessionId && a.role !== "observer", "FORBIDDEN");
  const s = (await sessions(db, a)).find((s) => s.sessionId === a.sessionId) ?? fail("UNAUTHENTICATED");
  if (!renew) ensure(s.online, "STALE_SESSION");
  if (renew) {
    // Drop old reservations before renewing the session, even if nobody read the board during the outage.
    if (!s.online)
      await db.run(
        `UPDATE tasks SET session_id=NULL WHERE project_id=? AND session_id=?
      AND JSON_UNQUOTE(body->'$.progress') <> 'finished'`,
        a.projectId,
        a.sessionId,
      );
    await db.run("UPDATE sessions SET seen=? WHERE project_id=? AND id=?", a.now, a.projectId, a.sessionId);
    s.lastSeen = new Date(a.now).toISOString();
    s.online = true;
  }
  return s;
}
