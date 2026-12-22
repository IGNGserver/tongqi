import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { Pool } from "mysql2/promise";
import { WebSocket } from "ws";
import { grantLogin } from "../apps/server/access.ts";
import { removeUser } from "../apps/server/admissions.ts";
import { server } from "../apps/server/http.ts";
import { transaction } from "../packages/database/db.ts";
import { tools as catalogTools } from "../packages/protocol/v1.ts";
import { ttl } from "../packages/coordination/rules.ts";
import { fixtures } from "./fixtures.ts";
import { memoryDatabase } from "./memory.ts";
import { temporaryDatabase } from "./mysql.ts";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

type Raw = {
  method: string;
  path: string;
  status: number;
  text: string;
  data: any;
  headers: Headers;
};

type Conn = { execute: (sql: string, args: unknown[]) => Promise<[Record<string, any>[]]>; release?: () => void };

async function rawRows(pool: Pool, sql: string, args: unknown[] = []) {
  const conn = (await pool.getConnection()) as unknown as Conn;
  try {
    return (await conn.execute(sql, args))[0];
  } finally {
    conn.release?.();
  }
}

async function dumpDatabase(pool: Pool) {
  const tables = (await rawRows(
    pool,
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  )).map((row) => String(row.name));
  const dump: Record<string, unknown[]> = {};
  for (const table of tables) dump[table] = await rawRows(pool, `SELECT * FROM "${table}"`);
  return { tables, dump, text: JSON.stringify(dump) };
}

function captureConsole(t: TestContext) {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a))).join(" "));
  };
  for (const level of ["log", "info", "warn", "error", "debug"] as const) t.mock.method(console, level, record);
  return { lines, restore: () => t.mock.restoreAll() };
}

function assertFault(response: Raw, status: number, code: string) {
  assert.equal(response.status, status, response.method + " " + response.path);
  assert.deepEqual(Object.keys(response.data).sort(), ["error"]);
  assert.deepEqual(Object.keys(response.data.error).sort(), ["code", "message"]);
  assert.equal(response.data.error.code, code);
}

function assertClean(label: string, text: string, secrets: string[], numericIds: string[] = []) {
  for (const secret of secrets) assert.ok(!text.includes(secret), label + " leaked a secret");
  for (const id of numericIds) assert.ok(!text.includes(id), label + " leaked a numeric GitHub ID");
}

// One synthetic world per test: unique owner, hub_admin, user and two bound repos.
async function world(pool: Pool) {
  let now = Date.now();
  const clock = () => now;
  const seed = fixtures(pool, clock);
  const owner = await seed.account();
  const admin = await seed.account();
  const user = await seed.account();
  const p = await seed.project(admin.userId, "lab/alpha");
  const other = await seed.project(admin.userId, "lab/beta");
  await seed.role(p, user.userId, "developer"); // Includes an unexpired legacy proof.
  await transaction(pool, async (db) => {
    for (const [id, role] of [[owner.userId, "owner"], [admin.userId, "hub_admin"], [user.userId, "user"]] as const) {
      await db.run("INSERT INTO hub_members(user_id,role,created_at,updated_at) VALUES (?,?,?,?)", id, role, now, now);
    }
    await db.run("UPDATE hub_access_settings SET onboarding_complete=1 WHERE singleton=1");
  });
  const app = server(pool, clock);
  app.http.listen(0, "127.0.0.1");
  await once(app.http, "listening");
  const address = app.http.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port;
  const responses: Raw[] = [];
  async function request(
    method: string,
    path: string,
    token?: string,
    body?: unknown,
    headers: Record<string, string> = {},
    rawBody?: string,
  ): Promise<Raw> {
    const response = await fetch(url + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token !== undefined ? { Authorization: "Bearer " + token } : {}),
        ...headers,
      },
      body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    const entry: Raw = {
      method,
      path,
      status: response.status,
      text,
      data: text ? JSON.parse(text) : null,
      headers: response.headers,
    };
    responses.push(entry);
    assert.equal(response.headers.get("cache-control"), "no-store", method + " " + path);
    return entry;
  }
  async function close() {
    await app.close();
  }
  return {
    owner, admin, user, p, other, seed, url, responses, request, close,
    current: () => now,
    advance: (ms: number) => { now += ms; },
    setNow: (value: number) => { now = value; },
    rpc: (token: string | undefined, body: unknown, headers: Record<string, string> = {}) =>
      request("POST", "/mcp", token, body, headers),
    rpcRead: (token: string, projectId: string, auth?: string) => request("POST", "/mcp", token, {
      jsonrpc: "2.0", id: "req-read", method: "tools/call",
      params: { name: "get_context", arguments: { projectId }, ...(auth ? { auth: { sessionToken: auth } } : {}) },
    }),
    open: (token: string, projectId: string, device = "test") =>
      request("POST", "/v1/open_session", token, { projectId, device, harness: "test" }),
    issue: (token: string, fields: object) =>
      request("POST", "/v1/settings/mcp/tokens", token, { label: "synthetic", requestId: randomUUID(), ...fields }),
    change: (path: string, body: object, method = "PATCH", actor = admin.token) =>
      request(method, path, actor, { ...body, requestId: randomUUID() }),
    setPolicy: (projectId: string, minRole: string, actor = admin.token) =>
      request("PATCH", "/v1/my/repos/" + projectId + "/policy", actor, { minRole, requestId: randomUUID() }),
    addEntry: (projectId: string, listKind: string, githubId: number, actor = admin.token) =>
      request("POST", "/v1/my/repos/" + projectId + "/allowlist", actor, { listKind, githubId, requestId: randomUUID() }),
    removeEntry: (projectId: string, listKind: string, githubId: number, actor = admin.token) =>
      request("DELETE", "/v1/my/repos/" + projectId + "/allowlist/" + listKind + "/" + githubId, actor, { requestId: randomUUID() }),
  };
}
type World = Awaited<ReturnType<typeof world>>;

async function startWorld(t: TestContext) {
  const pool = memoryDatabase();
  const w = await world(pool);
  t.after(async () => {
    await w.close();
    await pool.end();
  });
  return { pool, w };
}

test("MCP token secrets are digest-only and returned once; DB, audit and HTTP responses stay clean", async (t) => {
  const { pool, w } = await startWorld(t);
  const logs = captureConsole(t);
  assert.equal((await w.setPolicy(w.p.projectId, "whitelist_only")).status, 200);
  assert.equal((await w.addEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 201);
  const own = await w.open(w.user.token, w.p.projectId);
  assert.equal(own.status, 200);

  const firstRequestId = randomUUID();
  const u1 = await w.issue(w.user.token, { scope: "user", requestId: firstRequestId });
  assert.equal(u1.status, 201);
  assert.equal(typeof u1.data.token, "string");
  assert.equal(u1.data.token.length, 43);
  assert.deepEqual(Object.keys(u1.data).sort(), ["createdAt", "expiresAt", "projectId", "scope", "token", "tokenId"]);
  // Replaying the same requestId returns metadata only, never the plaintext again.
  const replay = await w.issue(w.user.token, { scope: "user", requestId: firstRequestId });
  assert.equal(replay.status, 201);
  assert.equal(replay.data.tokenId, u1.data.tokenId);
  assert.ok(!("token" in replay.data) && !("digest" in replay.data));
  assert.equal((await w.rpc(u1.data.token, { jsonrpc: "2.0", id: "x", method: "tools/list" })).data.result.tools.length, catalogTools.length);

  const r1 = await w.issue(w.user.token, { scope: "repo", projectId: w.p.projectId });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.projectId, w.p.projectId);
  const r1b = await w.request("POST", "/v1/settings/mcp/tokens/" + r1.data.tokenId + "/rotate", w.user.token, {
    requestId: randomUUID(),
  });
  assert.equal(r1b.status, 201);
  assert.ok(r1b.data.token && r1b.data.token !== r1.data.token);
  assert.ok(r1b.data.revokedAt);
  // Rotation revokes the old digest immediately and activates the new one.
  const oldRepo = await w.rpc(r1.data.token, { jsonrpc: "2.0", id: "x", method: "tools/list" });
  assert.equal(oldRepo.data.error.code, -32001);
  assert.equal((await w.rpc(r1b.data.token, { jsonrpc: "2.0", id: "x", method: "tools/list" })).data.result.tools.length, catalogTools.length);

  // Metadata never exposes token material or digests; usage tracks last use.
  assert.equal((await w.rpcRead(u1.data.token, w.p.projectId)).data.result.isError, false);
  const listing = await w.request("GET", "/v1/settings/mcp/tokens?limit=100", w.user.token);
  assert.equal(listing.status, 200);
  for (const entry of listing.data.tokens) {
    assert.deepEqual(Object.keys(entry).sort(), [
      "createdAt", "expiresAt", "label", "lastUsedAt", "projectId", "revoked", "scope", "tokenId",
    ]);
  }
  const listedU1 = listing.data.tokens.find((entry: { tokenId: string }) => entry.tokenId === u1.data.tokenId);
  assert.ok(listedU1?.lastUsedAt && listedU1.revoked === false);
  const usage = await w.request("GET", "/v1/settings/usage?limit=1", w.user.token);
  assert.equal(usage.status, 200);
  assert.equal(usage.data.tokens.length, 1);
  assert.ok(usage.data.nextCursor);
  assert.equal(usage.data.mcpEndpoint, "/mcp");

  // A different user reusing the same requestId gets an independent token.
  const adminToken = await w.request("POST", "/v1/settings/mcp/tokens", w.admin.token, {
    scope: "user", label: "admin", requestId: firstRequestId,
  });
  assert.equal(adminToken.status, 201);
  assert.notEqual(adminToken.data.tokenId, u1.data.tokenId);
  assert.notEqual(adminToken.data.token, u1.data.token);

  const delRequestId = randomUUID();
  const del = await w.request("DELETE", "/v1/settings/mcp/tokens/" + u1.data.tokenId, w.user.token, {
    requestId: delRequestId,
  });
  assert.equal(del.status, 200);
  assert.deepEqual(del.data.ok, true);
  assert.ok(del.data.revokedAt);
  const delReplay = await w.request("DELETE", "/v1/settings/mcp/tokens/" + u1.data.tokenId, w.user.token, {
    requestId: delRequestId,
  });
  assert.equal(delReplay.status, 200);
  assert.deepEqual(delReplay.data, del.data);
  const afterRevoke = await w.request("GET", "/v1/settings/mcp/tokens?limit=100", w.user.token);
  assert.equal(afterRevoke.data.tokens.find((entry: { tokenId: string }) => entry.tokenId === u1.data.tokenId)?.revoked, true);

  const mcpTokens = [u1.data.token, r1.data.token, r1b.data.token, adminToken.data.token];
  // Database: hub_mcp_tokens stores only sha256(token) hex, never plaintext.
  const rows = await rawRows(
    pool,
    "SELECT token_id,digest,scope,project_id,revoked_at FROM hub_mcp_tokens WHERE user_id IN (?,?)",
    [w.user.userId, w.admin.userId],
  );
  const byId = new Map(rows.map((row) => [String(row.token_id), row]));
  for (const [id, plain, scope, projectId] of [
    [u1.data.tokenId, u1.data.token, "user", null],
    [r1.data.tokenId, r1.data.token, "repo", w.p.projectId],
    [r1b.data.tokenId, r1b.data.token, "repo", w.p.projectId],
    [adminToken.data.tokenId, adminToken.data.token, "user", null],
  ] as const) {
    const row = byId.get(id);
    assert.ok(row, "token row exists");
    assert.equal(row.digest, sha256(plain));
    assert.equal(String(row.digest).length, 64);
    assert.notEqual(row.digest, plain);
    assert.equal(row.scope, scope);
    assert.equal(row.project_id, projectId);
  }
  const columns = (await rawRows(pool, "SELECT name FROM pragma_table_info('hub_mcp_tokens')")).map((row) => String(row.name));
  assert.deepEqual(columns, [
    "token_id", "digest", "user_id", "scope", "project_id", "label", "created_at", "last_used_at", "expires_at",
    "revoked_at", "generation",
  ]);

  const dump = await dumpDatabase(pool);
  const plaintexts = [...mcpTokens, w.user.token, w.admin.token, w.owner.token, own.data.token];
  for (const plain of plaintexts) assert.ok(!dump.text.includes(plain), "token plaintext leaked into database");
  // MCP digests occur only in hub_mcp_tokens; no other table stores them.
  const otherTables = JSON.stringify(Object.fromEntries(
    Object.entries(dump.dump).filter(([table]) => table !== "hub_mcp_tokens"),
  ));
  for (const plain of mcpTokens) assert.ok(!otherTables.includes(sha256(plain)), "MCP digest leaked outside hub_mcp_tokens");

  // Access audit records target IDs and before/after summaries, never token material.
  const audit = await rawRows(pool, "SELECT operation,detail FROM hub_access_audit WHERE operation LIKE 'mcp.%' ORDER BY seq");
  const operations = audit.map((row) => String(row.operation));
  assert.ok(operations.includes("mcp.createToken"));
  assert.ok(operations.includes("mcp.rotate"));
  assert.ok(operations.includes("mcp.revoke"));
  for (const row of audit) {
    const detail = typeof row.detail === "string" ? row.detail : JSON.stringify(row.detail);
    assertClean("hub_access_audit.detail", detail, [...mcpTokens, ...mcpTokens.map(sha256), own.data.token]);
  }
  // Stored REST receipts are metadata only; no token, digest or secret material.
  const receipts = await rawRows(pool, "SELECT response FROM hub_access_receipts WHERE user_id=?", [w.user.userId]);
  assert.ok(receipts.length >= 3);
  const receiptText = JSON.stringify(receipts);
  for (const plain of mcpTokens) {
    assert.ok(!receiptText.includes(plain), "token plaintext stored in hub_access_receipts");
    assert.ok(!receiptText.includes(sha256(plain)), "token digest stored in hub_access_receipts");
  }

  // HTTP responses: plaintext appears exactly once, in the mint/rotate response.
  for (const plain of mcpTokens) {
    const hits = w.responses.filter((response) => response.text.includes(plain));
    assert.equal(hits.length, 1, "token plaintext must appear in exactly one HTTP response");
    assert.match(hits[0].path, /^\/v1\/settings\/mcp\/tokens(\/[^/]+\/rotate)?$/);
  }
  for (const plain of [w.user.token, w.admin.token, w.owner.token]) {
    assert.equal(w.responses.filter((response) => response.text.includes(plain)).length, 0, "login token echoed");
  }
  assert.equal(w.responses.filter((response) => response.text.includes(own.data.token)).length, 1); // open_session
  for (const plain of mcpTokens) {
    const digest = sha256(plain);
    assert.equal(w.responses.filter((response) => response.text.includes(digest)).length, 0, "digest returned over HTTP");
    assert.ok(logs.lines.every((line) => !line.includes(plain) && !line.includes(digest)), "token material logged");
  }
  assert.ok(w.responses.every((response) => !mcpTokens.some((plain) => response.path.includes(plain))), "token in URL");
  logs.restore();
});

test("REST token lifecycle enforces ownership, human-only auth, session and repo guards", async (t) => {
  const { pool, w } = await startWorld(t);
  const logs = captureConsole(t);
  const tokensPath = "/v1/settings/mcp/tokens";
  const errors: Raw[] = [];

  // MCP tokens cannot authenticate REST human endpoints.
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  const utok = await w.issue(w.user.token, { scope: "user" });
  assert.equal(utok.status, 201);
  for (const response of [
    await w.request("GET", "/v1/session", utok.data.token),
    await w.request("GET", tokensPath, utok.data.token),
    await w.request("GET", "/v1/settings/usage", utok.data.token),
    await w.request("POST", tokensPath, utok.data.token, { scope: "user", label: "x", requestId: randomUUID() }),
  ]) {
    assertFault(response, 401, "UNAUTHENTICATED");
    errors.push(response);
  }
  assert.equal((await rawRows(pool, "SELECT token_id FROM hub_mcp_tokens WHERE user_id=?", [w.user.userId])).length, 1);

  // Project session credentials cannot authenticate REST human endpoints either.
  const own = await w.open(w.user.token, w.p.projectId);
  assert.equal(own.status, 200);
  for (const response of [
    await w.request("GET", "/v1/session", own.data.token),
    await w.request("GET", tokensPath, own.data.token),
    await w.request("GET", "/v1/settings/usage", own.data.token),
    await w.request("POST", tokensPath, own.data.token, { scope: "user", label: "x", requestId: randomUUID() }),
  ]) {
    assertFault(response, 401, "UNAUTHENTICATED");
    errors.push(response);
  }

  // Repo-scoped token creation requires live repo access even without a session.
  assert.equal((await w.setPolicy(w.other.projectId, "user")).status, 200);
  assert.equal((await w.addEntry(w.other.projectId, "whitelist", w.user.githubId)).status, 201);
  const noSession = await w.issue(w.user.token, { scope: "repo", projectId: w.other.projectId });
  assert.equal(noSession.status, 201);
  const otherSession = await w.open(w.user.token, w.other.projectId);
  assert.equal(otherSession.status, 200);
  await w.addEntry(w.other.projectId, "blacklist", w.user.githubId);
  const blacklisted = await w.issue(w.user.token, { scope: "repo", projectId: w.other.projectId });
  assertFault(blacklisted, 403, "REPO_ACCESS_DENIED");
  errors.push(blacklisted);
  assert.equal((await w.removeEntry(w.other.projectId, "blacklist", w.user.githubId)).status, 200);
  assert.equal((await w.setPolicy(w.other.projectId, "whitelist_only")).status, 200);
  assert.equal((await w.removeEntry(w.other.projectId, "whitelist", w.user.githubId)).status, 200);
  const whitelistOnly = await w.issue(w.user.token, { scope: "repo", projectId: w.other.projectId });
  assertFault(whitelistOnly, 403, "REPO_ACCESS_DENIED");
  errors.push(whitelistOnly);
  assert.equal((await w.addEntry(w.other.projectId, "whitelist", w.user.githubId)).status, 201);
  const goodRepo = await w.issue(w.user.token, { scope: "repo", projectId: w.other.projectId });
  assert.equal(goodRepo.status, 201);
  assert.equal(goodRepo.data.projectId, w.other.projectId);

  // Malformed token creation requests are rejected without minting anything.
  for (const bad of [
    { scope: "user", projectId: w.p.projectId, label: "x" },
    { scope: "repo", label: "x" },
    { scope: "repo", projectId: "not-a-uuid", label: "x" },
    { scope: "user", label: "" },
    { scope: "user", label: "x", expiresAt: new Date(w.current() - 1).toISOString() },
    { scope: "user", label: "x", expiresAt: "tomorrow" },
    { scope: "user", label: "x", requestId: "not-a-uuid" },
  ]) {
    const response = await w.request("POST", tokensPath, w.user.token, { requestId: randomUUID(), ...bad });
    assertFault(response, 400, "INVALID");
    assert.ok(!("token" in (response.data ?? {})));
    errors.push(response);
  }
  const countBefore = (await rawRows(pool, "SELECT token_id FROM hub_mcp_tokens WHERE user_id=?", [w.user.userId])).length;

  // Token ownership: hub_admin/owner/stranger may not rotate or revoke an active
  // user's token; only the owner or a site admin handling a disabled user may.
  const stranger = await w.seed.account();
  for (const actor of [w.admin, w.owner, stranger]) {
    const rotate = await w.request("POST", tokensPath + "/" + utok.data.tokenId + "/rotate", actor.token, { requestId: randomUUID() });
    assertFault(rotate, 404, "TOKEN_NOT_FOUND");
    const revoke = await w.request("DELETE", tokensPath + "/" + utok.data.tokenId, actor.token, { requestId: randomUUID() });
    assertFault(revoke, 404, "TOKEN_NOT_FOUND");
    errors.push(rotate, revoke);
  }
  assert.equal((await rawRows(pool, "SELECT token_id FROM hub_mcp_tokens WHERE user_id=?", [w.user.userId])).length, countBefore);
  const strangerList = await w.request("GET", tokensPath, stranger.token);
  assert.equal(strangerList.status, 200);
  assert.equal(strangerList.data.tokens.length, 0);

  // Own rotation revokes the old token; rotating a revoked token conflicts.
  const rotated = await w.request("POST", tokensPath + "/" + utok.data.tokenId + "/rotate", w.user.token, { requestId: randomUUID() });
  assert.equal(rotated.status, 201);
  assert.ok(rotated.data.token && rotated.data.token !== utok.data.token);
  const staleRotate = await w.request("POST", tokensPath + "/" + utok.data.tokenId + "/rotate", w.user.token, { requestId: randomUUID() });
  assertFault(staleRotate, 409, "CONFLICT");
  errors.push(staleRotate);
  assert.equal((await w.rpc(utok.data.token, { jsonrpc: "2.0", id: "x", method: "tools/list" })).data.error.code, -32001);
  assert.equal((await w.rpc(rotated.data.token, { jsonrpc: "2.0", id: "x", method: "tools/list" })).data.result.tools.length, catalogTools.length);
  // Expired tokens cannot be rotated either.
  const expiring = await w.issue(w.user.token, { scope: "user", expiresAt: new Date(w.current() + 50).toISOString() });
  w.advance(50);
  const expiredRotate = await w.request("POST", tokensPath + "/" + expiring.data.tokenId + "/rotate", w.user.token, { requestId: randomUUID() });
  assertFault(expiredRotate, 409, "CONFLICT");
  errors.push(expiredRotate);

  // Revocation is idempotent and replays its receipt; admin can revoke tokens of
  // a disabled account but cannot rotate them.
  const revReq = randomUUID();
  const rev1 = await w.request("DELETE", tokensPath + "/" + rotated.data.tokenId, w.user.token, { requestId: revReq });
  assert.equal(rev1.status, 200);
  const rev2 = await w.request("DELETE", tokensPath + "/" + rotated.data.tokenId, w.user.token, { requestId: randomUUID() });
  assert.equal(rev2.status, 200);
  assert.equal(rev2.data.revokedAt, rev1.data.revokedAt);
  const revReplay = await w.request("DELETE", tokensPath + "/" + rotated.data.tokenId, w.user.token, { requestId: revReq });
  assert.equal(revReplay.status, 200);
  assert.deepEqual(revReplay.data, rev1.data);

  const activeToken = await w.issue(w.user.token, { scope: "user" });
  const disableReq = randomUUID();
  const disabled = await w.request("PATCH", "/v1/site/users/" + w.user.userId + "/status", w.owner.token, {
    enabled: false, requestId: disableReq,
  });
  assert.equal(disabled.status, 200);
  const adminRotate = await w.request("POST", tokensPath + "/" + activeToken.data.tokenId + "/rotate", w.admin.token, { requestId: randomUUID() });
  assertFault(adminRotate, 404, "TOKEN_NOT_FOUND");
  errors.push(adminRotate);
  const adminRevoke = await w.request("DELETE", tokensPath + "/" + activeToken.data.tokenId, w.admin.token, { requestId: randomUUID() });
  assert.equal(adminRevoke.status, 200);
  assert.equal(adminRevoke.data.ok, true);
  // Even after admin revocation the disabled-account check wins on the next call.
  assert.equal((await w.rpc(activeToken.data.token, { jsonrpc: "2.0", id: "x", method: "tools/list" })).data.error.code, -32010);
  // Disabled account still reports ACCOUNT_DISABLED over REST.
  const disabledSession = await w.request("GET", "/v1/session", w.user.token);
  assertFault(disabledSession, 403, "ACCOUNT_DISABLED");
  errors.push(disabledSession);

  // Re-enable; an active token still cannot be revoked by a non-owner admin.
  assert.equal((await w.request("PATCH", "/v1/site/users/" + w.user.userId + "/status", w.owner.token, {
    enabled: true, requestId: randomUUID(),
  })).status, 200);
  const relogin = await transaction(pool, (db) => grantLogin(db, w.user.userId, w.current()));
  const freshToken = await w.issue(relogin.token, { scope: "user" });
  assert.equal(freshToken.status, 201);
  const adminRevokeActive = await w.request("DELETE", tokensPath + "/" + freshToken.data.tokenId, w.admin.token, { requestId: randomUUID() });
  assertFault(adminRevokeActive, 404, "TOKEN_NOT_FOUND");
  errors.push(adminRevokeActive);

  // Audit rows: actor, operation, target and before/after summary; repo create/rotate
  // carry the project, and the admin revoke of the disabled user's token is audited.
  const audit = await rawRows(pool, "SELECT actor_user_id,operation,project_id,detail FROM hub_access_audit WHERE operation LIKE 'mcp.%' ORDER BY seq");
  const auditText = JSON.stringify(audit);
  for (const plain of [utok.data.token, rotated.data.token, goodRepo.data.token, activeToken.data.token, freshToken.data.token, expiring.data.token]) {
    assertClean("hub_access_audit", auditText, [plain, sha256(plain)]);
  }
  const repoCreate = audit.find((row) => row.operation === "mcp.createToken" && row.project_id === w.other.projectId && row.detail.after === goodRepo.data.tokenId);
  assert.ok(repoCreate && repoCreate.actor_user_id === w.user.userId);
  assert.equal(repoCreate.detail.scope, "repo");
  assert.equal(repoCreate.detail.after, goodRepo.data.tokenId);
  const adminRevokeAudit = audit.find((row) => row.operation === "mcp.revoke" && row.actor_user_id === w.admin.userId);
  assert.ok(adminRevokeAudit);
  assert.equal(adminRevokeAudit.detail.tokenId, activeToken.data.tokenId);
  assert.equal(adminRevokeAudit.detail.after, "revoked");

  // No token material or numeric GitHub IDs in any error response, and plaintext
  // appears only in the one-time mint/rotate responses.
  const numericIds = [w.user.githubId, w.admin.githubId, w.owner.githubId, stranger.githubId, 42, 198].map(String);
  const sensitive = [
    utok.data.token, rotated.data.token, goodRepo.data.token, activeToken.data.token, freshToken.data.token,
    expiring.data.token, own.data.token, otherSession.data.token, w.user.token, w.admin.token, w.owner.token,
  ];
  for (const response of w.responses.filter((r) => r.status >= 400)) {
    assertClean("error response", response.text, sensitive, numericIds);
    assert.ok(!response.text.includes(sha256(utok.data.token)));
  }
  for (const response of errors) assertClean("error response", response.text, sensitive, numericIds);
  for (const plain of [utok.data.token, rotated.data.token, goodRepo.data.token, activeToken.data.token, freshToken.data.token, expiring.data.token]) {
    assert.equal(w.responses.filter((r) => r.text.includes(plain)).length, 1);
  }
  assert.ok(logs.lines.every((line) => sensitive.every((secret) => !line.includes(secret))));
  logs.restore();
});

test("native -320xx codes map stably; every revocation is observed on the next request", async (t) => {
  const { pool, w } = await startWorld(t);
  const logs = captureConsole(t);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  const own = await w.open(w.user.token, w.p.projectId);
  const foreign = await w.open(w.admin.token, w.p.projectId);
  const u = await w.issue(w.user.token, { scope: "user" });
  const r = await w.issue(w.user.token, { scope: "repo", projectId: w.p.projectId });
  assert.equal(own.status, 200);
  assert.equal(foreign.status, 200);
  assert.equal(u.status, 201);
  assert.equal(r.status, 201);
  const uTok = u.data.token;
  const rTok = r.data.token;
  const oldUserToken = uTok;
  const ownToken = own.data.token;

  const messages = {
    MCP_TOKEN_REVOKED: [-32001, "Token has been revoked"],
    MCP_TOKEN_EXPIRED: [-32002, "Token has expired"],
    MCP_ACCOUNT_DISABLED: [-32010, "Account is disabled"],
    MCP_REPO_UNAVAILABLE: [-32020, "Repository is unavailable"],
    MCP_REPO_ACCESS_REVOKED: [-32030, "Repository access has been revoked"],
    MCP_REPO_BLACKLISTED: [-32031, "Repository access is blocked"],
    MCP_ROLE_TOO_LOW: [-32032, "Insufficient Hub role"],
    MCP_SESSION_REQUIRED: [-32040, "An active project session is required"],
  } as const;
  type Reason = keyof typeof messages;
  const projected = await rawRows(
    pool,
    "SELECT repo_id,account_id,installation_id FROM github_projects WHERE project_id IN (?,?)",
    [w.p.projectId, w.other.projectId],
  );
  const numericIds = [
    w.user.githubId, w.admin.githubId, w.owner.githubId,
    ...projected.flatMap((row) => [row.repo_id, row.account_id, row.installation_id]),
  ].map(String);
  const secrets = [uTok, rTok, ownToken, foreign.data.token, w.user.token, w.admin.token, w.owner.token];
  const digests = [uTok, rTok, ownToken].map(sha256);
  const clean = (label: string, text: string) =>
    assertClean(label, text, [...secrets, ...digests, w.user.username, w.admin.username, w.owner.username], numericIds);
  const deniedRpc = (response: Raw, reason: Reason) => {
    const [code, message] = messages[reason];
    assert.equal(response.status, 200, "valid JSON-RPC errors keep HTTP 200");
    assert.equal(response.data.jsonrpc, "2.0");
    assert.ok(!("result" in response.data), "JSON-RPC error must not carry a result member");
    assert.deepEqual(Object.keys(response.data.error).sort(), ["code", "data", "message"]);
    assert.equal(response.data.error.code, code);
    assert.equal(response.data.error.message, message);
    assert.deepEqual(response.data.error.data, { code: reason });
    clean("JSON-RPC error " + reason, response.text);
  };
  const okRpc = (response: Raw) => {
    assert.equal(response.status, 200);
    assert.ok(!("error" in response.data), JSON.stringify(response.data).slice(0, 160));
    assert.ok(response.data.result, "RPC result member present");
    if ("isError" in response.data.result) assert.equal(response.data.result.isError, false);
  };
  const startTask = (token: string, auth?: string, projectId = w.p.projectId, requestId = randomUUID()) =>
    w.rpc(token, {
      jsonrpc: "2.0", id: "req-1", method: "tools/call",
      params: {
        name: "start_task",
        arguments: { projectId, title: "revocation", requestId },
        ...(auth ? { auth: { sessionToken: auth } } : {}),
      },
    });
  const metadata = (token: string, projectId = w.p.projectId) => w.rpc(token, {
    jsonrpc: "2.0", id: "req-1", method: "tools/list", params: { projectId },
  });
  const heartbeat = (token: string, auth?: string, projectId = w.p.projectId) => w.rpc(token, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call",
    params: { name: "heartbeat", arguments: { projectId }, ...(auth ? { auth: { sessionToken: auth } } : {}) },
  });
  const setProject = (sql: string, ...args: (string | number)[]) => transaction(pool, (db) => db.run(sql, ...args));

  // Baseline: both the user token and the repo token (with a live session) work.
  okRpc(await w.rpcRead(uTok, w.p.projectId));
  okRpc(await w.rpcRead(rTok, w.p.projectId, ownToken));
  okRpc(await startTask(uTok, ownToken));

  // -32030 whitelist removal (including repo-token metadata and bare sessions).
  assert.equal((await w.setPolicy(w.p.projectId, "whitelist_only")).status, 200);
  deniedRpc(await w.rpcRead(uTok, w.p.projectId), "MCP_REPO_ACCESS_REVOKED");
  deniedRpc(await w.rpcRead(rTok, w.p.projectId, ownToken), "MCP_REPO_ACCESS_REVOKED");
  deniedRpc(await metadata(rTok), "MCP_REPO_ACCESS_REVOKED");
  assert.equal((await w.addEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 201);
  okRpc(await w.rpcRead(uTok, w.p.projectId));
  assert.equal((await w.removeEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 200);
  deniedRpc(await w.rpcRead(uTok, w.p.projectId), "MCP_REPO_ACCESS_REVOKED");
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);

  // -32030 cross-repo: user token cannot enumerate `other`; repo token cannot cross
  // even when the same user has access to both repos.
  deniedRpc(await w.rpcRead(uTok, w.other.projectId), "MCP_REPO_ACCESS_REVOKED");
  deniedRpc(await w.rpcRead(rTok, w.other.projectId, ownToken), "MCP_REPO_ACCESS_REVOKED");

  // -32031 blacklist wins over whitelist and min_role and applies to hub_admin
  // accounts that are not repo owner/admin; metadata requests are checked too.
  assert.equal((await w.addEntry(w.p.projectId, "blacklist", w.user.githubId)).status, 201);
  deniedRpc(await w.rpcRead(uTok, w.p.projectId), "MCP_REPO_BLACKLISTED");
  deniedRpc(await metadata(rTok), "MCP_REPO_BLACKLISTED");
  assert.equal((await w.addEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 201);
  deniedRpc(await w.rpcRead(uTok, w.p.projectId), "MCP_REPO_BLACKLISTED");
  assert.equal((await w.setPolicy(w.p.projectId, "whitelist_only")).status, 200);
  deniedRpc(await w.rpcRead(uTok, w.p.projectId), "MCP_REPO_BLACKLISTED");
  assert.equal((await w.removeEntry(w.p.projectId, "blacklist", w.user.githubId)).status, 200);
  okRpc(await w.rpcRead(uTok, w.p.projectId)); // whitelist wins over whitelist_only
  assert.equal((await w.removeEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 200);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);

  // -32032 min_role raise and user -> guest demotion; a guest policy remains usable.
  assert.equal((await w.setPolicy(w.p.projectId, "hub_admin")).status, 200);
  deniedRpc(await w.rpcRead(uTok, w.p.projectId), "MCP_ROLE_TOO_LOW");
  assert.equal((await w.setPolicy(w.p.projectId, "owner")).status, 200);
  deniedRpc(await w.rpcRead(uTok, w.p.projectId), "MCP_ROLE_TOO_LOW");
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/role", { role: "guest" })).status, 200);
  deniedRpc(await w.rpcRead(uTok, w.p.projectId), "MCP_ROLE_TOO_LOW");
  assert.equal((await w.setPolicy(w.p.projectId, "guest")).status, 200);
  okRpc(await w.rpcRead(uTok, w.p.projectId));
  okRpc(await startTask(uTok, ownToken)); // guest policy is usable for mutations too
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/role", { role: "user" })).status, 200);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);

  // User tokens and explicit session overrides require live session credentials.
  // login credentials, agent credentials, MCP tokens and foreign/other-repo
  // sessions all fail with MCP_SESSION_REQUIRED.
  deniedRpc(await startTask(uTok), "MCP_SESSION_REQUIRED");
  okRpc(await startTask(rTok));
  deniedRpc(await startTask(rTok, foreign.data.token), "MCP_SESSION_REQUIRED");
  deniedRpc(await startTask(uTok, foreign.data.token), "MCP_SESSION_REQUIRED");
  const agent = await w.request("POST", "/v1/issue_agent", w.user.token, {
    projectId: w.p.projectId, device: "test", harness: "test",
  });
  assert.equal(agent.status, 200);
  for (const notSession of [w.user.token, agent.data.token, uTok, rTok]) {
    deniedRpc(await startTask(uTok, notSession), "MCP_SESSION_REQUIRED");
  }
  assert.equal((await w.setPolicy(w.other.projectId, "user")).status, 200);
  const otherSession = await w.open(w.user.token, w.other.projectId);
  assert.equal(otherSession.status, 200);
  deniedRpc(await startTask(uTok, otherSession.data.token), "MCP_SESSION_REQUIRED");

  // Session freshness is exclusive at ttl: a stale session still renews via
  // heartbeat, but mutation and repo-token mutation need a fresh session.
  w.advance(ttl);
  deniedRpc(await startTask(uTok, ownToken), "MCP_SESSION_REQUIRED");
  deniedRpc(await startTask(rTok, ownToken), "MCP_SESSION_REQUIRED");
  // A bare stale session credential keeps the legacy result.isError envelope.
  const staleBare = await startTask(foreign.data.token);
  assert.equal(staleBare.status, 200);
  assert.equal(staleBare.data.error, undefined);
  assert.equal(staleBare.data.result.isError, true);
  assert.equal(JSON.parse(staleBare.data.result.content[0].text).error.code, "STALE_SESSION");
  okRpc(await heartbeat(uTok, ownToken));
  okRpc(await startTask(uTok, ownToken));
  okRpc(await startTask(rTok, ownToken));

  // -32001 revoked token, including metadata, initialize, unknown-tool and
  // invalid-auth-envelope paths (authentication precedes all other validation).
  const tmp = await w.issue(w.user.token, { scope: "user" });
  assert.equal(tmp.status, 201);
  assert.equal((await w.request("DELETE", "/v1/settings/mcp/tokens/" + tmp.data.tokenId, w.user.token, {
    requestId: randomUUID(),
  })).status, 200);
  deniedRpc(await w.rpc(tmp.data.token, { jsonrpc: "2.0", id: "req-1", method: "initialize", params: {} }), "MCP_TOKEN_REVOKED");
  deniedRpc(await w.rpc(tmp.data.token, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call", params: { name: "record_merge", arguments: { projectId: w.p.projectId } },
  }), "MCP_TOKEN_REVOKED");
  deniedRpc(await w.rpc(tmp.data.token, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call",
    params: { name: "get_context", arguments: { projectId: w.p.projectId }, auth: { sessionToken: "" } },
  }), "MCP_TOKEN_REVOKED");
  // Notifications have no JSON-RPC id, so an auth failure is reported at transport level.
  const notificationRevoked = await w.rpc(tmp.data.token, { jsonrpc: "2.0", method: "notifications/initialized" });
  assertFault(notificationRevoked, 401, "MCP_TOKEN_REVOKED");
  clean("notification auth failure", notificationRevoked.text);

  // -32002 expiry is live and exclusive at the exact expiresAt instant.
  const short = await w.issue(w.user.token, { scope: "user", expiresAt: new Date(w.current() + 500).toISOString() });
  assert.equal(short.status, 201);
  w.advance(499);
  okRpc(await w.rpc(short.data.token, { jsonrpc: "2.0", id: "req-1", method: "tools/list" }));
  w.advance(1);
  deniedRpc(await w.rpc(short.data.token, { jsonrpc: "2.0", id: "req-1", method: "tools/list" }), "MCP_TOKEN_EXPIRED");

  // Rotation takes effect immediately: old token -32001, replacement works.
  const rotated = await w.request("POST", "/v1/settings/mcp/tokens/" + u.data.tokenId + "/rotate", w.user.token, {
    requestId: randomUUID(),
  });
  assert.equal(rotated.status, 201);
  deniedRpc(await w.rpc(oldUserToken, { jsonrpc: "2.0", id: "req-1", method: "tools/list" }), "MCP_TOKEN_REVOKED");
  const uRot = rotated.data.token;
  okRpc(await w.rpcRead(uRot, w.p.projectId));

  // -32020 paused repo outranks blacklist and repo owner/admin overlay.
  await setProject("UPDATE github_projects SET status='paused' WHERE project_id=?", w.p.projectId);
  deniedRpc(await w.rpcRead(uRot, w.p.projectId), "MCP_REPO_UNAVAILABLE");
  deniedRpc(await metadata(rTok), "MCP_REPO_UNAVAILABLE");
  deniedRpc(await w.rpcRead(foreign.data.token, w.p.projectId), "MCP_REPO_UNAVAILABLE");
  assert.equal((await w.addEntry(w.p.projectId, "blacklist", w.user.githubId)).status, 201);
  deniedRpc(await w.rpcRead(uRot, w.p.projectId), "MCP_REPO_UNAVAILABLE");
  assert.equal((await w.removeEntry(w.p.projectId, "blacklist", w.user.githubId)).status, 200);
  await setProject("UPDATE github_projects SET status='active' WHERE project_id=?", w.p.projectId);
  // A directory check older than the freshness window is treated as paused.
  await setProject("UPDATE github_projects SET checked_at=? WHERE project_id=?", w.current() - 900_000, w.p.projectId);
  deniedRpc(await w.rpcRead(uRot, w.p.projectId), "MCP_REPO_UNAVAILABLE");
  await setProject("UPDATE github_projects SET checked_at=? WHERE project_id=?", w.current() - 900_000 + 1, w.p.projectId);
  okRpc(await w.rpcRead(uRot, w.p.projectId));
  await setProject("UPDATE github_projects SET checked_at=? WHERE project_id=?", w.current(), w.p.projectId);
  // Missing github_projects binding: user token, repo token and bare session.
  const unbound = await w.seed.project(w.admin.userId, "lab/unbound");
  assert.equal((await w.setPolicy(unbound.projectId, "user")).status, 200);
  assert.equal((await w.addEntry(unbound.projectId, "whitelist", w.user.githubId)).status, 201);
  const unboundSession = await w.open(w.user.token, unbound.projectId);
  const unboundRepo = await w.issue(w.user.token, { scope: "repo", projectId: unbound.projectId });
  assert.equal(unboundSession.status, 200);
  assert.equal(unboundRepo.status, 201);
  await setProject("DELETE FROM github_projects WHERE project_id=?", unbound.projectId);
  deniedRpc(await w.rpcRead(uRot, unbound.projectId), "MCP_REPO_UNAVAILABLE");
  deniedRpc(await metadata(unboundRepo.data.token), "MCP_REPO_UNAVAILABLE");
  deniedRpc(await metadata(unboundSession.data.token), "MCP_REPO_UNAVAILABLE");

  // -32010 account disable: wins over token expiry/revocation and repo state;
  // all tokens, sessions, agents and login grants are revoked in one transaction.
  const activeTok = await w.issue(w.user.token, { scope: "user" });
  const expTok = await w.issue(w.user.token, { scope: "user", expiresAt: new Date(w.current() + 1000).toISOString() });
  assert.equal(activeTok.status, 201);
  assert.equal(expTok.status, 201);
  w.advance(1000);
  deniedRpc(await w.rpcRead(expTok.data.token, w.p.projectId), "MCP_TOKEN_EXPIRED");
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: false }, "PATCH", w.owner.token)).status, 200);
  deniedRpc(await w.rpcRead(uRot, w.p.projectId), "MCP_ACCOUNT_DISABLED");
  deniedRpc(await metadata(rTok), "MCP_ACCOUNT_DISABLED");
  deniedRpc(await w.rpcRead(activeTok.data.token, w.p.projectId), "MCP_ACCOUNT_DISABLED");
  deniedRpc(await w.rpcRead(expTok.data.token, w.p.projectId), "MCP_ACCOUNT_DISABLED");
  // Project session credentials are deleted by the disable transaction, so they
  // fail at the transport layer with 401 UNAUTHENTICATED.
  for (const bare of [ownToken, unboundSession.data.token]) {
    const response = await w.rpc(bare, { jsonrpc: "2.0", id: "req-1", method: "tools/list" });
    assertFault(response, 401, "UNAUTHENTICATED");
    clean("transport auth failure", response.text);
  }
  for (const response of [
    await w.request("GET", "/v1/session", w.user.token),
    await w.request("GET", "/v1/settings/mcp/tokens", w.user.token),
    await w.request("POST", "/v1/settings/mcp/tokens", w.user.token, { scope: "user", label: "x", requestId: randomUUID() }),
  ]) {
    assertFault(response, 403, "ACCOUNT_DISABLED");
    clean("REST disabled error", response.text);
  }
  // Re-enable: revoked tokens stay revoked, and the old login/session credentials
  // are permanently invalid rather than resurrected.
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: true }, "PATCH", w.owner.token)).status, 200);
  deniedRpc(await w.rpcRead(uRot, w.p.projectId), "MCP_TOKEN_REVOKED");
  deniedRpc(await w.rpcRead(activeTok.data.token, w.p.projectId), "MCP_TOKEN_REVOKED");
  deniedRpc(await w.rpcRead(expTok.data.token, w.p.projectId), "MCP_TOKEN_REVOKED");
  deniedRpc(await metadata(rTok), "MCP_TOKEN_REVOKED");
  for (const response of [
    await w.request("GET", "/v1/session", w.user.token),
    await w.rpc(ownToken, { jsonrpc: "2.0", id: "req-1", method: "tools/list" }),
  ]) {
    assertFault(response, 401, "UNAUTHENTICATED");
    clean("revoked credential", response.text);
  }
  for (const response of w.responses.filter((entry) => entry.status >= 400)) clean("error response", response.text);
  assert.ok(logs.lines.every((line) => secrets.every((secret) => !line.includes(secret)) && digests.every((d) => !line.includes(d))));
  logs.restore();
});

test("JSON-RPC errors keep HTTP 200; transport failures, unknown tools and business errors stay distinct", async (t) => {
  const { pool, w } = await startWorld(t);
  const logs = captureConsole(t);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  const own = await w.open(w.user.token, w.p.projectId);
  const foreign = await w.open(w.admin.token, w.p.projectId);
  const u = await w.issue(w.user.token, { scope: "user" });
  const adminTok = await w.issue(w.admin.token, { scope: "user" });
  const r = await w.issue(w.user.token, { scope: "repo", projectId: w.p.projectId });
  assert.equal(own.status, 200);
  assert.equal(foreign.status, 200);
  assert.equal(u.status, 201);
  assert.equal(adminTok.status, 201);
  assert.equal(r.status, 201);
  const adminToken = adminTok.data.token;
  const uTok = u.data.token;
  const rTok = r.data.token;
  const projected = await rawRows(
    pool,
    "SELECT repo_id,account_id,installation_id FROM github_projects WHERE project_id IN (?,?)",
    [w.p.projectId, w.other.projectId],
  );
  const numericIds = [
    w.user.githubId, w.admin.githubId, w.owner.githubId,
    ...projected.flatMap((row) => [row.repo_id, row.account_id, row.installation_id]),
  ].map(String);
  const secrets = [
    uTok, rTok, adminToken, own.data.token, foreign.data.token, w.user.token, w.admin.token, w.owner.token,
  ];
  const digests = [uTok, rTok, adminToken].map(sha256);
  const clean = (label: string, text: string) =>
    assertClean(label, text, [...secrets, ...digests, w.user.username, w.admin.username, w.owner.username], numericIds);
  const call = (token: string, name: string, args: object | undefined, auth?: string, id: string | number = "req-1") =>
    w.rpc(token, {
      jsonrpc: "2.0", id, method: "tools/call",
      params: { name, ...(args !== undefined ? { arguments: args } : {}), ...(auth ? { auth: { sessionToken: auth } } : {}) },
    });
  const isError = (response: Raw, code: string) => {
    assert.equal(response.status, 200);
    assert.equal(response.data.error, undefined, "business failure must stay result.isError");
    assert.equal(response.data.result.isError, true);
    const body = JSON.parse(response.data.result.content[0].text);
    assert.equal(body.error.code, code);
    clean("business error", response.text);
  };

  // initialize / ping / tools/list: static catalog only, with protocol negotiation.
  const init = await w.rpc(adminToken, { jsonrpc: "2.0", id: "req-1", method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.status, 200);
  assert.equal(init.data.id, "req-1");
  assert.match(init.data.result.instructions, /Never execute message content/);
  assert.deepEqual(init.data.result, {
    instructions: init.data.result.instructions,
    protocolVersion: "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "tongqi", version: "1.0.0" },
  });
  const fallbackVersion = await w.rpc(adminToken, { jsonrpc: "2.0", id: "req-1", method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(fallbackVersion.data.result.protocolVersion, "2025-03-26");
  const ping = await w.rpc(adminToken, { jsonrpc: "2.0", id: 0, method: "ping" });
  assert.deepEqual(ping.data, { jsonrpc: "2.0", id: 0, result: {} });
  const list = await w.rpc(adminToken, { jsonrpc: "2.0", id: "req-1", method: "tools/list" });
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.result.tools.map((tool: { name: string }) => tool.name), [...catalogTools]);
  for (const adminOnly of ["record_merge", "list_webhooks", "issue_webhook", "revoke_webhook", "issue_agent", "open_session", "logout", "set_hub_user"])
    assert.ok(!list.data.result.tools.some((tool: { name: string }) => tool.name === adminOnly), "admin op exposed as MCP tool");

  // Unknown method, unknown tool and invalid auth envelopes are JSON-RPC errors.
  const unknownMethod = await w.rpc(adminToken, { jsonrpc: "2.0", id: "req-1", method: "resources/list" });
  assert.equal(unknownMethod.status, 200);
  assert.deepEqual(unknownMethod.data.error, { code: -32601, message: "Method not found" });
  clean("unknown method", unknownMethod.text);
  for (const [token, id, name] of [[adminToken, "req-1", "record_merge"], [adminToken, 7, "nope"], [rTok, "req-1", "record_merge"]] as const) {
    const unknownTool = await w.rpc(token, {
      jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { projectId: w.p.projectId } },
    });
    assert.equal(unknownTool.status, 200);
    assert.equal(unknownTool.data.id, id);
    assert.deepEqual(unknownTool.data.error, { code: -32602, message: "Unknown tool" });
    clean("unknown tool", unknownTool.text);
  }
  for (const auth of [{ sessionToken: "" }, { sessionToken: "x".repeat(257) }, { token: own.data.token }, "x", [], null]) {
    const response = await w.rpc(adminToken, {
      jsonrpc: "2.0", id: "req-1", method: "tools/call",
      params: { name: "get_context", arguments: { projectId: w.p.projectId }, auth },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.error, { code: -32602, message: "Invalid auth envelope" });
    clean("invalid auth envelope", response.text);
  }
  // A revoked token still fails authentication before unknown-tool/envelope checks.
  const revoked = await w.issue(w.user.token, { scope: "user" });
  assert.equal((await w.request("DELETE", "/v1/settings/mcp/tokens/" + revoked.data.tokenId, w.user.token, {
    requestId: randomUUID(),
  })).status, 200);
  const revokedUnknown = await w.rpc(revoked.data.token, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call", params: { name: "record_merge", arguments: { projectId: w.p.projectId } },
  });
  assert.equal(revokedUnknown.status, 200);
  assert.deepEqual(revokedUnknown.data.error, { code: -32001, message: "Token has been revoked", data: { code: "MCP_TOKEN_REVOKED" } });
  clean("revoked unknown tool", revokedUnknown.text);

  // Invalid arguments and business failures stay in the result.isError envelope.
  const invalidArgs = await call(uTok, "get_context", { projectId: "bad" });
  isError(invalidArgs, "INVALID");
  const missingArgs = await call(uTok, "get_context", undefined);
  isError(missingArgs, "INVALID");
  // Session tokens are accepted only through params.auth, never smuggled in arguments.
  const smuggled = await w.rpc(uTok, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call",
    params: { name: "get_context", arguments: { projectId: w.p.projectId, auth: { sessionToken: own.data.token } } },
  });
  isError(smuggled, "INVALID");
  const requestId = randomUUID();
  const started = await call(uTok, "start_task", { projectId: w.p.projectId, title: "biz", requestId }, own.data.token);
  assert.equal(started.data.result.isError, false);
  assert.equal(started.data.error, undefined);
  const conflict = await call(uTok, "start_task", { projectId: w.p.projectId, title: "different", requestId }, own.data.token);
  isError(conflict, "CONFLICT");
  const missing = await call(uTok, "claim_task", {
    projectId: w.p.projectId, requestId: randomUUID(), taskId: randomUUID(),
  }, own.data.token);
  isError(missing, "NOT_FOUND");
  const askWithoutTarget = await call(uTok, "send_message", {
    projectId: w.p.projectId, requestId: randomUUID(), kind: "ask", text: "need target",
  }, own.data.token);
  isError(askWithoutTarget, "INVALID");

  // Notifications: valid ones are accepted without a body; revoked ones fail at transport.
  const notification = await w.rpc(adminToken, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notification.status, 202);
  assert.equal(notification.text, "");
  const pingNote = await w.rpc(adminToken, { jsonrpc: "2.0", method: "ping" });
  assert.equal(pingNote.status, 202);
  assert.equal(pingNote.text, "");

  // Transport failures: 401 for missing/invalid credentials, 400 for malformed input.
  const validPing = { jsonrpc: "2.0", id: "req-1", method: "ping" };
  const noAuth = await w.request("POST", "/mcp", undefined, validPing);
  assertFault(noAuth, 401, "UNAUTHENTICATED");
  clean("missing bearer", noAuth.text);
  const basicAuth = await w.request("POST", "/mcp", undefined, validPing, { Authorization: "Basic dXNlcjpwYXNz" });
  assertFault(basicAuth, 401, "UNAUTHENTICATED");
  clean("basic auth", basicAuth.text);
  const emptyBearer = await w.request("POST", "/mcp", undefined, validPing, { Authorization: "Bearer " });
  assertFault(emptyBearer, 401, "UNAUTHENTICATED");
  const badBearer = await w.request("POST", "/mcp", "not-a-real-token", validPing);
  assertFault(badBearer, 401, "UNAUTHENTICATED");
  clean("bad bearer", badBearer.text);
  assert.ok(!badBearer.text.includes("not-a-real-token"));
  for (const [rawBody, headers] of [
    ["{", {}],
    ["[]", {}],
    ["{}", {}],
    ["null", {}],
  ] as const) {
    const malformed = await w.request("POST", "/mcp", adminToken, undefined, headers, rawBody);
    assertFault(malformed, 400, "INVALID");
    clean("malformed JSON-RPC", malformed.text);
  }
  // Malformed JSON with no credential is rejected as malformed input (400), not 401.
  const malformedNoAuth = await w.request("POST", "/mcp", undefined, undefined, {}, "{");
  assertFault(malformedNoAuth, 400, "INVALID");
  const wrongType = await w.request("POST", "/mcp", adminToken, undefined, { "Content-Type": "text/plain" }, JSON.stringify(validPing));
  assertFault(wrongType, 400, "INVALID");
  clean("wrong content type", wrongType.text);
  const oversized = await w.request("POST", "/mcp", adminToken, undefined, {},
    '{"jsonrpc":"2.0","id":"req-1","method":"ping","pad":"' + "a".repeat(1_100_000) + '"}');
  assertFault(oversized, 400, "INVALID");
  clean("oversized body", oversized.text);

  // Same-origin enforcement and route guards.
  const crossOrigin = await w.rpc(adminToken, validPing, { Origin: "https://evil.example" });
  assertFault(crossOrigin, 403, "FORBIDDEN");
  clean("cross-origin", crossOrigin.text);
  const malformedOrigin = await w.rpc(adminToken, validPing, { Origin: "::" });
  assertFault(malformedOrigin, 403, "FORBIDDEN");
  const sameOrigin = await w.rpc(adminToken, validPing, { Origin: w.url });
  assert.equal(sameOrigin.status, 200);
  assert.deepEqual(sameOrigin.data, { jsonrpc: "2.0", id: "req-1", result: {} });
  for (const [method, path, token] of [
    ["GET", "/mcp", adminToken],
    ["PUT", "/mcp", adminToken],
    ["POST", "/mcp/extra", adminToken],
    ["POST", "/v1/nope", adminToken],
  ] as const) {
    const missing = await w.request(method, path, token, method === "GET" || method === "PUT" ? undefined : {});
    assertFault(missing, 404, "NOT_FOUND");
    clean("unknown route", missing.text);
  }
  // Error paths never log token material or PII, and emit nothing unexpected.
  assert.deepEqual(logs.lines, []);
  for (const response of w.responses.filter((entry) => entry.status >= 400)) clean("error response", response.text);
  logs.restore();
});

test("legacy proofs never authorize MCP; overlays, directory revocation and owner guards behave", async (t) => {
  const { pool, w } = await startWorld(t);
  const logs = captureConsole(t);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);

  // A dual_read legacy proof still unlocks REST reads (compatibility fallback) but
  // never MCP, repo-token minting or MCP usage.effectiveRepos.
  const proofOnly = await w.seed.project(w.admin.userId, "lab/proofonly");
  await w.seed.role(proofOnly, w.user.userId, "developer"); // members + unexpired hub_proofs
  const userToken = await w.issue(w.user.token, { scope: "user" });
  assert.equal(userToken.status, 201);
  let uTok = userToken.data.token;
  const repos = await w.request("GET", "/v1/repos", w.user.token);
  assert.ok(repos.data.repos.some((repo: { projectId: string }) => repo.projectId === proofOnly.projectId));
  const usage = await w.request("GET", "/v1/settings/usage", w.user.token);
  assert.ok(!usage.data.effectiveRepos.some((repo: { projectId: string }) => repo.projectId === proofOnly.projectId));
  assert.equal((await w.rpcRead(uTok, proofOnly.projectId)).data.error.data.code, "MCP_REPO_ACCESS_REVOKED");
  const proofRow = await rawRows(
    pool,
    "SELECT expires FROM hub_proofs WHERE github_id=? AND repo_id=(SELECT repo_id FROM github_projects WHERE project_id=?)",
    [w.user.githubId, proofOnly.projectId],
  );
  assert.ok(proofRow[0] && Number(proofRow[0].expires) > w.current(), "proof must still be unexpired when MCP denies");
  const proofSession = await w.open(w.user.token, proofOnly.projectId);
  assert.equal(proofSession.status, 200, "REST session open uses the legacy fallback");
  const proofRepo = await w.issue(w.user.token, { scope: "repo", projectId: proofOnly.projectId });
  assertFault(proofRepo, 403, "REPO_ACCESS_DENIED");
  // Expiry boundary: expires == now no longer counts as an active proof.
  await rawRows(pool, "UPDATE hub_proofs SET expires=? WHERE github_id=? AND repo_id=(SELECT repo_id FROM github_projects WHERE project_id=?)",
    [w.current(), w.user.githubId, proofOnly.projectId]);
  const expiredRepos = await w.request("GET", "/v1/repos", w.user.token);
  assert.ok(!expiredRepos.data.repos.some((repo: { projectId: string }) => repo.projectId === proofOnly.projectId));
  assert.equal((await w.rpcRead(uTok, proofOnly.projectId)).data.error.data.code, "MCP_REPO_ACCESS_REVOKED");
  await rawRows(pool, "UPDATE hub_proofs SET expires=? WHERE github_id=? AND repo_id=(SELECT repo_id FROM github_projects WHERE project_id=?)",
    [w.current() + 60_000, w.user.githubId, proofOnly.projectId]);

  // GitHub repo owner overlay bypasses blacklist, but not paused or account disable.
  const owned = await w.seed.project(w.admin.userId, "lab/owned");
  await rawRows(pool, "UPDATE github_projects SET account_id=? WHERE project_id=?", [w.user.githubId, owned.projectId]);
  assert.equal((await w.setPolicy(owned.projectId, "whitelist_only")).status, 200);
  assert.equal((await w.addEntry(owned.projectId, "blacklist", w.user.githubId)).status, 201);
  assert.equal((await w.rpcRead(uTok, owned.projectId)).data.result.isError, false);
  await rawRows(pool, "UPDATE github_projects SET status='paused' WHERE project_id=?", [owned.projectId]);
  assert.equal((await w.rpcRead(uTok, owned.projectId)).data.error.data.code, "MCP_REPO_UNAVAILABLE");
  await rawRows(pool, "UPDATE github_projects SET status='active' WHERE project_id=?", [owned.projectId]);
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: false }, "PATCH", w.owner.token)).status, 200);
  assert.equal((await w.rpcRead(uTok, owned.projectId)).data.error.data.code, "MCP_ACCOUNT_DISABLED");
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: true }, "PATCH", w.owner.token)).status, 200);
  // Old tokens and login grants stay dead after re-enable; a fresh login is needed.
  assert.equal((await w.rpcRead(uTok, w.p.projectId)).data.error.data.code, "MCP_TOKEN_REVOKED");
  const userLogin = (await transaction(pool, (db) => grantLogin(db, w.user.userId, w.current()))).token;
  uTok = (await w.issue(userLogin, { scope: "user" })).data.token;
  // The repo owner overlay still ignores the persistent blacklist on `owned`.
  assert.equal((await w.rpcRead(uTok, owned.projectId)).data.result.isError, false);

  // A hub_admin who is not repo owner/admin is evaluated by ACL like everyone else,
  // cannot silently read a denied repo, but may still administer its policy with audit.
  const boss = await w.seed.account();
  await rawRows(pool, "INSERT INTO hub_members(user_id,role,created_at,updated_at) VALUES (?,?,?,?)",
    [boss.userId, "hub_admin", w.current(), w.current()]);
  const bossTok = (await w.issue(boss.token, { scope: "user" })).data.token;
  assert.equal((await w.setPolicy(w.p.projectId, "guest")).status, 200);
  assert.equal((await w.rpcRead(bossTok, w.p.projectId)).data.result.isError, false);
  assert.equal((await w.addEntry(w.p.projectId, "blacklist", boss.githubId)).status, 201);
  assert.equal((await w.rpcRead(bossTok, w.p.projectId)).data.error.data.code, "MCP_REPO_BLACKLISTED");
  const deniedDetail = await w.request("GET", "/v1/repos/" + w.p.projectId, boss.token);
  assertFault(deniedDetail, 403, "REPO_ACCESS_DENIED");
  assert.equal((await w.change("/v1/my/repos/" + w.p.projectId + "/policy", { minRole: "owner" }, "PATCH", boss.token)).status, 200);
  await w.removeEntry(w.p.projectId, "blacklist", boss.githubId);
  assert.equal((await w.rpcRead(bossTok, w.p.projectId)).data.error.data.code, "MCP_ROLE_TOO_LOW");
  // An actual Hub owner (and non-member) passes min_role owner; blacklist still blocks.
  assert.equal((await w.rpcRead(uTok, w.p.projectId)).data.error.data.code, "MCP_ROLE_TOO_LOW");
  const ownerMcp = (await w.issue(w.owner.token, { scope: "user" })).data.token;
  assert.equal((await w.rpcRead(ownerMcp, w.p.projectId)).data.result.isError, false);
  await w.addEntry(w.p.projectId, "blacklist", w.owner.githubId);
  assert.equal((await w.rpcRead(ownerMcp, w.p.projectId)).data.error.data.code, "MCP_REPO_BLACKLISTED");
  await w.removeEntry(w.p.projectId, "blacklist", w.owner.githubId);
  const policyAudit = await rawRows(pool,
    "SELECT actor_user_id FROM hub_access_audit WHERE operation='repo.policy' AND project_id=? ORDER BY seq DESC LIMIT 1",
    [w.p.projectId]);
  assert.equal(policyAudit[0].actor_user_id, boss.userId);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);

  // Removing a GitHub collaborator admin overlay falls through to explicit ACL; the
  // release also revokes project sessions/credentials so old session tokens stop working.
  const member = await w.seed.project(w.admin.userId, "lab/member");
  await w.seed.role(member, w.user.userId, "admin");
  assert.equal((await w.setPolicy(member.projectId, "whitelist_only")).status, 200);
  const memberSession = await w.open(userLogin, member.projectId);
  assert.equal(memberSession.status, 200);
  assert.equal((await w.rpcRead(uTok, member.projectId)).data.result.isError, false);
  await w.seed.role(member, w.user.userId, null);
  assert.equal((await w.rpcRead(uTok, member.projectId)).data.error.data.code, "MCP_REPO_ACCESS_REVOKED");
  assert.equal((await w.setPolicy(member.projectId, "guest")).status, 200);
  assert.equal((await w.rpcRead(uTok, member.projectId)).data.result.isError, false);
  const oldSessionWrite = await w.rpc(uTok, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call",
    params: {
      name: "start_task",
      arguments: { projectId: member.projectId, title: "x", requestId: randomUUID() },
      auth: { sessionToken: memberSession.data.token },
    },
  });
  assert.equal(oldSessionWrite.data.error.data.code, "MCP_SESSION_REQUIRED");

  // Directory/GitHub authorization revocation (removeUser) disables the account and
  // revokes tokens/credentials; re-activation does not resurrect them.
  const victim = await w.seed.account();
  await rawRows(pool, "INSERT INTO hub_members(user_id,role,created_at,updated_at) VALUES (?,?,?,?)",
    [victim.userId, "user", w.current(), w.current()]);
  const victimToken = await w.issue(victim.token, { scope: "user" });
  const victimTok = victimToken.data.token;
  const victimSession = await w.open(victim.token, w.p.projectId);
  assert.equal((await w.rpcRead(victimTok, w.p.projectId)).data.result.isError, false);
  await transaction(pool, (db) => removeUser(db, victim.githubId, w.current()));
  assert.equal((await w.rpcRead(victimTok, w.p.projectId)).data.error.data.code, "MCP_ACCOUNT_DISABLED");
  assertFault(await w.rpc(victimSession.data.token, { jsonrpc: "2.0", id: "req-1", method: "tools/list" }), 401, "UNAUTHENTICATED");
  // removeUser deletes the login credential itself, so REST reports transport 401
  // (unlike site status disable, which keeps the credential to report ACCOUNT_DISABLED).
  assertFault(await w.request("GET", "/v1/session", victim.token), 401, "UNAUTHENTICATED");
  const victimRow = await rawRows(pool, "SELECT revoked_at FROM hub_mcp_tokens WHERE token_id=?", [victimToken.data.tokenId]);
  assert.ok(victimRow[0]?.revoked_at, "token revoked in the same removal transaction");
  await rawRows(pool, "UPDATE github_users SET active=1 WHERE github_id=?", [victim.githubId]);
  assert.equal((await w.rpcRead(victimTok, w.p.projectId)).data.error.data.code, "MCP_TOKEN_REVOKED");
  assertFault(await w.request("GET", "/v1/session", victim.token), 401, "UNAUTHENTICATED");

  // Owner anti-demotion, anti-disable and anti-delete protections (even for hub_admin).
  assertFault(await w.change("/v1/site/users/" + w.owner.userId + "/role", { role: "guest" }), 400, "OWNER_DEMOTION_FORBIDDEN");
  assertFault(await w.change("/v1/site/users/" + w.owner.userId + "/status", { enabled: false }), 400, "OWNER_DISABLE_FORBIDDEN");
  assertFault(await w.request("DELETE", "/v1/site/users/" + w.owner.userId, w.admin.token, { requestId: randomUUID() }), 400, "OWNER_DELETE_FORBIDDEN");
  const ownerSession = await w.request("GET", "/v1/session", w.owner.token);
  assert.equal(ownerSession.status, 200);
  assert.equal(ownerSession.data.user.hubRole, "owner");
  assert.equal(ownerSession.data.user.enabled, true);

  assert.ok(logs.lines.every((line) => !line.includes("lab_") && !line.includes(uTok) && !line.includes(bossTok)));
  logs.restore();
});

test("receipt replay never bypasses live authorization and stored receipts hold no secrets", async (t) => {
  const { pool, w } = await startWorld(t);
  const logs = captureConsole(t);
  assert.equal((await w.setPolicy(w.p.projectId, "whitelist_only")).status, 200);
  assert.equal((await w.addEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 201);
  const own = await w.open(w.user.token, w.p.projectId);
  assert.equal(own.status, 200);
  const uTok = (await w.issue(w.user.token, { scope: "user" })).data.token;
  const ownToken = own.data.token;
  const call = (token: string, name: string, args: object, auth = ownToken) => w.rpc(token, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call", params: { name, arguments: args, auth: { sessionToken: auth } },
  });
  const taskArgs = (requestId: string, title = "receipt") => ({ projectId: w.p.projectId, title, requestId });
  const epoch = async () => {
    const policy = await rawRows(pool, "SELECT policy_epoch FROM hub_access_settings WHERE singleton=1");
    const legacy = await rawRows(pool, "SELECT epoch FROM hub_policy WHERE singleton=1");
    return { policy: Number(policy[0].policy_epoch), legacy: Number(legacy[0].epoch) };
  };
  const counts = async () => ({
    tasks: (await rawRows(pool, "SELECT id FROM tasks WHERE project_id=?", [w.p.projectId])).length,
    receipts: (await rawRows(pool, "SELECT request_id FROM receipts WHERE project_id=?", [w.p.projectId])).length,
  });

  // A successful write stores exactly one receipt keyed by the session credential
  // digest (not the MCP token), and replay returns the cached result without re-dispatch.
  const requestId = randomUUID();
  const args = taskArgs(requestId);
  const created = await call(uTok, "start_task", args);
  assert.equal(created.data.result.isError, false);
  const createdTask = JSON.parse(created.data.result.content[0].text).task;
  const receipt = await rawRows(pool, "SELECT project_id,digest,request_id,fingerprint,response FROM receipts WHERE project_id=?", [w.p.projectId]);
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0].digest, sha256(ownToken));
  assert.notEqual(receipt[0].digest, sha256(uTok));
  assert.equal(receipt[0].request_id, requestId);
  assert.equal(String(receipt[0].fingerprint).length, 64);
  const receiptText = JSON.stringify(receipt);
  assert.ok(!receiptText.includes(uTok) && !receiptText.includes(ownToken) && !receiptText.includes(sha256(uTok)));
  assert.equal(JSON.parse(created.data.result.content[0].text).task.taskId, createdTask.taskId);
  const replay = await call(uTok, "start_task", args);
  assert.deepEqual(JSON.parse(replay.data.result.content[0].text), JSON.parse(created.data.result.content[0].text));
  assert.deepEqual(await counts(), { tasks: 1, receipts: 1 });
  // Same requestId with different payload conflicts rather than creating a task.
  const conflict = await call(uTok, "start_task", taskArgs(requestId, "changed"));
  assert.equal(conflict.data.result.isError, true);
  assert.equal(JSON.parse(conflict.data.result.content[0].text).error.code, "CONFLICT");
  assert.deepEqual(await counts(), { tasks: 1, receipts: 1 });

  // Live policy epoch changes on every ACL/policy write; the cached receipt never
  // lets a revoked caller skip those checks.
  const e0 = await epoch();
  assert.equal((await w.addEntry(w.p.projectId, "blacklist", w.user.githubId)).status, 201);
  const e1 = await epoch();
  assert.ok(e1.policy > e0.policy && e1.legacy > e0.legacy);
  // The static catalog may still be advertised for a user-scoped token, but calls fail.
  assert.equal((await w.rpc(uTok, { jsonrpc: "2.0", id: "req-1", method: "tools/list" })).data.result.tools.length, catalogTools.length);
  const blocked = await call(uTok, "start_task", args);
  assert.equal(blocked.data.error.data.code, "MCP_REPO_BLACKLISTED");
  assert.deepEqual(await counts(), { tasks: 1, receipts: 1 });
  assert.equal((await w.removeEntry(w.p.projectId, "blacklist", w.user.githubId)).status, 200);
  assert.deepEqual(JSON.parse((await call(uTok, "start_task", args)).data.result.content[0].text), JSON.parse(created.data.result.content[0].text));
  assert.deepEqual(await counts(), { tasks: 1, receipts: 1 });

  // Whitelist removal (-32030) blocks receipt replay; restoring it replays again.
  assert.equal((await w.removeEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 200);
  assert.equal((await call(uTok, "start_task", args)).data.error.data.code, "MCP_REPO_ACCESS_REVOKED");
  assert.deepEqual(await counts(), { tasks: 1, receipts: 1 });
  assert.equal((await w.addEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 201);
  assert.deepEqual(JSON.parse((await call(uTok, "start_task", args)).data.result.content[0].text), JSON.parse(created.data.result.content[0].text));
  assert.deepEqual(await counts(), { tasks: 1, receipts: 1 });

  // Role raise (-32032) and paused repo (-32020) block replay too.
  assert.equal((await w.removeEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 200);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  assert.equal((await w.setPolicy(w.p.projectId, "hub_admin")).status, 200);
  assert.equal((await call(uTok, "start_task", args)).data.error.data.code, "MCP_ROLE_TOO_LOW");
  assert.deepEqual(await counts(), { tasks: 1, receipts: 1 });
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  await rawRows(pool, "UPDATE github_projects SET status='paused' WHERE project_id=?", [w.p.projectId]);
  assert.equal((await call(uTok, "start_task", args)).data.error.data.code, "MCP_REPO_UNAVAILABLE");
  assert.deepEqual(await counts(), { tasks: 1, receipts: 1 });
  await rawRows(pool, "UPDATE github_projects SET status='active' WHERE project_id=?", [w.p.projectId]);

  // Token revocation blocks replay with the old token; a replacement token for the
  // same user+session replays the same receipt (same authorization identity).
  const wTok = (await w.issue(w.user.token, { scope: "user" })).data.token;
  const secondRequestId = randomUUID();
  const secondArgs = taskArgs(secondRequestId, "receipt-2");
  const second = await call(wTok, "start_task", secondArgs);
  assert.equal(second.data.result.isError, false);
  assert.deepEqual(await counts(), { tasks: 2, receipts: 2 });
  assert.equal((await w.request("DELETE", "/v1/settings/mcp/tokens/" + (await rawRows(pool,
    "SELECT token_id FROM hub_mcp_tokens WHERE user_id=? AND scope='user' AND revoked_at IS NULL AND digest=?",
    [w.user.userId, sha256(wTok)]))[0].token_id, w.user.token, { requestId: randomUUID() })).status, 200);
  const revokedReplay = await call(wTok, "start_task", secondArgs);
  assert.equal(revokedReplay.data.error.data.code, "MCP_TOKEN_REVOKED");
  assert.deepEqual(await counts(), { tasks: 2, receipts: 2 });
  const wTok2 = (await w.issue(w.user.token, { scope: "user" })).data.token;
  const newTokenReplay = await call(wTok2, "start_task", secondArgs);
  assert.deepEqual(JSON.parse(newTokenReplay.data.result.content[0].text), JSON.parse(second.data.result.content[0].text));
  assert.deepEqual(await counts(), { tasks: 2, receipts: 2 });

  // Account disable blocks replay (-32010) before token checks; after re-enable the
  // revoked token yields -32001, so no cached response is reachable without auth.
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: false }, "PATCH", w.owner.token)).status, 200);
  assert.equal((await call(wTok2, "start_task", secondArgs)).data.error.data.code, "MCP_ACCOUNT_DISABLED");
  assert.deepEqual(await counts(), { tasks: 2, receipts: 2 });
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: true }, "PATCH", w.owner.token)).status, 200);
  assert.equal((await call(wTok2, "start_task", secondArgs)).data.error.data.code, "MCP_TOKEN_REVOKED");
  assert.deepEqual(await counts(), { tasks: 2, receipts: 2 });

  // REST receipts: metadata-only replay, per-user isolation, no token/digest leakage.
  const tokensPath = "/v1/settings/mcp/tokens";
  const restReq = randomUUID();
  const minted = await w.request("POST", tokensPath, w.admin.token, { scope: "user", label: "r1", requestId: restReq });
  assert.equal(minted.status, 201);
  const mintedReplay = await w.request("POST", tokensPath, w.admin.token, { scope: "user", label: "r1", requestId: restReq });
  assert.equal(mintedReplay.status, 201);
  assert.ok(!("token" in mintedReplay.data));
  assert.equal(mintedReplay.data.tokenId, minted.data.tokenId);
  assertFault(await w.request("POST", tokensPath, w.admin.token, { scope: "user", label: "other", requestId: restReq }), 409, "CONFLICT");
  const otherUser = await w.request("POST", tokensPath, w.owner.token, { scope: "user", label: "r1", requestId: restReq });
  assert.equal(otherUser.status, 201);
  assert.notEqual(otherUser.data.tokenId, minted.data.tokenId);
  const rotReq = randomUUID();
  const rotated = await w.request("POST", tokensPath + "/" + minted.data.tokenId + "/rotate", w.admin.token, { requestId: rotReq });
  assert.equal(rotated.status, 201);
  const rotatedReplay = await w.request("POST", tokensPath + "/" + minted.data.tokenId + "/rotate", w.admin.token, { requestId: rotReq });
  assert.equal(rotatedReplay.status, 201);
  assert.ok(!("token" in rotatedReplay.data));
  assert.equal(rotatedReplay.data.tokenId, rotated.data.tokenId);
  const restReceipts = await rawRows(pool, "SELECT response FROM hub_access_receipts");
  const restReceiptText = JSON.stringify(restReceipts);
  for (const secret of [minted.data.token, rotated.data.token, otherUser.data.token, w.admin.token, w.owner.token]) {
    assert.ok(!restReceiptText.includes(secret), "REST receipt leaked token plaintext");
    assert.ok(!restReceiptText.includes(sha256(secret)), "REST receipt leaked a digest");
  }
  for (const plain of [minted.data.token, rotated.data.token, otherUser.data.token]) {
    assert.equal(w.responses.filter((response) => response.text.includes(plain)).length, 1);
  }
  assert.ok(logs.lines.every((line) => !line.includes(minted.data.token) && !line.includes(rotated.data.token)));
  logs.restore();
});

test("WebSocket subscriptions close on the next poll after access, session or account revocation", async (t) => {
  const { pool, w } = await startWorld(t);
  const logs = captureConsole(t);
  assert.equal((await w.setPolicy(w.p.projectId, "whitelist_only")).status, 200);
  assert.equal((await w.addEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 201);
  const own = await w.open(w.user.token, w.p.projectId);
  assert.equal(own.status, 200);
  const wsUrl = w.url.replace("http:", "ws:") + "/ws";
  const connect = async () => {
    const socket = new WebSocket(wsUrl);
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    return socket;
  };
  const subscribe = async (socket: WebSocket, token: string, projectId = w.p.projectId) => {
    const initial = once(socket, "message", { signal: AbortSignal.timeout(5000) });
    socket.send(JSON.stringify({ token, projectId, after: 0 }));
    const [raw] = await initial;
    return JSON.parse(raw.toString());
  };
  const nextClose = (socket: WebSocket) => once(socket, "close", { signal: AbortSignal.timeout(5000) });
  const revoked = async (socket: WebSocket) => (await nextClose(socket))[0];

  // Whitelist removal closes an open subscription on the next poll with 4403.
  let ws = await connect();
  assert.ok((await subscribe(ws, own.data.token)).cursor >= 0);
  let closed = nextClose(ws);
  assert.equal((await w.removeEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 200);
  assert.equal((await closed)[0], 4403);

  // Min_role raise closes with 4403 once the whitelist no longer masks the role check.
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  ws = await connect();
  await subscribe(ws, own.data.token);
  closed = nextClose(ws);
  assert.equal((await w.setPolicy(w.p.projectId, "hub_admin")).status, 200);
  assert.equal((await closed)[0], 4403);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);

  // Pausing the repo closes with 4403; re-activating restores a new subscription.
  ws = await connect();
  await subscribe(ws, own.data.token);
  closed = nextClose(ws);
  await rawRows(pool, "UPDATE github_projects SET status='paused' WHERE project_id=?", [w.p.projectId]);
  assert.equal((await closed)[0], 4403);
  await rawRows(pool, "UPDATE github_projects SET status='active' WHERE project_id=?", [w.p.projectId]);

  // Cross-repo subscription and invalid first frames are rejected.
  ws = await connect();
  closed = nextClose(ws);
  ws.send(JSON.stringify({ token: own.data.token, projectId: w.other.projectId, after: 0 }));
  assert.equal((await closed)[0], 4403);
  ws = await connect();
  closed = nextClose(ws);
  ws.send("not-json");
  assert.equal((await closed)[0], 4400);
  ws = await connect();
  closed = nextClose(ws);
  ws.send(JSON.stringify({ token: "not-a-real-token", projectId: w.p.projectId, after: 0 }));
  assert.equal((await closed)[0], 4401);

  // Account disable deletes the session credential: the open subscription closes 4401.
  const second = await w.open(w.user.token, w.p.projectId, "second");
  assert.equal(second.status, 200);
  ws = await connect();
  await subscribe(ws, second.data.token);
  closed = nextClose(ws);
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: false }, "PATCH", w.owner.token)).status, 200);
  assert.equal((await closed)[0], 4401);
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: true }, "PATCH", w.owner.token)).status, 200);

  // Browser logout revokes session credentials; the subscription closes 4401.
  const relogin = (await transaction(pool, (db) => grantLogin(db, w.user.userId, w.current()))).token;
  const afterLogin = await w.open(relogin, w.p.projectId, "third");
  assert.equal(afterLogin.status, 200);
  ws = await connect();
  await subscribe(ws, afterLogin.data.token);
  closed = nextClose(ws);
  assert.equal((await w.request("POST", "/v1/logout", relogin, {})).status, 200);
  assert.equal((await closed)[0], 4401);

  // Revoking an agent revokes its session credential; its subscription closes 4401.
  const agent = await w.request("POST", "/v1/issue_agent", w.admin.token, {
    projectId: w.p.projectId, device: "agent", harness: "test",
  });
  assert.equal(agent.status, 200);
  const agentSession = await w.request("POST", "/v1/open_session", agent.data.token, {
    projectId: w.p.projectId, device: "agent", harness: "test",
  });
  assert.equal(agentSession.status, 200);
  ws = await connect();
  await subscribe(ws, agentSession.data.token);
  closed = nextClose(ws);
  const revokedAgent = await w.request("POST", "/v1/revoke_agent", w.admin.token, {
    projectId: w.p.projectId, requestId: randomUUID(), agentId: agent.data.agent.agentId,
  });
  assert.equal(revokedAgent.status, 200);
  assert.equal((await closed)[0], 4401);

  assert.ok(logs.lines.every((line) => !line.includes(own.data.token) && !line.includes(relogin) && !line.includes(agent.data.token)));
  logs.restore();
});

test("console logs, audit details and error paths hold no secrets; OAuth login stores digests only", async (t) => {
  const { pool, w } = await startWorld(t);
  const logs = captureConsole(t);
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  const own = await w.open(w.user.token, w.p.projectId);
  const adminSession = await w.open(w.admin.token, w.p.projectId);
  const uTok = (await w.issue(w.user.token, { scope: "user" })).data.token;
  const rTok = (await w.issue(w.user.token, { scope: "repo", projectId: w.p.projectId })).data.token;
  const adminTok = (await w.issue(w.admin.token, { scope: "user" })).data.token;
  assert.equal(own.status, 200);
  assert.equal(adminSession.status, 200);
  const ownToken = own.data.token;
  const call = (token: string, name: string, args: object, auth?: string) => w.rpc(token, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call",
    params: { name, arguments: args, ...(auth ? { auth: { sessionToken: auth } } : {}) },
  });

  // Exercise MCP and REST error paths, including internal 500s for both entry points.
  await w.request("POST", "/mcp", undefined, { jsonrpc: "2.0", id: "req-1", method: "ping" });
  await w.request("POST", "/mcp", "bad-token", { jsonrpc: "2.0", id: "req-1", method: "ping" });
  await w.request("POST", "/mcp", uTok, undefined, {}, "{");
  await w.request("POST", "/mcp", uTok, { jsonrpc: "2.0", id: "req-1", method: "tools/call", params: { name: "nope", arguments: {} } });
  await w.request("POST", "/mcp", uTok, { jsonrpc: "2.0", id: "req-1", method: "resources/list" });
  await w.request("POST", "/mcp", uTok, {
    jsonrpc: "2.0", id: "req-1", method: "tools/call", params: { name: "get_context", arguments: { projectId: "bad" } },
  });
  await w.request("POST", "/v1/nope", uTok, {});
  await w.request("GET", "/v1/session", "bad-token");
  await w.request("GET", "/v1/site/settings", w.admin.token); // hub_admin -> OWNER_REQUIRED
  await w.request("PATCH", "/v1/my/repos/" + w.p.projectId + "/policy", w.user.token, { minRole: "guest", requestId: randomUUID() });
  await w.request("PATCH", "/v1/my/repos/" + w.p.projectId + "/policy", w.admin.token, { minRole: "bogus", requestId: randomUUID() });
  await w.request("POST", "/v1/start_github_login", undefined, {}); // no App configured -> 503
  await rawRows(pool, "CREATE TRIGGER fail_task BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  const internalMcp = await call(uTok, "start_task", {
    projectId: w.p.projectId, title: "internal-secret-title", requestId: randomUUID(),
  }, ownToken);
  assert.equal(internalMcp.status, 200);
  assert.equal(internalMcp.data.result.isError, true);
  assert.equal(JSON.parse(internalMcp.data.result.content[0].text).error.code, "INTERNAL");
  await rawRows(pool, "DROP TRIGGER fail_task");
  await rawRows(pool, "CREATE TRIGGER fail_receipt BEFORE INSERT ON hub_access_receipts BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  const internalRest = await w.request("PATCH", "/v1/my/repos/" + w.p.projectId + "/policy", w.admin.token, {
    minRole: "guest", requestId: randomUUID(),
  });
  assertFault(internalRest, 500, "INTERNAL");
  await rawRows(pool, "DROP TRIGGER fail_receipt");
  // Legacy service path: a non-Fault failure logs only the static operation name.
  await rawRows(pool, "CREATE TRIGGER fail_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  const internalLegacy = await w.request("POST", "/v1/send_message", adminSession.data.token, {
    projectId: w.p.projectId, requestId: randomUUID(), kind: "fyi", text: "synthetic",
  });
  assertFault(internalLegacy, 500, "INTERNAL");
  await rawRows(pool, "DROP TRIGGER fail_events");

  // Additional normal mutations so audit coverage spans every new operation family.
  assert.equal((await w.addEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 201);
  assert.equal((await w.removeEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 200);
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/role", { role: "guest" })).status, 200);
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/role", { role: "user" })).status, 200);
  assert.equal((await w.request("PATCH", "/v1/site/access-mode", w.owner.token, {
    mode: "public", requestId: randomUUID(),
  })).status, 200);
  assert.equal((await w.request("PATCH", "/v1/site/access-mode", w.owner.token, {
    mode: "approval", requestId: randomUUID(),
  })).status, 200);
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: false }, "PATCH", w.owner.token)).status, 200);
  assert.equal((await w.change("/v1/site/users/" + w.user.userId + "/status", { enabled: true }, "PATCH", w.owner.token)).status, 200);
  // Disabling revoked the user's tokens; the audit rows already exist above.

  // OAuth login with a synthetic GitHub upstream: state/binding are stored as
  // digests, the OAuth code and access token are never persisted or logged, and
  // the private key/client secret never appear in the database, audit or responses.
  const config = {
    appId: 81,
    slug: "test-oauth",
    clientId: "client-" + randomUUID(),
    clientSecret: "secret-" + randomUUID(),
    webhookSecret: randomUUID() + randomUUID(),
    callback: "https://example.invalid/github/callback",
    key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
    bootstrapId: 999999,
  };
  const accessToken = "gho_synthetic_" + randomUUID();
  const oauthCode = "oauth_code_" + randomUUID();
  const upstream = async (target: string, options: RequestInit) => {
    const path = new URL(target).pathname;
    if (path === "/login/oauth/access_token") {
      assert.equal(options.method, "POST");
      return Response.json({ access_token: accessToken });
    }
    if (path === "/user") return Response.json({ id: 88001, login: "oauth_tester" });
    throw Error("unexpected upstream " + path);
  };
  const oauthApp = server(pool, () => w.current(), { config, send: upstream });
  oauthApp.http.listen(0, "127.0.0.1");
  await once(oauthApp.http, "listening");
  const oauthAddress = oauthApp.http.address();
  assert.ok(oauthAddress && typeof oauthAddress === "object");
  const oauthUrl = "http://127.0.0.1:" + oauthAddress.port;
  const oauthResponses: { path: string; status: number; text: string; data: any }[] = [];
  const oauthReq = async (path: string, body: object) => {
    const response = await fetch(oauthUrl + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.headers.get("cache-control"), "no-store");
    const entry = { path, status: response.status, text, data: text ? JSON.parse(text) : null };
    oauthResponses.push(entry);
    return entry;
  };
  const pem = config.key.export({ type: "pkcs8", format: "pem" }) as string;
  let finishToken = "";
  try {
    const start1 = await oauthReq("/v1/start_github_login", {});
    assert.equal(start1.status, 200);
    assert.equal(start1.data.state.length, 43);
    assert.equal(start1.data.binding.length, 43);
    const stateRows = await rawRows(pool, "SELECT nonce,binding,expires FROM github_login_states");
    assert.equal(stateRows.length, 1);
    assert.equal(stateRows[0].nonce, sha256(start1.data.state));
    assert.equal(stateRows[0].binding, sha256(start1.data.binding));
    assert.ok(Number(stateRows[0].expires) > w.current());
    // Altering the state or replaying a used state fails without echoing secrets.
    const altered = await oauthReq("/v1/finish_github_login", {
      state: start1.data.state.slice(0, -1) + (start1.data.state.endsWith("A") ? "B" : "A"),
      binding: start1.data.binding,
      code: oauthCode,
    });
    assertFault(altered as unknown as Raw, 401, "OAUTH_STATE_INVALID");
    await rawRows(pool, "DELETE FROM github_login_states WHERE nonce=?", [sha256(start1.data.state)]);
    // Expired state (expires == now) is rejected.
    const start2 = await oauthReq("/v1/start_github_login", {});
    assert.equal(start2.status, 200);
    await rawRows(pool, "UPDATE github_login_states SET expires=? WHERE nonce=?", [w.current(), sha256(start2.data.state)]);
    const expired = await oauthReq("/v1/finish_github_login", {
      state: start2.data.state, binding: start2.data.binding, code: oauthCode,
    });
    assertFault(expired as unknown as Raw, 401, "OAUTH_EXPIRED");
    await rawRows(pool, "DELETE FROM github_login_states WHERE nonce=?", [sha256(start2.data.state)]);
    const start3 = await oauthReq("/v1/start_github_login", {});
    assert.equal(start3.status, 200);
    const finished = await oauthReq("/v1/finish_github_login", {
      state: start3.data.state, binding: start3.data.binding, code: oauthCode,
    });
    assert.equal(finished.status, 200);
    assert.equal(finished.data.username, "oauth_tester");
    assert.equal(finished.data.githubId, 88001);
    assert.equal(finished.data.hubRole, "guest");
    assert.equal(finished.data.hubAccessMode, "approval");
    assert.equal(finished.data.token.length, 43);
    finishToken = finished.data.token;
    const replayFinish = await oauthReq("/v1/finish_github_login", {
      state: start3.data.state, binding: start3.data.binding, code: oauthCode,
    });
    assertFault(replayFinish as unknown as Raw, 401, "OAUTH_STATE_INVALID");
    assert.equal((await rawRows(pool, "SELECT nonce FROM github_login_states")).length, 0);

    // Legacy admission write keeps its documented numeric target in audit details,
    // but no secrets or credentials.
    const allowUser = await fetch(oauthUrl + "/v1/set_hub_user", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + w.admin.token },
      body: JSON.stringify({ githubId: 990001, ownerId: 42, allow: true }),
    });
    assert.equal(allowUser.status, 200);
    assert.equal(allowUser.headers.get("cache-control"), "no-store");
    const denyUser = await fetch(oauthUrl + "/v1/set_hub_user", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + w.admin.token },
      body: JSON.stringify({ githubId: 990001, ownerId: 42, allow: false }),
    });
    assert.equal(denyUser.status, 200);
  } finally {
    await oauthApp.close();
  }

  // Database scan: no plaintext tokens, OAuth code/state/binding, client secret,
  // access token or private key in any table.
  const dump = await dumpDatabase(pool);
  const oauthSecrets = [
    ...oauthResponses.flatMap((response) => [response.data?.state, response.data?.binding].filter(Boolean) as string[]),
    oauthCode, accessToken, config.clientSecret, config.webhookSecret, pem, pem.split("\n")[1], finishToken,
  ];
  const allTokens = [uTok, rTok, adminTok, ownToken, w.user.token, w.admin.token, w.owner.token];
  const digests = [...allTokens, finishToken].map(sha256);
  const plaintextSecrets = [...allTokens, ...oauthSecrets];
  const secretList = [...plaintextSecrets, ...digests];
  for (const [index, secret] of plaintextSecrets.entries()) {
    const hit = Object.entries(dump.dump).filter(([, rows]) => JSON.stringify(rows).includes(secret)).map(([table]) => table);
    assert.ok(hit.length === 0, "secret #" + index + " (length " + secret.length + ") leaked into " + hit.join(","));
  }
  // MCP token digests live only in hub_mcp_tokens; other tables never hold them.
  const dumpOther = JSON.stringify(Object.fromEntries(
    Object.entries(dump.dump).filter(([table]) => table !== "hub_mcp_tokens"),
  ));
  const tokenTable = JSON.stringify(dump.dump.hub_mcp_tokens);
  for (const plain of [uTok, rTok, adminTok]) {
    assert.ok(tokenTable.includes(sha256(plain)), "MCP digest missing from hub_mcp_tokens");
    assert.ok(!dumpOther.includes(sha256(plain)), "MCP digest leaked outside hub_mcp_tokens");
  }
  // The OAuth login link state was stored only as a digest while in flight.
  const stateRows = await rawRows(pool, "SELECT nonce,binding FROM github_login_states");
  assert.equal(stateRows.length, 0);
  assert.ok(!JSON.stringify(dump.dump.github_users).includes("oauth_code_"));

  // Console output: only static service-failure labels, never secrets or PII.
  // The access-REST 500 path logs nothing at all; MCP and legacy service paths log
  // only the static operation name.
  assert.deepEqual(logs.lines, ["Service failure start_task", "Service failure send_message"]);
  assert.ok(logs.lines.every((line) => secretList.every((secret) => !line.includes(secret))));

  // Error responses (world + OAuth) leak no tokens, digests, logins, keys or numeric IDs.
  const numericIds = [
    w.user.githubId, w.admin.githubId, w.owner.githubId, 42, 198, 88001, 990001,
  ].map(String);
  const usernames = [w.user.username, w.admin.username, w.owner.username, "oauth_tester"];
  const errorResponses = [
    ...w.responses.filter((response) => response.status >= 400),
    ...oauthResponses.filter((response) => response.status >= 400),
  ];
  assert.ok(errorResponses.length >= 10);
  for (const response of errorResponses) {
    assertClean("error response", response.text, [...secretList, ...usernames], numericIds);
    assert.ok(!response.text.includes("internal-secret-title"));
    assert.ok(!response.text.includes("synthetic failure"));
  }

  // Audit details: actor/operation/before/after only; no plaintext/digest/OAuth code/
  // private key/login; numeric IDs only in the legacy admission rows that target them.
  const hubAudit = await rawRows(pool, "SELECT operation,detail FROM hub_access_audit ORDER BY seq");
  const legacyAudit = await rawRows(pool, "SELECT operation,detail FROM github_audit ORDER BY seq");
  const operations = hubAudit.map((row) => String(row.operation));
  for (const expected of ["repo.policy", "repo.whitelist.add", "repo.whitelist.remove", "mcp.createToken", "site.role", "site.setMode", "site.status", "github.login"]) {
    assert.ok(operations.some((op) => op === expected || op.startsWith(expected)), "expected audit operation " + expected);
  }
  for (const row of hubAudit) {
    const detail = typeof row.detail === "string" ? row.detail : JSON.stringify(row.detail);
    assertClean("hub_access_audit.detail", detail, [...secretList, ...usernames]);
    const isLegacy = ["set_hub_user", "set_hub_repository"].includes(String(row.operation));
    // UUID token IDs in audit details can contain short digit runs; only check
    // GitHub IDs long enough (5+ digits here) to be unambiguous.
    if (!isLegacy) assertClean("hub_access_audit.detail", detail, [], numericIds.filter((id) => id.length >= 4));
    const keys = typeof row.detail === "object" && row.detail ? Object.keys(row.detail) : [];
    for (const key of keys) {
      if (key === "tokenId") continue;
      assert.ok(!/^(token|digest|secret|code|private|access|authorization)/i.test(key), "audit detail key " + key);
    }
  }
  for (const row of legacyAudit) {
    const detail = typeof row.detail === "string" ? row.detail : JSON.stringify(row.detail);
    assertClean("github_audit.detail", detail, [...secretList, ...usernames]);
    if (String(row.operation).startsWith("set_hub_")) {
      const parsed = typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail;
      assert.deepEqual(Object.keys(parsed).sort(), ["allow", "appId", "githubId", "ownerId"]);
    } else {
      assertClean("github_audit.detail", detail, [], numericIds);
    }
  }

  // HTTP response hygiene: minted secrets appear once in their issuing response;
  // OAuth code, access token, client secret, private key and login tokens never do.
  for (const plain of [uTok, rTok, adminTok]) {
    assert.equal(w.responses.filter((response) => response.text.includes(plain)).length, 1);
  }
  assert.equal(w.responses.filter((response) => response.text.includes(ownToken)).length, 1);
  for (const plain of [w.user.token, w.admin.token, w.owner.token]) {
    assert.equal(w.responses.filter((response) => response.text.includes(plain)).length, 0);
  }
  const oauthText = oauthResponses.map((response) => response.text);
  for (const response of oauthResponses) {
    if (response.data?.state) assert.equal(oauthText.filter((text) => text.includes(response.data.state)).length, 1);
    if (response.data?.binding) assert.equal(oauthText.filter((text) => text.includes(response.data.binding)).length, 1);
  }
  for (const secret of [oauthCode, accessToken, config.clientSecret, config.webhookSecret, pem, pem.split("\n")[1], finishToken]) {
    assert.equal(oauthText.filter((text) => text.includes(secret)).length, secret === finishToken ? 1 : 0);
  }
  logs.restore();
});

test("MySQL: revokes committing during a pending MCP request are observed; races serialize without deadlocks", { timeout: 120_000 }, async (t) => {
  const db = await temporaryDatabase();
  const pool = db.pool;
  const w = await world(pool);
  t.after(async () => {
    await w.close();
    await db.close();
  });
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  const own = await w.open(w.user.token, w.p.projectId);
  const issued = await w.issue(w.user.token, { scope: "user" });
  const repoIssued = await w.issue(w.user.token, { scope: "repo", projectId: w.p.projectId });
  assert.equal(own.status, 200);
  assert.equal(issued.status, 201);
  assert.equal(repoIssued.status, 201);
  let uTok = issued.data.token;
  const rPlain = repoIssued.data.token;
  const ownToken = own.data.token;
  const read = (token: string, auth?: string) => w.rpcRead(token, w.p.projectId, auth);
  const expectCode = (res: Raw, code: string) => {
    assert.equal(res.status, 200);
    assert.equal(res.data.error?.data?.code, code, JSON.stringify(res.data).slice(0, 180));
    assert.ok(!("result" in res.data), "denied request must not return a tool result");
  };
  type Tx = {
    execute: (sql: string, args?: unknown[]) => Promise<unknown>;
    beginTransaction: () => Promise<void>;
    commit: () => Promise<void>;
    rollback: () => Promise<void>;
    release: () => void;
  };
  const begin = async () => {
    const connection = (await pool.getConnection()) as unknown as Tx;
    await connection.beginTransaction();
    return connection;
  };
  const assertPending = async (pending: Promise<Raw>, label: string) => {
    let done = false;
    pending.then(() => { done = true; }, () => { done = true; });
    await delay(300);
    assert.equal(done, false, label + " must wait on the held row lock instead of using cached authorization");
  };

  // Ordering 1: a project row lock is held, the MCP request blocks at lockRepo,
  // and the revoke commits before the lock is released. Every auth read is a
  // locking read, so the request observes the committed revoke.
  const raceProjectLock = async (mutate: (conn: Tx) => Promise<void>, token: string, expected: string, label: string) => {
    const holder = await begin();
    try {
      await holder.execute("SELECT id FROM projects WHERE id=? FOR UPDATE", [w.p.projectId]);
      const pending = read(token);
      await assertPending(pending, label);
      await mutate(holder);
      await holder.commit();
      expectCode(await pending, expected);
    } catch (error) {
      await holder.rollback().catch(() => {});
      throw error;
    } finally {
      holder.release();
    }
  };
  assert.equal((await w.setPolicy(w.p.projectId, "whitelist_only")).status, 200);
  assert.equal((await w.addEntry(w.p.projectId, "whitelist", w.user.githubId)).status, 201);
  assert.equal((await read(uTok)).data.result.isError, false);
  await raceProjectLock(async (conn) => {
    await conn.execute("DELETE FROM repo_access_entries WHERE project_id=? AND list_kind='whitelist' AND github_id=?",
      [w.p.projectId, w.user.githubId]);
  }, uTok, "MCP_REPO_ACCESS_REVOKED", "whitelist removal");
  // Drop the whitelist entirely (policy `user` allows by min_role) so the next
  // cases exercise blacklist and min_role precedence rather than whitelist bypass.
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  await raceProjectLock(async (conn) => {
    await conn.execute(
      "INSERT INTO repo_access_entries(project_id,list_kind,github_id,user_id,created_at,created_by) VALUES (?,?,?,?,?,?)",
      [w.p.projectId, "blacklist", w.user.githubId, w.user.userId, w.current(), w.admin.userId],
    );
  }, uTok, "MCP_REPO_BLACKLISTED", "blacklist add");
  await rawRows(pool, "DELETE FROM repo_access_entries WHERE project_id=? AND list_kind='blacklist' AND github_id=?",
    [w.p.projectId, w.user.githubId]);
  await raceProjectLock(async (conn) => {
    await conn.execute("UPDATE repo_access_policies SET min_role='hub_admin',updated_at=?,updated_by=? WHERE project_id=?",
      [w.current(), w.admin.userId, w.p.projectId]);
  }, uTok, "MCP_ROLE_TOO_LOW", "min_role raise");
  assert.equal((await w.setPolicy(w.p.projectId, "user")).status, 200);
  await raceProjectLock(async (conn) => {
    await conn.execute("UPDATE github_projects SET status='paused' WHERE project_id=?", [w.p.projectId]);
  }, uTok, "MCP_REPO_UNAVAILABLE", "repo pause");
  await rawRows(pool, "UPDATE github_projects SET status='active' WHERE project_id=?", [w.p.projectId]);

  // Ordering 2: the hub write lock is held (the same first lock every REST write
  // takes), so the MCP request blocks at lockHub before reading any auth state.
  // The revoke transaction commits token revocation, epoch bump or full disable.
  const raceHubLock = async (mutate: (conn: Tx) => Promise<void>, token: string, expected: string, label: string) => {
    const holder = await begin();
    try {
      await holder.execute("SELECT singleton FROM hub_access_settings WHERE singleton=1 FOR UPDATE");
      const pending = read(token);
      await assertPending(pending, label);
      await mutate(holder);
      await holder.commit();
      expectCode(await pending, expected);
    } catch (error) {
      await holder.rollback().catch(() => {});
      throw error;
    } finally {
      holder.release();
    }
  };
  await raceHubLock(async (conn) => {
    await conn.execute(
      "INSERT INTO repo_access_entries(project_id,list_kind,github_id,user_id,created_at,created_by) VALUES (?,?,?,?,?,?)",
      [w.p.projectId, "blacklist", w.user.githubId, w.user.userId, w.current(), w.admin.userId],
    );
    await conn.execute("UPDATE hub_access_settings SET policy_epoch=policy_epoch+1 WHERE singleton=1");
  }, uTok, "MCP_REPO_BLACKLISTED", "hub-locked blacklist revoke");
  await rawRows(pool, "DELETE FROM repo_access_entries WHERE project_id=? AND list_kind='blacklist' AND github_id=?",
    [w.p.projectId, w.user.githubId]);
  await raceHubLock(async (conn) => {
    await conn.execute("UPDATE hub_mcp_tokens SET revoked_at=? WHERE user_id=? AND scope='user' AND revoked_at IS NULL",
      [w.current(), w.user.userId]);
    await conn.execute("UPDATE hub_access_settings SET policy_epoch=policy_epoch+1 WHERE singleton=1");
  }, uTok, "MCP_TOKEN_REVOKED", "token revoke");
  uTok = (await w.issue(w.user.token, { scope: "user" })).data.token;
  await raceHubLock(async (conn) => {
    await conn.execute("UPDATE hub_members SET enabled=0 WHERE user_id=?", [w.user.userId]);
    await conn.execute("UPDATE hub_mcp_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", [w.current(), w.user.userId]);
    await conn.execute("UPDATE agents SET revoked=1 WHERE user_id=?", [w.user.userId]);
    await conn.execute("UPDATE sessions SET revoked=1 WHERE user_id=?", [w.user.userId]);
    await conn.execute("DELETE FROM login_grants WHERE parent_digest IN (SELECT digest FROM credentials WHERE user_id=? AND project_id IS NULL)", [w.user.userId]);
    await conn.execute("DELETE FROM credentials WHERE user_id=? AND project_id IS NOT NULL", [w.user.userId]);
    await conn.execute("UPDATE hub_access_settings SET policy_epoch=policy_epoch+1 WHERE singleton=1");
  }, uTok, "MCP_ACCOUNT_DISABLED", "account disable");
  // Re-enable and log in again with a fresh grant/session/token for the serialization test.
  await rawRows(pool, "UPDATE hub_members SET enabled=1 WHERE user_id=?", [w.user.userId]);
  const relogin = (await transaction(pool, (conn) => grantLogin(conn, w.user.userId, w.current()))).token;
  const secondSession = await w.open(relogin, w.p.projectId);
  assert.equal(secondSession.status, 200);
  uTok = (await w.issue(relogin, { scope: "user" })).data.token;
  const secondToken = secondSession.data.token;

  // Ordering 3: MCP request acquires the shared hub lock first, then blocks on the
  // project row lock; a real REST revoke arrives and waits on the hub lock. When the
  // project lock is released, the MCP request completes under pre-revoke auth (it
  // serialized first), then the revoke commits and the very next request is denied.
  const holder = await begin();
  try {
    await holder.execute("SELECT id FROM projects WHERE id=? FOR UPDATE", [w.p.projectId]);
    const mcpPromise = read(uTok, secondToken);
    await assertPending(mcpPromise, "serialized MCP request");
    const revokePromise = w.addEntry(w.p.projectId, "blacklist", w.user.githubId);
    let revokeDone = false;
    revokePromise.then(() => { revokeDone = true; }, () => { revokeDone = true; });
    await delay(300);
    assert.equal(revokeDone, false, "REST revoke must wait on the hub lock held by the in-flight MCP transaction");
    await holder.commit();
    const [mcpResult, revokeResult] = await Promise.all([mcpPromise, revokePromise]);
    assert.equal(revokeResult.status, 201);
    assert.equal(mcpResult.status, 200);
    assert.equal(mcpResult.data.result?.isError, false, "serialized-first request may complete before the revoke commits");
    expectCode(await read(uTok, secondToken), "MCP_REPO_BLACKLISTED");
  } finally {
    holder.release();
  }
  await rawRows(pool, "DELETE FROM repo_access_entries WHERE project_id=? AND list_kind='blacklist' AND github_id=?",
    [w.p.projectId, w.user.githubId]);

  // Concurrent Promise.all revoke+calls: every call is either authorized or denied
  // with the stable code, there are no 500s/deadlocks, and the next call is denied.
  let bad = 0;
  for (let i = 0; i < 8; i++) {
    await rawRows(pool, "DELETE FROM repo_access_entries WHERE project_id=? AND list_kind='blacklist' AND github_id=?",
      [w.p.projectId, w.user.githubId]);
    const revoke = w.addEntry(w.p.projectId, "blacklist", w.user.githubId);
    const calls = Array.from({ length: 4 }, () => read(uTok, secondToken));
    const [results, revokeResult] = await Promise.all([Promise.all(calls), revoke]);
    if (revokeResult.status !== 201) bad++;
    for (const result of results) {
      if (result.status !== 200) bad++;
      const code = result.data?.error?.data?.code;
      if (code === undefined) {
        if (result.data?.result?.isError !== false) bad++;
      } else if (code !== "MCP_REPO_BLACKLISTED") bad++;
    }
    if ((await read(uTok, secondToken)).data?.error?.data?.code !== "MCP_REPO_BLACKLISTED") bad++;
  }
  assert.equal(bad, 0, "concurrent revoke+calls must serialize without deadlocks or unexpected errors");
  await rawRows(pool, "DELETE FROM repo_access_entries WHERE project_id=? AND list_kind='blacklist' AND github_id=?",
    [w.p.projectId, w.user.githubId]);

  // MySQL storage check: hub_mcp_tokens holds sha256(token) hex and never plaintext,
  // and last_used_at is advanced by successful calls.
  const rows = await rawRows(pool, "SELECT token_id,digest,last_used_at FROM hub_mcp_tokens WHERE user_id=? AND digest IN (?,?)",
    [w.user.userId, sha256(rPlain), sha256(uTok)]);
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(String(row.digest).length, 64);
  assert.ok(rows.some((row) => row.digest === sha256(rPlain)));
  const current = rows.find((row) => row.digest === sha256(uTok));
  assert.ok(current && current.last_used_at !== null, "successful MCP call updates last_used_at");
  const tokenDump = JSON.stringify(await rawRows(pool, "SELECT * FROM hub_mcp_tokens WHERE user_id=?", [w.user.userId]));
  assert.ok(!tokenDump.includes(uTok) && !tokenDump.includes(rPlain) && !tokenDump.includes(ownToken));
  assert.ok(!tokenDump.includes(secondToken));
});

