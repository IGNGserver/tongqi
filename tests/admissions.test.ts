import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { server } from "../apps/server/http.ts";
import { service } from "../apps/server/service.ts";
import { directoryEvent, synchronize } from "../apps/server/directory.ts";
import { transaction } from "../packages/database/db.ts";
import { webhook } from "../packages/github/webhook.ts";
import { appDelivery } from "../packages/github/delivery.ts";
import type { Transport } from "../packages/github/client.ts";
import type { Operation, Response as Output } from "../packages/protocol/v1.ts";
import { memoryDatabase } from "./memory.ts";

const config = {
  appId: 81,
  slug: "synthetic",
  bootstrapId: 77,
  clientId: randomUUID(),
  clientSecret: randomUUID(),
  webhookSecret: randomUUID(),
  callback: "https://example.invalid/github/callback",
  key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
};
const device = { device: "test", harness: "lab" };
const permit = (n: number) => ({ ownerId: n + 10, installationId: n + 100, repoId: n + 200 });
const repo = (n: number) => ({ id: n + 200, owner: { id: n + 10 }, full_name: "account" + n + "/repo" });
const permissions = { metadata: "read" };
const install = (n: number) => ({
  id: n + 100,
  account: { id: n + 10 },
  app_id: 81,
  suspended_at: null,
  permissions,
});

function lab(t: TestContext) {
  const pool = memoryDatabase();
  t.after(() => pool.end());
  let now = Date.now();
  const clock = () => now;
  const reads: string[] = [];
  const state = {
    user: 0,
    admin: 0,
    maintain: 0,
    deny: 0,
    partial: 0,
    contradictory: 0,
    removed: 0,
    noGrant: 0,
    malformed: 0,
    failed: 0,
    short: 0,
    absent: 0,
    wrongOwner: 0,
    transfer: null as null | { repo: { id: number; owner: { id: number }; full_name: string }; installationId: number },
  };
  let onRead: ((owner: number) => Promise<void>) | undefined;
  const send: Transport = async (target, opts) => {
    const path = new URL(target).pathname;
    reads.push(path);
    if (path === "/login/oauth/access_token") return Response.json({ access_token: randomUUID() });
    if (path === "/user") return Response.json({ id: state.user, login: "user" + state.user });
    if (path === "/app") return Response.json({ id: 81, slug: config.slug, permissions });
    if (path === "/app/installations")
      return Response.json([
        ...[1, 2, 3].filter((n) => n !== state.absent).map(install),
        { ...install(9), permissions: { contents: "write" } },
      ]);
    for (const n of [1, 2, 3, 9]) {
      const base = "/app/installations/" + (100 + n);
      if (path === base)
        return Response.json(state.wrongOwner === n ? { ...install(n), account: { id: 88 } } : install(n));
      if (path === base + "/access_tokens") {
        const ids = JSON.parse(String(opts.body)).repository_ids;
        if (ids) reads.push("scoped:" + ids.join(","));
        return Response.json({
          token: "install" + n,
          permissions,
          expires_at: new Date(now + 3600_000).toISOString(),
        });
      }
      if (path === "/user/installations/" + (100 + n) + "/repositories")
        return state.failed === n
          ? Response.json({}, { status: 503 })
          : Response.json(
              state.noGrant === n
                ? { total_count: 0, repositories: [] }
                : { total_count: 1, repositories: [repo(n)] },
            );
      if ((opts.headers as Record<string, string>).Authorization !== "Bearer install" + n) continue;
      if (path === "/installation/repositories") {
        if (state.contradictory === n)
          return Response.json(
            { total_count: 0, repositories: [] },
            { headers: { Link: '<https://api.github.com/>; rel="next"' } },
          );
        const extra = { ...repo(n), id: 900 + n, full_name: "account" + n + "/other" };
        let repositories = state.removed === n ? [extra] : [extra, repo(n)];
        if (state.transfer) {
          repositories = repositories.filter((r) => r.id !== state.transfer!.repo.id);
          if (state.transfer.installationId === 100 + n) repositories = [...repositories, state.transfer.repo];
        }
        return Response.json({
          total_count: repositories.length + Number(state.partial === n),
          repositories,
        });
      }
      if (path === "/repos/" + repo(n).full_name) return Response.json(repo(n));
      if (state.transfer && path === "/repos/" + state.transfer.repo.full_name)
        return Response.json(state.transfer.repo);
      if (path.endsWith("/collaborators")) {
        await onRead?.(n);
        if (state.short === n)
          return Response.json([], { headers: { Link: '<https://api.github.com/>; rel="next"' } });
        if (state.malformed === n) return Response.json([{ id: 1 }]);
        return Response.json(
          state.deny === n
            ? []
            : [1, 2, 77, 99].map((id) => ({
                id,
                permissions: {
                  admin: id === state.admin,
                  maintain: state.maintain === id,
                  push: true,
                  triage: true,
                  pull: true,
                },
              })),
        );
      }
    }
    throw Error("unexpected read");
  };
  const app = { config, send };
  const execute = service(pool, clock, app);
  const call = async <K extends Operation>(op: K, token: string, body: object = {}) =>
    (await execute(op, body, token)) as Output<K>;
  const login = async (id: number) => {
    state.user = id;
    const { state: nonce, binding } = await call("start_github_login", "");
    return (await call("finish_github_login", "", { state: nonce, binding, code: randomUUID() })).token;
  };
  const event = async (name: string, data: object, delivery = randomUUID()) => {
    const raw = Buffer.from(JSON.stringify(data));
    return appDelivery(
      pool,
      config,
      send,
      {
        "x-hub-signature-256":
          "sha256=" + createHmac("sha256", config.webhookSecret).update(raw).digest("hex"),
        "x-github-event": name,
        "x-github-delivery": delivery,
      },
      raw,
      clock,
      (...args) => directoryEvent(pool, app, clock, ...args),
    );
  };
  const list = async (token: string) => (await call("list_projects", token)).projects;
  const invite = (admin: string, githubId: number, ownerId: number, allow = true) =>
    call("set_hub_user", admin, { githubId, ownerId: ownerId + 10, allow });
  const admit = (admin: string, n: number, allow = true) =>
    call("set_hub_repository", admin, { ...permit(n), allow });
  return {
    app,
    pool,
    clock,
    call,
    login,
    reads,
    event,
    list,
    invite,
    admit,
    state,
    intercept: (fn: typeof onRead) => {
      onRead = fn;
    },
    advance: (ms: number) => (now += ms),
    sync: () => synchronize(pool, app, clock),
  };
}

test("OAuth, installation, repository and owner-scoped invitation are independent", async (t) => {
  const { pool, call, login, reads, event, list, invite, admit, sync } = lab(t);
  assert.deepEqual(await list(await login(99)), []);
  assert.ok(await transaction(pool, (db) => db.one("SELECT user_id FROM hub_members WHERE role='guest'")));
  const admin = await login(77);
  await admit(admin, 1);
  await admit(admin, 2);
  await admit(admin, 3);
  await invite(admin, 1, 1);
  await invite(admin, 2, 2);
  await sync();
  assert.deepEqual(await list(admin), []);
  assert.deepEqual(await list(await login(99)), []);
  assert.equal(
    reads.some((p) => p.includes("109") || p.includes("/other") || p.startsWith("scoped:9")),
    false,
  );
  assert.equal((await transaction(pool, (db) => db.rows("SELECT * FROM projects"))).length, 3);
  reads.length = 0;
  await event("installation", { action: "created", installation: install(9) });
  await event("membership", { action: "removed" });
  await event("repository", { action: "transferred", installation: install(9), repository: repo(1) });
  await event("member", { action: "added", installation: install(1), repository: repo(2) });
  await event("installation_repositories", {
    action: "added",
    installation: install(1),
    repositories_added: [{ id: 901 }],
  });
  await event("pull_request", { installation: install(9), repository: repo(2) });
  assert.equal(reads.length, 0);
  const a = await login(1);
  await call("refresh_github", a);
  assert.ok(!reads.some((p) => p.includes("/102") || p.includes("account2")));
  const b = await login(2);
  const [first] = await list(a),
    [second] = await list(b);
  assert.deepEqual(
    (await list(a)).map((x) => x.name),
    ["account1/repo"],
  );
  assert.deepEqual(
    (await list(b)).map((x) => x.name),
    ["account2/repo"],
  );
  await assert.rejects(call("get_context", a, { projectId: second.projectId }), { code: "FORBIDDEN" });
  await assert.rejects(call("get_context", admin, { projectId: first.projectId }), { code: "FORBIDDEN" });
  await assert.rejects(call("list_hub_admissions", a), { code: "FORBIDDEN" });
  await assert.rejects(invite(b, 2, 3), { code: "FORBIDDEN" });
  await assert.rejects(admit(a, 3, false), { code: "FORBIDDEN" });
  assert.equal((await call("list_hub_admissions", admin)).repositories.length, 3);
  await assert.rejects(
    call("set_hub_repository", admin, { ...permit(1), installationId: 109, allow: true }),
    { code: "CONFLICT" },
  );
  await invite(admin, 1, 2);
  await login(1);
  const p = { projectId: first.projectId };
  const agent = await call("issue_agent", a, { ...device, ...p });
  const session = await call("open_session", agent.token, { ...device, ...p });
  await invite(admin, 1, 1, false);
  assert.deepEqual(
    (await list(a)).map((x) => x.name),
    ["account2/repo"],
  );
  await assert.rejects(call("heartbeat", session.token, p), { code: "UNAUTHENTICATED" });
  await assert.rejects(call("open_session", agent.token, { ...p, ...device }), { code: "UNAUTHENTICATED" });
  const cli = await call("redeem_cli_code", "", await call("issue_cli_code", a));
  const pending = await call("issue_cli_code", a);
  await invite(admin, 1, 2, false);
  for (const token of [a, cli.token]) await assert.rejects(list(token), { code: "UNAUTHENTICATED" });
  await assert.rejects(call("redeem_cli_code", "", pending), { code: "UNAUTHENTICATED" });
  assert.deepEqual(await list(await login(1)), []);
  assert.equal((await list(b)).length, 1);
});

test("failed reads, expired proofs and hard removal have distinct effects across installations", async (t) => {
  const { call, login, event, list, invite, admit, state, sync, advance, reads } = lab(t);
  const admin = await login(77);
  for (const n of [1, 2]) {
    await invite(admin, 1, n);
    await admit(admin, n);
  }
  const a = await login(1);
  const [first, other] = await list(a);
  const p = { projectId: first.projectId };
  const agent = await call("issue_agent", a, { ...p, ...device });
  const session = await call("open_session", agent.token, { ...p, ...device });
  state.failed = 1;
  await login(1);
  assert.deepEqual(await list(a), [first, other]);
  state.failed = 0;
  state.short = 1;
  assert.equal((await sync()).complete, false);
  await call("heartbeat", session.token, p);
  state.short = 0;
  state.partial = 1;
  assert.equal((await sync()).complete, false);
  await call("heartbeat", session.token, p);
  state.partial = 0;
  state.contradictory = 1;
  assert.equal((await sync()).complete, false);
  await call("heartbeat", session.token, p);
  state.contradictory = 0;
  state.malformed = 1;
  reads.length = 0;
  const delivery = randomUUID();
  const changed = { action: "removed", installation: install(1), repository: repo(1) };
  await event("member", changed, delivery);
  assert.ok(!reads.some((p) => p.includes("/102") || p.includes("account2")));
  reads.length = 0;
  await event("member", changed, delivery);
  assert.equal(reads.length, 0);
  assert.deepEqual(await list(a), [other]);
  await assert.rejects(call("heartbeat", session.token, p), { code: "FORBIDDEN" });
  state.malformed = 0;
  await sync();
  await call("heartbeat", session.token, p);
  advance(8 * 3600_000);
  await sync();
  assert.deepEqual(await list(a), []);
  state.noGrant = 1;
  await login(1);
  assert.deepEqual(await list(a), [other]);
  state.noGrant = 0;
  await login(1);
  await call("heartbeat", session.token, p);
  await admit(admin, 1, false);
  assert.deepEqual(await list(a), [other]);
  await admit(admin, 1);
  await login(1);
  assert.deepEqual(await list(a), [first, other]);
  await assert.rejects(call("heartbeat", session.token, p), { code: "UNAUTHENTICATED" });
  const next = await call("open_session", a, { ...p, ...device });
  state.removed = 1;
  await sync();
  await assert.rejects(call("heartbeat", next.token, p), { code: "UNAUTHENTICATED" });
  assert.deepEqual(await list(a), [other]);
  state.removed = 0;
  await login(1);
  const last = await call("open_session", a, { ...p, ...device });
  await event("installation_repositories", {
    action: "removed",
    installation: install(1),
    repositories_removed: [repo(1)],
  });
  await assert.rejects(call("heartbeat", last.token, p), { code: "UNAUTHENTICATED" });
  assert.deepEqual(await list(a), [other]);
  state.deny = 2;
  await sync();
  assert.deepEqual(await list(a), []);
});

test("006 quarantines old bindings, preserves history and the designated administrator", async (t) => {
  const pool = memoryDatabase((db) =>
    db.exec(`
    INSERT INTO users VALUES ('u','operator','','');
    INSERT INTO github_users VALUES (77,'u','operator',1);
    INSERT INTO github_hub_admin VALUES (1,77);
    INSERT INTO projects VALUES ('p','old');
    INSERT INTO github_projects VALUES (201,'p',81,101,1,'owner/repo','active',123,NULL);
    INSERT INTO members VALUES ('p','u','admin');
    INSERT INTO agents VALUES ('p','a','u','device','lab',0);
    INSERT INTO sessions VALUES ('p','s','u','a','device','lab',123,0);
    INSERT INTO tasks VALUES ('p','t','s','{"progress":"active"}');
    INSERT INTO tasks VALUES ('p','done','s','{"progress":"finished"}');
    INSERT INTO credentials VALUES ('old','u','p','a','s');
    INSERT INTO events(project_id,sent_at,operation,user_id,subject) VALUES ('p',123,'test','u','history');
  `),
  );
  t.after(() => pool.end());
  await transaction(pool, async (db) => {
    for (const table of ["hub_users", "hub_repositories", "hub_proofs", "credentials"])
      assert.equal(await db.one("SELECT 1 FROM " + table), undefined);
    assert.ok(await db.one("SELECT 1 FROM github_hub_admin WHERE github_id=77"));
    assert.ok(
      await db.one("SELECT 1 FROM github_projects WHERE project_id='p' AND status='paused' AND checked_at=0"),
    );
    assert.ok(await db.one("SELECT 1 FROM tasks WHERE id='t' AND session_id IS NULL"));
    assert.ok(await db.one("SELECT 1 FROM tasks WHERE id='done' AND session_id='s'"));
    assert.ok(await db.one("SELECT 1 FROM events WHERE subject='history'"));
    assert.ok(await db.one("SELECT 1 FROM agents WHERE revoked=1"));
  });
});

test("a withdrawn and re-approved repository cannot be activated by an earlier scan", async (t) => {
  const { call, login, list, invite, admit, sync, intercept, state } = lab(t);
  const admin = await login(77);
  for (const n of [1, 2]) {
    await invite(admin, 1, n);
    await admit(admin, n);
  }
  const user = await login(1);
  const [first] = await list(user);
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  intercept(async (owner) => {
    if (owner === 1) {
      ready.resolve();
      await resume.promise;
    }
  });
  state.deny = 2;
  const pending = sync();
  await ready.promise;
  try {
    await admit(admin, 1, false);
    await admit(admin, 1);
  } finally {
    resume.resolve();
  }
  assert.equal((await pending).complete, false);
  assert.deepEqual(await list(user), []);
  await assert.rejects(call("get_context", user, { projectId: first.projectId }), { code: "FORBIDDEN" });
  intercept(undefined);
  await login(1);
  assert.deepEqual(await list(user), [first]);
});

test("installation identity mismatch blocks token minting and a missed uninstall retires only that installation", async (t) => {
  const { login, list, invite, admit, call, state, reads, sync } = lab(t);
  const admin = await login(77);
  for (const n of [1, 2]) {
    await invite(admin, 1, n);
    await admit(admin, n);
  }
  const user = await login(1);
  const [a, b] = await list(user);
  const p = { projectId: a.projectId };
  const agent = await call("issue_agent", user, { ...device, ...p });
  state.wrongOwner = 1;
  reads.length = 0;
  await login(1);
  assert.deepEqual(await list(user), [b]);
  assert.ok(!reads.includes("/app/installations/101/access_tokens"));
  assert.ok(!reads.includes("/user/installations/101/repositories"));
  state.wrongOwner = 0;
  await sync();
  assert.deepEqual(await list(user), [a, b]);
  state.absent = 1;
  await sync();
  assert.deepEqual(await list(user), [b]);
  await assert.rejects(call("open_session", agent.token, { ...device, ...p }), { code: "UNAUTHENTICATED" });
  state.absent = 0;
  await login(1);
  assert.deepEqual(await list(user), [a, b]);
  await assert.rejects(call("open_session", agent.token, { ...device, ...p }), { code: "UNAUTHENTICATED" });
});

test("independent signed hooks cannot write across owners or after withdrawal", async (t) => {
  const previous = process.env.TONGQI_HOOK_KEY;
  process.env.TONGQI_HOOK_KEY = randomUUID();
  t.after(() => {
    if (previous === undefined) delete process.env.TONGQI_HOOK_KEY;
    else process.env.TONGQI_HOOK_KEY = previous;
  });
  const { pool, clock, login, list, invite, admit, call, state } = lab(t);
  state.admin = 1;
  const admin = await login(77);
  await invite(admin, 1, 1);
  await admit(admin, 1);
  const user = await login(1);
  const [a] = await list(user);
  const hook = await call("issue_webhook", user, { projectId: a.projectId, repo: a.name });
  const deliver = (n: number) => {
    const body = Buffer.from(
      JSON.stringify({
        repository: n ? { ...repo(n), full_name: a.name } : { full_name: a.name },
        id: 42,
        sha: "a".repeat(40),
        state: "success",
        context: "test",
        updated_at: new Date(clock()).toISOString(),
      }),
    );
    return webhook(
      pool,
      hook.hookId,
      {
        "x-github-event": "status",
        "x-github-delivery": randomUUID(),
        "x-hub-signature-256": "sha256=" + createHmac("sha256", hook.secret).update(body).digest("hex"),
      },
      body,
      clock,
    );
  };
  await assert.rejects(deliver(0), { code: "FORBIDDEN" });
  await assert.rejects(deliver(2), { code: "FORBIDDEN" });
  assert.equal((await deliver(1)).applied, true);
  await admit(admin, 1, false);
  await assert.rejects(deliver(1), { code: "NOT_FOUND" });
});

test("REST binding verifies the current GitHub owner/admin, preserves roles and survives cutover", async (t) => {
  const { app, pool, clock, login, list, state, event, sync, call } = lab(t);
  const hub = server(pool, clock, app);
  hub.http.listen(0, "127.0.0.1");
  await once(hub.http, "listening");
  t.after(() => hub.close());
  const address = hub.http.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  async function send(path: string, method: string, token: string, body: object, status: number) {
    const response = await fetch("http://127.0.0.1:" + port + "/v1/" + path, {
      method,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ requestId: randomUUID(), ...body }),
    });
    assert.equal(response.status, status, path);
    return response.json();
  }
  const owner = await login(77);
  const guest = await login(99);
  const bind = (token: string, n: number, status: number, more = {}) =>
    send(
      "my/repos",
      "POST",
      token,
      {
        repo: repo(n).full_name,
        installationId: install(n).id,
        repositoryId: repo(n).id,
        ...more,
      },
      status,
    );
  await send("onboarding/access-mode", "POST", owner, { mode: "public" }, 200);
  const user = await login(1);
  const personal = await login(11);
  assert.equal((await bind(guest, 1, 403)).error.code, "MODE_REPO_ADD_FORBIDDEN");
  state.maintain = 1;
  assert.equal((await bind(user, 1, 403)).error.code, "GITHUB_OWNER_REQUIRED");
  await bind(personal, 1, 403, { repo: "other/name" });
  await bind(personal, 1, 403, { repositoryId: 999 });
  const requestId = randomUUID();
  const first = await bind(personal, 1, 201, { requestId });
  assert.equal(first.status, "active");
  assert.equal(first.policy.minRole, "user");
  assert.equal((await bind(personal, 1, 201, { requestId })).projectId, first.projectId);
  assert.equal((await bind(personal, 1, 409)).error.code, "REPO_ALREADY_BOUND");
  await send("site/access-mode", "PATCH", owner, { mode: "approval" }, 200);
  state.admin = 1;
  const second = await bind(user, 2, 201);
  assert.equal((await list(user)).length, 2);
  await send("site/access-mode", "PATCH", owner, { mode: "private" }, 200);
  assert.equal((await bind(user, 3, 403)).error.code, "MODE_REPO_ADD_FORBIDDEN");
  assert.equal((await list(await login(2))).length, 2);
  assert.equal((await list(await login(3))).length, 0);
  assert.equal((await list(user)).length, 2);
  assert.ok((await send("site/migration/reconcile", "POST", owner, {}, 202)).equivalent);
  assert.equal((await send("site/migration/cutover", "POST", owner, {}, 200)).schemaPhase, "new_only");
  state.admin = 77;
  const third = await bind(owner, 3, 201);
  assert.equal((await sync()).complete, true);
  await event("installation", { action: "suspend", installation: install(2) });
  assert.ok(!(await list(user)).some((p) => p.projectId === second.projectId));
  await event("installation", { action: "unsuspend", installation: install(2) });
  assert.ok((await list(user)).some((p) => p.projectId === second.projectId));

  // new_only removal/reactivation: a verified re-bind reuses the tombstone UUID.
  await event("installation_repositories", {
    action: "removed",
    installation: install(1),
    repositories_removed: [repo(1)],
  });
  assert.ok(!(await list(owner)).some((p) => p.projectId === first.projectId));
  const rebound = await bind(owner, 1, 201);
  assert.equal(rebound.projectId, first.projectId);
  assert.equal(rebound.status, "active");
  assert.ok((await list(owner)).some((p) => p.projectId === first.projectId));

  // new_only ownership transfer: the pending transfer row stays visible to scans
  // and confirm discovers the new owner's installation without legacy admission writes.
  state.transfer = {
    repo: { id: repo(3).id, owner: { id: 11 }, full_name: "account1/transferred" },
    installationId: install(1).id,
  };
  await event("repository", {
    action: "transferred",
    installation: install(3),
    repository: { ...repo(3), owner: { id: 11 } },
  });
  assert.deepEqual((await call("github_status", owner, {})).transfers, [{ repoId: repo(3).id, ownerId: 11 }]);
  assert.ok(!(await list(owner)).some((p) => p.projectId === third.projectId));
  await call("confirm_github_transfer", owner, { repoId: repo(3).id, ownerId: 11 });
  assert.deepEqual((await call("github_status", owner, {})).transfers, []);
  const moved = (await list(personal)).find((p) => p.projectId === third.projectId);
  assert.equal(moved?.name, "account1/transferred");
  assert.equal(
    await transaction(pool, (db) =>
      db.one<{ account_id: number; installation_id: number; status: string }>(
        "SELECT account_id,installation_id,status FROM github_projects WHERE project_id=?",
        third.projectId,
      ),
    ).then((row) => row && `${row.account_id}/${row.installation_id}/${row.status}`),
    "11/101/active",
  );

  // Rollback to dual_read keeps webhook matching and scans for new_only-bound repos.
  await send("site/migration/rollback", "POST", owner, {}, 200);
  await event("installation", { action: "suspend", installation: install(1) });
  assert.ok(!(await list(owner)).some((p) => p.projectId === third.projectId));
  await event("installation", { action: "unsuspend", installation: install(1) });
  assert.ok((await list(owner)).some((p) => p.projectId === third.projectId));

  assert.equal(
    await transaction(pool, (db) => db.one("SELECT 1 FROM hub_repositories WHERE repo_id=203")),
    undefined,
  );
});
