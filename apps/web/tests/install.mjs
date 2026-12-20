// Exercise the deployed Web entry point with an empty disposable MySQL database.
// The Hub's only outbound transport is a synthetic GitHub implementation.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { createServer } from "node:https";
import { chromium } from "playwright-core";
import { server } from "../../server/http.ts";
import { setup } from "../../server/setup.ts";
import { temporaryDatabase } from "../../../tests/mysql.ts";

const secret = () => randomBytes(32).toString("hex");
const env = { TONGQI_SETUP_TOKEN: secret(), TONGQI_SETUP_KEY: secret() };
const owner = { id: 734, login: "fixture-registrant", type: "User" };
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
  const button = (name) => page.getByRole("button", { name, exact: true });
  const checkStorage = async () => {
    const data = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    for (const value of sensitive) assert.ok(!data.includes(value));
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
  await checkStorage();
  for (const value of sensitive) assert.ok(!logs.some((line) => line.includes(value)));
  console.info(
    "Fresh install, restarts, rejected mismatch, verified admin and subsequent GitHub login passed",
  );
} catch {
  // Suppress Playwright traces, callback URLs, request bodies and credentials.
  throw Error("Isolated install failed during " + phase);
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
