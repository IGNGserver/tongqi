// Exercise the deployed Web entry point with an empty disposable MySQL database.
// The Hub's only outbound transport is a synthetic GitHub implementation.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import path from "node:path";
import { chromium } from "playwright-core";
import { server } from "../../server/http.ts";
import { setup } from "../../server/setup.ts";
import { temporaryDatabase } from "../../../tests/mysql.ts";

const secret = () => randomBytes(32).toString("hex");
const evidenceDir = process.env.TONGQI_EVIDENCE_DIR ? path.resolve(process.env.TONGQI_EVIDENCE_DIR) : null;
if (evidenceDir) fs.mkdirSync(evidenceDir, { recursive: true });
const env = { TONGQI_SETUP_TOKEN: secret(), TONGQI_SETUP_KEY: secret() };
const owner = { id: 734, login: "fixture-registrant", type: "User" };
// Additional synthetic GitHub identities for the access-model browser flow.
const guestActor = { id: 9001, login: "fixture-guest", type: "User" };
const adminActor = { id: 9002, login: "fixture-admin", type: "User" };
const memberActor = { id: 9003, login: "fixture-member", type: "User" };
const app = {
  id: 857,
  slug: "fixture-tongqi",
  owner,
  client_id: secret(),
  permissions: {
    metadata: "read",
    members: "read",
    pull_requests: "read",
    actions: "read",
    checks: "read",
    statuses: "read",
  },
};
const credentials = {
  client_secret: secret(),
  webhook_secret: secret(),
  pem: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs1",
    format: "pem",
  }),
};
// Synthetic GitHub App installations/repos so the real backend verifies repo
// ownership/admin and binds repos through the shipped web UI.
const syntheticInstallations = {
  9901: {
    id: 9901,
    app_id: app.id,
    account: { id: owner.id, login: owner.login, type: "User" },
    suspended_at: null,
    permissions: app.permissions,
  },
  9902: {
    id: 9902,
    app_id: app.id,
    account: { id: memberActor.id, login: memberActor.login, type: "User" },
    suspended_at: null,
    permissions: app.permissions,
  },
};
const syntheticRepos = {
  7001: {
    id: 7001,
    full_name: "fixture-org/demo-repo",
    owner: { id: owner.id },
    installationId: 9901,
    adminId: owner.id,
  },
  7002: {
    id: 7002,
    full_name: "fixture-org/second-repo",
    owner: { id: memberActor.id },
    installationId: 9902,
    adminId: memberActor.id,
  },
};
const access = secret();
const sensitive = [
  ...Object.values(env),
  credentials.client_secret,
  credentials.webhook_secret,
  "PRIVATE KEY",
  access,
];
let actor = { ...owner, id: 735 }; // Same login string is insufficient.
let conversion, authorization, challenge;
async function send(url, options) {
  const { origin, pathname } = new URL(url);
  assert.equal(options.redirect, "error");
  if (origin === "https://github.com" && pathname === "/login/oauth/access_token") {
    const body = JSON.parse(options.body);
    assert.ok(
      authorization && body.code === authorization && body.client_secret === credentials.client_secret,
    );
    assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"), challenge);
    authorization = null;
    return Response.json({ access_token: access });
  }
  assert.equal(origin, "https://api.github.com");
  if (conversion && pathname === "/app-manifests/" + conversion + "/conversions") {
    assert.equal(options.method, "POST");
    conversion = null;
    return Response.json({ ...app, ...credentials }, { status: 201 });
  }
  if (pathname === "/app") return Response.json(app);
  if (pathname === "/user") {
    assert.ok(new Headers(options.headers).get("authorization") === "Bearer " + access);
    return Response.json(actor);
  }
  const installMatch = /^\/app\/installations\/(\d+)$/.exec(pathname);
  if (installMatch) {
    const installation = syntheticInstallations[Number(installMatch[1])];
    assert.ok(installation, "Synthetic installation must exist");
    return Response.json(installation);
  }
  const tokenMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(pathname);
  if (tokenMatch && options.method === "POST") {
    const installation = syntheticInstallations[Number(tokenMatch[1])];
    assert.ok(installation, "Synthetic installation must exist");
    return Response.json({
      token: "ghs_install_" + installation.id + "_synthetic",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      permissions: { metadata: "read" },
    });
  }
  if (pathname === "/installation/repositories") {
    const auth = new Headers(options.headers).get("authorization") ?? "";
    const match = /^Bearer ghs_install_(\d+)_synthetic$/.exec(auth);
    assert.ok(match, "Synthetic installation token expected");
    const repos = Object.values(syntheticRepos).filter(
      (r) => r.installationId === Number(match[1]),
    );
    return Response.json({
      total_count: repos.length,
      repositories: repos.map((r) => ({ id: r.id, full_name: r.full_name, owner: r.owner })),
    });
  }
  const collaboratorMatch = /^\/repos\/([^/]+)\/([^/]+)\/collaborators$/.exec(pathname);
  if (collaboratorMatch) {
    const full = (collaboratorMatch[1] + "/" + collaboratorMatch[2]).toLowerCase();
    const repo = Object.values(syntheticRepos).find((r) => r.full_name === full);
    assert.ok(repo, "Synthetic repository must exist");
    return Response.json([
      {
        id: repo.adminId,
        permissions: { admin: true, maintain: true, push: true, triage: true, pull: true },
      },
    ]);
  }
  const repoMatch = /^\/repos\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (repoMatch) {
    const full = (repoMatch[1] + "/" + repoMatch[2]).toLowerCase();
    const repo = Object.values(syntheticRepos).find((r) => r.full_name === full);
    assert.ok(repo, "Synthetic repository must exist");
    return Response.json({ id: repo.id, full_name: repo.full_name, owner: repo.owner });
  }
  if (["/app/installations", "/app/installation-requests"].includes(pathname)) return Response.json([]);
  throw Error("Unexpected GitHub operation");
}

const listen = async (server, port = 0) => {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return "127.0.0.1:" + server.address().port;
};

// Reuse Compose's Web image in CI. A standalone run may use an existing Next build.
function startWeb(api) {
  const image = process.argv[2];
  const settings = { HOSTNAME: "127.0.0.1", PORT: "0", TONGQI_API_ORIGIN: api, NODE_ENV: "production" };
  const stdio = ["ignore", "pipe", "pipe"];
  if (image) {
    assert.match(image, /^(sha256:)?[0-9a-f]{12,64}$/);
    return spawn(
      "docker",
      [
        "run",
        "--rm",
        "--init",
        "--network",
        "host",
        ...Object.entries(settings).flatMap(([k, v]) => ["-e", k + "=" + v]),
        image,
      ],
      { stdio },
    );
  }
  return spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: { ...settings, NEXT_TELEMETRY_DISABLED: "1", PATH: process.env.PATH },
    stdio,
  });
}

const db = await temporaryDatabase();
let hub, web, tls, browser;
let phase = "startup";
try {
  // Recreate the Hub on the original port so the browser and Web proxy keep
  // the same origin, but only MySQL and the operator's environment survive.
  const restart = async (settings) => {
    const port = hub?.http.address().port;
    await hub?.close();
    hub = server(db.pool, Date.now, undefined, await setup(db.pool, Date.now, send, settings));
    return listen(hub.http, port);
  };
  web = startWeb("http://" + (await restart(env)));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Web startup timeout")), 30000);
    web.once("exit", () => {
      clearTimeout(timer);
      reject(Error("Web exited"));
    });
    web.stdout.on("data", (chunk) => {
      const match = /listening on port (\d+)/.exec(String(chunk));
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  phase = "root cache policy";
  const root = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(root.status, 200);
  const cacheControl = root.headers.get("cache-control") ?? "";
  await root.text();
  // The shell references build-specific chunk hashes. Caching it across a
  // release leaves browsers and proxies stuck on missing old chunks.
  assert.match(cacheControl, /(?:^|,)\s*no-store(?:\s*,|$)/i, cacheControl);
  assert.doesNotMatch(cacheControl, /s-maxage/i, cacheControl);
  // Terminate HTTPS on loopback like an operator's reverse proxy. No key files.
  const pair = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-days",
      "1",
      "-keyout",
      "-",
      "-out",
      "-",
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  tls = createServer({ key: pair, cert: pair }, (req, res) => {
    const upstream = request(
      {
        hostname: "127.0.0.1",
        port,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  const origin = "https://" + (await listen(tls));
  app.external_url = origin;
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: "block" });
  const logs = [];
  context.on("console", (msg) => logs.push(msg.text()));
  web.stdout.on("data", (chunk) => logs.push(String(chunk)));
  web.stderr.on("data", (chunk) => logs.push(String(chunk)));
  let denyRegistration = true;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === origin) return route.continue();
    if (url.origin !== "https://github.com") return route.abort();
    const query = url.searchParams;
    const code = secret().slice(0, 20);
    let target;
    if (url.pathname === "/settings/apps/new" && req.method() === "POST") {
      const manifest = JSON.parse(new URLSearchParams(req.postData()).get("manifest"));
      if (
        manifest.redirect_url !== origin + "/github/manifest" ||
        manifest.callback_urls[0] !== origin + "/github/callback"
      )
        return route.abort();
      target = manifest.redirect_url;
      if (denyRegistration) {
        denyRegistration = false;
        const cancel = new URLSearchParams({ state: query.get("state"), error: "access_denied" });
        sensitive.push(query.get("state"));
        return route.fulfill({ status: 303, headers: { location: target + "?" + cancel } });
      }
      conversion = code;
    } else if (url.pathname === "/login/oauth/authorize") {
      target = query.get("redirect_uri");
      if (target !== origin + "/github/callback") return route.abort();
      authorization = code;
      challenge = query.get("code_challenge");
    } else return route.abort();
    sensitive.push(code, query.get("state"));
    const callback = target + "?" + new URLSearchParams({ code, state: query.get("state") });
    return route.fulfill({ status: 303, headers: { location: callback } });
  });

  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("dialog", (dialog) => void dialog.accept());
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const checkStorage = async () => {
    const data = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    for (const value of sensitive) assert.ok(!data.includes(value));
  };
  const pageToken = () =>
    page.evaluate(() => JSON.parse(sessionStorage.getItem("tongqi.web.userAuth.v1")).token);
  const issuedTokens = [];
  const pageUrls = [];
  page.on("request", (req) => pageUrls.push(req.url()));
  const rest = async (method, pathname, token, body) => {
    // Talk to the real Hub over plain loopback HTTP (the browser uses the HTTPS proxy).
    const apiBase = "http://127.0.0.1:" + hub.http.address().port;
    const response = await fetch(apiBase + pathname, {
      method,
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data };
  };
  const expectRestError = async (method, pathname, token, body, status, code) => {
    const result = await rest(method, pathname, token, body);
    assert.equal(
      result.status,
      status,
      `${method} ${pathname}: expected ${status}, got ${result.status} ${JSON.stringify(result.data)}`,
    );
    assert.equal(
      result.data?.error?.code,
      code,
      `${method} ${pathname}: expected ${code}, got ${JSON.stringify(result.data)}`,
    );
  };
  const signOut = async () => {
    const loggedOut = page.waitForResponse(origin + "/v1/logout");
    await page.getByTestId("user-menu-trigger").click();
    await page.getByTestId("user-menu-signout").click();
    assert.equal((await loggedOut).status(), 200);
    await button("使用 GitHub 登录").waitFor();
  };
  const signIn = async (who, expectedRole) => {
    actor = who;
    await button("使用 GitHub 登录").click();
    await page.getByTestId("panel-home").waitFor();
    if (expectedRole) await page.getByTestId("hub-role-badge").filter({ hasText: expectedRole }).waitFor();
    const token = await pageToken();
    issuedTokens.push(token);
    return token;
  };
  const selectTqOption = async (trigger, optionText) => {
    await trigger.click();
    await page.getByRole("listbox").getByRole("option", { name: optionText }).first().click();
  };
  const waitForRepoCard = async (fullName, expectedReason) => {
    await page.getByTestId(`sidebar-repo-${fullName}`).waitFor();
    await page.getByTestId(`sidebar-repo-${fullName}`).click();
    await page.getByTestId("repo-access-reason-badge").filter({ hasText: expectedReason }).waitFor();
  };
  const navLabels = async (expected) => {
    for (const [navId, label] of expected) {
      await page.getByTestId(navId).waitFor();
      assert.ok((await page.getByTestId(navId).innerText()).includes(label), `nav ${navId} should be ${label}`);
    }
  };
  const shot = async (name, fullPage = false) => {
    if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, name + ".png"), fullPage });
  };
  phase = "first open";
  await page.goto(origin);
  await page
    .getByText(/欢迎使用同契/)
    .first()
    .waitFor();
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2));
  await page.setViewportSize({ width: 1280, height: 860 });
  phase = "operator challenge";
  const password = page.getByLabel(/安装口令/);
  const unlock = async () => {
    const response = page.waitForResponse(origin + "/v1/setup/unlock");
    await password.fill(env.TONGQI_SETUP_TOKEN);
    await button("验证并继续").click();
    const result = await (await response).json();
    assert.ok(typeof result.binding === "string");
    sensitive.push(result.binding);
    return result;
  };
  await password.fill(secret());
  await button("验证并继续").click();
  await page.getByRole("alert").filter({ hasText: /安装口令无效/ }).waitFor();
  assert.equal(await password.inputValue(), "");
  assert.equal((await unlock()).app, null);
  await button("上一步").click();
  assert.equal((await unlock()).app, null);
  phase = "cancelled registration and organization rejection";
  await button("前往 GitHub 注册").click();
  await page.getByText(/已取消或超时/).waitFor();
  owner.type = "Organization";
  await button("前往 GitHub 注册").click();
  await page.getByText(/无法验证应用/).waitFor();
  assert.equal((await db.pool.query("SELECT sealed FROM hub_setup"))[0][0].sealed, null);
  owner.type = "User";
  phase = "manifest and callback";
  await button("前往 GitHub 注册").click();
  await page
    .getByText(/@fixture-registrant/)
    .first()
    .waitFor();
  const deadline = await page.locator("time").getAttribute("datetime");
  assert.ok(Date.parse(deadline) > Date.now());
  await checkStorage();
  phase = "resume pending registration after restart";
  await restart(env);
  await page.reload();
  const resumed = (await unlock()).app;
  assert.equal(resumed.githubId, owner.id);
  assert.equal(resumed.expiresAt, deadline);
  await page
    .getByText(/@fixture-registrant/)
    .first()
    .waitFor();
  phase = "account mismatch";
  await button("验证 GitHub 账号").click();
  await page.getByRole("alert").filter({ hasText: /未能核对注册身份/ }).waitFor();
  const admin = async () => (await db.pool.query("SELECT github_id FROM github_hub_admin"))[0];
  assert.equal((await admin()).length, 0);
  actor = owner;
  phase = "verified owner";
  await button("验证 GitHub 账号").click();
  await page.getByTestId("access-mode-option-approval").click();
  await page.getByTestId("setup-enter-btn").click();
  await page.getByTestId("panel-home").waitFor();
  await page.getByTestId("hub-role-badge").filter({ hasText: "站长" }).waitFor();
  await page.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
  await page.getByTestId("nav-home").waitFor();
  await page.getByTestId("nav-usage").waitFor();
  await page.getByTestId("nav-my-repos").waitFor();
  await page.getByTestId("nav-site-admin").waitFor();
  assert.deepEqual(
    (await admin()).map((row) => row.github_id),
    [owner.id],
  );
  await checkStorage();
  phase = "restart without operator token";
  await restart({ TONGQI_SETUP_KEY: env.TONGQI_SETUP_KEY });
  await page.reload();
  await page.getByTestId("panel-home").waitFor();
  await checkStorage();
  phase = "normal GitHub login";
  const loggedOut = page.waitForResponse(origin + "/v1/logout");
  await page.getByTestId("user-menu-trigger").click();
  await page.getByTestId("user-menu-signout").click();
  assert.equal((await loggedOut).status(), 200);
  actor = { ...owner, id: 735 };
  await button("使用 GitHub 登录").click();
  // Step 2 keeps OAuth open for authenticated GitHub identities. An account
  // without repository grants still reaches the dashboard with an empty state.
  await page.getByTestId("home-empty-state").waitFor();
  await page.getByTestId("hub-role-badge").filter({ hasText: "访客" }).waitFor();
  const guestLoggedOut = page.waitForResponse(origin + "/v1/logout");
  await page.getByTestId("user-menu-trigger").click();
  await page.getByTestId("user-menu-signout").click();
  assert.equal((await guestLoggedOut).status(), 200);
  actor = owner;
  await button("使用 GitHub 登录").click();
  await page.getByTestId("user-menu-trigger").waitFor();
  assert.deepEqual(
    (await admin()).map((row) => row.github_id),
    [owner.id],
  );
  // ---- Access model on the real server + MySQL + shipped web build ----
  phase = "approval guest empty state and role gating";
  await signOut();
  const guestTokenApproval = await signIn(guestActor, "访客");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
  await page.getByTestId("home-empty-state").waitFor();
  assert.equal(await page.getByTestId("empty-add-repo-btn").count(), 0, "guest must not see add-repo CTA");
  await navLabels([
    ["nav-home", "工作台"],
    ["nav-usage", "使用设置"],
  ]);
  assert.equal(await page.getByTestId("nav-my-repos").count(), 0, "guest nav must omit 我的仓库");
  assert.equal(await page.getByTestId("nav-site-admin").count(), 0, "guest nav must omit 站点管理");
  assert.equal(await page.getByRole("button", { name: "使用 GitHub 登录" }).count(), 0, "guest must not be redirected to login");
  assert.equal(new URL(page.url()).search, "");
  assert.ok((await page.getByTestId("home-empty-state").innerText()).includes("审批模式"));
  await expectRestError(
    "POST",
    "/v1/my/repos",
    guestTokenApproval,
    { repo: "fixture-org/nope", installationId: 9901, repositoryId: 7999, requestId: randomUUID() },
    403,
    "MODE_REPO_ADD_FORBIDDEN",
  );
  await expectRestError("GET", "/v1/site/users", guestTokenApproval, undefined, 403, "SITE_ADMIN_REQUIRED");
  await expectRestError(
    "PATCH",
    "/v1/site/access-mode",
    guestTokenApproval,
    { mode: "public", requestId: randomUUID() },
    403,
    "SITE_ADMIN_REQUIRED",
  );
  await expectRestError(
    "POST",
    "/v1/site/ownership/transfer",
    guestTokenApproval,
    { targetUserId: randomUUID(), requestId: randomUUID() },
    403,
    "OWNER_REQUIRED",
  );
  const guestReposApproval = await rest("GET", "/v1/repos", guestTokenApproval);
  assert.equal(guestReposApproval.status, 200);
  assert.deepEqual(guestReposApproval.data.repos, []);
  assert.equal(guestReposApproval.data.emptyState.show, true);
  assert.equal(guestReposApproval.data.emptyState.code, "NO_AUTHORIZED_REPOS");
  // 375px mobile light/dark empty state with zero horizontal overflow.
  await page.setViewportSize({ width: 375, height: 812 });
  for (const [themeName, radio] of [
    ["light", /浅色模式/],
    ["dark", /深色模式/],
  ]) {
    await page.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: radio }).click();
    await page.waitForFunction((t) => document.documentElement.dataset.theme === t, themeName);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2),
      `guest 375 overflow ${themeName}`,
    );
    await shot(`e2e-install-guest-empty-${themeName}-375`);
  }
  await page.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();
  await page.setViewportSize({ width: 1280, height: 860 });
  await checkStorage();

  phase = "approval implicit guest and owner-promoted hub_admin";
  await signOut();
  const adminGuestToken = await signIn(adminActor, "访客");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
  await page.getByTestId("home-empty-state").waitFor();
  await expectRestError("GET", "/v1/site/users", adminGuestToken, undefined, 403, "SITE_ADMIN_REQUIRED");
  await expectRestError(
    "PATCH",
    "/v1/site/access-mode",
    adminGuestToken,
    { mode: "private", requestId: randomUUID() },
    403,
    "SITE_ADMIN_REQUIRED",
  );
  await checkStorage();
  await signOut();
  const ownerToken = await signIn(owner, "站长");
  await page.getByTestId("nav-site-admin").click();
  await page.getByTestId("panel-site-admin").waitFor();
  await page.getByTestId("site-tab-users").click();
  await page.getByTestId("owner-role-locked").filter({ hasText: "站长" }).waitFor();
  const adminPendingRow = page.getByTestId("site-user-row").filter({ hasText: "@fixture-admin" });
  await adminPendingRow.waitFor();
  await selectTqOption(adminPendingRow.getByTestId("site-user-role-select"), "中枢管理员");
  await page.getByText("已将 @fixture-admin 的中枢角色更新为「中枢管理员」。").waitFor();
  const promoted = await rest("GET", "/v1/site/users?q=fixture-admin", ownerToken);
  assert.equal(promoted.data.users.find((u) => u.login === "fixture-admin").hubRole, "hub_admin");
  await signOut();

  phase = "hub_admin nav gating, owner-only guards and private mode";
  const adminToken = await signIn(adminActor, "中枢管理员");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
  await page.getByTestId("home-empty-state").waitFor();
  await navLabels([
    ["nav-home", "工作台"],
    ["nav-usage", "使用设置"],
    ["nav-my-repos", "我的仓库"],
    ["nav-site-admin", "站点管理"],
  ]);
  await page.getByTestId("nav-site-admin").click();
  await page.getByTestId("panel-site-admin").waitFor();
  await page.getByTestId("site-tab-mode").waitFor();
  await page.getByTestId("site-tab-users").waitFor();
  await page.getByTestId("site-tab-migration").waitFor();
  assert.equal(await page.getByTestId("site-tab-owner").count(), 0, "hub_admin must not see owner-only tab");
  assert.equal(await page.getByTestId("ownership-transfer-card").count(), 0, "hub_admin must not see transfer UI");
  await page.getByTestId("site-tab-users").click();
  await page.getByTestId("owner-role-locked").filter({ hasText: "站长" }).waitFor();
  assert.equal(await page.getByTestId("owner-role-locked").count(), 1, "owner row must be unique");
  const lockedOwnerRow = page.getByTestId("site-user-row").filter({ hasText: "ID " + owner.id });
  await lockedOwnerRow.waitFor();
  assert.equal(await lockedOwnerRow.getByTestId("owner-role-locked").count(), 1);
  assert.equal(await lockedOwnerRow.getByTestId("site-user-role-select").count(), 0, "owner row must have no role select");
  assert.equal(await lockedOwnerRow.getByTestId("site-user-status-btn").count(), 0, "owner row must have no disable button");
  assert.equal(await lockedOwnerRow.getByRole("button").count(), 0, "owner row must expose no demote/disable/delete actions");
  assert.ok((await lockedOwnerRow.innerText()).includes("不可停用"));
  const usersList = (await rest("GET", "/v1/site/users", adminToken)).data.users;
  const ownerUserId = usersList.find((u) => u.githubId === owner.id).userId;
  assert.equal(usersList.filter((u) => u.hubRole === "owner").length, 1, "owner must be unique");
  await expectRestError("PATCH", `/v1/site/users/${ownerUserId}/role`, adminToken, { role: "guest", requestId: randomUUID() }, 400, "OWNER_DEMOTION_FORBIDDEN");
  await expectRestError("PATCH", `/v1/site/users/${ownerUserId}/status`, adminToken, { enabled: false, requestId: randomUUID() }, 400, "OWNER_DISABLE_FORBIDDEN");
  await expectRestError("DELETE", `/v1/site/users/${ownerUserId}`, adminToken, { requestId: randomUUID() }, 400, "OWNER_DELETE_FORBIDDEN");
  await expectRestError("POST", "/v1/site/ownership/transfer", adminToken, { targetUserId: ownerUserId, requestId: randomUUID() }, 403, "OWNER_REQUIRED");
  await expectRestError("GET", "/v1/site/settings", adminToken, undefined, 403, "OWNER_REQUIRED");
  await expectRestError("POST", "/v1/site/migration/cutover", adminToken, { requestId: randomUUID() }, 403, "OWNER_REQUIRED");
  const adminMe = (await rest("GET", "/v1/session", adminToken)).data.user;
  const selfPromote = await rest("PATCH", `/v1/site/users/${adminMe.userId}/role`, adminToken, { role: "owner", requestId: randomUUID() });
  assert.equal(selfPromote.status, 400);
  assert.equal(selfPromote.data.error.code, "INVALID");
  await shot("e2e-install-hubadmin-users");
  // hub_admin switches approval -> private through 站点管理 UI.
  await page.getByTestId("site-tab-mode").click();
  await page.getByTestId("access-mode-option-private").click();
  await page.getByTestId("save-site-mode-btn").click();
  await page.getByText(/已切换为「纯私有」/).waitFor();
  await page.getByTestId("nav-home").click();
  await page.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
  await page.getByTestId("home-empty-state").waitFor();
  assert.ok((await page.getByTestId("home-empty-state").innerText()).includes("仅站长可绑定新仓库"));
  await page.getByTestId("nav-my-repos").click();
  await page.getByTestId("panel-my-repos").waitFor();
  await page.getByText("当前模式下你不能绑定新仓库").waitFor();
  assert.equal(await page.getByTestId("toggle-bind-stepper-btn").count(), 0, "hub_admin must not get bind button in private");
  await expectRestError("POST", "/v1/my/repos", adminToken, { repo: "fixture-org/admin-attempt", installationId: 9901, repositoryId: 7998, requestId: randomUUID() }, 403, "MODE_REPO_ADD_FORBIDDEN");
  assert.equal((await rest("GET", "/v1/session", adminToken)).data.capabilities.canAddRepo, false);
  await shot("e2e-install-hubadmin-private-my-repos");
  await checkStorage();
  await signOut();

  phase = "private mode: owner-only binding and owner overlay";
  const ownerToken1 = await signIn(owner, "站长");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
  await page.getByTestId("home-empty-state").waitFor();
  await page.getByTestId("nav-my-repos").click();
  await page.getByTestId("panel-my-repos").waitFor();
  await page.getByTestId("toggle-bind-stepper-btn").waitFor();
  await page.getByTestId("toggle-bind-stepper-btn").click();
  await page.getByTestId("bind-repo-stepper").waitFor();
  await page.getByTestId("bind-repo-name-input").fill("fixture-org/demo-repo");
  await page.getByTestId("bind-install-id-input").fill("9901");
  await page.getByTestId("bind-repo-id-input").fill("7001");
  await page.getByTestId("bind-repo-submit-btn").click();
  await page.getByTestId("my-repo-item").filter({ hasText: "fixture-org/demo-repo" }).waitFor({ timeout: 15000 });
  await page.getByTestId("repo-precedence-banner").waitFor();
  assert.ok((await page.getByTestId("repo-precedence-banner").innerText()).includes("黑名单 > 白名单 > 最低角色层级"));
  await selectTqOption(page.getByTestId("repo-min-role-select"), "仅站长");
  await page.getByTestId("save-repo-policy-btn").click();
  await page.getByText(/已更新最低角色层级为「仅站长」/).waitFor();
  await page.getByTestId("nav-home").click();
  await waitForRepoCard("fixture-org/demo-repo", "仓库所有者/管理员");
  const ownerRepos = (await rest("GET", "/v1/repos", ownerToken1)).data.repos;
  assert.equal(ownerRepos.length, 1);
  assert.equal(ownerRepos[0].fullName, "fixture-org/demo-repo");
  assert.equal(ownerRepos[0].hubAccess.allowed, true);
  assert.equal(ownerRepos[0].hubAccess.reason, "REPO_OWNER_OR_ADMIN");
  const demoProjectId = ownerRepos[0].projectId;
  // The installation stack persists per-user preferences in its disposable database.
  const ownerNote = "仓库关注点".repeat(24);
  const headerPin = page.getByTestId("header-repo-pin-btn");
  const sidePin = page.getByTestId("repo-pin-btn-fixture-org/demo-repo");
  const sidebarItem = page.getByTestId("sidebar-repo-fixture-org/demo-repo");
  const writePreference = async (action) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/v1/repos/" + demoProjectId + "/prefs")
        && r.request().method() === "PUT"),
      action()
    ]);
    assert.equal(response.status(), 200);
  };
  await writePreference(() => headerPin.click());
  assert.equal(await sidePin.getAttribute("aria-pressed"), "true");
  await page.getByTestId("repo-remark-btn-fixture-org/demo-repo").click();
  const note = page.getByLabel("仓库个人备注");
  await note.fill(ownerNote);
  await writePreference(() => note.press("Enter"));
  await page.reload();
  await sidebarItem.getByText(ownerNote, { exact: true }).waitFor();
  await headerPin.waitFor();
  assert.equal(await headerPin.getAttribute("aria-pressed"), "true");
  assert.equal((await rest("GET", "/v1/repos/" + demoProjectId, ownerToken1)).status, 200);
  await shot("e2e-install-owner-private-home");
  await checkStorage();
  await signOut();

  phase = "private mode: raised min_role denies hub_admin";
  const adminToken2 = await signIn(adminActor, "中枢管理员");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
  await page.getByTestId("home-empty-state").waitFor();
  assert.deepEqual((await rest("GET", "/v1/repos", adminToken2)).data.repos, []);
  await expectRestError("GET", "/v1/repos/" + demoProjectId, adminToken2, undefined, 403, "REPO_ACCESS_DENIED");
  await signOut();

  phase = "private mode: lower min_role and whitelist guest";
  await signIn(owner, "站长");
  await page.getByTestId("panel-home").waitFor();
  await page.getByTestId("nav-my-repos").click();
  await page.getByTestId("panel-my-repos").waitFor();
  await page.getByTestId("my-repo-item").filter({ hasText: "fixture-org/demo-repo" }).click();
  await page.getByTestId("repo-policy-editor").getByText("fixture-org/demo-repo").first().waitFor();
  await selectTqOption(page.getByTestId("repo-min-role-select"), "普通用户及以上");
  await page.getByTestId("save-repo-policy-btn").click();
  await page.getByText(/已更新最低角色层级为「普通用户及以上」/).waitFor();
  await page.getByTestId("allowlist-tab-whitelist").click();
  await page.getByTestId("allowlist-github-id-input").fill(String(guestActor.id));
  await page.getByTestId("allowlist-add-btn").click();
  await page.getByText(`已将 GitHub ID ${guestActor.id} 加入白名单`).waitFor();
  await page.getByTestId("allowlist-entry-row").filter({ hasText: "@fixture-guest" }).waitFor();
  await signOut();

  phase = "private mode: whitelisted guest sees repo in 首页";
  const guestTokenPrivate = await signIn(guestActor, "访客");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
  await waitForRepoCard("fixture-org/demo-repo", "白名单授权");
  assert.equal(await headerPin.getAttribute("aria-pressed"), "false");
  assert.equal(await sidebarItem.getByText(ownerNote).count(), 0);
  assert.equal(await page.getByTestId("home-empty-state").count(), 0);
  await navLabels([
    ["nav-home", "工作台"],
    ["nav-usage", "使用设置"],
  ]);
  assert.equal(await page.getByTestId("nav-my-repos").count(), 0);
  assert.equal(await page.getByTestId("nav-site-admin").count(), 0);
  const guestReposPrivate = await rest("GET", "/v1/repos", guestTokenPrivate);
  assert.equal(guestReposPrivate.data.repos.length, 1);
  assert.equal(guestReposPrivate.data.repos[0].fullName, "fixture-org/demo-repo");
  assert.equal(guestReposPrivate.data.repos[0].hubAccess.allowed, true);
  assert.equal(guestReposPrivate.data.repos[0].hubAccess.reason, "REPO_WHITELISTED");
  assert.equal((await rest("GET", "/v1/repos/" + demoProjectId, guestTokenPrivate)).status, 200);
  const guestUsagePrivate = await rest("GET", "/v1/settings/usage", guestTokenPrivate);
  assert.ok(guestUsagePrivate.data.effectiveRepos.some((r) => r.fullName === "fixture-org/demo-repo" && r.reason === "REPO_WHITELISTED"));
  await shot("e2e-install-guest-whitelisted-private");
  await checkStorage();
  await signOut();

  phase = "private mode: blacklist beats whitelist; owner overlay beats blacklist";
  await signIn(owner, "站长");
  await sidebarItem.getByText(ownerNote, { exact: true }).waitFor();
  await page.getByTestId("header-repo-remark-btn").click();
  await writePreference(() => button("清空").click());
  await note.waitFor({ state: "hidden" });
  await writePreference(() => sidePin.click());
  await page.reload();
  await headerPin.waitFor();
  assert.equal(await headerPin.getAttribute("aria-pressed"), "false");
  assert.equal(await sidebarItem.getByText(ownerNote).count(), 0);
  await page.getByTestId("panel-home").waitFor();
  await page.getByTestId("nav-my-repos").click();
  await page.getByTestId("panel-my-repos").waitFor();
  await page.getByTestId("my-repo-item").filter({ hasText: "fixture-org/demo-repo" }).click();
  await page.getByTestId("repo-policy-editor").getByText("fixture-org/demo-repo").first().waitFor();
  await page.getByTestId("allowlist-tab-blacklist").click();
  await page.getByTestId("allowlist-github-id-input").fill(String(guestActor.id));
  await page.getByTestId("allowlist-add-btn").click();
  await page.getByText(`已将 GitHub ID ${guestActor.id} 加入黑名单`).waitFor();
  await page.getByTestId("allowlist-entry-row").filter({ hasText: "@fixture-guest" }).waitFor();
  await page.getByTestId("allowlist-github-id-input").fill(String(owner.id));
  await page.getByTestId("allowlist-add-btn").click();
  await page.getByText(`已将 GitHub ID ${owner.id} 加入黑名单`).waitFor();
  await page.getByTestId("allowlist-entry-row").filter({ hasText: "ID " + owner.id }).waitFor();
  // Repo owner keeps access despite self-blacklist + min_role=user.
  await page.getByTestId("nav-home").click();
  await waitForRepoCard("fixture-org/demo-repo", "仓库所有者/管理员");
  await shot("e2e-install-owner-overlay-blacklisted");
  await signOut();
  const guestTokenBlacklisted = await signIn(guestActor, "访客");
  await page.getByTestId("home-empty-state").waitFor();
  assert.equal(await page.getByTestId("sidebar-repo-fixture-org/demo-repo").count(), 0, "blacklisted guest must not see repo in sidebar");
  const guestReposBlacklisted = await rest("GET", "/v1/repos", guestTokenBlacklisted);
  assert.deepEqual(guestReposBlacklisted.data.repos, []);
  assert.equal(guestReposBlacklisted.data.emptyState.show, true);
  await expectRestError("GET", "/v1/repos/" + demoProjectId, guestTokenBlacklisted, undefined, 403, "REPO_ACCESS_DENIED");
  assert.deepEqual((await rest("GET", "/v1/settings/usage", guestTokenBlacklisted)).data.effectiveRepos, []);
  await signOut();
  // Cleanup: remove owner + guest from the blacklist via repo-owner UI.
  await signIn(owner, "站长");
  await page.getByTestId("panel-home").waitFor();
  await page.getByTestId("nav-my-repos").click();
  await page.getByTestId("panel-my-repos").waitFor();
  await page.getByTestId("my-repo-item").filter({ hasText: "fixture-org/demo-repo" }).click();
  await page.getByTestId("allowlist-tab-blacklist").click();
  await page.getByTestId("allowlist-entry-row").filter({ hasText: "ID " + owner.id }).getByTestId("allowlist-remove-btn").click();
  await page.getByText(`已从黑名单移除 GitHub ID ${owner.id}`).waitFor();
  await page.getByTestId("allowlist-entry-row").filter({ hasText: "@fixture-guest" }).getByTestId("allowlist-remove-btn").click();
  await page.getByText(`已从黑名单移除 GitHub ID ${guestActor.id}`).waitFor();
  await signOut();

  phase = "public mode: hub_admin switches mode, implicit user login and binding";
  const ownerToken3 = await signIn(owner, "站长");
  await page.getByTestId("panel-home").waitFor();
  await page.getByTestId("nav-site-admin").click();
  await page.getByTestId("panel-site-admin").waitFor();
  await page.getByTestId("site-tab-mode").click();
  await page.getByTestId("access-mode-option-public").click();
  await page.getByTestId("save-site-mode-btn").click();
  await page.getByText(/已切换为「公开模式」/).waitFor();
  assert.equal((await rest("GET", "/v1/session", ownerToken3)).data.hubAccessMode, "public");
  await signOut();
  const memberToken = await signIn(memberActor, "普通用户");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "公开模式" }).waitFor();
  // min_role=user grants the newly-created public user access to demo-repo.
  await waitForRepoCard("fixture-org/demo-repo", "满足最低角色层级");
  assert.ok(
    (await page.getByTestId("repo-access-reason-badge").innerText()).includes("满足最低角色层级"),
    "min_role=user should allow a hub user to see demo-repo",
  );
  assert.equal(await page.getByTestId("home-empty-state").count(), 0);
  assert.equal(await page.locator('a[title="绑定新仓库"]').count(), 1, "public user should see bind CTA");
  await navLabels([
    ["nav-home", "工作台"],
    ["nav-usage", "使用设置"],
    ["nav-my-repos", "我的仓库"],
  ]);
  assert.equal(await page.getByTestId("nav-site-admin").count(), 0, "user nav must omit 站点管理");
  const memberSession = (await rest("GET", "/v1/session", memberToken)).data;
  assert.equal(memberSession.user.hubRole, "user", "public new login must create implicit user role");
  assert.equal(memberSession.capabilities.canAddRepo, true);
  await expectRestError("GET", "/v1/site/users", memberToken, undefined, 403, "SITE_ADMIN_REQUIRED");
  await page.getByTestId("nav-my-repos").click();
  await page.getByTestId("panel-my-repos").waitFor();
  await page.getByTestId("toggle-bind-stepper-btn").waitFor();
  await page.getByTestId("toggle-bind-stepper-btn").click();
  await page.getByTestId("bind-repo-stepper").waitFor();
  await page.getByTestId("bind-repo-name-input").fill("fixture-org/second-repo");
  await page.getByTestId("bind-install-id-input").fill("9902");
  await page.getByTestId("bind-repo-id-input").fill("7002");
  await page.getByTestId("bind-repo-submit-btn").click();
  await page.getByTestId("my-repo-item").filter({ hasText: "fixture-org/second-repo" }).waitFor({ timeout: 15000 });
  await page.getByTestId("repo-precedence-banner").waitFor();
  await page.getByTestId("nav-home").click();
  await waitForRepoCard("fixture-org/second-repo", "仓库所有者/管理员");
  await waitForRepoCard("fixture-org/demo-repo", "满足最低角色层级");
  assert.equal(await page.locator('[data-testid^="sidebar-repo-"]').count(), 2);
  await shot("e2e-install-public-user-home");
  await checkStorage();
  await signOut();

  phase = "public mode: implicit guest upgrades to user; existing ACL preserved";
  const guestTokenPublic = await signIn(guestActor, "普通用户");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "公开模式" }).waitFor();
  const guestSessionPublic = (await rest("GET", "/v1/session", guestTokenPublic)).data;
  assert.equal(guestSessionPublic.user.hubRole, "user", "public login should upgrade an implicit guest to user");
  await navLabels([
    ["nav-home", "工作台"],
    ["nav-usage", "使用设置"],
    ["nav-my-repos", "我的仓库"],
  ]);
  await page.getByTestId("sidebar-repo-fixture-org/second-repo").waitFor();
  await waitForRepoCard("fixture-org/demo-repo", "白名单授权");
  assert.equal(await page.locator('[data-testid^="sidebar-repo-"]').count(), 2);
  assert.ok(
    (await page.getByTestId("repo-access-reason-badge").innerText()).includes("白名单授权"),
    "whitelist entry must survive the mode switch and still win over min_role",
  );
  await waitForRepoCard("fixture-org/second-repo", "满足最低角色层级");
  const guestReposPublic = await rest("GET", "/v1/repos", guestTokenPublic);
  assert.deepEqual(
    guestReposPublic.data.repos.map((r) => [r.fullName, r.hubAccess.reason]).sort(),
    [
      ["fixture-org/demo-repo", "REPO_WHITELISTED"],
      ["fixture-org/second-repo", "MIN_ROLE_MET"],
    ],
  );
  await signOut();

  phase = "final owner view: unique owner, role labels and 4-section nav";
  const finalOwnerToken = await signIn(owner, "站长");
  await page.getByTestId("hub-mode-badge").filter({ hasText: "公开模式" }).waitFor();
  await waitForRepoCard("fixture-org/demo-repo", "仓库所有者/管理员");
  await waitForRepoCard("fixture-org/second-repo", "满足最低角色层级");
  for (const navId of ["nav-home", "nav-usage", "nav-my-repos", "nav-site-admin"]) {
    await page.getByTestId(navId).waitFor();
  }
  await page.getByTestId("nav-site-admin").click();
  await page.getByTestId("panel-site-admin").waitFor();
  await page.getByTestId("site-tab-users").click();
  await page.getByTestId("owner-role-locked").filter({ hasText: "站长" }).waitFor();
  assert.equal(await page.getByTestId("owner-role-locked").count(), 1, "exactly one locked owner row");
  const finalUsers = (await rest("GET", "/v1/site/users", finalOwnerToken)).data.users;
  assert.equal(finalUsers.filter((u) => u.hubRole === "owner").length, 1);
  assert.equal(finalUsers.find((u) => u.githubId === owner.id).hubRole, "owner");
  assert.equal(finalUsers.find((u) => u.githubId === adminActor.id).hubRole, "hub_admin");
  assert.equal(finalUsers.find((u) => u.githubId === memberActor.id).hubRole, "user");
  assert.equal(finalUsers.find((u) => u.githubId === guestActor.id).hubRole, "user");
  await page.getByTestId("site-tab-owner").click();
  await page.getByTestId("ownership-transfer-card").waitFor();
  await shot("e2e-install-owner-site-admin");
  await checkStorage();

  assert.equal(pageErrors.length, 0, "Uncaught page errors during install flow");
  for (const value of sensitive) assert.ok(!logs.some((line) => line.includes(value)));
  for (const token of issuedTokens) {
    assert.ok(!logs.some((line) => line.includes(token)), "Tongqi token appeared in server/browser logs");
    assert.ok(!pageUrls.some((url) => url.includes(token)), "Tongqi token appeared in a browser URL");
  }
  console.info(
    "Fresh install, restarts, rejected mismatch, verified admin, GitHub login and access-model browser flow passed",
  );
} catch (error) {
  // Suppress Playwright traces, callback URLs, request bodies and credentials.
  const detail =
    process.env.TONGQI_INSTALL_DEBUG && error instanceof Error
      ? " (" +
        error.message
          .slice(0, 600)
          .replace(/https?:\/\/[^\s"]+/g, "<url>")
          .replace(/\b(?:usr|agt|ses|mcp|ghs)_[A-Za-z0-9_]+/g, "<token>")
          .replace(/[0-9a-f]{32,}/g, "<hex>") +
        ")"
      : "";
  throw Error("Isolated install failed during " + phase + detail);
} finally {
  await browser?.close();
  tls?.close();
  if (web?.exitCode === null) {
    const exited = once(web, "exit");
    web.kill();
    await exited;
  }
  await hub?.close();
  await db.close();
}
