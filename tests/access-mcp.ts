import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Pool } from "mysql2/promise";
import { WebSocket } from "ws";
import { retireProject } from "../apps/server/admissions.ts";
import { server } from "../apps/server/http.ts";
import { transaction } from "../packages/database/db.ts";
import { fixtures } from "./fixtures.ts";

// Exercise the identical HTTP scenario with both the in-memory fixture and MySQL.
export async function exerciseMcp(pool: Pool) {
  let now = Date.now();
  const clock = () => now;
  const seed = fixtures(pool, clock);
  const admin = await seed.account();
  const user = await seed.account();
  const p = await seed.project(admin.userId, "lab/scoped");
  const other = await seed.project(admin.userId, "lab/other");
  await seed.role(p, user.userId, "developer"); // Includes an unexpired legacy proof.
  await transaction(pool, async db => {
    for (const [id, role] of [[admin.userId, "hub_admin"], [user.userId, "user"]]) {
      await db.run(
        `INSERT INTO hub_members(user_id,role,created_at,updated_at) VALUES (?,?,?,?)
         ON DUPLICATE KEY UPDATE role=?`,
        id, role, now, now, role,
      );
    }
    await db.run("UPDATE hub_access_settings SET onboarding_complete=1 WHERE singleton=1");
  });

  const app = server(pool, clock);
  app.http.listen(0, "127.0.0.1");
  await once(app.http, "listening");
  const address = app.http.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port;
  async function send(path: string, method: string, token: string, body?: object, status = 200) {
    const response = await fetch(url + path, {
      method,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: body && JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, method + " " + path + " " + (data.error?.code ?? ""));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return data;
  }
  const tokens = "/v1/settings/mcp/tokens";
  const repo = "/v1/my/repos/" + p.projectId;
  const target = "/v1/site/users/" + user.userId;
  const change = (path: string, body: object, method = "PATCH", status = 200) =>
    send(path, method, admin.token, { ...body, requestId: randomUUID() }, status);
  const policy = (minRole: string) => change(repo + "/policy", { minRole });
  const add = (listKind: string) =>
    change(repo + "/allowlist", { listKind, githubId: user.githubId }, "POST", 201);
  const remove = (kind: string) =>
    change(repo + "/allowlist/" + kind + "/" + user.githubId, {}, "DELETE");
  const rpc = (token: string, params?: object) =>
    send("/mcp", "POST", token, { jsonrpc: "2.0", id: 8, method: params ? "tools/call" : "tools/list", params });
  const read = { name: "get_context", arguments: p };
  const denied = async (token: string, params: object | undefined, code: number, reason: string) => {
    const result = await rpc(token, params);
    assert.equal(result.id, 8);
    assert.ok(!("result" in result));
    assert.equal(result.error.code, code);
    assert.equal(result.error.data.code, reason);
    assert.ok(!JSON.stringify(result).includes(token));
  };
  const issue = (fields: object) => send(tokens, "POST", user.token, {
    label: "synthetic", requestId: randomUUID(), ...fields,
  }, 201);
  try {
    await policy("user");
    const body = { scope: "user", requestId: randomUUID() };
    const first = await issue(body);
    const replay = await issue(body);
    assert.equal(first.tokenId, replay.tokenId);
    assert.ok(first.token && !("token" in replay));
    const { token } = first;
    await send(tokens + "/" + first.tokenId, "DELETE", admin.token, { requestId: randomUUID() }, 404);
    await send(tokens + "/" + first.tokenId + "/rotate", "POST", admin.token, { requestId: randomUUID() }, 404);
    assert.ok((await rpc(token)).result.tools.length > 0);
    const panel = JSON.parse((await rpc(token, read)).result.content[0].text);
    assert.equal(panel.sessionId, null);
    await denied(token, { ...read, arguments: other }, -32030, "MCP_REPO_ACCESS_REVOKED");

    const repoBody = { ...p, scope: "repo", label: "scoped", requestId: randomUUID() };
    const noSession = await send(tokens, "POST", user.token, repoBody, 403);
    assert.equal(noSession.error.code, "MCP_SESSION_REQUIRED");
    const open = (login: string) =>
      send("/v1/open_session", "POST", login, { ...p, device: "test", harness: "test" });
    const own = await open(user.token);
    const foreign = await open(admin.token);
    // REST human endpoints reject project-scoped session credentials with 401.
    const projectTokenRest = await send("/v1/session", "GET", own.token, undefined, 401);
    assert.equal(projectTokenRest.error.code, "UNAUTHENTICATED");
    const repoToken = (await issue(repoBody)).token;
    const auth = { sessionToken: own.token };
    const task = { name: "start_task", arguments: { ...p, title: "access", requestId: randomUUID() } };
    await denied(repoToken, task, -32040, "MCP_SESSION_REQUIRED");
    await denied(token, task, -32040, "MCP_SESSION_REQUIRED");
    await denied(token, { ...task, auth: { sessionToken: foreign.token } }, -32040, "MCP_SESSION_REQUIRED");
    await denied(repoToken, { ...read, arguments: other, auth }, -32030, "MCP_REPO_ACCESS_REVOKED");
    assert.equal((await rpc(repoToken, { ...read, auth })).result.isError, false);
    const write = { ...task, auth };
    const created = await rpc(token, write);
    assert.equal(created.result.isError, false);
    assert.deepEqual(JSON.parse((await rpc(token, write)).result.content[0].text),
      JSON.parse(created.result.content[0].text));

    // Non-revocation tool failures keep the legacy result.isError envelope.
    const missing = await rpc(token, {
      name: "claim_task",
      arguments: { ...p, requestId: randomUUID(), taskId: randomUUID() },
      auth,
    });
    assert.equal(missing.error, undefined);
    assert.equal(missing.result.isError, true);
    assert.equal(JSON.parse(missing.result.content[0].text).error.code, "NOT_FOUND");
    const invalid = await rpc(token, { name: "get_context", arguments: { projectId: "bad" } });
    assert.equal(invalid.error, undefined);
    assert.equal(invalid.result.isError, true);
    assert.equal(JSON.parse(invalid.result.content[0].text).error.code, "INVALID");
    const unknown = await rpc(token, { name: "record_merge", arguments: p });
    assert.equal(unknown.error.code, -32602);
    assert.equal(unknown.error.message, "Unknown tool");

    // A stale session can still read sessionless discovery and renew via heartbeat.
    now += 91_000;
    assert.equal((await rpc(token, { ...read, auth })).result.isError, false);
    await denied(token, write, -32040, "MCP_SESSION_REQUIRED");
    await denied(repoToken, task, -32040, "MCP_SESSION_REQUIRED");
    assert.equal((await rpc(token, { name: "heartbeat", arguments: p, auth })).result.isError, false);
    const fresh = { ...task, arguments: { ...task.arguments, requestId: randomUUID() }, auth };
    assert.equal((await rpc(token, fresh)).result.isError, false);

    await add("whitelist");
    await policy("whitelist_only");
    const ws = new WebSocket(url.replace("http:", "ws:") + "/ws");
    const signal = AbortSignal.timeout(5000);
    await once(ws, "open", { signal });
    const initial = once(ws, "message", { signal });
    ws.send(JSON.stringify({ token: own.token, ...p, after: 0 }));
    await initial;
    const closed = once(ws, "close", { signal });
    await add("blacklist");
    assert.equal((await closed)[0], 4403);
    await denied(token, write, -32031, "MCP_REPO_BLACKLISTED");
    await denied(repoToken, undefined, -32031, "MCP_REPO_BLACKLISTED");
    await denied(own.token, read, -32031, "MCP_REPO_BLACKLISTED");
    await remove("blacklist");
    assert.equal((await rpc(token, read)).result.isError, false);
    await remove("whitelist");
    await denied(token, write, -32030, "MCP_REPO_ACCESS_REVOKED");
    await policy("hub_admin");
    await denied(token, read, -32032, "MCP_ROLE_TOO_LOW");
    await policy("user");
    await change(target + "/role", { role: "guest" });
    await denied(token, read, -32032, "MCP_ROLE_TOO_LOW");
    await policy("guest");
    assert.equal((await rpc(token, read)).result.isError, false);
    const setStatus = (status: string) => transaction(pool, db =>
      db.run("UPDATE github_projects SET status=? WHERE project_id=?", status, p.projectId));
    await setStatus("paused");
    await denied(token, read, -32020, "MCP_REPO_UNAVAILABLE");
    await setStatus("active");

    await send("/v1/open_session", "POST", admin.token, { ...other, device: "test", harness: "test" });
    const retired = await send(tokens, "POST", admin.token, {
      ...other, scope: "repo", label: "retired", requestId: randomUUID(),
    }, 201);
    await transaction(pool, async db => {
      await retireProject(db, other.projectId, now);
      await db.run("UPDATE github_projects SET status='paused' WHERE project_id=?", other.projectId);
    });
    await denied(retired.token, undefined, -32020, "MCP_REPO_UNAVAILABLE");
    await transaction(pool, db =>
      db.run("UPDATE github_projects SET status='active' WHERE project_id=?", other.projectId));
    await denied(retired.token, undefined, -32020, "MCP_REPO_UNAVAILABLE");

    const short = await issue({ scope: "user", expiresAt: new Date(now + 1000).toISOString() });
    now += 1000;
    await denied(short.token, undefined, -32002, "MCP_TOKEN_EXPIRED");
    const replacement = await send(tokens + "/" + first.tokenId + "/rotate", "POST", user.token,
      { requestId: randomUUID() }, 201);
    await denied(token, read, -32001, "MCP_TOKEN_REVOKED");
    assert.equal((await rpc(replacement.token, read)).result.isError, false);
    await send(tokens + "/" + replacement.tokenId, "DELETE", user.token, { requestId: randomUUID() });
    await denied(replacement.token, read, -32001, "MCP_TOKEN_REVOKED");
    const metadata = await send(tokens, "GET", user.token);
    assert.ok(metadata.tokens.every((entry: object) => !("token" in entry) && !("digest" in entry)));
    assert.ok(!JSON.stringify(metadata).includes(repoToken));
    const usage = await send("/v1/settings/usage?limit=1", "GET", user.token);
    assert.equal(usage.tokens.length, 1);
    assert.ok(usage.nextCursor);
    assert.deepEqual(usage.effectiveRepos.map((item: { projectId: string }) => item.projectId), [p.projectId]);
    await transaction(pool, async db => {
      const saved = await db.rows("SELECT response FROM hub_access_receipts WHERE user_id=?", user.userId);
      const audit = await db.rows("SELECT detail FROM hub_access_audit WHERE actor_user_id=?", user.userId);
      assert.ok(saved.length && audit.length);
      for (const secret of [token, replacement.token, repoToken, short.token, own.token])
        assert.ok(!JSON.stringify([saved, audit]).includes(secret));
    });
    const credentials = await issue({ scope: "user" });
    await change(target + "/status", { enabled: false });
    await denied(credentials.token, read, -32010, "MCP_ACCOUNT_DISABLED");
    await denied(repoToken, undefined, -32010, "MCP_ACCOUNT_DISABLED");
    await change(target + "/status", { enabled: true });
    await denied(credentials.token, read, -32001, "MCP_TOKEN_REVOKED");
    await denied(repoToken, undefined, -32001, "MCP_TOKEN_REVOKED");
  } finally {
    await app.close();
  }
}
