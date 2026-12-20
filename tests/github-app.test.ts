import { fixtures } from "./fixtures.ts";
import { before, beforeEach, after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { temporaryDatabase } from "./mysql.ts";
import { server } from "../apps/server/http.ts";
import type { AppConfig, Transport } from "../packages/github/client.ts";
import { output, type Operation, type Response as Result } from "../packages/protocol/v1.ts";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config: AppConfig = {
  appId: 45,
  clientId: randomUUID(),
  clientSecret: randomUUID(),
  slug: "fixture-only",
  callback: "https://example.invalid/github/callback",
  key: keys.privateKey,
  webhookSecret: randomUUID(),
};
const actor = { login: "operator", id: 38 };
const repository = { id: 12345, full_name: "fixture/atlas", owner: { id: 42 } };
const repo = repository.full_name;
const installation = {
  id: 198,
  app_id: 45,
  account: { id: 42 },
  suspended_at: null,
  permissions: {
    pull_requests: "read",
    checks: "read",
    actions: "read",
    statuses: "read",
    metadata: "read",
  },
};
const userToken = randomUUID(),
  installToken = randomUUID();
const sha = "a".repeat(40);
const time = (n: number) => new Date(1700000000000 + n * 1000).toISOString();
function pull(n: number, merged = false, commit = sha) {
  return {
    number: 17,
    head: { ref: "feature/list", sha: commit, repo: repository },
    base: { ref: "main", repo: repository },
    merged,
    merged_at: merged ? time(n) : null,
    state: merged ? "closed" : "open",
    updated_at: time(n),
  };
}
let current = pull(1),
  scenario = "",
  challenge = "",
  unexpected = 0,
  exchanges = 0;
let pause: (() => Promise<void>) | undefined;
beforeEach(() => {
  exchanges = 0;
  scenario = "";
  current = pull(1);
});
const fake = createServer(async (req, res) => {
  const reply = (value: unknown, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const { pathname: path, searchParams } = new URL(req.url!, "http://localhost");
  const auth = req.headers.authorization;
  const deny = () => {
    unexpected++;
    reply({}, 400);
  };
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  if (req.method === "POST" && path === "/login/oauth/access_token") {
    exchanges++;
    if (
      auth ||
      body.client_secret !== config.clientSecret ||
      body.client_id !== config.clientId ||
      body.redirect_uri !== config.callback ||
      createHash("sha256").update(body.code_verifier).digest("base64url") !== challenge
    )
      return deny();
    return reply({ access_token: userToken });
  }
  if (req.method !== "GET" && !(req.method === "POST" && path === "/app/installations/198/access_tokens"))
    return deny();
  if (auth === "Bearer " + userToken) {
    if (path === "/user") return reply(actor);
    if (path === "/user/installations/198/repositories")
      return reply(
        scenario === "ungranted"
          ? { total_count: 0, repositories: [] }
          : { total_count: 1, repositories: [repository] },
      );
    if (path === "/repos/" + repo) return reply(repository);
    return deny();
  }
  if (auth === "Bearer " + installToken) {
    if (path === "/installation/repositories")
      return reply({
        total_count: 1,
        repositories: [scenario === "wrongRepo" ? { ...repository, id: 999 } : repository],
      });
    const prefix = "/repos/" + repo;
    if (!path.startsWith(prefix + "/")) return deny();
    const suffix = path.slice(prefix.length);
    if (suffix === "/collaborators/operator/permission")
      return reply({ user: actor, permission: scenario === "reader" ? "read" : "admin" });
    if (suffix === "/pulls/17" || suffix === "/pulls") {
      if (pause) await pause();
      return reply(suffix === "/pulls" ? [current] : current);
    }
    if (suffix === "/commits/" + current.head.sha + "/statuses") {
      if (scenario === "unavailable") return reply({}, 503);
      return reply(
        scenario === "no-status" ? [] : [{ id: 94, context: "ci", state: "success", updated_at: time(5) }],
      );
    }
    const run = {
      id: 98,
      head_sha: current.head.sha,
      updated_at: time(6),
      status: "completed",
      conclusion: "success",
    };
    if (suffix === "/commits/" + current.head.sha + "/check-runs") {
      if (scenario === "partial") return reply({ total_count: 1, check_runs: [] });
      const check = {
        ...run,
        name: "test",
        app: { id: 45 },
        conclusion: scenario === "no-status" ? "skipped" : scenario === "red" ? "failure" : "success",
      };
      return reply({ total_count: 1, check_runs: [check] });
    }
    if (suffix === "/actions/runs") {
      if (searchParams.get("head_sha") !== current.head.sha) return deny();
      const workflow = {
        ...run,
        workflow_id: 67,
        ...(scenario === "running" ? { status: "in_progress", conclusion: null } : {}),
      };
      return reply(
        scenario === "no-status"
          ? { total_count: 0, workflow_runs: [] }
          : { total_count: 1, workflow_runs: [workflow] },
      );
    }
    return deny();
  }
  const [header, data, sig] = auth?.slice(7).split(".") ?? [];
  if (
    !sig ||
    !verify("RSA-SHA256", Buffer.from(header + "." + data), keys.publicKey, Buffer.from(sig, "base64url"))
  )
    return deny();
  const claims = JSON.parse(Buffer.from(data, "base64url").toString());
  if (claims.iss !== config.clientId || claims.exp - claims.iat > 600) return deny();
  if (path === "/app")
    return reply({
      id: config.appId,
      slug: config.slug,
      permissions:
        scenario === "extra" ? { ...installation.permissions, contents: "read" } : installation.permissions,
    });
  if (path === "/repos/" + repo + "/installation") {
    if (scenario === "redirect") {
      res.writeHead(302, { Location: "/untrusted" }).end();
      return;
    }
    if (scenario === "suspended") return reply({ ...installation, suspended_at: time(1) });
    if (scenario === "otherApp") return reply({ ...installation, app_id: 999 });
    if (scenario === "write")
      return reply({ ...installation, permissions: { ...installation.permissions, contents: "write" } });
    return reply(installation);
  }
  if (path === "/app/installation-requests") return reply([]);
  if (path === "/app/installations/198/access_tokens") {
    if (
      body?.repository_ids?.length !== 1 ||
      body.repository_ids[0] !== repository.id ||
      Object.values(body.permissions).some((v) => v !== "read")
    )
      return deny();
    return reply(
      {
        token: installToken,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
        permissions: installation.permissions,
      },
      201,
    );
  }
  deny();
});
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: ReturnType<typeof server>,
  url: string,
  now = Date.now();
before(async () => {
  process.env.TONGQI_HOOK_KEY = randomUUID();
  process.env.TONGQI_REGISTRATION = "open";
  process.env.TONGQI_LOGIN_DAYS = "7";
  db = await temporaryDatabase();
  fake.listen(0, "127.0.0.1");
  await once(fake, "listening");
  const addr = fake.address();
  assert.ok(addr && typeof addr === "object");
  const send: Transport = (target, options) => {
    const u = new URL(target);
    if (!["https://api.github.com", "https://github.com"].includes(u.origin) || options.redirect !== "error")
      throw Error("unexpected transport");
    return fetch("http://127.0.0.1:" + addr.port + u.pathname + u.search, options);
  };
  app = server(db.pool, () => now, { config, send });
  app.http.listen(0, "127.0.0.1");
  await once(app.http, "listening");
  const a = app.http.address();
  assert.ok(a && typeof a === "object");
  url = "http://127.0.0.1:" + a.port;
});
after(async () => {
  await app?.close();
  fake.close();
  await db?.close();
  assert.equal(unexpected, 0);
});
async function call<K extends Operation>(
  op: K,
  token: string,
  body: unknown,
  status = 200,
): Promise<Result<K>> {
  const res = await fetch(url + "/v1/" + op, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, status, op);
  if (status !== 200) return undefined as never;
  return output[op].parse(await res.json()) as Result<K>;
}
const fixture = () => fixtures(db.pool,()=>now);
async function setup() {
  const owner = await fixture().account();
  const repoId = ++nextRepo;
  const p = await fixture().project(owner.userId,repo,repoId);
  const session = await call("open_session", owner.token, { ...p, device: "lab", harness: "demo" });
  return { p, owner, session, repoId };
}
let nextRepo = repository.id;
async function start({ p, owner, repoId }: Awaited<ReturnType<typeof setup>>) {
  actor.id = owner.githubId;
  repository.id = repoId;
  const { state, authorizeUrl } = await call("start_github_app", owner.token, { ...p, repo });
  const u = new URL(authorizeUrl);
  assert.ok(
    u.origin === "https://github.com" &&
      u.searchParams.get("state") === state &&
      u.searchParams.get("code_challenge_method") === "S256",
  );
  challenge = u.searchParams.get("code_challenge")!;
  return { ...p, repo, state, code: randomUUID() };
}
async function hook(event: string, data: object, key = config.webhookSecret, delivery = randomUUID()) {
  const body = JSON.stringify(data);
  const res = await fetch(url + "/hooks/github/app", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Hub-Signature-256": "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
      "X-GitHub-Event": event,
      "X-GitHub-Delivery": delivery,
    },
    body,
  });
  return res.status;
}

test("REST GitHub App callback uses bound state once, replays only the safe receipt and accepts legacy state", async () => {
  const a = await setup();
  const route = url + "/v1/my/repos/" + a.p.projectId + "/github-app/";
  async function post(action: string, body: object, status = 200) {
    const response = await fetch(route + action, {
      method: "POST",
      headers: { Authorization: "Bearer " + a.owner.token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status, action);
    return response.json();
  }
  actor.id = a.owner.githubId;
  repository.id = a.repoId;
  const requestId = randomUUID();
  const startData = await post("start", { requestId });
  assert.equal(Date.parse(startData.expiresAt), now + 300000);
  await post("start", { requestId }, 409);
  challenge = new URL(startData.authorizeUrl).searchParams.get("code_challenge")!;
  const body = { state: startData.state, code: randomUUID(), requestId: randomUUID() };
  const linked = await post("callback", body);
  assert.equal(linked.repositoryId, a.repoId);
  assert.ok(!("pulls" in linked));
  const attempts = exchanges;
  assert.equal((await post("callback", body)).linkId, linked.linkId);
  assert.equal(attempts, exchanges);
  await call("disconnect_github_app", a.owner.token, { ...a.p, linkId: linked.linkId });
  await post("callback", { ...body, requestId: randomUUID() }, 403);
  const legacy = await start(a);
  const linkedAgain = await post("callback", {
    state: legacy.state,
    code: legacy.code,
    requestId: randomUUID(),
  });
  assert.notEqual(linkedAgain.linkId, linked.linkId);
  await call("disconnect_github_app", a.owner.token, { ...a.p, linkId: linkedAgain.linkId });
});

test("onboarding requires a bound repo, human admin, same login and one-time unexpired PKCE challenge", async () => {
  const a = await setup(),
    b = await setup();
  const { owner, p, session } = a;
  const member = await fixture().account();
  await fixture().role(p,member.userId,"developer");
  for (const token of [member.token, session.token]) {
    await call("start_github_app", token, { ...p, repo }, 403);
    await call("list_github_apps", token, p, 403);
  }
  await call("start_github_app", owner.token, { ...p, repo: "fixture/unbound" }, 404);
  const params = await start(a);
  await call("connect_github_app", b.owner.token, { ...params, ...b.p }, 403);
  await call("connect_github_app", owner.token, { ...params, installationId: 198 }, 400);
  const previous = now;
  now += 310000;
  await call("connect_github_app", owner.token, params, 403);
  now = previous;
  assert.equal(exchanges, 0);
  for (scenario of [
    "otherApp",
    "suspended",
    "ungranted",
    "wrongRepo",
    "reader",
    "write",
    "extra",
    "redirect",
  ]) {
    const first = await start(a);
    await call("connect_github_app", owner.token, first, 403);
    const count: number = exchanges;
    await call("connect_github_app", owner.token, first, 403);
    assert.equal(exchanges, count);
  }
  scenario = "";
  assert.equal((await call("list_github_apps", owner.token, p)).links.length, 0);
});

test("signed event routing, missed merge reconciliation, history and local disconnect", async () => {
  const a = await setup(),
    b = await setup();
  const { p, owner, session } = a;
  const { linkId } = await call("connect_github_app", owner.token, await start(a));
  const command = { ...p, linkId };
  await call("sync_github_app", b.owner.token, { ...b.p, linkId }, 404);
  await call("disconnect_github_app", b.owner.token, { ...b.p, linkId }, 404);
  const task = await call("start_task", session.token, {
    ...p,
    requestId: randomUUID(),
    title: "分页",
    bindings: [{ repo, branch: "feature/list", target: "main", baseSha: "abc1234", pr: 17 }],
  });
  const taskId = task.task.taskId;
  await call("finish_task", session.token, {
    ...p,
    taskId,
    requestId: randomUUID(),
    summary: "完成",
    tests: "通过",
    handoff: "待合入",
  });
  const view = () => call("get_context", owner.token, p);
  const payload = { installation, repository, number: 17, pull_request: pull(1) };
  const before = (await view()).cursor;
  assert.equal(await hook("pull_request", payload, randomUUID()), 401);
  assert.equal(await hook("pull_request", { ...payload, repository: { ...repository, id: 99 } }), 200);
  assert.equal(await hook("pull_request", { ...payload, installation: { id: 99 } }), 200);
  assert.equal((await view()).cursor, before);
  assert.equal(await hook("pull_request", payload), 200);
  assert.equal(await hook("pull_request", payload), 200);
  assert.equal((await call("get_updates", owner.token, { ...p, after: before })).events.length, 1);
  assert.ok(
    !(await call("get_updates", b.owner.token, { ...b.p, after: 0 })).events.some((e) =>
      e.type.startsWith("github_app."),
    ),
  );
  const list = () => call("list_github_apps", owner.token, p);
  assert.equal((await list()).links[0].pulls[0].checks, "unknown");
  const status = {
    repository,
    installation,
    sha,
    context: "lint",
    state: "failure",
    id: 4,
    updated_at: time(2),
  };
  assert.equal(await hook("status", status), 200);
  assert.equal((await view()).tasks[0].checks, "failed");
  current = pull(6, true, "b".repeat(40));
  for (scenario of ["unavailable", "partial", "suspended", "wrongRepo", "reader"]) {
    await call("sync_github_app", owner.token, command, scenario === "partial" ? 409 : 403);
    assert.equal((await view()).tasks[0].merge, "open");
    assert.equal((await list()).links[0].syncedAt, null);
  }
  scenario = "";
  const result = await call("sync_github_app", owner.token, command);
  assert.equal(result.pulls[0].state, "merged");
  assert.equal(result.pulls[0].checks, "passed");
  assert.equal((await view()).tasks[0].merge, "merged");
  assert.equal((await view()).tasks[0].checks, "passed");
  await call("sync_github_app", owner.token, { ...command, pr: 17 });
  await call("disconnect_github_app", owner.token, command);
  await call("sync_github_app", owner.token, command, 404);
  const cursor = (await view()).cursor;
  await hook("status", status);
  assert.equal((await view()).cursor, cursor);
  assert.equal((await list()).links.length, 0);
});

test("reconciliation distinguishes known checks, uses the current SHA and respects signed revocation", async () => {
  const a = await setup();
  const { owner, p } = a;
  const { linkId } = await call("connect_github_app", owner.token, await start(a));
  current = pull(7);
  for (const [mode, expected] of [
    ["red", "failed"],
    ["running", "pending"],
    ["no-status", "unknown"],
    ["", "passed"],
  ]) {
    scenario = mode;
    const result = await call("sync_github_app", owner.token, { ...p, linkId, pr: 17 });
    assert.equal(result.pulls[0].checks, expected);
  }
  const revoked = { action: "revoked", sender: actor };
  assert.equal(await hook("github_app_authorization", revoked, randomUUID()), 401);
  assert.equal((await call("list_github_apps", owner.token, p)).links.length, 1);
  assert.equal(await hook("github_app_authorization", revoked), 200);
  await call("list_github_apps",owner.token,p,401);
});

test("shared installation routes only to opted-in projects and disconnect is local", async () => {
  const a = await setup();
  const b = await setup();
  const hookConfig = await call("issue_webhook", a.owner.token, { ...a.p, repo });
  await call("start_github_app", a.owner.token, { ...a.p, repo }, 409);
  await call("revoke_webhook", a.owner.token, { ...a.p, hookId: hookConfig.hookId, requestId: randomUUID() });
  const first = await call("connect_github_app", a.owner.token, await start(a));
  await call("issue_webhook", a.owner.token, { ...a.p, repo }, 409);
  const second = await call("connect_github_app", b.owner.token, await start(b));
  assert.notEqual(first.linkId, second.linkId);
  const list = async (item: typeof a) => (await call("list_github_apps", item.owner.token, item.p)).links;
  const payload = { installation, repository, number: 17, pull_request: current };
  assert.equal(await hook("pull_request", payload), 200);
  assert.equal((await list(a))[0].pulls.length,0);
  assert.equal((await list(b))[0].pulls.length,1);
  await call("disconnect_github_app", a.owner.token, { ...a.p, linkId: first.linkId });
  assert.equal(await hook("pull_request", { ...payload, pull_request: pull(9, true) }), 200);
  assert.equal((await list(a)).length, 0);
  assert.equal((await list(b))[0].pulls[0].state, "merged");
  assert.equal(await hook("installation", { installation, action: "suspend" }), 200);
  await call("list_github_apps",b.owner.token,b.p,403);
});

test("live delivery wins over in-flight REST results, removal and admin downgrade revoke access", async () => {
  const a = await setup();
  const { owner, p } = a;
  const admin = await fixture().account();
  const role = (role:"admin"|"developer") => fixture().role(p,admin.userId,role);
  await role("admin");
  const attach = async () => call("connect_github_app", admin.token, await start({ ...a, owner: admin }));
  const { linkId } = await attach();
  const ready = Promise.withResolvers<void>(),
    go = Promise.withResolvers<void>();
  pause = async () => {
    ready.resolve();
    await go.promise;
  };
  const slow = call("sync_github_app", admin.token, { ...p, linkId }, 409);
  await ready.promise;
  try {
    await hook("pull_request", { installation, repository, number: 17, pull_request: pull(1) });
  } finally {
    go.resolve();
    pause = undefined;
  }
  await slow;
  const list = async () => (await call("list_github_apps", owner.token, p)).links;
  assert.equal((await list())[0].pulls[0].state, "open");
  await role("developer");
  assert.deepEqual(await list(), []);
  await role("admin");
  const renewed = await attach();
  assert.notEqual(renewed.linkId,linkId);
  assert.equal(
    await hook("installation_repositories", {
      installation,
      action: "removed",
      repositories_removed: [repository],
    }),
    200,
  );
  await call("list_github_apps",owner.token,p,403);
  const [removed] = await db.pool.execute("SELECT id FROM github_app_links WHERE id=?", [renewed.linkId]);
  assert.deepEqual(removed, []);
  await call("get_context",a.session.token,p,401);
});

if (process.env.TONGQI_APP_BROWSER === "1") {
  test("real settings page, local OAuth callback, history and disconnect", { timeout: 60000 }, async () => {
    const a = await setup();
    current = pull(8, true);
    actor.id=a.owner.githubId; repository.id=a.repoId;
    const browserTest = await import(new URL("../apps/web/tests/github-app.mjs", import.meta.url).href);
    try {
      await browserTest.run(
        url,
        a.owner,
        (origin: string) => {
          config.callback = origin + "/github/callback";
        },
        (pkce: string) => {
          challenge = pkce;
        },
      );
    } catch {
      // Playwright diagnostics can include the OAuth callback query. Never emit them.
      throw Error("Local GitHub App UI flow failed");
    }
    const { links } = await call("list_github_apps", a.owner.token, a.p);
    assert.equal(links.length, 0);
    const { events } = await call("get_updates", a.owner.token, { ...a.p, after: 0 });
    assert.ok(events.some((e) => e.type === "sync_github_app"));
  });
}
