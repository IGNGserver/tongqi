import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import type { z } from "zod";
import { ensure, fail, Fault } from "../../packages/coordination/errors.ts";
import { ttl } from "../../packages/coordination/rules.ts";
import { transaction, type DB } from "../../packages/database/db.ts";
import { mcp, type McpTool } from "../../packages/mcp/http.ts";
import type { restInput } from "../../packages/protocol/access.ts";
import { output } from "../../packages/protocol/v1.ts";
import { digest, type Actor } from "./access.ts";
import { hubMember, lockHub, lockRepo, repoDecision } from "./hub.ts";
import { executeActor } from "./service.ts";
import type { Call } from "./tasks.ts";

type Token = {
  tokenId: string;
  userId: string;
  scope: "user" | "repo";
  projectId: string | null;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  generation: number;
};
const select = `SELECT token_id tokenId,user_id userId,scope,project_id projectId,label,
  created_at createdAt,last_used_at lastUsedAt,expires_at expiresAt,revoked_at revokedAt,generation
  FROM hub_mcp_tokens`;
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();

export async function listTokens(db: DB, userId: string) {
  const tokens = await db.rows<Token>(select + " WHERE user_id=? ORDER BY created_at DESC,token_id", userId);
  return tokens.map((t) => ({
    tokenId: t.tokenId,
    label: t.label,
    scope: t.scope,
    projectId: t.projectId,
    createdAt: iso(t.createdAt),
    lastUsedAt: iso(t.lastUsedAt),
    expiresAt: iso(t.expiresAt),
    revoked: t.revokedAt !== null,
  }));
}

// Checking that a session exists at issuance does not grant access to another
// session's inbox. Each collaborative call proves its session independently.
async function session(db: DB, userId: string, projectId: string, now: number, key?: string) {
  return db.one<{ sessionId: string; agentId: string | null; seen: number }>(
    `SELECT s.id sessionId,s.agent_id agentId,s.seen FROM sessions s
     JOIN credentials c ON c.project_id=s.project_id AND c.session_id=s.id AND c.user_id=s.user_id
     LEFT JOIN login_grants g ON g.digest=c.digest
     LEFT JOIN agents a ON a.project_id=s.project_id AND a.id=s.agent_id AND a.user_id=s.user_id
     WHERE s.user_id=? AND s.project_id=? AND s.revoked=0
       AND ((s.agent_id IS NULL AND g.expires>?) OR (a.revoked=0 AND c.agent_id=a.id))
       ${key ? "AND c.digest=?" : "AND s.seen>?"} LIMIT 1 FOR SHARE`,
    userId, projectId, now, key ?? now - ttl,
  );
}

async function mint(
  db: DB,
  userId: string,
  spec: Pick<Token, "scope" | "projectId" | "label" | "expiresAt" | "generation">,
  now: number,
) {
  const { scope, projectId, label, expiresAt, generation } = spec;
  if (projectId) {
    await lockRepo(db, projectId);
    const user = await hubMember(db, userId);
    ensure(user && (await repoDecision(db, user, projectId, now, true)).allowed, "REPO_ACCESS_DENIED");
    ensure(await session(db, userId, projectId, now), "MCP_SESSION_REQUIRED");
  }
  const tokenId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  await db.run(
    `INSERT INTO hub_mcp_tokens(token_id,digest,user_id,scope,project_id,label,created_at,expires_at,generation)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    tokenId, digest(token), userId, scope, projectId, label, now, expiresAt, generation,
  );
  return { tokenId, scope, projectId, token, createdAt: iso(now), expiresAt: iso(expiresAt) };
}

export async function createToken(db: DB, userId: string, body: z.output<typeof restInput.createToken>, now: number) {
  const { scope, projectId, label } = body;
  const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
  ensure(expiresAt === null || expiresAt > now, "INVALID");
  return mint(db, userId, { scope, projectId: projectId ?? null, label, expiresAt, generation: 0 }, now);
}

export async function rotateToken(db: DB, userId: string, tokenId: string, now: number) {
  const old = await db.one<Token>(select + " WHERE token_id=? AND user_id=? FOR UPDATE", tokenId, userId);
  ensure(old, "TOKEN_NOT_FOUND");
  ensure(old.revokedAt === null && (old.expiresAt === null || old.expiresAt > now), "CONFLICT");
  const fresh = await mint(db, userId, { ...old, generation: old.generation + 1 }, now);
  await db.run("UPDATE hub_mcp_tokens SET revoked_at=? WHERE token_id=?", now, tokenId);
  return { ...fresh, revokedAt: iso(now) };
}

export async function revokeToken(db: DB, userId: string, tokenId: string, isSiteAdmin: boolean, now: number) {
  const row = await db.one<Token>(select + " WHERE token_id=? FOR UPDATE", tokenId);
  ensure(row, "TOKEN_NOT_FOUND");
  if (row.userId !== userId)
    ensure(isSiteAdmin && (await hubMember(db, row.userId))?.enabled === false, "TOKEN_NOT_FOUND");
  if (row.revokedAt === null)
    await db.run("UPDATE hub_mcp_tokens SET revoked_at=? WHERE token_id=?", now, tokenId);
  return { ok: true, revokedAt: iso(row.revokedAt ?? now) };
}

export async function revokeUserTokens(db: DB, userId: string, now: number) {
  await db.run("UPDATE hub_mcp_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", now, userId);
}

function deny(reason: string): never {
  switch (reason) {
    case "REPO_UNAVAILABLE": fail("MCP_REPO_UNAVAILABLE");
    case "ACCOUNT_DISABLED": fail("MCP_ACCOUNT_DISABLED");
    case "REPO_BLACKLISTED": fail("MCP_REPO_BLACKLISTED");
    case "HUB_ROLE_TOO_LOW": fail("MCP_ROLE_TOO_LOW");
    default: fail("MCP_REPO_ACCESS_REVOKED");
  }
}

async function invoke(db: DB, clock: () => number, bearer: string, tool?: McpTool) {
  await lockHub(db);
  const key = digest(bearer);
  // Locking reads precede the first consistent read. A concurrent policy
  // change or token rotation must serialize with the entire tool dispatch.
  const scoped = await db.one<Token>(select + " WHERE digest=? FOR UPDATE", key);
  const auth = scoped ?? await db.one<{ projectId: string; userId: string }>(
    "SELECT project_id projectId,user_id userId FROM credentials WHERE digest=? AND session_id IS NOT NULL FOR SHARE",
    key,
  );
  ensure(auth, "UNAUTHENTICATED");
  const projectId = auth.projectId ?? tool?.args.projectId;
  if (projectId) await lockRepo(db, projectId);
  const user = await hubMember(db, auth.userId);
  const now = clock();
  ensure(user?.enabled, "MCP_ACCOUNT_DISABLED");
  if (scoped) {
    // retireProject marks this generation permanently unavailable. Rebinding
    // the same project must never reactivate a credential from an old install.
    ensure(scoped.generation !== -1, "MCP_REPO_UNAVAILABLE");
    ensure(scoped.revokedAt === null, "MCP_TOKEN_REVOKED");
    ensure(scoped.expiresAt === null || scoped.expiresAt > now, "MCP_TOKEN_EXPIRED");
    await db.run("UPDATE hub_mcp_tokens SET last_used_at=? WHERE token_id=?", now, scoped.tokenId);
  }
  if (!projectId) return; // User-scoped metadata has no repository target.
  const sessionToken = scoped ? tool?.sessionToken : bearer;
  const active = sessionToken ? await session(db, user.userId, projectId, now, digest(sessionToken)) : undefined;
  if (!scoped) ensure(active, "UNAUTHENTICATED");
  ensure(!tool || projectId === tool.args.projectId, "MCP_REPO_ACCESS_REVOKED");
  // MCP never trusts hub_proofs/approvedMember compatibility data: evaluate the
  // current Hub role, repo ACL and collaborator overlay for every request.
  const decision = await repoDecision(db, user, projectId, now, true);
  if (!decision.allowed) deny(decision.reason);
  if (!tool) return;
  let activeSession = active;
  if (scoped) {
    const discovery = ["get_context", "get_updates", "check_conflicts"].includes(tool.name);
    const fresh = !!active && now - active.seen < ttl;
    if (tool.name === "heartbeat") {
      // heartbeat is the existing session-renewal tool; a valid but stale session
      // credential must be able to reach live(renew=true).
      ensure(active, "MCP_SESSION_REQUIRED");
    } else if (discovery) {
      // Sessionless read-only discovery stays available with MCP tokens; a stale
      // or unrelated auth.sessionToken falls back to sessionless broadcast scope.
      if (!fresh) activeSession = undefined;
    } else ensure(fresh, "MCP_SESSION_REQUIRED");
  }
  const actor: Actor = {
    userId: user.userId,
    projectId,
    sessionId: activeSession?.sessionId ?? null,
    agentId: activeSession?.agentId ?? null,
    role: decision.role,
    name: decision.name,
    now,
  };
  // Receipts remain scoped to the actual collaboration session. Authorization
  // above always runs first, even for retries of previously successful writes.
  const call = { op: tool.name, body: tool.args } as Call;
  let result: unknown;
  try {
    result = await executeActor(db, actor, call, sessionToken ?? bearer);
  } catch (e) {
    if (e instanceof Fault) throw e;
    if ((e as { code?: string }).code === "ER_DUP_ENTRY") fail("CONFLICT");
    console.error("Service failure", tool.name);
    fail("INTERNAL");
  }
  return output[tool.name].parse(result);
}

export async function mcpRequest(pool: Pool, clock: () => number, body: unknown, token: string) {
  ensure(token, "UNAUTHENTICATED");
  return mcp(body, (tool) => transaction(pool, (db) => invoke(db, clock, token, tool)));
}
