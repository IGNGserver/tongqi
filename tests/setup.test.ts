import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { maintain } from "../apps/server/lifecycle.ts";
import { server } from "../apps/server/http.ts";
import { setup } from "../apps/server/setup.ts";
import { transaction } from "../packages/database/db.ts";
import { appConfig, type AppConfig, type Transport } from "../packages/github/client.ts";
import { memoryDatabase } from "./memory.ts";

const origin = "https://hub.example.test";
const host = new URL(origin).host;
const secret = () => randomBytes(32).toString("hex");
const nonce = () => randomBytes(32).toString("base64url");
const owner = { id: 910, login: "registrant", type: "User" };
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const legacy = appConfig({
  TONGQI_GH_APP_ID: "11",
  TONGQI_GH_SLUG: "legacy",
  TONGQI_GH_CALLBACK: origin + "/github/callback",
  TONGQI_GH_WEBHOOK_SECRET: secret(),
  TONGQI_GH_CLIENT_ID: secret(),
  TONGQI_GH_CLIENT_SECRET: secret(),
  TONGQI_GH_PRIVATE_KEY: key.export({ type: "pkcs1", format: "pem" }),
  TONGQI_GH_BOOTSTRAP_ID: String(owner.id),
});

async function fixture(t: TestContext) {
  const pool = memoryDatabase();
  t.after(() => pool.end());
  const env = { TONGQI_SETUP_TOKEN: secret(), TONGQI_SETUP_KEY: secret() };
  const app = {
    id: 100,
    slug: "test-wizard",
    client_id: secret(),
    external_url: origin,
    owner,
    permissions: {
      metadata: "read",
      members: "read",
      pull_requests: "read",
      checks: "read",
      actions: "read",
      statuses: "read",
    },
  };
  const hidden = {
    client_secret: secret(),
    webhook_secret: secret(),
    pem: key.export({ type: "pkcs1", format: "pem" }),
  };
  const oauth = secret();
  const remote = {
    person: owner,
    converted: app as Record<string, unknown>,
    current: app,
    calls: 0,
    exchanges: 0,
    duringExchange: undefined as (() => Promise<void>) | undefined,
    duringVerification: undefined as (() => Promise<void>) | undefined,
  };
  const send: Transport = async (url, options) => {
    remote.calls++;
    assert.equal(options.redirect, "error");
    const { origin: base, pathname } = new URL(url);
    if (pathname === "/login/oauth/access_token") {
      assert.equal(base, "https://github.com");
      assert.equal(options.method, "POST");
      return Response.json({ access_token: oauth });
    }
    assert.equal(base, "https://api.github.com");
    if (/^\/app-manifests\/[\w-]+\/conversions$/.test(pathname)) {
      remote.exchanges++;
      assert.equal(options.method, "POST");
      await remote.duringExchange?.();
      return Response.json({ ...remote.converted, ...hidden }, { status: 201 });
    }
    if (pathname === "/app") {
      const token = new Headers(options.headers).get("authorization");
      assert.ok(token && token.startsWith("Bearer "));
      const [head, claims, signature] = token.slice(7).split(".");
      assert.ok(
        verify("RSA-SHA256", Buffer.from(head + "." + claims), key, Buffer.from(signature, "base64url")),
      );
      assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, remote.current.client_id);
      await remote.duringVerification?.();
      return Response.json(remote.current);
    }
    if (pathname === "/user") return Response.json(remote.person);
    if (pathname === "/app/installations" || pathname === "/app/installation-requests")
      return Response.json([]);
    throw Error("Unexpected outbound request");
  };
  let now = Date.now();
  const clock = () => now;
  const start = async (settings: NodeJS.ProcessEnv = env, external?: AppConfig) =>
    server(pool, clock, undefined, await setup(pool, clock, send, settings, external));
  let hub = await start();
  function safe(text: string) {
    for (const value of [
      hidden.client_secret,
      hidden.webhook_secret,
      "PRIVATE KEY",
      oauth,
      ...Object.values(env),
    ])
      assert.ok(!text.includes(value), "sensitive data escaped");
  }
  const post = (
    path: string,
    data: object = {},
    status = 200,
    from = origin,
    bearer = "",
    headers: Record<string, string> = {},
  ) =>
    new Promise<any>((resolve, reject) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
        method: "POST",
        url: path.startsWith("/") ? path : "/v1/" + path,
        headers: {
          host,
          origin: from,
          "content-type": "application/json",
          authorization: "Bearer " + bearer,
          ...headers,
        },
      });
      let actual = 200;
      let cache = "";
      hub.http.emit("request", req, {
        setHeader(name: string, value: string) {
          if (name === "Cache-Control") cache = value;
        },
        writeHead(s: number) {
          actual = s;
          return this;
        },
        end(text: string) {
          try {
            safe(text);
            assert.equal(cache, "no-store");
            assert.equal(actual, status, path + " HTTP " + actual);
            resolve(JSON.parse(text));
          } catch (e) {
            reject(e);
          }
        },
      });
    });
  const unlock = (status = 200) => post("setup/unlock", { token: env.TONGQI_SETUP_TOKEN }, status);
  const login = async (status = 200) => {
    const { state, binding } = await post("start_github_login");
    return post("finish_github_login", { state, binding, code: secret() }, status);
  };
  const ping = async (status = 200, signingKey = hidden.webhook_secret) =>
    post("/hooks/github/app", {}, status, "", "", {
      "x-hub-signature-256": "sha256=" + createHmac("sha256", signingKey).update("{}").digest("hex"),
      "x-github-delivery": randomUUID(),
      "x-github-event": "ping",
    });
  const exchange = async (binding: string, operation: "manifest" | "authorize", status = 200) => {
    const { state } = await post("setup/" + operation, { binding });
    const path = operation === "manifest" ? "setup/convert" : "setup/finish";
    const body = { state, binding, code: randomUUID() };
    return { body, result: await post(path, body, status) };
  };
  return {
    pool,
    app,
    env,
    post,
    unlock,
    exchange,
    remote,
    safe,
    login,
    ping,
    clock,
    cleanup: () => transaction(pool, (db) => maintain(db, clock(), 0)),
    advance: (ms: number) => {
      now += ms;
    },
    restart: async (settings?: NodeJS.ProcessEnv, external?: AppConfig) => {
      hub = await start(settings, external);
    },
    admin: () =>
      transaction(pool, (db) => db.rows<{ github_id: number }>("SELECT github_id FROM github_hub_admin")),
  };
}

test("setup is closed without independent server secrets, HTTPS and the operator proof", async (t) => {
  const { post, unlock, restart, env, admin, remote } = await fixture(t);
  for (const settings of [{}, { ...env, TONGQI_SETUP_KEY: env.TONGQI_SETUP_TOKEN }]) {
    await restart(settings);
    assert.deepEqual(await post("setup/status"), { phase: "locked", reason: "keys" });
    await unlock(403);
  }
  await restart();
  assert.deepEqual(await post("setup/status"), { phase: "setup" });
  for (const from of ["", "http://" + host]) {
    assert.equal((await post("setup/status", {}, 200, from)).reason, "https");
    await post("setup/unlock", { token: env.TONGQI_SETUP_TOKEN }, 403, from);
  }
  await post("setup/unlock", { token: env.TONGQI_SETUP_TOKEN }, 403, "https://other.example.test");
  await post("setup/unlock", { token: secret() }, 401);
  await post("setup/manifest", { binding: nonce() }, 401);
  await post("setup/finish", { binding: nonce(), state: nonce(), code: secret() }, 401);
  await post("start_github_login", {}, 503);
  assert.equal(remote.calls, 0);
  assert.deepEqual(await admin(), []);
});

test("one-use manifest state is scoped to the installation session, time and current request", async (t) => {
  const { post, unlock, advance, remote, admin } = await fixture(t);
  const old = await unlock();
  const { binding } = await unlock();
  await post("setup/manifest", { binding: old.binding }, 401);
  const { state, manifest } = await post("setup/manifest", { binding });
  assert.deepEqual(manifest.callback_urls, [origin + "/github/callback"]);
  assert.equal(manifest.redirect_url, origin + "/github/manifest");
  assert.equal(manifest.hook_attributes.url, origin + "/hooks/github/app");
  assert.equal(manifest.request_oauth_on_install, false);
  assert.equal(manifest.public, true);
  assert.ok(Object.values(manifest.default_permissions).every((v) => v === "read"));
  const body = { binding, state, code: secret() };
  await post("setup/convert", { ...body, state: nonce() }, 409);
  await post("setup/convert", { ...body, code: "../app" }, 400);
  await post("setup/convert", { ...body, owner }, 400);
  await post("setup/finish", body, 409);
  advance(600_001);
  await post("setup/convert", body, 409);
  assert.equal(remote.calls, 0);
  body.state = (await post("setup/manifest", { binding })).state;
  remote.duringExchange = async () => {
    await post("setup/convert", body, 409);
    await post("setup/reset", { binding });
  };
  await post("setup/convert", body, 409);
  assert.equal(remote.exchanges, 1);
  advance(1_200_000);
  await post("setup/manifest", { binding }, 401);
  assert.equal((await unlock()).app, null);
  assert.deepEqual(await admin(), []);
});

test("stopping a popup invalidates only that challenge and preserves the pending App", async (t) => {
  const { post, unlock, exchange, remote, admin } = await fixture(t);
  const { binding } = await unlock();
  const first = await post("setup/manifest", { binding });
  await post("setup/stop", { binding, state: first.state });
  await post("setup/convert", { binding, state: first.state, code: secret() }, 409);
  assert.equal(remote.calls, 0);
  await exchange(binding, "manifest");
  const previous = await post("setup/authorize", { binding });
  const current = await post("setup/authorize", { binding });
  await post("setup/stop", { binding, state: previous.state });
  await post("setup/finish", { binding, state: previous.state, code: secret() }, 409);
  await post("setup/finish", { binding, state: current.state, code: secret() });
  assert.equal((await admin())[0].github_id, owner.id);
  assert.equal(remote.exchanges, 1);
});

test("reject organizations, wrong sites, excess permissions and changed ownership without granting login", async (t) => {
  const { post, unlock, exchange, app, remote, admin } = await fixture(t);
  const { binding } = await unlock();
  for (const converted of [
    { ...app, owner: { ...owner, type: "Organization" } },
    { ...app, external_url: "https://elsewhere.example.test" },
    { ...app, permissions: { ...app.permissions, contents: "write" } },
    { ...app, permissions: { ...app.permissions, members: undefined } },
  ]) {
    remote.converted = converted;
    const { body } = await exchange(binding, "manifest", 403);
    await post("setup/convert", body, 409);
    await post("setup/authorize", { binding }, 409);
  }
  remote.converted = app;
  await exchange(binding, "manifest");
  remote.person = { ...owner, type: "Organization" };
  await exchange(binding, "authorize", 403);
  remote.person = owner;
  remote.current = { ...app, owner: { ...owner, type: "Organization" } };
  await exchange(binding, "authorize", 403);
  remote.current = { ...app, owner: { ...owner, id: owner.id + 1 } };
  await exchange(binding, "authorize", 403);
  await post("start_github_login", {}, 503);
  await post("setup/reset", { binding });
  await post("setup/authorize", { binding }, 409);
  assert.equal((await unlock()).app, null);
  assert.deepEqual(await admin(), []);
});

test("clean install resumes, verifies personal GitHub ID, activates once and keeps invitations separate", async (t) => {
  const {
    pool,
    post,
    restart,
    unlock,
    exchange,
    env,
    remote,
    admin,
    safe,
    login,
    ping,
    advance,
    cleanup,
    clock,
  } = await fixture(t);
  const first = await unlock();
  const { result, body } = await exchange(first.binding, "manifest");
  assert.deepEqual(result.app, {
    githubId: owner.id,
    login: owner.login,
    slug: "test-wizard",
    expiresAt: new Date(clock() + 86_400_000).toISOString(),
  });
  await post("setup/convert", body, 409);
  await post("start_github_login", {}, 503);
  await ping(404);
  await assert.rejects(restart({ ...env, TONGQI_SETUP_KEY: secret() }), /Cannot open/);
  await restart();
  const { binding, app } = await unlock();
  assert.deepEqual(app, result.app);
  remote.person = { ...owner, id: owner.id + 1 };
  const mismatch = await exchange(binding, "authorize", 403);
  await post("setup/finish", mismatch.body, 409);
  assert.deepEqual(await admin(), []);
  remote.person = { ...owner, login: "renamed" };
  const { result: auth, body: finish } = await exchange(binding, "authorize");
  assert.equal(auth.username, "renamed");
  await ping();
  await ping(401, secret());
  assert.equal((await post("github_status", {}, 200, origin, auth.token)).admin, true);
  assert.deepEqual(await post("list_hub_admissions", {}, 200, origin, auth.token), {
    users: [],
    repositories: [],
  });
  assert.equal(auth.hubRole, "owner");
  assert.equal(auth.hubAccessMode, "approval");
  assert.equal(auth.onboardingRequired, true);
  await post("setup/finish", finish, 409);
  await post("setup/reset", { binding }, 409);
  await unlock(409);
  await assert.rejects(restart({}), /Cannot open/);
  await assert.rejects(restart(env, legacy), /Cannot combine/);
  await restart({ TONGQI_SETUP_KEY: env.TONGQI_SETUP_KEY });
  assert.deepEqual(await post("setup/status"), { phase: "configured" });
  await ping();
  await unlock(409);
  assert.deepEqual(await post("list_projects", {}, 200, origin, auth.token), { projects: [] });
  remote.person = { ...owner, id: owner.id + 1 };
  assert.equal((await login()).hubRole, "guest");
  await post(
    "set_hub_user",
    { githubId: remote.person.id, ownerId: 79, allow: true },
    200,
    origin,
    auth.token,
  );
  const invited = await login();
  assert.equal((await post("github_status", {}, 200, origin, invited.token)).admin, false);
  remote.person = owner;
  await post("logout", {}, 200, origin, auth.token);
  await post("github_status", {}, 401, origin, auth.token);
  advance(86_400_001);
  await cleanup();
  await restart();
  await unlock(409);
  assert.equal((await login()).userId, auth.userId);
  assert.deepEqual(
    (await admin()).map((r) => r.github_id),
    [owner.id],
  );
  await transaction(pool, async (db) => {
    const row = await db.one<{ stage: string; sealed: string; binding: string | null }>(
      "SELECT * FROM hub_setup",
    );
    assert.equal(row?.stage, "installed");
    assert.equal(row?.binding, null);
    safe(JSON.stringify(row));
    assert.equal((await db.rows("SELECT * FROM github_audit WHERE operation='admin.bootstrap'")).length, 1);
    // Corrupt the authenticated payload deterministically.
    await db.run(
      "UPDATE hub_setup SET sealed=?",
      (row!.sealed[0] === "A" ? "B" : "A") + row!.sealed.slice(1),
    );
  });
  await assert.rejects(restart(), /Cannot open/);
});

test("external configuration and populated databases cannot be reclaimed by setup", async (t) => {
  const { pool, restart, post, env, unlock } = await fixture(t);
  await transaction(pool, (db) => db.run("INSERT INTO users VALUES (?,?,'','')", randomUUID(), "legacy"));
  assert.equal((await post("setup/status")).reason, "existing");
  await unlock(409);
  await restart(env, legacy);
  assert.equal((await post("setup/status")).phase, "configured");
  await unlock(409);
  const { authorizeUrl } = await post("start_github_login");
  assert.equal(new URL(authorizeUrl).searchParams.get("client_id"), legacy.clientId);
  await restart();
  await unlock(409);
});

test("a lost external mount cannot reopen a configured site even before its first login", async (t) => {
  const { restart, post, unlock, admin } = await fixture(t);
  const { binding } = await unlock();
  await restart({}, legacy);
  assert.equal((await post("setup/status")).phase, "configured");
  await restart();
  assert.deepEqual(await post("setup/status"), { phase: "locked", reason: "existing" });
  await unlock(409);
  await post("setup/manifest", { binding }, 409);
  await post("start_github_login", {}, 503);
  assert.deepEqual(await admin(), []);
});

test("cancel, token rotation and restart invalidate stale bindings without extending pending credentials", async (t) => {
  const { pool, post, unlock, env, restart, exchange, advance, cleanup, safe, admin, remote } =
    await fixture(t);
  const { binding } = await unlock();
  await exchange(binding, "manifest");
  const { state } = await post("setup/authorize", { binding });
  await post("setup/cancel", { binding });
  await post("setup/finish", { binding, state, code: secret() }, 401);
  const second = await unlock();
  await restart({ TONGQI_SETUP_KEY: env.TONGQI_SETUP_KEY });
  assert.equal((await post("setup/status")).reason, "keys");
  await post("setup/authorize", { binding: second.binding }, 403);
  await restart();
  await post("setup/authorize", { binding: second.binding }, 401);
  const third = await unlock();
  await restart();
  await post("setup/authorize", { binding: third.binding });
  const token = secret();
  await restart({ ...env, TONGQI_SETUP_TOKEN: token });
  await unlock(401);
  await post("setup/authorize", { binding: third.binding }, 401);
  await restart();
  await post("setup/authorize", { binding: third.binding }, 401);
  await restart({ ...env, TONGQI_SETUP_TOKEN: token });
  const rotated = await post("setup/unlock", { token });
  assert.deepEqual(rotated.app, second.app);
  await post("setup/unlock", { token }, 409, "https://other.example.test", "", {
    host: "other.example.test",
  });
  advance(30 * 60_000);
  await cleanup();
  await post("setup/authorize", { binding: rotated.binding }, 401);
  await transaction(pool, async (db) => {
    const row = await db.one<{ stage: string; binding: string | null }>("SELECT * FROM hub_setup");
    assert.equal(row?.stage, "pending");
    assert.equal(row.binding, null);
    safe(JSON.stringify(row));
  });
  advance(23.5 * 3_600_000 - 4000);
  const last = await post("setup/unlock", { token });
  const auth = await post("setup/authorize", { binding: last.binding });
  assert.equal(auth.validForMs, 4000);
  advance(4000);
  await post("setup/finish", { state: auth.state, code: secret(), binding: last.binding }, 401);
  assert.equal(remote.calls, 1);
  await restart({ ...env, TONGQI_SETUP_TOKEN: token });
  await transaction(pool, async (db) => {
    const row = await db.one<Record<string, unknown>>("SELECT * FROM hub_setup");
    assert.deepEqual(
      { ...row },
      {
        singleton: 1,
        stage: "expired",
        sealed: null,
        pending_until: null,
        origin: null,
        operator_tag: null,
        binding: null,
        expires: null,
        nonce: null,
        deadline: null,
      },
    );
  });
  const expired = await post("setup/unlock", { token });
  assert.equal(expired.expired, true);
  assert.equal(expired.app, null);
  await post("setup/authorize", { binding: expired.binding }, 409);
  await post("start_github_login", {}, 503);
  assert.deepEqual(await admin(), []);
});

test("failed GitHub calls consume the callback and failed login grants roll back activation", async (t) => {
  const { pool, restart, post, unlock, exchange, remote, admin } = await fixture(t);
  const { binding } = await unlock();
  remote.duringExchange = async () => {
    throw Error("synthetic timeout");
  };
  const failed = await exchange(binding, "manifest", 403);
  await post("setup/convert", failed.body, 409);
  remote.duringExchange = undefined;
  await exchange(binding, "manifest");
  remote.duringVerification = async () => {
    throw Error("synthetic interruption");
  };
  const unavailable = await exchange(binding, "authorize", 403);
  await post("setup/finish", unavailable.body, 409);
  remote.duringVerification = undefined;
  await transaction(pool, (db) =>
    db.run("CREATE TRIGGER deny_login BEFORE INSERT ON login_grants BEGIN SELECT RAISE(ABORT, 'test'); END"),
  );
  const aborted = await exchange(binding, "authorize", 500);
  await post("setup/finish", aborted.body, 409);
  await post("start_github_login", {}, 503);
  assert.deepEqual(await admin(), []);
  await transaction(pool, async (db) => {
    for (const table of ["users", "github_users", "credentials", "github_audit"])
      assert.deepEqual(await db.rows("SELECT * FROM " + table), []);
    assert.ok(await db.one("SELECT 1 FROM hub_setup WHERE stage='pending'"));
    await db.run("DROP TRIGGER deny_login");
  });
  await restart();
  await exchange((await unlock()).binding, "authorize");
  assert.equal((await admin())[0].github_id, owner.id);
  assert.equal(remote.exchanges, 2);
});

test("another unlock or a session expiry during verification prevents a late commit", async (t) => {
  const { post, unlock, exchange, remote, advance, admin } = await fixture(t);
  const { binding } = await unlock();
  await exchange(binding, "manifest");
  remote.duringVerification = async () => {
    await unlock();
  };
  await exchange(binding, "authorize", 401);
  const retry = await unlock();
  advance(30 * 60_000 - 5000);
  remote.duringVerification = async () => {
    advance(5000);
  };
  await exchange(retry.binding, "authorize", 401);
  await post("start_github_login", {}, 503);
  assert.deepEqual(await admin(), []);
  remote.duringVerification = undefined;
  await exchange((await unlock()).binding, "authorize");
  assert.equal((await admin())[0].github_id, owner.id);
});

test("a configured site keeps its original admin, repository approvals and invitations on restart", async (t) => {
  const { restart, remote, login, post, unlock, env, admin } = await fixture(t);
  remote.current = { ...remote.current, id: legacy.appId, slug: legacy.slug, client_id: legacy.clientId };
  await restart({}, legacy);
  const visitor = { ...owner, id: owner.id + 1 };
  remote.person = visitor;
  assert.equal((await login()).hubRole, "guest");
  remote.person = owner;
  const account = await login();
  const invitation = { ownerId: 41, githubId: visitor.id };
  const repo = { ownerId: 41, installationId: 42, repoId: 43 };
  await post("set_hub_user", { ...invitation, allow: true }, 200, origin, account.token);
  await post("set_hub_repository", { ...repo, allow: true }, 200, origin, account.token);
  await assert.rejects(restart(env, { ...legacy, appId: 101 }), /does not match/);
  await restart(env, { ...legacy, bootstrapId: visitor.id });
  await unlock(409);
  const policy = await post("list_hub_admissions", {}, 200, origin, account.token);
  assert.deepEqual(policy.users, [invitation]);
  assert.deepEqual(policy.repositories, [repo]);
  remote.person = visitor;
  const member = await login();
  await post("list_hub_admissions", {}, 403, origin, member.token);
  assert.deepEqual(await post("list_projects", {}, 200, origin, member.token), { projects: [] });
  remote.person = owner;
  assert.equal((await login()).userId, account.userId);
  assert.deepEqual(
    (await admin()).map((row) => row.github_id),
    [owner.id],
  );
});
