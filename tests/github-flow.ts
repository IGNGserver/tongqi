import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { Pool } from "mysql2/promise";
import { prebind } from "../apps/server/migrate-identities.ts";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { service } from "../apps/server/service.ts";
import { server, subscribe } from "../apps/server/http.ts";
import { synchronize } from "../apps/server/directory.ts";
import { freshness } from "../packages/github/directory.ts";
import { transaction } from "../packages/database/db.ts";
import type { Operation, Response as Result } from "../packages/protocol/v1.ts";
import type { Transport } from "../packages/github/client.ts";

export async function githubFlow(pool: Pool) {
  const config = {
    appId: 81,
    slug: "test-directory",
    clientId: randomUUID(),
    clientSecret: randomUUID(),
    webhookSecret: randomUUID(),
    callback: "https://example.invalid/github/callback",
    key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
    bootstrapId: 77,
  };
  let now = Date.now();
  const clock = () => now;
  let person = { id: 72, login: "tester" };
  const permissions = {
    metadata: "read",
    pull_requests: "read",
    actions: "read",
    checks: "read",
    statuses: "read",
  };
  const install = { id: 19, account: { id: 123 }, app_id: 81, suspended_at: null, permissions };
  const repo = { id: 171, full_name: "group/atlas", owner: { id: 123 } };
  let selected = true,
    available = true,
    team = true,
    challenge = "",
    exchanges = 0;
  let manager = true;
  let afterRead: (() => Promise<void>) | undefined;
  const member = (id: number, role: string) => ({
    id,
    permissions: {
      admin: role === "admin",
      maintain: role === "maintain",
      push: role === "write",
      triage: role === "triage",
      pull: true,
    },
  });
  const send: Transport = async (target, options) => {
    const u = new URL(target);
    const path = u.pathname;
    const page = Number(u.searchParams.get("page"));
    assert.equal(options.redirect, "error");
    if (path === "/login/oauth/access_token") {
      const body = JSON.parse(String(options.body));
      assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"), challenge);
      exchanges++;
      return Response.json({ access_token: randomUUID() });
    }
    if (path === "/user") return Response.json(person);
    if (path === "/app/installation-requests")
      return Response.json([
        { id: 1, account: { id: 123, login: "pending-org" }, requester: { id: 72 } },
        { id: 2, account: { id: 123, login: "other-org" }, requester: { id: 178 } },
        { id: 3, account: { id: 456, login: "outside" }, requester: { id: 72 } },
      ]);
    if (path === "/app") return Response.json({ id: config.appId, slug: config.slug, permissions });
    if (path === "/app/installations")
      return Response.json(
        page === 1
          ? Array.from({ length: 100 }, (_, i) => ({
              ...install,
              id: i + 1000,
              suspended_at: new Date().toISOString(),
            }))
          : [install],
      );
    if (path === "/app/installations/" + install.id) return Response.json(install);
    if (path === "/app/installations/" + install.id + "/access_tokens") {
      const request = JSON.parse(String(options.body));
      assert.deepEqual(request.permissions, { metadata: "read" });
      if (request.repository_ids) assert.deepEqual(request.repository_ids, [repo.id]);
      return Response.json({
        token: randomUUID(),
        permissions: { metadata: "read" },
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    }
    if (
      path === "/installation/repositories" ||
      path === "/user/installations/" + install.id + "/repositories"
    )
      return Response.json({
        total_count: selected ? 1 : 0,
        repositories: selected ? [repo] : [],
      });
    if (path === "/repos/" + repo.full_name) {
      if (afterRead) await afterRead();
      return Response.json(repo);
    }
    if (path === "/repos/" + repo.full_name + "/collaborators") {
      assert.equal(u.searchParams.get("affiliation"), "all");
      if (page === 1) return Response.json(Array.from({ length: 100 }, (_, i) => member(i + 1000, "read")));
      if (!available) return Response.json({}, { status: 503 });
      return Response.json([
        member(77, manager ? "maintain" : "write"),
        member(78, "read"),
        ...(team ? [member(72, "triage")] : []),
      ]);
    }
    throw Error("Unexpected request");
  };
  const integration = { config, send };
  const hub = server(pool, clock, integration);
  const post = (url: string, body: unknown, token = "", headers: Record<string, string> = {}) =>
    new Promise<{ status: number; data: any }>((resolve) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: "POST",
        url,
        headers: { "content-type": "application/json", authorization: "Bearer " + token, ...headers },
      });
      let status = 200;
      hub.http.emit("request", req, {
        setHeader() {},
        writeHead(s: number) {
          status = s;
          return this;
        },
        end(text: string) {
          resolve({ status, data: JSON.parse(text) });
        },
      });
    });
  async function call<K extends Operation>(
    op: K,
    body: unknown = {},
    token = "",
    status = 200,
  ): Promise<Result<K>> {
    const response = await post("/v1/" + op, body, token);
    assert.equal(response.status, status, op + " " + response.status);
    return response.data;
  }
  async function event(name: string, body: object, delivery = randomUUID()) {
    const res = await post("/hooks/github/app", body, "", {
      "x-hub-signature-256":
        "sha256=" + createHmac("sha256", config.webhookSecret).update(JSON.stringify(body)).digest("hex"),
      "x-github-event": name,
      "x-github-delivery": delivery,
    });
    assert.equal(res.status, 200, name);
  }
  async function login(id: number, login: string) {
    person = { id, login };
    const { state, binding, authorizeUrl } = await call("start_github_login");
    challenge = new URL(authorizeUrl).searchParams.get("code_challenge")!;
    const body = { state, binding, code: randomUUID() };
    const result = await call("finish_github_login", body);
    await call("finish_github_login", body, "", 401);
    return result;
  }
  const bound = randomUUID();
  await transaction(pool, (db) => db.run("INSERT INTO users VALUES (?,?,'','')", bound, "legacy_lead"));
  const plan = { users: [{ userId: bound, githubId: 77 }], projects: [] };
  await prebind(pool, plan);
  await prebind(pool, plan);
  await assert.rejects(prebind(pool, { ...plan, users: [{ userId: bound, githubId: 777 }] }));
  const legacy = randomUUID();
  await transaction(pool, (db) => db.run("INSERT INTO users VALUES (?,?,'','')", legacy, "tester"));
  await call("register", { username: "tester", password: randomUUID() }, "", 403);
  await call("login", { username: "tester", password: randomUUID() }, "", 403);
  const stale = await call("start_github_login");
  now += 300001;
  await call(
    "finish_github_login",
    { state: stale.state, binding: stale.binding, code: randomUUID() },
    "",
    401,
  );
  assert.equal(exchanges, 0);
  await event("installation", { action: "created", installation: install });
  const operator = await login(77, "lead");
  const permit = { ownerId: 123, installationId: 19, repoId: 171 };
  for (const githubId of [77, 72, 78])
    await call("set_hub_user", { ownerId: 123, githubId, allow: true }, operator.token);
  await call("set_hub_repository", { ...permit, allow: true }, operator.token);
  const user = await login(72, "tester");
  assert.notEqual(user.userId, legacy);
  assert.equal(exchanges, 2);
  const status = await call("github_status", {}, user.token);
  assert.equal(status.admin, false);
  assert.deepEqual(status.pending, ["pending-org"]);
  const admin = await login(77, "lead");
  assert.equal(admin.userId, bound);
  const reader = await login(78, "reader");
  const list = async (token: string) => (await call("list_projects", {}, token)).projects;
  assert.deepEqual(await list(reader.token), []);
  const [project] = await list(user.token);
  assert.equal(project.role, "developer");
  assert.equal((await list(admin.token))[0].role, "admin");
  assert.equal((await call("github_status", {}, admin.token)).admin, true);
  // MCP evaluates explicit/new ACLs only. A real migrated site backfills active
  // legacy proofs into repo_access_entries at migration time.
  await transaction(pool, (db) =>
    db.run(
      `INSERT INTO repo_access_entries(project_id,list_kind,github_id,user_id,created_at)
       SELECT gp.project_id,'whitelist',u.github_id,u.user_id,?
       FROM github_projects gp JOIN github_users u ON u.github_id=72
       WHERE gp.app_id=? AND gp.repo_id=?`,
      clock(),
      config.appId,
      repo.id,
    ),
  );
  const p = { projectId: project.projectId };
  const device = { ...p, device: "fixture", harness: "Codex" };
  const write = () => ({ ...p, requestId: randomUUID() });
  await call("set_member", { ...write(), username: "reader", role: "admin" }, admin.token, 403);
  await call("create_project", { name: "test" }, admin.token, 403);
  await call("list_webhooks", p, user.token, 403);
  await call("list_webhooks", p, admin.token);
  const expiredCode = await call("issue_cli_code", {}, user.token);
  now += 60_001;
  await call("redeem_cli_code", expiredCode, "", 401);
  const code = await call("issue_cli_code", {}, user.token);
  const cli = await call("redeem_cli_code", code);
  assert.equal(cli.userId, user.userId);
  await call("redeem_cli_code", code, "", 401);
  const agent = await call("issue_agent", device, cli.token);
  const session = await call("open_session", device, agent.token);
  const panel = await call("open_session", device, admin.token);
  await call("github_status", {}, agent.token, 403);
  await call("issue_cli_code", {}, session.token, 403);
  await call("list_hub_admissions", {}, panel.token, 403);
  await call("set_hub_repository", { ...permit, allow: false }, agent.token, 403);
  await call("add_repo", { ...write(), repo: "group/other" }, admin.token, 403);
  const rpc = (token: string, method = "tools/list") =>
    post("/mcp", { jsonrpc: "2.0", id: 1, method, params: { name: "get_context", arguments: p } }, token);
  assert.equal((await rpc(session.token, "tools/call")).data.result.isError, false);
  const task = async (title: string) =>
    (
      await call(
        "start_task",
        { ...write(), title, planned: [{ repo: repo.full_name, kind: "file", path: "file.ts" }] },
        session.token,
      )
    ).task;
  const active = await task("active"),
    finished = await task("done"),
    handed = await task("handoff");
  await call(
    "finish_task",
    { ...write(), taskId: finished.taskId, summary: "done", tests: "ok", handoff: "ok" },
    session.token,
  );
  await call(
    "handoff_task",
    { ...write(), taskId: handed.taskId, toSessionId: panel.session.sessionId, note: "ready" },
    session.token,
  );
  repo.full_name = "group/renamed";
  const renamed = await login(72, "renamed");
  assert.equal(renamed.userId, user.userId);
  assert.deepEqual(await list(user.token), [{ ...project, name: repo.full_name }]);
  const context = () => call("get_context", p, admin.token);
  assert.equal((await context()).tasks[0].planned[0].repo, repo.full_name);
  available = false;
  assert.equal((await call("refresh_github", {}, user.token)).complete, false);
  await call("get_context", p, user.token);
  now += freshness;
  await call("get_context", p, user.token, 403);
  await call("heartbeat", p, session.token, 403);
  const staleRpc = await rpc(session.token);
  assert.equal(staleRpc.status, 200);
  assert.equal(staleRpc.data.error.data.code, "MCP_REPO_UNAVAILABLE");
  assert.deepEqual(await list(user.token), []);
  available = true;
  await synchronize(pool, integration, clock);
  await call("get_context", p, user.token);
  await call("heartbeat", p, session.token);
  const retained = await task("after recovery");
  manager = false;
  await event("member", { action: "edited", installation: install, repository: repo });
  await call("list_webhooks", p, admin.token, 403);
  manager = true;
  const firstFrame = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<number>();
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send() {
      firstFrame.resolve();
    },
    close(code: number) {
      closed.resolve(code);
      socket.emit("close");
    },
  });
  subscribe(socket as unknown as WebSocket, service(pool, clock, integration));
  socket.emit(
    "message",
    Buffer.from(JSON.stringify({ ...p, token: user.token, after: (await context()).cursor })),
  );
  await firstFrame.promise;
  team = false;
  const change = { action: "removed", installation: install };
  const delivery = randomUUID();
  await event("membership", change, delivery);
  await event("membership", change, delivery);
  assert.equal(await closed.promise, 4403);
  await call("get_context", p, user.token, 403);
  await call("get_updates", { ...p, after: 0 }, user.token, 403);
  await call("get_context", p, cli.token, 403);
  await call("open_session", device, agent.token, 401);
  assert.equal((await rpc(session.token)).status, 401);
  assert.equal((await rpc(session.token, "tools/call")).status, 401);
  await call("heartbeat", p, session.token, 401);
  const board = await context();
  const holder = (id: string) => board.tasks.find((t) => t.taskId === id)?.sessionId;
  assert.equal(holder(active.taskId), null);
  assert.equal(holder(retained.taskId), null);
  assert.equal(holder(handed.taskId), panel.session.sessionId);
  assert.equal(holder(finished.taskId), session.session.sessionId);
  assert.equal(board.agents[0].revoked, true);
  await call("heartbeat", p, panel.token);
  await call("claim_task", { ...write(), taskId: retained.taskId }, panel.token);
  team = true;
  await synchronize(pool, integration, clock);
  await call("get_context", p, user.token);
  await call("heartbeat", p, session.token, 401);
  const ready = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  afterRead = async () => {
    ready.resolve();
    await resume.promise;
  };
  const oldScan = synchronize(pool, integration, clock);
  await ready.promise;
  await event("installation", { action: "suspend", installation: install });
  resume.resolve();
  await assert.rejects(oldScan, { code: "CONFLICT" });
  afterRead = undefined;
  await call("get_context", p, user.token, 403);
  await event("installation", { action: "unsuspend", installation: install });
  assert.equal((await context()).tasks.length, 4);
  const replacement = await call("issue_agent", device, cli.token);
  const automated = await call("open_session", device, replacement.token);
  assert.equal((await rpc(automated.token)).status, 200);
  const pending = await call("issue_cli_code", {}, user.token);
  await call("set_hub_user", { ownerId: 123, githubId: 72, allow: false }, admin.token);
  await call("redeem_cli_code", pending, "", 401);
  await call("list_projects", {}, cli.token, 401);
  await call("open_session", device, replacement.token, 401);
  await call("get_context", p, user.token, 401);
  assert.equal((await rpc(automated.token)).status, 401);
  assert.equal((await rpc(automated.token, "tools/call")).status, 401);
  await call("set_hub_user", { ownerId: 123, githubId: 72, allow: true }, admin.token);
  const invited = await login(72, "renamed");
  await call("get_context", p, invited.token);
  await call("heartbeat", p, automated.token, 401);
  selected = false;
  await synchronize(pool, integration, clock);
  assert.deepEqual(await list(admin.token), []);
  selected = true;
  const oldInstall = structuredClone(install);
  install.id = 20;
  repo.owner.id = install.account.id = 321;
  repo.full_name = "next/renamed";
  await event("repository", { action: "transferred", installation: oldInstall, repository: repo });
  await synchronize(pool, integration, clock);
  await synchronize(pool, integration, clock);
  await call("get_context", p, admin.token, 403);
  const transfer = { repoId: 171, ownerId: 321 };
  assert.deepEqual((await call("github_status", {}, admin.token)).transfers, [transfer]);
  await call("confirm_github_transfer", transfer, invited.token, 403);
  await call("confirm_github_transfer", transfer, admin.token, 409);
  await call("set_hub_repository", { ...permit, allow: false }, admin.token);
  await call("set_hub_repository", { ...permit, installationId: 20, ownerId: 321, allow: true }, admin.token);
  await call("set_hub_user", { githubId: 77, ownerId: 321, allow: true }, admin.token);
  await login(77, "lead");
  await call("confirm_github_transfer", transfer, admin.token);
  assert.equal((await context()).tasks.length, 4);
  await event("github_app_authorization", { action: "revoked", sender: { id: 72 } });
  await call("list_projects", {}, invited.token, 401);
  await event("installation", { action: "deleted", installation: install });
  await call("get_context", p, admin.token, 403);
  assert.ok(
    await transaction(pool, (db) =>
      db.one("SELECT seq FROM github_audit WHERE operation='transfer.confirmed'"),
    ),
  );
}
