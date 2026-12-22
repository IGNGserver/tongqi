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
    assert.ok(!JSON.stringify(result).includes(token));
    assert.ok(typeof result.error?.message === "string" && result.error.message.trim());
    assert.deepEqual(result, {
      jsonrpc: "2.0", id: 8, error: { code, message: result.error.message, data: { code: reason } },
    });
  };
  // Tool results wrap a JSON document in result.content[0].text.
  const text = (response: { result?: { content?: { text: string }[] } }) =>
    JSON.parse(response.result!.content![0].text);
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
    const panel = text(await rpc(token, read));
    assert.equal(panel.sessionId, null);
    await denied(token, { ...read, arguments: other }, -32030, "MCP_REPO_ACCESS_REVOKED");

    const repoBody = { ...p, scope: "repo", label: "scoped", requestId: randomUUID() };
    const noSession = await issue(repoBody);
    assert.ok(noSession.token);
    const open = (login: string, projectId: string = p.projectId, device = "test") =>
      send("/v1/open_session", "POST", login, { projectId, device, harness: "test" });
    const own = await open(user.token);
    const foreign = await open(admin.token);
    // REST human endpoints reject project-scoped session credentials with 401.
    const projectTokenRest = await send("/v1/session", "GET", own.token, undefined, 401);
    assert.equal(projectTokenRest.error.code, "UNAUTHENTICATED");
    const repoToken = noSession.token;
    const auth = { sessionToken: own.token };
    const task = { name: "start_task", arguments: { ...p, title: "access", requestId: randomUUID() } };
    await denied(repoToken, { ...task, auth: { sessionToken: foreign.token } }, -32040, "MCP_SESSION_REQUIRED");
    await denied(token, task, -32040, "MCP_SESSION_REQUIRED");
    await denied(token, { ...task, auth: { sessionToken: foreign.token } }, -32040, "MCP_SESSION_REQUIRED");
    // A login credential, an agent credential and an MCP token are not project sessions.
    const agentCredential = await send("/v1/issue_agent", "POST", user.token, {
      ...p, device: "test", harness: "test",
    });
    for (const notSession of [user.token, agentCredential.token, token])
      await denied(token, { ...task, auth: { sessionToken: notSession } }, -32040, "MCP_SESSION_REQUIRED");
    await denied(repoToken, { ...read, arguments: other, auth }, -32030, "MCP_REPO_ACCESS_REVOKED");
    await denied(own.token, { ...read, arguments: other }, -32030, "MCP_REPO_ACCESS_REVOKED");
    assert.equal((await rpc(repoToken, { ...read, auth })).result.isError, false);
    const write = { ...task, auth };
    const created = await rpc(token, write);
    assert.equal(created.result.isError, false);
    assert.deepEqual(text(await rpc(token, write)), text(created));

    // A user token spans only repos the user can currently access; a repo token
    // stays bound to its own project even when the user can access another repo.
    await change("/v1/my/repos/" + other.projectId + "/allowlist", {
      listKind: "whitelist", githubId: user.githubId,
    }, "POST", 201);
    assert.equal((await rpc(token, { ...read, arguments: other })).result.isError, false);
    await denied(repoToken, { ...read, arguments: other, auth }, -32030, "MCP_REPO_ACCESS_REVOKED");
    await change("/v1/my/repos/" + other.projectId + "/allowlist/whitelist/" + user.githubId, {}, "DELETE");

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

    // Private inboxes stay scoped to their session: a second session and the
    // sessionless discovery path cannot read a message addressed to `second`.
    const second = await open(user.token, p.projectId, "second");
    const privateMsg = await rpc(foreign.token, {
      name: "send_message",
      arguments: { ...p, requestId: randomUUID(), kind: "fyi", text: "private", toSessionId: second.session.sessionId },
    });
    assert.equal(privateMsg.result.isError, false);
    assert.equal(text(await rpc(token, read)).messages.length, 0);
    assert.equal(text(await rpc(token, { ...read, auth })).messages.length, 0);
    assert.equal(text(await rpc(token, { ...read, auth: { sessionToken: second.token } })).messages.length, 1);

    // A stale session can still read sessionless discovery and renew via heartbeat.
    // Discovery falls back to sessionless scope, so private inbox items are hidden.
    now += 91_000;
    const stale = text(await rpc(token, { ...read, auth }));
    assert.equal(stale.sessionId, null);
    assert.equal(stale.messages.length, 0);
    await denied(token, write, -32040, "MCP_SESSION_REQUIRED");
    await denied(repoToken, { ...task, auth }, -32040, "MCP_SESSION_REQUIRED");
    assert.equal((await rpc(token, { name: "heartbeat", arguments: p, auth })).result.isError, false);
    const renewed = text(await rpc(token, { ...read, auth }));
    assert.equal(renewed.sessionId, own.session.sessionId);
    assert.equal(renewed.messages.length, 0); // Not addressed to `own`; still hidden from it.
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
    const taskCount = async () => (await transaction(pool, db =>
      db.rows("SELECT id FROM tasks WHERE project_id=?", p.projectId))).length;
    const beforeReplay = await taskCount();
    await denied(token, write, -32031, "MCP_REPO_BLACKLISTED");
    await denied(repoToken, undefined, -32031, "MCP_REPO_BLACKLISTED");
    await denied(own.token, read, -32031, "MCP_REPO_BLACKLISTED");
    // Retrying the previously accepted write with the same requestId must not
    // replay its stored receipt while live authorization is denied.
    const receipts = await transaction(pool, db =>
      db.rows<{ response: unknown }>("SELECT response FROM receipts WHERE project_id=?", p.projectId));
    assert.ok(receipts.length >= 1);
    await remove("blacklist");
    assert.equal((await rpc(token, read)).result.isError, false);
    // After access is restored, the same requestId replays the cached result.
    assert.deepEqual(text(await rpc(token, write)), text(created));
    assert.equal(await taskCount(), beforeReplay);
    // Removing the whitelist revokes access even though an unexpired legacy proof
    // and members row still exist: MCP never trusts hub_proofs compatibility data.
    await remove("whitelist");
    const proof = await transaction(pool, db => db.one<{ expires: number }>(
      "SELECT expires FROM hub_proofs WHERE github_id=? AND repo_id=(SELECT repo_id FROM github_projects WHERE project_id=?)",
      user.githubId, p.projectId));
    assert.ok(proof && proof.expires > now, "legacy proof remains unexpired while MCP denies");
    await denied(token, write, -32030, "MCP_REPO_ACCESS_REVOKED");
    await denied(token, read, -32030, "MCP_REPO_ACCESS_REVOKED");
    await denied(own.token, read, -32030, "MCP_REPO_ACCESS_REVOKED");
    await denied(repoToken, undefined, -32030, "MCP_REPO_ACCESS_REVOKED");
    // A repo owner/admin overlay bypasses the blacklist; a blacklisted ordinary
    // user is denied even under whitelist_only. Account disable still wins.
    await add("blacklist");
    await change(repo + "/allowlist", { listKind: "blacklist", githubId: admin.githubId }, "POST", 201);
    assert.equal((await rpc(foreign.token, read)).result.isError, false);
    await denied(token, read, -32031, "MCP_REPO_BLACKLISTED");
    await remove("blacklist");
    await change(repo + "/allowlist/blacklist/" + admin.githubId, {}, "DELETE");
    await policy("hub_admin");
    await denied(token, read, -32032, "MCP_ROLE_TOO_LOW");
    await policy("user");
    await change(target + "/role", { role: "guest" });
    await denied(token, read, -32032, "MCP_ROLE_TOO_LOW");
    await policy("guest");
    assert.equal((await rpc(token, read)).result.isError, false);
    // A guest policy remains usable after user -> guest demotion.
    assert.equal((await rpc(token, {
      ...task, arguments: { ...task.arguments, requestId: randomUUID() }, auth,
    })).result.isError, false);

    // Directory staleness and paused status both make the repo unavailable, and
    // unavailability outranks blacklist, min_role and owner/admin overlay.
    const setStatus = (status: string) => transaction(pool, db =>
      db.run("UPDATE github_projects SET status=? WHERE project_id=?", status, p.projectId));
    const setChecked = (ms: number) => transaction(pool, db =>
      db.run("UPDATE github_projects SET checked_at=? WHERE project_id=?", ms, p.projectId));
    await setStatus("paused");
    await denied(token, read, -32020, "MCP_REPO_UNAVAILABLE");
    await denied(foreign.token, read, -32020, "MCP_REPO_UNAVAILABLE");
    await add("blacklist");
    await denied(token, read, -32020, "MCP_REPO_UNAVAILABLE");
    await remove("blacklist");
    await setStatus("active");
    await setChecked(now - 900_000);
    await denied(token, read, -32020, "MCP_REPO_UNAVAILABLE");
    await setChecked(now - 900_000 + 1);
    assert.equal((await rpc(token, read)).result.isError, false);
    await setChecked(now);

    // Missing github_projects binding: user token, repo token and bare session.
    const gone = await seed.project(admin.userId, "lab/gone");
    await change("/v1/my/repos/" + gone.projectId + "/policy", { minRole: "user" });
    await change("/v1/my/repos/" + gone.projectId + "/allowlist", {
      listKind: "whitelist", githubId: user.githubId,
    }, "POST", 201);
    const goneSession = await open(user.token, gone.projectId);
    const goneRepo = (await send(tokens, "POST", user.token, {
      ...gone, scope: "repo", label: "gone", requestId: randomUUID(),
    }, 201)).token;
    await transaction(pool, db => db.run("DELETE FROM github_projects WHERE project_id=?", gone.projectId));
    await denied(token, { name: "get_context", arguments: gone }, -32020, "MCP_REPO_UNAVAILABLE");
    await denied(goneRepo, undefined, -32020, "MCP_REPO_UNAVAILABLE");
    await denied(goneSession.token, undefined, -32020, "MCP_REPO_UNAVAILABLE");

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

    // Expiry is exclusive at the exact expiresAt instant; the boundary is live.
    const short = await issue({ scope: "user", expiresAt: new Date(now + 1000).toISOString() });
    now += 999;
    assert.equal((await rpc(short.token, read)).result.isError, false);
    now += 1;
    await denied(short.token, undefined, -32002, "MCP_TOKEN_EXPIRED");
    const replacement = await send(tokens + "/" + first.tokenId + "/rotate", "POST", user.token,
      { requestId: randomUUID() }, 201);
    await denied(token, read, -32001, "MCP_TOKEN_REVOKED");
    await denied(replacement.token, { ...read, arguments: other }, -32030, "MCP_REPO_ACCESS_REVOKED");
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

    // Account disable revokes every MCP token, session, agent and browser login
    // grant in the same transaction; old credentials must not resurrect later.
    const credentials = await issue({ scope: "user" });
    await change(target + "/status", { enabled: false });
    await denied(credentials.token, read, -32010, "MCP_ACCOUNT_DISABLED");
    await denied(repoToken, undefined, -32010, "MCP_ACCOUNT_DISABLED");
    // Bare project session credentials are deleted by the disable transaction, so
    // the transport reports 401 UNAUTHENTICATED instead of a JSON-RPC -32010.
    const bare = await send("/mcp", "POST", own.token, { jsonrpc: "2.0", id: 8, method: "tools/list" }, 401);
    assert.equal(bare.error.code, "UNAUTHENTICATED");
    await transaction(pool, async db => {
      const tokensLeft = await db.one<{ c: number }>(
        "SELECT COUNT(*) c FROM hub_mcp_tokens WHERE user_id=? AND revoked_at IS NULL", user.userId);
      assert.equal(tokensLeft?.c, 0);
      assert.equal((await db.rows("SELECT 1 FROM credentials WHERE user_id=? AND project_id IS NOT NULL", user.userId)).length, 0);
      assert.equal((await db.rows("SELECT 1 FROM sessions WHERE user_id=? AND revoked=0", user.userId)).length, 0);
      assert.equal((await db.rows("SELECT 1 FROM agents WHERE user_id=? AND revoked=0", user.userId)).length, 0);
    });
    // Existing browser login credential now reports ACCOUNT_DISABLED on REST.
    const disabledRest = await send("/v1/session", "GET", user.token, undefined, 403);
    assert.equal(disabledRest.error.code, "ACCOUNT_DISABLED");
    await change(target + "/status", { enabled: true });
    await denied(credentials.token, read, -32001, "MCP_TOKEN_REVOKED");
    await denied(repoToken, undefined, -32001, "MCP_TOKEN_REVOKED");
    // Re-enabling does not resurrect the old login grant or deleted session credentials.
    const oldLogin = await send("/v1/session", "GET", user.token, undefined, 401);
    assert.equal(oldLogin.error.code, "UNAUTHENTICATED");
    const oldBare = await send("/mcp", "POST", own.token, { jsonrpc: "2.0", id: 8, method: "tools/list" }, 401);
    assert.equal(oldBare.error.code, "UNAUTHENTICATED");
  } finally {
    await app.close();
  }
}
