import { matrix, overviewExamples } from "./visual.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { createMockHub } from "../mock/server.mjs";

const webDir = path.resolve(import.meta.dirname, "..");

function findChromiumExecutable() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH;
  }
  const cacheDir = path.join(os.homedir(), ".cache/ms-playwright");
  if (fs.existsSync(cacheDir)) {
    for (const entry of fs.readdirSync(cacheDir)) {
      const candidates = [
        path.join(cacheDir, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
        path.join(cacheDir, entry, "chrome-linux64", "chrome"),
        path.join(cacheDir, entry, "chrome-linux", "chrome")
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  for (const sysPath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) {
    if (fs.existsSync(sysPath)) return sysPath;
  }
  throw new Error("No Chromium executable found. Set CHROMIUM_PATH to run browser E2E tests.");
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForHttpOk(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function assertNoHorizontalOverflow(metrics, label) {
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 2,
    `Mobile horizontal overflow (${label}): scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`
  );
}

function createHttpsProxy(port) {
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
      "-"
    ],
    { stdio: ["ignore", "pipe", "ignore"] }
  );
  return createServer({ key: pair, cert: pair }, (req, res) => {
    const upstream = request(
      {
        hostname: "127.0.0.1",
        port,
        method: req.method,
        path: req.url,
        headers: req.headers
      },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      }
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
}

async function run() {
  const executablePath = findChromiumExecutable();
  const hub = createMockHub({ seedFixture: true, autoJoinFixtureProject: true });
  const { server: mockServer } = hub.createHttpServer();
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const mockPort = mockServer.address().port;
  const mockOrigin = `http://127.0.0.1:${mockPort}`;

  const webPort = await getFreePort();
  const webOrigin = `http://127.0.0.1:${webPort}`;

  const webProc = spawn("node", ["server.mjs"], {
    cwd: webDir,
    env: {
      ...process.env,
      NODE_ENV: "production",
      HOSTNAME: "127.0.0.1",
      PORT: String(webPort),
      TONGQI_API_ORIGIN: mockOrigin
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const serverLogs = [];
  webProc.stdout.on("data", (d) => serverLogs.push(d.toString()));
  webProc.stderr.on("data", (d) => serverLogs.push(d.toString()));

  let browser;
  let setupProxy;
  try {
    await waitForHttpOk(`${webOrigin}/api/web-health`);
    const proxiedHealth = await fetch(`${webOrigin}/health`).then((r) => r.json());
    assert.equal(proxiedHealth.ok, true);
    assert.equal(proxiedHealth.mode, "contract-mock");

    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"]
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();

    const consoleLogs = [];
    const pageErrors = [];
    const requestedUrls = [];
    const testPassword = "e2e-strong-password-9988";

    page.on("console", (msg) => consoleLogs.push(msg.text()));
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("request", (req) => requestedUrls.push(req.url()));

    // Evidence + shared helpers for the access-model browser checks below.
    const evidenceDir = process.env.TONGQI_EVIDENCE_DIR ? path.resolve(process.env.TONGQI_EVIDENCE_DIR) : null;
    if (evidenceDir) fs.mkdirSync(evidenceDir, { recursive: true });
    const shot = async (target, name) => {
      if (evidenceDir) await target.screenshot({ path: path.join(evidenceDir, name + ".png") });
    };
    const extraConsoleLogs = [];
    const extraRequestedUrls = [];
    const extraPageErrors = [];
    const api = async (token, method, pathname, body) => {
      const res = await fetch(mockOrigin + pathname, {
        method,
        headers: {
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    };
    const expectApiError = async (token, method, pathname, body, status, code) => {
      const result = await api(token, method, pathname, body);
      assert.equal(
        result.status,
        status,
        `${method} ${pathname}: expected ${status}, got ${result.status} ${JSON.stringify(result.data)}`
      );
      assert.equal(
        result.data?.error?.code,
        code,
        `${method} ${pathname}: expected error ${code}, got ${JSON.stringify(result.data)}`
      );
    };
    const sessionOf = async (token) => {
      const result = await api(token, "GET", "/v1/session");
      assert.equal(result.status, 200, "session lookup failed");
      return result.data;
    };
    const setTheme = async (target, themeName) => {
      const group = target.getByRole("radiogroup", { name: "主题模式" });
      await group.getByRole("radio", { name: themeName === "light" ? /浅色模式/ : /深色模式/ }).click();
      await target.waitForFunction((t) => document.documentElement.dataset.theme === t, themeName);
    };
    async function navigate(target, id) {
      const switcher = target.getByTestId("panel-switcher-trigger");
      if (await switcher.isVisible()) await switcher.click();
      await target.getByTestId(id).click();
      await target.getByTestId("panel-home").or(target.getByTestId("panel-my-repos"))
        .or(target.getByTestId("panel-usage")).or(target.getByTestId("panel-site-admin")).first().waitFor();
    }
    async function selectOption(target, trigger, label) {
      await trigger.click();
      await target.getByRole("listbox").getByRole("option", { name: label }).first().click();
    }
    async function roleChoices(target) {
      await target.getByTestId("site-user-role-select").first().click();
      const options = target.getByRole("listbox").getByRole("option");
      await options.first().waitFor();
      const labels = await options.locator(".tq-dropdown-option-row .tq-truncate").allTextContents();
      await target.keyboard.press("Escape");
      return labels;
    }
    async function openRepo(target, fullName) {
      const item = target.getByTestId("sidebar-repo-" + fullName);
      if (target.viewportSize().width <= 900) {
        await target.getByRole("button", { name: "切换仓库侧边栏" }).click();
      }
      await item.click();
      await target.getByRole("heading", { name: fullName, exact: true }).waitFor();
      await target.getByTestId("repo-access-reason-badge").waitFor();
    }
    const refresh = async (target) => {
      await target.goto(webOrigin, { waitUntil: "networkidle" });
    };
    const openUserPage = async (user, viewport = { width: 1280, height: 860 }) => {
      const context = await browser.newContext({ viewport });
      const target = await context.newPage();
      target.on("pageerror", (err) => extraPageErrors.push(err.message));
      target.on("console", (msg) => extraConsoleLogs.push(msg.text()));
      target.on("request", (req) => extraRequestedUrls.push(req.url()));
      target.on("dialog", (dialog) => void dialog.accept());
      target.setDefaultTimeout(12000);
      await target.addInitScript((auth) => {
        sessionStorage.setItem("tongqi.web.userAuth.v1", JSON.stringify(auth));
      }, user);
      await target.goto(webOrigin, { waitUntil: "networkidle" });
      return { context, page: target };
    };

    // 1. Open app & verify auth screen + mock notice
    await page.goto(webOrigin, { waitUntil: "networkidle" });
    await page.getByRole("button",{name:"使用 GitHub 登录"}).waitFor();

    // Keyboard check on auth page: Tab reaches skip-link first
    await page.keyboard.press("Tab");
    const firstFocused = await page.evaluate(() => document.activeElement?.className || "");
    assert.ok(firstFocused.includes("skip-link"), `Expected skip-link focus, got: ${firstFocused}`);

    await matrix(page, "auth");
    // 2. Simulate the GitHub callback in a separate page, entirely on loopback.
    const mock = async (op,body,token="") => fetch(mockOrigin+"/v1/"+op,{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
      body:JSON.stringify(body)
    }).then(r=>r.json());
    const owner=await mock("register",{username:"e2e_owner",password:testPassword});
    const state=crypto.randomBytes(32).toString("base64url");
    const binding=crypto.randomBytes(32).toString("base64url");
    const query=new URLSearchParams({state,redirect_uri:webOrigin+"/github/callback"});
    await page.route("**/v1/start_github_login",route=>route.fulfill({
      json:{state,binding,authorizeUrl:"https://github.com/login/oauth/authorize?"+query}
    }));
    await context.route("https://github.com/**",route=>route.abort());
    await page.route("**/v1/finish_github_login",route=>{
      assert.deepEqual(route.request().postDataJSON(),{state,binding,code:"synthetic"});
      return route.fulfill({json:{...owner,username:"e2e_owner"}});
    });
    await page.getByRole("button",{name:"使用 GitHub 登录"}).click();
    await page.getByText(/继续在 GitHub 授权/).waitFor();
    const callback=await context.newPage();
    await callback.goto(webOrigin+"/github/callback?state="+state+"&code=synthetic");
    assert.equal(new URL(callback.url()).search,"");
    await callback.close();

    await page.getByTestId("kpi-tasks").waitFor({ state: "attached" });
    await matrix(page, "overview");
    await overviewExamples(page);
    // The local hub has no preferences endpoint. Exercise rollback through a failed write.
    const rejectedPrefs = "**/v1/repos/*/prefs";
    await page.route(rejectedPrefs, route => route.fulfill({
      status: 503, json: { error: { code: "UNAVAILABLE", message: "暂时不可用" } }
    }));
    const pin = page.getByTestId("header-repo-pin-btn");
    await pin.click();
    await page.getByText("置顶未保存，请重试").waitFor();
    assert.equal(await pin.getAttribute("aria-pressed"), "false");
    await page.unroute(rejectedPrefs);
    await page.getByTestId("header-repo-remark-btn").click();
    const remark = page.getByLabel("仓库个人备注");
    await remark.fill("注".repeat(121));
    assert.equal((await remark.inputValue()).length, 120);
    await remark.press("Escape");
    await remark.waitFor({ state: "hidden" });
    // 3. Verify seeded official fixture data renders accurately
    await page.getByTestId("nav-tasks").click();
    await page.getByText("分页接口").first().waitFor({ timeout: 10_000 });
    await page.getByText("导航面板").first().waitFor({ timeout: 10_000 });
    await matrix(page, "tasks");
    await page.getByTestId("nav-messages").click();
    await page.getByText("游标缺失时读取第一页").first().waitFor({ timeout: 10_000 });
    await page.getByTestId("sync-status-badge").filter({ hasText: /已同步|实时同步/ }).waitFor({ timeout: 10_000 });

    await matrix(page, "messages");
    if (process.env.TONGQI_MATRIX_DIR) {
      await page.getByTestId("nav-dependencies").click();
      await page.getByRole("heading", { name: "合并先后顺序" }).waitFor();
      await matrix(page, "dependencies");
      await page.getByTestId("nav-messages").click();
      await page.getByTestId("messages-view").waitFor();
    }
    // 3b. Verify ThemeSwitcher 3-state capsule persists to localStorage and toggles dataset.theme
    const themeGroup = page.getByRole("radiogroup", { name: "主题模式" });
    await themeGroup.getByRole("radio", { name: /深色模式/ }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    assert.equal(await page.evaluate(() => localStorage.getItem("tongqi.web.theme.v1")), "dark");
    await themeGroup.getByRole("radio", { name: /浅色模式/ }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    assert.equal(await page.evaluate(() => localStorage.getItem("tongqi.web.theme.v1")), "light");
    await themeGroup.getByRole("radio", { name: /自动/ }).click();
    assert.equal(await page.evaluate(() => localStorage.getItem("tongqi.web.theme.v1")), "system");

    // 3c. Verify Cmd/Ctrl+K Command Palette opens, supports legacy keyword ("冲突雷达"), navigates, and closes on Escape
    await page.keyboard.press("Control+k");
    const cmdDialog = page.getByRole("dialog", { name: "快速跳转与操作" });
    await cmdDialog.waitFor({ timeout: 5_000 });
    await cmdDialog.getByRole("combobox").fill("冲突雷达");
    await page.keyboard.press("Enter");
    await cmdDialog.waitFor({ state: "detached", timeout: 5_000 });
    await page.getByText("lib/list.ts").first().waitFor({ timeout: 10_000 });
    await page.keyboard.press("Control+k");
    await cmdDialog.waitFor({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await cmdDialog.waitFor({ state: "detached", timeout: 5_000 });

    // 3d. Verify User Menu dropdown reveals 退出登录 and closes on Escape
    await page.getByTestId("user-menu-trigger").click();
    await page.getByTestId("user-menu-signout").waitFor({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await page.getByTestId("user-menu-signout").waitFor({ state: "detached", timeout: 5_000 });

    const nav = page.getByRole("navigation", { name: "仓库导航" });

    // Check Conflicts view renders fixture warn conflict
    await page.getByTestId("nav-conflicts").click();
    await page.getByText("lib/list.ts").first().waitFor({ timeout: 10_000 });

    await matrix(page, "conflicts");
    // 4. Create a clean new project, add repo, add member, issue & dismiss one-time Agent token
    const devReg = await fetch(`${mockOrigin}/v1/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "e2e_member", password: "member-password-1234" })
    }).then((r) => r.json());

    const {projectId}=await mock("create_project",{name:"联调验证项目"},owner.token);
    await mock("add_repo",{projectId,repo:"org/tongqi-demo",requestId:crypto.randomUUID()},owner.token);
    await mock("set_member",{projectId,username:"e2e_member",role:"developer",requestId:crypto.randomUUID()},owner.token);
    await page.reload();
    await openRepo(page, "org/tongqi-demo");
    await page.getByTestId("nav-admin").click();
    await page.getByText("e2e_member").first().waitFor({ timeout: 10_000 });

    await matrix(page, "members");
    if (process.env.TONGQI_MATRIX_DIR) {
      await page.getByTestId("admin-tab-github").click();
      await page.getByTestId("admin-advanced-integrations").locator("summary").click();
      await matrix(page, "github");
    }
    await page.getByTestId("admin-tab-agents").click();
    await page.getByTestId("agent-device-input").fill("mac-studio");
    await page.getByTestId("agent-harness-input").fill("Codex");
    await page.getByTestId("issue-agent-btn").click();
    const tokenEl = page.getByTestId("issued-agent-token");
    await tokenEl.waitFor({ timeout: 10_000 });
    const issuedTokenValue = (await tokenEl.textContent())?.trim() || "";
    assert.ok(issuedTokenValue.length >= 32, "Issued agent token should be >= 32 chars");

    await page.getByTestId("dismiss-agent-token-btn").click();
    await tokenEl.waitFor({ state: "detached", timeout: 5_000 });

    await matrix(page, "agents");
    // 5. Open panel session for this project (verify no "发送心跳" button when online)
    await page.getByTestId("nav-sessions").click();
    await matrix(page, "sessions-offline");
    await page.getByTestId("open-session-btn").click();
    await page.getByTestId("panel-session-status").filter({ hasText: "协作中" }).waitFor({ timeout: 10_000 });
    assert.equal(await page.getByRole("button", { name: "发送心跳" }).count(), 0);
    await page.getByTestId("sync-status-badge").filter({ hasText: /已同步|实时同步/ }).waitFor({ timeout: 10_000 });

    await matrix(page, "sessions");
    // 6. Start task, precheck conflicts, update actual scope with drift, post decision, finish & record merge
    await page.getByTestId("nav-tasks").click();
    await page.getByTestId("new-task-btn").click();
    await page.getByTestId("new-task-title").fill("支付网关接口");
    await page.getByTestId("new-task-scope-path").fill("src/gateway.ts");
    await matrix(page, "task-new");
    await page.getByTestId("new-task-advanced").locator("summary").click();
    await page.getByPlaceholder("feature/pages").fill("feat/gateway");
    await page.getByPlaceholder("abc1234").fill("abc1234");
    await page.getByPlaceholder("42").fill("18");
    await page.getByRole("button", { name: "创建并认领" }).click();
    await page.getByRole("heading", { name: "支付网关接口" }).waitFor({ timeout: 10_000 });

    // Independent status pills visible (plain language without English parens)
    await page.getByTestId("task-status-strip").waitFor({ timeout: 5_000 });
    await page.getByTestId("task-status-checks").filter({ hasText: "无检查" }).waitFor({ timeout: 5_000 });
    await page.getByTestId("task-status-merge").filter({ hasText: "未合并" }).waitFor({ timeout: 5_000 });

    await matrix(page, "task-detail");
    // Switch to actual scope, add unplanned file, precheck, save -> verify drift badge
    await page.getByTestId("scope-source-select").getByRole("radio", { name: "实际改动" }).click();
    assert.equal(await page.getByTestId("scope-source-select").getByRole("radio", { name: "实际改动" }).getAttribute("aria-checked"), "true");
    await page.getByTestId("scope-path-input").fill("src/gateway-extra.ts");
    await page.getByTestId("add-scope-btn").click();
    await page.getByTestId("precheck-conflicts-btn").click();
    await page.getByText("检查完成：这些改动目前与其他任务没有冲突。").waitFor({ timeout: 5_000 });
    await matrix(page, "task-precheck");
    await page.getByTestId("save-scopes-btn").click();
    await page.getByText("超出计划").waitFor({ timeout: 5_000 });

    // Post decision in Messages & Decisions (verify single calm safety note, no repeated card warning)
    await page.getByTestId("nav-messages").click();
    await page.getByTestId("message-composer-toggle").click();
    await page.getByTestId("messages-safety-note").waitFor({ timeout: 5_000 });
    await page.getByTestId("message-kind-select").getByRole("radio", { name: "拍板结论" }).click();
    assert.equal(await page.getByTestId("message-kind-select").getByRole("radio", { name: "拍板结论" }).getAttribute("aria-checked"), "true");
    await page.getByTestId("message-text-input").fill("网关错误码统一按 v1 Failure 返回");
    await matrix(page, "message-compose");
    await page.getByTestId("send-message-btn").click();
    await page.getByText("网关错误码统一按 v1 Failure 返回").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByText("非可信文本记录").count(), 0);

    // Finish task & record merge
    await page.getByTestId("nav-tasks").click();
    await page.getByRole("listitem").filter({ hasText: "支付网关接口" }).first().click();
    await page.getByTestId("task-tab-handoff").click();
    await page.getByRole("textbox", { name: /改动总结/ }).fill("完成网关路由与契约验证");
    await page.getByPlaceholder("例如：测试已通过").fill("npm test 通过");
    await page.getByPlaceholder("例如：无前置依赖，可直接合并").fill("无前置依赖，可直接合入");
    await matrix(page, "task-handoff");
    await page.getByTestId("finish-task-btn").click();
    await page.getByTestId("task-status-progress").filter({ hasText: "开发完成" }).waitFor({ timeout: 5_000 });

    await page.getByTestId("record-merge-btn").click();
    await page.getByTestId("task-status-merge").filter({ hasText: "已合并" }).waitFor({ timeout: 5_000 });

    // 7. Real-time WS push from another member's session + disconnect recovery
    const projectsRes = await fetch(`${mockOrigin}/v1/list_projects`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${devReg.token}`
      },
      body: JSON.stringify({})
    }).then((r) => r.json());
    const collabProject = projectsRes.projects.find((p) => p.name === "联调验证项目");
    assert.ok(collabProject, "Second member should see shared project");

    const devSes = await fetch(`${mockOrigin}/v1/open_session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${devReg.token}`
      },
      body: JSON.stringify({
        projectId: collabProject.projectId,
        device: "remote-wsl",
        harness: "OpenCode"
      })
    }).then((r) => r.json());

    await fetch(`${mockOrigin}/v1/start_task`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${devSes.token}`
      },
      body: JSON.stringify({
        projectId: collabProject.projectId,
        requestId: crypto.randomUUID(),
        title: "远端实时推送任务"
      })
    });

    // Browser receives live WS event & refreshes snapshot automatically (no reload!)
    await page.getByText("远端实时推送任务").first().waitFor({ timeout: 10_000 });

    // Simulate WS disconnect and verify automatic reconnect back to ws_live
    hub._testing.dropAllWebSockets(1012);
    await page.waitForTimeout(400);
    await page.getByTestId("sync-status-badge").filter({ hasText: /已同步|实时同步/ }).waitFor({ timeout: 10_000 });

    // 8. Mobile readability check (375x812) + Tasks mobile back button + light/dark themes
    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForTimeout(200);
    for (const themeName of ["light", "dark"]) {
      await themeGroup.getByRole("radio", { name: themeName === "light" ? /浅色模式/ : /深色模式/ }).click();
      await page.waitForFunction((t) => document.documentElement.dataset.theme === t, themeName);
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assert.ok(
        overflow.scrollWidth <= overflow.innerWidth + 2,
        `Mobile horizontal overflow (${themeName}): scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`
      );
    }
    await themeGroup.getByRole("radio", { name: /自动/ }).click();

    // Verify mobile back button toggles detail -> list view
    if (await page.getByRole("list", { name: "项目任务列表" }).isVisible()) {
      await page.getByRole("listitem").filter({ hasText: "支付网关接口" }).first().click();
    }
    await page.getByTestId("mobile-back-to-tasks").click();
    await page.getByRole("list", { name: "项目任务列表" }).waitFor({ timeout: 5_000 });

    // Verify unused nav variable isn't broken by referencing it
    assert.ok(await nav.isVisible());

    // 8b. Step 3/4 access model: 4-section IA, 3 modes, 4 roles, repo precedence
    // (黑名单 > 白名单 > 最低角色层级 + repo owner/admin overlay), signed-in
    // empty-state invariant, onboarding picker, preserved ← 上一步 stepper,
    // light/dark and 375px mobile overflow across panels and role states.
    const guestUser = hub._testing.issueUserToken("e2e_guest_zero", "guest");
    const adminUser = hub._testing.issueUserToken("e2e_hub_admin", "hub_admin");
    const regularUser = hub._testing.issueUserToken("e2e_hub_user", "user");
    const transferTarget = hub._testing.issueUserToken("e2e_transfer_target", "user");
    const siteOwner = hub._testing.issueUserToken("e2e_site_owner", "owner");
    hub._testing.setHubMemberRole(owner.userId, "hub_admin");
    hub._testing.setHubMode("approval", true);

    // 8b-i. Guest in approval mode: zero repos still enters 首页 empty state with
    // abridged nav (首页 + 使用设置 only); no login redirect, no add-repo ability.
    const guest = await openUserPage(guestUser);
    const guestPage = guest.page;
    await guestPage.getByTestId("panel-home").waitFor();
    await guestPage.getByTestId("hub-role-badge").filter({ hasText: "访客" }).waitFor();
    await guestPage.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
    await guestPage.getByTestId("home-empty-state").waitFor();
    assert.equal(await guestPage.getByTestId("empty-add-repo-btn").count(), 0, "Guest must not see add-repo CTA");
    assert.equal(
      await guestPage.getByRole("button", { name: "绑定仓库", exact: true }).count(),
      0,
      "Guest must not see bind-repo action"
    );
    const approvalGuestEmpty = await guestPage.getByTestId("home-empty-state").innerText();
    assert.ok(
      approvalGuestEmpty.includes("访客暂不可添加新仓库"),
      "Approval guest empty state should explain guest cannot add repos"
    );
    assert.ok(
      approvalGuestEmpty.includes("审批模式"),
      "Approval guest guidance must name the active 审批模式 (not a hardcoded mode)"
    );
    assert.ok((await guestPage.getByTestId("nav-home").innerText()).includes("工作台"));
    assert.ok((await guestPage.getByTestId("nav-usage").innerText()).includes("使用设置"));
    assert.equal(await guestPage.getByTestId("nav-my-repos").count(), 0, "Guest nav must omit 我的仓库");
    assert.equal(await guestPage.getByTestId("nav-site-admin").count(), 0, "Guest nav must omit 站点管理");
    assert.equal(await guestPage.getByRole("button", { name: "使用 GitHub 登录" }).count(), 0, "Guest must not be redirected to login");
    assert.equal(new URL(guestPage.url()).search, "", "Guest dashboard URL must not carry login query");
    await guestPage.getByTestId("user-menu-trigger").waitFor();
    await navigate(guestPage, "nav-usage");
    await guestPage.getByTestId("panel-usage").waitFor();
    await guestPage.getByTestId("mcp-endpoint-url").filter({ hasText: "/mcp" }).waitFor();
    await navigate(guestPage, "nav-home");
    await guestPage.getByTestId("home-empty-state").waitFor();
    // API outcomes for guest: zero repos is a normal 200 empty-state; bind and
    // site administration are rejected server-side, not just hidden in UI.
    const guestRepos = await api(guestUser.token, "GET", "/v1/repos");
    assert.equal(guestRepos.status, 200);
    assert.deepEqual(guestRepos.data.repos, []);
    assert.equal(guestRepos.data.emptyState.show, true);
    assert.equal(guestRepos.data.emptyState.code, "NO_AUTHORIZED_REPOS");
    await expectApiError(
      guestUser.token,
      "POST",
      "/v1/my/repos",
      { repo: "org/nope", installationId: 5001, repositoryId: 7001, requestId: crypto.randomUUID() },
      403,
      "MODE_REPO_ADD_FORBIDDEN"
    );
    await expectApiError(guestUser.token, "GET", "/v1/site/users", undefined, 403, "SITE_ADMIN_REQUIRED");
    await expectApiError(
      guestUser.token,
      "PATCH",
      "/v1/site/access-mode",
      { mode: "public", requestId: crypto.randomUUID() },
      403,
      "SITE_ADMIN_REQUIRED"
    );
    await expectApiError(
      guestUser.token,
      "POST",
      "/v1/site/ownership/transfer",
      { targetUserId: regularUser.userId, requestId: crypto.randomUUID() },
      403,
      "OWNER_REQUIRED"
    );
    // Guest 375px: 首页 empty state + 使用设置, light/dark, zero horizontal overflow.
    await guestPage.setViewportSize({ width: 375, height: 812 });
    for (const themeName of ["light", "dark"]) {
      await setTheme(guestPage, themeName);
      await guestPage.waitForTimeout(120);
      let metrics = await guestPage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assertNoHorizontalOverflow(metrics, `guest empty state ${themeName}`);
      await shot(guestPage, `e2e-guest-empty-${themeName}-375`);
      await navigate(guestPage, "nav-usage");
      await guestPage.getByTestId("panel-usage").waitFor();
      await guestPage.waitForTimeout(120);
      metrics = await guestPage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assertNoHorizontalOverflow(metrics, `guest usage ${themeName}`);
      await shot(guestPage, `e2e-guest-usage-${themeName}-375`);
      await navigate(guestPage, "nav-home");
      await guestPage.getByTestId("home-empty-state").waitFor();
    }
    await guestPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();
    await guestPage.setViewportSize({ width: 1280, height: 860 });
    await guestPage.waitForTimeout(150);

    await matrix(guestPage, "guest-empty");
    // 8b-ii. Owner in approval mode: zero-repo empty state + full 4-section IA,
    // 使用设置 tokens, 我的仓库 stepper (← 上一步 draft preservation), bind repo.
    const ownerCtx = await openUserPage(siteOwner);
    const ownerPage = ownerCtx.page;
    await ownerPage.getByTestId("panel-home").waitFor();
    await ownerPage.getByTestId("hub-role-badge").filter({ hasText: "站长" }).waitFor();
    await ownerPage.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
    await ownerPage.getByTestId("home-empty-state").waitFor();
    await ownerPage.getByTestId("empty-add-repo-btn").waitFor();
    for (const [navId, label] of [
      ["nav-home", "工作台"],
      ["nav-usage", "使用设置"],
      ["nav-my-repos", "我的仓库"],
      ["nav-site-admin", "站点管理"]
    ]) {
      await ownerPage.getByTestId(navId).waitFor();
      assert.ok(
        (await ownerPage.getByTestId(navId).innerText()).includes(label),
        `Owner nav ${navId} should be labelled ${label}`
      );
    }
    for (const themeName of ["light", "dark"]) {
      await setTheme(ownerPage, themeName);
      await shot(ownerPage, `e2e-owner-home-empty-${themeName}-1280`);
    }
    await ownerPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();

    // 使用设置: create, rotate, and revoke MCP token
    await matrix(ownerPage, "owner-empty");
    await navigate(ownerPage, "nav-usage");
    await ownerPage.getByTestId("panel-usage").waitFor();
    await matrix(ownerPage, "settings-empty");
    await ownerPage.getByTestId("mcp-create-toggle").click();
    await matrix(ownerPage, "settings-create");
    await ownerPage.getByTestId("mcp-token-label-input").fill("e2e-codex-token");
    await ownerPage.getByTestId("create-mcp-token-btn").click();
    await ownerPage.getByTestId("minted-mcp-token").waitFor();
    await ownerPage.getByTestId("dismiss-mcp-token-btn").click();
    await ownerPage.getByTestId("rotate-mcp-token-btn").first().click();
    await ownerPage.getByTestId("minted-mcp-token").waitFor();
    await ownerPage.getByTestId("dismiss-mcp-token-btn").click();
    await ownerPage.getByTestId("revoke-mcp-token-btn").first().click();
    await ownerPage.getByText(/已吊销/).first().waitFor();

    await matrix(ownerPage, "settings");
    await ownerPage.goto(webOrigin + "/settings/usage", { waitUntil: "networkidle" });
    await ownerPage.getByText(/已吊销/).first().waitFor();
    await matrix(ownerPage, "settings-usage");
    // Synthetic response only. Never capture the one-time value.
    await ownerPage.route("**/v1/issue_cli_code", route =>
      route.fulfill({ json: { code: crypto.randomBytes(32).toString("base64url") } }));
    const cli = ownerPage.locator("details").filter({ hasText: "命令行登录" });
    await cli.locator("summary").click();
    await cli.getByRole("button", { name: "获取命令行一次性登录码" }).click();
    await cli.getByRole("button", { name: "复制登录码" }).waitFor();
    await cli.getByRole("button", { name: "隐藏" }).click();
    assert.equal(await cli.locator("pre").count(), 0);
    // 我的仓库: auto-sync CTA + collapsed manual ID fallback draft preservation + bind + precedence
    await navigate(ownerPage, "nav-my-repos");
    await ownerPage.getByTestId("panel-my-repos").waitFor();
    await ownerPage.getByTestId("sync-github-repos-btn").waitFor();
    await matrix(ownerPage, "my-repos");
    await ownerPage.getByTestId("sync-github-repos-btn").click();
    await ownerPage.getByText(/未发现新的待接入仓库|已同步完成/).waitFor();
    await ownerPage.getByTestId("toggle-bind-stepper-btn").click();
    await ownerPage.getByTestId("bind-repo-stepper").waitFor();
    await ownerPage.getByTestId("bind-repo-name-input").fill("org/step3-demo");
    await ownerPage.getByTestId("bind-install-id-input").fill("9001");
    await ownerPage.getByTestId("bind-repo-id-input").fill("7001");

    // Collapse and reopen manual fallback; verify drafts persist
    await ownerPage.getByTestId("toggle-bind-stepper-btn").click();
    assert.equal(await ownerPage.getByTestId("bind-repo-stepper").count(), 0);
    await ownerPage.getByTestId("toggle-bind-stepper-btn").click();
    await ownerPage.getByTestId("bind-repo-stepper").waitFor();
    assert.equal(await ownerPage.getByTestId("bind-repo-name-input").inputValue(), "org/step3-demo");
    assert.equal(await ownerPage.getByTestId("bind-install-id-input").inputValue(), "9001");
    assert.equal(await ownerPage.getByTestId("bind-repo-id-input").inputValue(), "7001");

    await matrix(ownerPage, "manual-bind");
    // Submit bind & inspect precedence banner + policy + allowlist/blacklist
    await ownerPage.getByTestId("bind-repo-submit-btn").click();
    await ownerPage.getByTestId("repo-precedence-banner").waitFor();
    const bannerText = await ownerPage.getByTestId("repo-precedence-banner").innerText();
    assert.ok(bannerText.includes("黑名单 > 白名单 > 最低角色层级"));
    await ownerPage.getByTestId("my-repo-item").filter({ hasText: "org/step3-demo" }).waitFor();
    const step3ProjectId = await ownerPage.evaluate(async () => {
      const auth = JSON.parse(sessionStorage.getItem("tongqi.web.userAuth.v1"));
      const res = await fetch("/v1/my/repos?limit=20", {
        headers: { Authorization: "Bearer " + auth.token }
      });
      const data = await res.json();
      return data.repos.find((r) => r.fullName === "org/step3-demo")?.projectId;
    });
    assert.ok(step3ProjectId, "Bound org/step3-demo projectId should be discoverable via /v1/my/repos");
    await matrix(ownerPage, "policy");
    // New bind default must match the real backend: repo_access_policies.min_role = user.
    const boundRepos = (await api(siteOwner.token, "GET", "/v1/my/repos")).data.repos;
    assert.equal(
      boundRepos.find((r) => r.fullName === "org/step3-demo")?.policy.minRole,
      "user",
      "New repo bind should default to min_role=user (mock/real parity)"
    );
    // Reset to whitelist_only explicitly for the role-gating scenarios below; tests
    // must not rely on bind defaults to decide who can see the repo.
    await selectOption(ownerPage, ownerPage.getByTestId("repo-min-role-select"), "仅白名单可访问");
    await ownerPage.getByTestId("save-repo-policy-btn").click();
    await ownerPage.getByText(/已更新最低角色层级为「仅白名单可访问」/).waitFor();

    // 8b-iii. Regular user (role=user) in approval: empty-state invariant, nav
    // gating, repo-add permission, own-repo visibility in 首页.
    const userCtx = await openUserPage(regularUser);
    const userPage = userCtx.page;
    await userPage.getByTestId("panel-home").waitFor();
    await userPage.getByTestId("hub-role-badge").filter({ hasText: "普通用户" }).waitFor();
    await userPage.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
    await userPage.getByTestId("home-empty-state").waitFor();
    assert.equal(await userPage.getByTestId("empty-add-repo-btn").count(), 1, "Approval user should see add-repo CTA");
    await userPage.getByTestId("nav-home").waitFor();
    await userPage.getByTestId("nav-usage").waitFor();
    await userPage.getByTestId("nav-my-repos").waitFor();
    assert.equal(await userPage.getByTestId("nav-site-admin").count(), 0, "User nav must omit 站点管理");
    assert.equal(await userPage.getByRole("button", { name: "使用 GitHub 登录" }).count(), 0);
    await expectApiError(regularUser.token, "GET", "/v1/site/users", undefined, 403, "SITE_ADMIN_REQUIRED");
    await expectApiError(
      regularUser.token,
      "PATCH",
      "/v1/site/access-mode",
      { mode: "private", requestId: crypto.randomUUID() },
      403,
      "SITE_ADMIN_REQUIRED"
    );
    await expectApiError(
      regularUser.token,
      "POST",
      "/v1/site/ownership/transfer",
      { targetUserId: guestUser.userId, requestId: crypto.randomUUID() },
      403,
      "OWNER_REQUIRED"
    );
    // Approval + user may bind their own repo through the UI (mode-driven action).
    await navigate(userPage, "nav-my-repos");
    await userPage.getByTestId("panel-my-repos").waitFor();
    await userPage.getByTestId("toggle-bind-stepper-btn").waitFor();
    await userPage.getByTestId("toggle-bind-stepper-btn").click();
    await userPage.getByTestId("bind-repo-stepper").waitFor();
    await userPage.getByTestId("bind-repo-name-input").fill("org/user-demo");
    await userPage.getByTestId("bind-install-id-input").fill("9002");
    await userPage.getByTestId("bind-repo-id-input").fill("7002");
    await userPage.getByTestId("bind-repo-submit-btn").click();
    await userPage.getByTestId("my-repo-item").filter({ hasText: "org/user-demo" }).waitFor();
    assert.ok(
      (await userPage.getByTestId("my-repo-item").filter({ hasText: "org/user-demo" }).innerText()).includes("仓库所有者"),
      "Binding user should be shown as repo owner in 我的仓库"
    );
    assert.equal(
      await userPage.getByTestId("my-repo-item").filter({ hasText: "org/step3-demo" }).count(),
      0,
      "Regular user must not manage another owner's repo"
    );
    const userMine = (await api(regularUser.token, "GET", "/v1/my/repos")).data.repos;
    assert.equal(
      userMine.find((r) => r.fullName === "org/user-demo")?.policy.minRole,
      "user",
      "New repo bind should default to min_role=user for a regular user too"
    );
    // Repo owner (user role) manages their own repo policy: restrict to whitelist_only
    // so other roles only reach user-demo through the owner overlay.
    await selectOption(userPage, userPage.getByTestId("repo-min-role-select"), "仅白名单可访问");
    await userPage.getByTestId("save-repo-policy-btn").click();
    await userPage.getByText(/已更新最低角色层级为「仅白名单可访问」/).waitFor();
    assert.equal(
      (await api(regularUser.token, "GET", "/v1/my/repos")).data.repos.find((r) => r.fullName === "org/user-demo")
        .policy.minRole,
      "whitelist_only"
    );
    // 首页 outcome: only the repo this user owns is visible; step3 stays whitelist-only.
    await navigate(userPage, "nav-home");
    await openRepo(userPage, "org/user-demo");
    assert.equal(await userPage.locator('[data-testid^="sidebar-repo-"]').count(), 1);
    assert.ok(
      (await userPage.getByTestId("repo-access-reason-badge").innerText()).includes("仓库所有者/管理员"),
      "Owned repo card should show owner/admin reason"
    );
    const userReposInitial = await api(regularUser.token, "GET", "/v1/repos");
    assert.deepEqual(
      userReposInitial.data.repos.map((r) => [r.fullName, r.hubAccess.reason]),
      [["org/user-demo", "REPO_OWNER_OR_ADMIN"]]
    );
    // User 375px: 首页 + 我的仓库 (bound repo + policy editor), light/dark.
    await userPage.setViewportSize({ width: 375, height: 812 });
    await setTheme(userPage, "light");
    await userPage.waitForTimeout(120);
    let userMetrics = await userPage.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    }));
    await shot(userPage, "e2e-user-home-light-375");
    assertNoHorizontalOverflow(userMetrics, "user home light");
    await navigate(userPage, "nav-my-repos");
    await userPage.getByTestId("panel-my-repos").waitFor();
    await userPage.getByTestId("my-repo-item").filter({ hasText: "org/user-demo" }).waitFor();
    await userPage.waitForTimeout(150);
    for (const themeName of ["light", "dark"]) {
      await setTheme(userPage, themeName);
      await userPage.waitForTimeout(120);
      userMetrics = await userPage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assertNoHorizontalOverflow(userMetrics, `user my-repos ${themeName}`);
      await shot(userPage, `e2e-user-my-repos-${themeName}-375`);
    }
    await userPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();
    await userPage.setViewportSize({ width: 1280, height: 860 });
    await navigate(userPage, "nav-home");
    await openRepo(userPage, "org/user-demo");
    await userPage.waitForTimeout(150);
    for (const themeName of ["light", "dark"]) {
      await setTheme(userPage, themeName);
      await shot(userPage, `e2e-user-home-${themeName}-1280`);
    }
    await userPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();

    // 8b-iv. hub_admin: 站点管理 visible but owner-only tab/transfer hidden, owner
    // row locked, non-owner roles manageable; mode-switch authority + repo-add limits.
    const adminCtx = await openUserPage(adminUser);
    const adminPage = adminCtx.page;
    await adminPage.getByTestId("panel-home").waitFor();
    await adminPage.getByTestId("hub-role-badge").filter({ hasText: "中枢管理员" }).waitFor();
    await adminPage.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
    await adminPage.getByTestId("home-empty-state").waitFor();
    for (const navId of ["nav-home", "nav-usage", "nav-my-repos", "nav-site-admin"]) {
      await adminPage.getByTestId(navId).waitFor();
    }
    // hub_admin cannot bind a new repo via API in approval only if guest; in
    // approval hub_admin may bind. Verify site management surface instead.
    await navigate(adminPage, "nav-site-admin");
    await adminPage.getByTestId("panel-site-admin").waitFor();
    await adminPage.getByTestId("site-tab-mode").waitFor();
    await adminPage.getByTestId("site-tab-users").waitFor();
    await adminPage.getByTestId("site-tab-migration").waitFor();
    assert.equal(await adminPage.getByTestId("site-tab-owner").count(), 0, "hub_admin must not see owner-only tab");
    assert.equal(await adminPage.getByTestId("ownership-transfer-card").count(), 0, "hub_admin must not see transfer UI");
    await adminPage.getByTestId("site-tab-users").click();
    await adminPage.getByTestId("owner-role-locked").filter({ hasText: "站长" }).waitFor();
    assert.equal(await adminPage.getByTestId("owner-role-locked").count(), 1, "Expected exactly one locked owner row");
    const adminOwnerRow = adminPage.getByTestId("site-user-row").filter({ hasText: "@e2e_site_owner" });
    await adminOwnerRow.waitFor();
    assert.equal(await adminOwnerRow.getByTestId("owner-role-locked").count(), 1);
    assert.equal(await adminOwnerRow.getByTestId("site-user-role-select").count(), 0, "Owner row must have no role select");
    assert.equal(await adminOwnerRow.getByTestId("site-user-status-btn").count(), 0, "Owner row must have no disable button");
    assert.equal(await adminOwnerRow.getByRole("button").count(), 0, "Owner row must expose no demote/disable/delete actions");
    assert.ok((await adminOwnerRow.innerText()).includes("不可停用"));
    const adminGuestRow = adminPage.getByTestId("site-user-row").filter({ hasText: "@e2e_guest_zero" });
    await adminGuestRow.waitFor();
    assert.equal(await adminGuestRow.getByTestId("site-user-role-select").count(), 1, "Non-owner rows keep role select");
    assert.equal(await adminGuestRow.getByTestId("site-user-status-btn").count(), 1, "Non-owner rows keep status button");
    const roleOptionTexts = await roleChoices(adminPage);
    assert.deepEqual(roleOptionTexts.sort(), ["中枢管理员", "普通用户", "访客"].sort());
    await adminPage.waitForTimeout(150);
    for (const themeName of ["light", "dark"]) {
      await setTheme(adminPage, themeName);
      await shot(adminPage, `e2e-admin-site-admin-users-${themeName}-1280`);
    }
    await adminPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();
    await matrix(adminPage, "users");
    // hub_admin may promote/demote a non-owner role (real UI + API).
    await selectOption(adminPage, adminGuestRow.getByTestId("site-user-role-select"), "普通用户");
    await adminPage.getByText("已将 @e2e_guest_zero 的中枢角色更新为「普通用户」。").waitFor();
    let usersAfterPromote = await api(adminUser.token, "GET", "/v1/site/users?q=e2e_guest_zero");
    assert.equal(usersAfterPromote.data.users.find((u) => u.userId === guestUser.userId).hubRole, "user");
    await selectOption(adminPage, adminGuestRow.getByTestId("site-user-role-select"), "访客");
    await adminPage.getByText("已将 @e2e_guest_zero 的中枢角色更新为「访客」。").waitFor();
    usersAfterPromote = await api(adminUser.token, "GET", "/v1/site/users?q=e2e_guest_zero");
    assert.equal(usersAfterPromote.data.users.find((u) => u.userId === guestUser.userId).hubRole, "guest");
    // hub_admin cannot transfer, read owner-only settings, cutover, demote/disable/delete owner, or self-promote.
    await expectApiError(adminUser.token, "GET", "/v1/site/settings", undefined, 403, "OWNER_REQUIRED");
    await expectApiError(
      adminUser.token,
      "POST",
      "/v1/site/ownership/transfer",
      { targetUserId: guestUser.userId, requestId: crypto.randomUUID() },
      403,
      "OWNER_REQUIRED"
    );
    await expectApiError(
      adminUser.token,
      "POST",
      "/v1/site/migration/cutover",
      { requestId: crypto.randomUUID() },
      403,
      "OWNER_REQUIRED"
    );
    await expectApiError(
      adminUser.token,
      "PATCH",
      `/v1/site/users/${siteOwner.userId}/role`,
      { role: "guest", requestId: crypto.randomUUID() },
      400,
      "OWNER_DEMOTION_FORBIDDEN"
    );
    await expectApiError(
      adminUser.token,
      "PATCH",
      `/v1/site/users/${siteOwner.userId}/status`,
      { enabled: false, requestId: crypto.randomUUID() },
      400,
      "OWNER_DISABLE_FORBIDDEN"
    );
    await expectApiError(
      adminUser.token,
      "DELETE",
      `/v1/site/users/${siteOwner.userId}`,
      { requestId: crypto.randomUUID() },
      400,
      "OWNER_DELETE_FORBIDDEN"
    );
    await expectApiError(
      adminUser.token,
      "PATCH",
      `/v1/site/users/${adminUser.userId}/role`,
      { role: "owner", requestId: crypto.randomUUID() },
      400,
      "INVALID"
    );

    // Mode switch 1: hub_admin switches approval -> private via 站点管理.
    await adminPage.getByTestId("site-tab-mode").click();
    await matrix(adminPage, "access");
    await adminPage.getByTestId("access-mode-option-private").click();
    await adminPage.getByTestId("save-site-mode-btn").click();
    await adminPage.getByText(/已切换为「纯私有」/).waitFor();
    assert.equal((await api(adminUser.token, "GET", "/v1/site/access-mode")).data.mode, "private");
    assert.equal((await sessionOf(adminUser.token)).capabilities.canAddRepo, false, "hub_admin cannot bind in private");
    assert.equal((await sessionOf(guestUser.token)).capabilities.canAddRepo, false);
    assert.equal((await sessionOf(regularUser.token)).capabilities.canAddRepo, false, "user cannot bind in private");
    assert.equal((await sessionOf(siteOwner.token)).capabilities.canAddRepo, true, "owner can bind in private");
    await navigate(adminPage, "nav-home");
    await adminPage.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
    await adminPage.getByTestId("home-empty-state").waitFor();
    assert.ok(
      (await adminPage.getByTestId("home-empty-state").innerText()).includes("仅站长可绑定新仓库"),
      "hub_admin empty-state guidance in private mode should mention owner-only binding"
    );
    // Private mode: hub_admin 我的仓库 shows warning, no bind button, API bind denied.
    await navigate(adminPage, "nav-my-repos");
    await adminPage.getByTestId("panel-my-repos").waitFor();
    await adminPage.getByText("当前模式下你不能绑定新仓库").waitFor();
    assert.equal(await adminPage.getByTestId("toggle-bind-stepper-btn").count(), 0, "hub_admin must not get bind button in private");
    await expectApiError(
      adminUser.token,
      "POST",
      "/v1/my/repos",
      { repo: "org/admin-attempt", installationId: 9001, repositoryId: 7100, requestId: crypto.randomUUID() },
      403,
      "MODE_REPO_ADD_FORBIDDEN"
    );
    // hub_admin 375px: home + my-repos warning + site-admin users (light/dark).
    await adminPage.setViewportSize({ width: 375, height: 812 });
    for (const themeName of ["light", "dark"]) {
      await setTheme(adminPage, themeName);
      await adminPage.waitForTimeout(120);
      let metrics = await adminPage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assertNoHorizontalOverflow(metrics, `hub_admin my-repos ${themeName}`);
      await shot(adminPage, `e2e-admin-my-repos-${themeName}-375`);
      await navigate(adminPage, "nav-site-admin");
      await adminPage.getByTestId("panel-site-admin").waitFor();
      await adminPage.getByTestId("admin-section-trigger").click();
      await adminPage.getByTestId("site-tab-users").click();
      await adminPage.getByTestId("owner-role-locked").waitFor();
      await adminPage.waitForTimeout(150);
      metrics = await adminPage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assertNoHorizontalOverflow(metrics, `hub_admin site-admin users ${themeName}`);
      await shot(adminPage, `e2e-admin-site-admin-users-${themeName}-375`);
    }
    await adminPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();
    await adminPage.setViewportSize({ width: 1280, height: 860 });
    await navigate(adminPage, "nav-home");
    await adminPage.getByTestId("home-empty-state").waitFor();
    await adminPage.waitForTimeout(120);

    // Other roles observe the same private mode; owner keeps add-repo permission.
    await refresh(guestPage);
    await guestPage.getByTestId("home-empty-state").waitFor();
    await guestPage.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
    assert.ok(
      (await guestPage.getByTestId("home-empty-state").innerText()).includes("仅站长可绑定新仓库"),
      "Guest private-mode guidance should mention owner-only binding"
    );
    await refresh(userPage);
    await userPage.getByTestId("panel-home").waitFor();
    await userPage.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
    await openRepo(userPage, "org/user-demo");
    assert.equal(await userPage.getByTestId("sidebar-repo-org/step3-demo").count(), 0);
    await navigate(userPage, "nav-my-repos");
    await userPage.getByTestId("panel-my-repos").waitFor();
    await userPage.getByText("当前模式下你不能绑定新仓库").waitFor();
    assert.equal(await userPage.getByTestId("toggle-bind-stepper-btn").count(), 0, "user must not get bind button in private");
    await expectApiError(
      regularUser.token,
      "POST",
      "/v1/my/repos",
      { repo: "org/user-attempt", installationId: 9002, repositoryId: 7200, requestId: crypto.randomUUID() },
      403,
      "MODE_REPO_ADD_FORBIDDEN"
    );
    await refresh(ownerPage);
    await ownerPage.getByTestId("panel-home").waitFor();
    await ownerPage.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
    await openRepo(ownerPage, "org/step3-demo");
    await navigate(ownerPage, "nav-my-repos");
    await ownerPage.getByTestId("panel-my-repos").waitFor();
    await ownerPage.getByTestId("toggle-bind-stepper-btn").waitFor();

    // Mode switch 2: hub_admin switches private -> public via 站点管理.
    await navigate(adminPage, "nav-site-admin");
    await adminPage.getByTestId("panel-site-admin").waitFor();
    await adminPage.getByTestId("site-tab-mode").click();
    await adminPage.getByTestId("access-mode-option-public").click();
    await adminPage.getByTestId("save-site-mode-btn").click();
    await adminPage.getByText(/已切换为「公开模式」/).waitFor();
    assert.equal((await api(adminUser.token, "GET", "/v1/site/access-mode")).data.mode, "public");
    assert.equal((await sessionOf(guestUser.token)).capabilities.canAddRepo, false, "explicit guest still cannot bind in public");
    assert.equal((await sessionOf(regularUser.token)).capabilities.canAddRepo, true, "user can bind in public");
    assert.equal((await sessionOf(adminUser.token)).capabilities.canAddRepo, true, "hub_admin can bind in public");
    assert.equal((await sessionOf(siteOwner.token)).capabilities.canAddRepo, true, "owner can bind in public");
    await navigate(adminPage, "nav-home");
    await adminPage.getByTestId("hub-mode-badge").filter({ hasText: "公开模式" }).waitFor();
    await refresh(guestPage);
    await guestPage.getByTestId("home-empty-state").waitFor();
    await guestPage.getByTestId("hub-mode-badge").filter({ hasText: "公开模式" }).waitFor();
    await guestPage.getByTestId("hub-role-badge").filter({ hasText: "访客" }).waitFor();
    const publicGuestEmpty = await guestPage.getByTestId("home-empty-state").innerText();
    assert.ok(
      publicGuestEmpty.includes("公开模式"),
      "Public guest guidance must name 公开模式 (regression: used to hardcode 审批模式)"
    );
    assert.equal(
      publicGuestEmpty.includes("审批模式"),
      false,
      "Public guest guidance must not claim 审批模式"
    );
    await shot(guestPage, "e2e-public-guest-home-1280");
    await expectApiError(
      guestUser.token,
      "POST",
      "/v1/my/repos",
      { repo: "org/guest-public", installationId: 9001, repositoryId: 7300, requestId: crypto.randomUUID() },
      403,
      "MODE_REPO_ADD_FORBIDDEN"
    );
    await refresh(userPage);
    await userPage.getByTestId("panel-home").waitFor();
    await userPage.getByTestId("hub-mode-badge").filter({ hasText: "公开模式" }).waitFor();
    await userPage.getByTestId("hub-role-badge").filter({ hasText: "普通用户" }).waitFor();
    await navigate(userPage, "nav-my-repos");
    await userPage.getByTestId("panel-my-repos").waitFor();
    await userPage.getByTestId("toggle-bind-stepper-btn").waitFor();
    await refresh(ownerPage);
    await ownerPage.getByTestId("panel-home").waitFor();
    await ownerPage.getByTestId("hub-mode-badge").filter({ hasText: "公开模式" }).waitFor();

    // Mode switch 3: back to approval for the repo-rule precedence scenarios.
    await navigate(adminPage, "nav-site-admin");
    await adminPage.getByTestId("panel-site-admin").waitFor();
    await adminPage.getByTestId("site-tab-mode").click();
    await adminPage.getByTestId("access-mode-option-approval").click();
    await adminPage.getByTestId("save-site-mode-btn").click();
    await adminPage.getByText(/已切换为「审批模式」/).waitFor();
    assert.equal((await api(adminUser.token, "GET", "/v1/site/access-mode")).data.mode, "approval");
    // Mode switches must not rewrite existing explicit roles or repo ACLs.
    const usersAfterModes = (await api(siteOwner.token, "GET", "/v1/site/users")).data.users;
    assert.equal(usersAfterModes.find((u) => u.userId === guestUser.userId).hubRole, "guest");
    assert.equal(usersAfterModes.find((u) => u.userId === regularUser.userId).hubRole, "user");
    assert.equal(usersAfterModes.find((u) => u.userId === adminUser.userId).hubRole, "hub_admin");
    assert.equal(usersAfterModes.find((u) => u.userId === siteOwner.userId).hubRole, "owner");
    assert.equal(usersAfterModes.filter((u) => u.hubRole === "owner").length, 1, "Owner must stay unique across mode switches");

    // 8b-v. Repo rule precedence observed through 首页 cards + API outcomes:
    // 黑名单 > 白名单 > 最低角色层级; repo owner/admin overlay always allowed.
    // Step 1: minimum role = user. user (rank 1) and hub_admin (rank 2) see the repo;
    // guest (rank 0) is denied; owner (repo owner) sees via overlay.
    await navigate(ownerPage, "nav-my-repos");
    await ownerPage.getByTestId("panel-my-repos").waitFor();
    await ownerPage.getByTestId("my-repo-item").filter({ hasText: "org/step3-demo" }).click();
    await ownerPage.getByTestId("repo-policy-editor").getByText("org/step3-demo").first().waitFor();
    await selectOption(ownerPage, ownerPage.getByTestId("repo-min-role-select"), "普通用户及以上");
    await ownerPage.getByTestId("save-repo-policy-btn").click();
    await ownerPage.getByText(/已更新最低角色层级为「普通用户及以上」/).waitFor();
    // Whitelist a guest: 白名单 > 最低角色层级.
    await ownerPage.getByTestId("allowlist-tab-whitelist").click();
    await ownerPage.getByTestId("allowlist-github-id-input").fill(String(guestUser.githubId));
    await ownerPage.getByTestId("allowlist-add-btn").click();
    await ownerPage.getByText(`已将 GitHub ID ${guestUser.githubId} 加入白名单`).waitFor();
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_guest_zero" }).waitFor();
    // Whitelisted guest sees the repo in 首页 (access outcome, not just banner).
    await refresh(guestPage);
    await openRepo(guestPage, "org/step3-demo");
    assert.equal(await guestPage.getByTestId("home-empty-state").count(), 0);
    const guestCardText = await guestPage.getByTestId("repo-access-reason-badge").innerText();
    assert.ok(guestCardText.includes("白名单授权"), `Whitelisted guest card should show whitelist reason, got: ${guestCardText}`);
    let guestReposNow = await api(guestUser.token, "GET", "/v1/repos");
    assert.equal(guestReposNow.data.repos.length, 1);
    assert.equal(guestReposNow.data.repos[0].fullName, "org/step3-demo");
    assert.equal(guestReposNow.data.repos[0].hubAccess.allowed, true);
    assert.equal(guestReposNow.data.repos[0].hubAccess.reason, "REPO_WHITELISTED");
    assert.equal((await api(guestUser.token, "GET", `/v1/repos/${step3ProjectId}`)).status, 200);
    const guestUsage = await api(guestUser.token, "GET", "/v1/settings/usage");
    assert.ok(
      guestUsage.data.effectiveRepos.some((r) => r.fullName === "org/step3-demo" && r.reason === "REPO_WHITELISTED"),
      "Whitelisted guest effectiveRepos should include the repo"
    );
    // user sees MIN_ROLE_MET for step3 plus own repo; hub_admin sees step3 too.
    await refresh(userPage);
    await userPage.getByTestId("panel-home").waitFor();
    await openRepo(userPage, "org/step3-demo");
    assert.ok(
      (await userPage.getByTestId("repo-access-reason-badge").innerText()).includes("满足最低角色层级"),
      "User card for min_role=user should show MIN_ROLE_MET reason"
    );
    assert.equal(await userPage.locator('[data-testid^="sidebar-repo-"]').count(), 2);
    const userReposMinUser = await api(regularUser.token, "GET", "/v1/repos");
    assert.equal(
      userReposMinUser.data.repos.find((r) => r.fullName === "org/step3-demo").hubAccess.reason,
      "MIN_ROLE_MET"
    );
    await refresh(adminPage);
    await adminPage.getByTestId("panel-home").waitFor();
    await openRepo(adminPage, "org/step3-demo");
    assert.ok(
      (await adminPage.getByTestId("repo-access-reason-badge").innerText()).includes("满足最低角色层级"),
      "hub_admin card for min_role=user should show MIN_ROLE_MET reason"
    );
    assert.equal(await adminPage.locator('[data-testid^="sidebar-repo-"]').count(), 1);

    // Step 2: raise min_role to owner. Whitelisted guest keeps access (白名单 >
    // 最低角色层级); user and hub_admin are denied; repo owner overlay still allowed.
    await ownerPage.getByTestId("my-repo-item").filter({ hasText: "org/step3-demo" }).click();
    await selectOption(ownerPage, ownerPage.getByTestId("repo-min-role-select"), "仅站长");
    await ownerPage.getByTestId("save-repo-policy-btn").click();
    await ownerPage.getByText(/已更新最低角色层级为「仅站长」/).waitFor();
    await refresh(guestPage);
    await openRepo(guestPage, "org/step3-demo");
    assert.ok(
      (await guestPage.getByTestId("repo-access-reason-badge").innerText()).includes("白名单授权"),
      "Whitelist must win over raised min_role (owner)"
    );
    await refresh(userPage);
    await userPage.getByTestId("panel-home").waitFor();
    await openRepo(userPage, "org/user-demo");
    assert.equal(
      await userPage.getByTestId("sidebar-repo-org/step3-demo").count(),
      0,
      "min_role=owner must deny a hub user who is not repo owner/admin"
    );
    assert.equal(await userPage.locator('[data-testid^="sidebar-repo-"]').count(), 1);
    const userReposDenied = await api(regularUser.token, "GET", "/v1/repos");
    assert.deepEqual(userReposDenied.data.repos.map((r) => r.fullName), ["org/user-demo"]);
    await expectApiError(regularUser.token, "GET", `/v1/repos/${step3ProjectId}`, undefined, 403, "REPO_ACCESS_DENIED");
    await refresh(adminPage);
    await adminPage.getByTestId("panel-home").waitFor();
    await adminPage.getByTestId("home-empty-state").waitFor();
    assert.deepEqual((await api(adminUser.token, "GET", "/v1/repos")).data.repos, []);
    await expectApiError(adminUser.token, "GET", `/v1/repos/${step3ProjectId}`, undefined, 403, "REPO_ACCESS_DENIED");
    await refresh(ownerPage);
    await ownerPage.getByTestId("panel-home").waitFor();
    await openRepo(ownerPage, "org/step3-demo");
    assert.ok(
      (await ownerPage.getByTestId("repo-access-reason-badge").innerText()).includes("仓库所有者/管理员"),
      "Repo owner overlay must bypass raised min_role and show owner/admin reason"
    );
    const ownerReposNow = await api(siteOwner.token, "GET", "/v1/repos");
    assert.equal(
      ownerReposNow.data.repos.find((r) => r.fullName === "org/step3-demo").hubAccess.reason,
      "REPO_OWNER_OR_ADMIN"
    );

    // Step 3: blacklist the whitelisted guest. 黑名单 > 白名单: repo becomes hidden
    // from 首页, empty state appears, API list/detail/effective repos all deny.
    await navigate(ownerPage, "nav-my-repos");
    await ownerPage.getByTestId("panel-my-repos").waitFor();
    await ownerPage.getByTestId("my-repo-item").filter({ hasText: "org/step3-demo" }).click();
    await ownerPage.getByTestId("allowlist-tab-blacklist").click();
    await ownerPage.getByTestId("allowlist-github-id-input").fill(String(guestUser.githubId));
    await ownerPage.getByTestId("allowlist-add-btn").click();
    await ownerPage.getByText(`已将 GitHub ID ${guestUser.githubId} 加入黑名单`).waitFor();
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_guest_zero" }).waitFor();
    await refresh(guestPage);
    await guestPage.getByTestId("home-empty-state").waitFor();
    assert.equal(await guestPage.locator('[data-testid^="sidebar-repo-"]').count(), 0, "Blacklisted guest must not see repo card");
    guestReposNow = await api(guestUser.token, "GET", "/v1/repos");
    assert.deepEqual(guestReposNow.data.repos, []);
    assert.equal(guestReposNow.data.emptyState.show, true);
    await expectApiError(guestUser.token, "GET", `/v1/repos/${step3ProjectId}`, undefined, 403, "REPO_ACCESS_DENIED");
    const guestUsageBlacklisted = await api(guestUser.token, "GET", "/v1/settings/usage");
    assert.deepEqual(guestUsageBlacklisted.data.effectiveRepos, []);
    // Remove guest from blacklist -> whitelist grants access again.
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_guest_zero" }).getByTestId("allowlist-remove-btn").click();
    await ownerPage.getByText(`已从黑名单移除 GitHub ID ${guestUser.githubId}`).waitFor();
    await refresh(guestPage);
    await openRepo(guestPage, "org/step3-demo");
    assert.ok((await guestPage.getByTestId("repo-access-reason-badge").innerText()).includes("白名单授权"));

    // Step 4: 黑名单 > 最低角色层级. Lower min_role back to user, blacklist the
    // regular user: denied despite role rank; removing blacklist restores access.
    await selectOption(ownerPage, ownerPage.getByTestId("repo-min-role-select"), "普通用户及以上");
    await ownerPage.getByTestId("save-repo-policy-btn").click();
    await ownerPage.getByText(/已更新最低角色层级为「普通用户及以上」/).waitFor();
    await ownerPage.getByTestId("allowlist-tab-blacklist").click();
    await ownerPage.getByTestId("allowlist-github-id-input").fill(String(regularUser.githubId));
    await ownerPage.getByTestId("allowlist-add-btn").click();
    await ownerPage.getByText(`已将 GitHub ID ${regularUser.githubId} 加入黑名单`).waitFor();
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_hub_user" }).waitFor();
    await refresh(userPage);
    await userPage.getByTestId("panel-home").waitFor();
    await openRepo(userPage, "org/user-demo");
    assert.equal(
      await userPage.getByTestId("sidebar-repo-org/step3-demo").count(),
      0,
      "Blacklisted user must not see repo even though min_role=user is satisfied"
    );
    const userReposBlacklisted = await api(regularUser.token, "GET", "/v1/repos");
    assert.deepEqual(userReposBlacklisted.data.repos.map((r) => r.fullName), ["org/user-demo"]);
    await expectApiError(regularUser.token, "GET", `/v1/repos/${step3ProjectId}`, undefined, 403, "REPO_ACCESS_DENIED");
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_hub_user" }).getByTestId("allowlist-remove-btn").click();
    await ownerPage.getByText(`已从黑名单移除 GitHub ID ${regularUser.githubId}`).waitFor();
    await refresh(userPage);
    await openRepo(userPage, "org/step3-demo");
    assert.equal(await userPage.locator('[data-testid^="sidebar-repo-"]').count(), 2);

    // Step 5: project repo admin overlay: regular user is added as project admin,
    // then blacklisted while min_role=owner; overlay keeps access + management.
    await ownerPage.getByTestId("allowlist-tab-blacklist").click();
    await ownerPage.getByTestId("allowlist-github-id-input").fill(String(regularUser.githubId));
    await ownerPage.getByTestId("allowlist-add-btn").click();
    await ownerPage.getByText(`已将 GitHub ID ${regularUser.githubId} 加入黑名单`).waitFor();
    await selectOption(ownerPage, ownerPage.getByTestId("repo-min-role-select"), "仅站长");
    await ownerPage.getByTestId("save-repo-policy-btn").click();
    await ownerPage.getByText(/已更新最低角色层级为「仅站长」/).waitFor();
    const memberAdded = await mock(
      "set_member",
      { projectId: step3ProjectId, username: "e2e_hub_user", role: "admin", requestId: crypto.randomUUID() },
      siteOwner.token
    );
    assert.equal(memberAdded.ok, true, "Project admin overlay should be assignable by repo owner");
    await refresh(userPage);
    await userPage.getByTestId("panel-home").waitFor();
    await openRepo(userPage, "org/step3-demo");
    assert.ok(
      (await userPage.getByTestId("repo-access-reason-badge").innerText()).includes("仓库所有者/管理员"),
      "Repo admin overlay must bypass blacklist + min_role and show owner/admin reason"
    );
    const userReposAdminOverlay = await api(regularUser.token, "GET", "/v1/repos");
    assert.equal(
      userReposAdminOverlay.data.repos.find((r) => r.fullName === "org/step3-demo").hubAccess.reason,
      "REPO_OWNER_OR_ADMIN"
    );
    const userRepoDetailOverlay = await api(regularUser.token, "GET", `/v1/repos/${step3ProjectId}`);
    assert.equal(userRepoDetailOverlay.status, 200);
    assert.equal(userRepoDetailOverlay.data.hubAccess.reason, "REPO_OWNER_OR_ADMIN");
    assert.equal(userRepoDetailOverlay.data.capabilities.canManagePolicy, true);

    // Step 6: repo owner overlay is blacklist-proof: owner blacklists self while
    // min_role=owner, still sees + manages the repo; policy owner can list entries.
    await ownerPage.getByTestId("allowlist-github-id-input").fill(String(siteOwner.githubId));
    await ownerPage.getByTestId("allowlist-add-btn").click();
    await ownerPage.getByText(`已将 GitHub ID ${siteOwner.githubId} 加入黑名单`).waitFor();
    await refresh(ownerPage);
    await ownerPage.getByTestId("panel-home").waitFor();
    await openRepo(ownerPage, "org/step3-demo");
    assert.ok(
      (await ownerPage.getByTestId("repo-access-reason-badge").innerText()).includes("仓库所有者/管理员"),
      "Repo owner overlay must bypass blacklist"
    );
    const ownerDetailOverlay = await api(siteOwner.token, "GET", `/v1/repos/${step3ProjectId}`);
    assert.equal(ownerDetailOverlay.status, 200);
    assert.equal(ownerDetailOverlay.data.hubAccess.allowed, true);
    assert.equal(ownerDetailOverlay.data.hubAccess.reason, "REPO_OWNER_OR_ADMIN");
    await navigate(ownerPage, "nav-my-repos");
    await ownerPage.getByTestId("panel-my-repos").waitFor();
    await ownerPage.getByTestId("my-repo-item").filter({ hasText: "org/step3-demo" }).click();
    await ownerPage.getByTestId("repo-policy-editor").getByText("org/step3-demo").first().waitFor();
    await ownerPage.getByTestId("allowlist-tab-blacklist").click();
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_hub_user" }).waitFor();
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_site_owner" }).waitFor();
    // Cleanup: drop owner + user from blacklist and restore min_role=user so the
    // remaining role/transfer/onboarding checks start from a simple policy state.
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_site_owner" }).getByTestId("allowlist-remove-btn").click();
    await ownerPage.getByText(`已从黑名单移除 GitHub ID ${siteOwner.githubId}`).waitFor();
    await ownerPage.getByTestId("allowlist-entry-row").filter({ hasText: "@e2e_hub_user" }).getByTestId("allowlist-remove-btn").click();
    await ownerPage.getByText(`已从黑名单移除 GitHub ID ${regularUser.githubId}`).waitFor();
    await selectOption(ownerPage, ownerPage.getByTestId("repo-min-role-select"), "普通用户及以上");
    await ownerPage.getByTestId("save-repo-policy-btn").click();
    await ownerPage.getByText(/已更新最低角色层级为「普通用户及以上」/).waitFor();

    // 8b-vi. Owner-only 站点管理 surface, unique non-demotable owner, transfer.
    await navigate(ownerPage, "nav-site-admin");
    await ownerPage.getByTestId("panel-site-admin").waitFor();
    await ownerPage.getByTestId("site-tab-owner").click();
    await ownerPage.getByTestId("ownership-transfer-card").waitFor();
    await ownerPage.getByText("站长顶级设置").waitFor();
    await ownerPage.getByTestId("site-tab-users").click();
    await ownerPage.getByTestId("owner-role-locked").filter({ hasText: "站长" }).waitFor();
    assert.equal(await ownerPage.getByTestId("owner-role-locked").count(), 1, "Expected exactly one locked owner row for owner");
    const ownerOwnRow = ownerPage.getByTestId("site-user-row").filter({ hasText: "@e2e_site_owner" });
    await ownerOwnRow.waitFor();
    assert.equal(await ownerOwnRow.getByTestId("site-user-role-select").count(), 0, "Owner row must have no role select");
    assert.equal(await ownerOwnRow.getByTestId("site-user-status-btn").count(), 0, "Owner row must have no disable button");
    assert.equal(await ownerOwnRow.getByRole("button").count(), 0, "Owner row must expose no demote/disable/delete actions");
    assert.ok((await ownerOwnRow.innerText()).includes("站长（唯一，不可降级）"));
    const ownerUsersText = await ownerPage.getByTestId("panel-site-admin").innerText();
    for (const label of ["访客", "普通用户", "中枢管理员", "站长"]) {
      assert.ok(ownerUsersText.includes(label), `Expected role label ${label} in 用户管理`);
    }
    const ownerRoleOptions = await roleChoices(ownerPage);
    assert.deepEqual(ownerRoleOptions.sort(), ["中枢管理员", "普通用户", "访客"].sort());
    // Owner-only API guards: even the owner cannot demote, disable, or delete the owner.
    await expectApiError(
      siteOwner.token,
      "PATCH",
      `/v1/site/users/${siteOwner.userId}/role`,
      { role: "guest", requestId: crypto.randomUUID() },
      400,
      "OWNER_DEMOTION_FORBIDDEN"
    );
    await expectApiError(
      siteOwner.token,
      "PATCH",
      `/v1/site/users/${siteOwner.userId}/status`,
      { enabled: false, requestId: crypto.randomUUID() },
      400,
      "OWNER_DISABLE_FORBIDDEN"
    );
    await expectApiError(
      siteOwner.token,
      "DELETE",
      `/v1/site/users/${siteOwner.userId}`,
      { requestId: crypto.randomUUID() },
      400,
      "OWNER_DELETE_FORBIDDEN"
    );
    const ownerSession = await sessionOf(siteOwner.token);
    assert.equal(ownerSession.capabilities.canTransferOwnership, true);
    assert.equal(ownerSession.capabilities.canManageSettings, true);
    assert.equal(ownerSession.capabilities.canManageSite, true);
    // Owner desktop screenshots of 用户管理 / 站长设置.
    await ownerPage.waitForTimeout(150);
    for (const themeName of ["light", "dark"]) {
      await setTheme(ownerPage, themeName);
      await shot(ownerPage, `e2e-owner-site-admin-users-${themeName}-1280`);
    }
    await ownerPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();
    await ownerPage.getByTestId("site-tab-owner").click();
    await ownerPage.getByTestId("ownership-transfer-card").waitFor();
    for (const themeName of ["light", "dark"]) {
      await setTheme(ownerPage, themeName);
      await shot(ownerPage, `e2e-owner-site-admin-owner-${themeName}-1280`);
    }
    await ownerPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();

    // Owner 375px: all 4 panels including 我的仓库 policy editor + 用户管理 table,
    // light/dark, zero horizontal overflow.
    await ownerPage.setViewportSize({ width: 375, height: 812 });
    for (const panelNav of ["nav-home", "nav-usage", "nav-my-repos", "nav-site-admin"]) {
      await navigate(ownerPage, panelNav);
      if (panelNav === "nav-my-repos") {
        await ownerPage.getByTestId("panel-my-repos").waitFor();
        await ownerPage.getByTestId("my-repo-item").filter({ hasText: "org/step3-demo" }).click();
        await ownerPage.getByTestId("repo-policy-editor").getByText("org/step3-demo").first().waitFor();
      }
      if (panelNav === "nav-site-admin") {
        await ownerPage.getByTestId("panel-site-admin").waitFor();
        await ownerPage.getByTestId("admin-section-trigger").click();
        await ownerPage.getByTestId("site-tab-users").click();
        await ownerPage.getByTestId("owner-role-locked").waitFor();
      }
      await ownerPage.waitForTimeout(150);
      for (const themeName of ["light", "dark"]) {
        await setTheme(ownerPage, themeName);
        await ownerPage.waitForTimeout(120);
        const metrics = await ownerPage.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth
        }));
        assertNoHorizontalOverflow(metrics, `${panelNav} ${themeName}`);
        await shot(ownerPage, `e2e-mobile-owner-${panelNav}-${themeName}-375`);
      }
    }
    await ownerPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();
    await ownerPage.setViewportSize({ width: 1280, height: 860 });
    await ownerPage.getByTestId("site-tab-owner").click();
    await ownerPage.getByTestId("ownership-transfer-card").waitFor();
    await matrix(ownerPage, "system");
    // Ownership transfer: owner -> transferTarget; old owner becomes hub_admin and
    // loses owner-only tab; unique owner invariant holds; transfer back restores.
    const transferSelect = ownerPage.getByTestId("ownership-transfer-card").getByLabel("选择接收站长的账号");
    await selectOption(ownerPage, transferSelect, transferTarget.username);
    await ownerPage.getByRole("button", { name: "确认转让站长", exact: true }).click();
    await ownerPage.getByText(`已将站长身份转让给 @e2e_transfer_target。`).waitFor();
    await ownerPage.getByTestId("site-tab-owner").waitFor({ state: "detached", timeout: 8000 });
    let usersAfterTransfer = (await api(siteOwner.token, "GET", "/v1/site/users")).data.users;
    assert.equal(usersAfterTransfer.filter((u) => u.hubRole === "owner").length, 1, "There must be exactly one owner after transfer");
    assert.equal(usersAfterTransfer.find((u) => u.userId === transferTarget.userId).hubRole, "owner");
    assert.equal(usersAfterTransfer.find((u) => u.userId === siteOwner.userId).hubRole, "hub_admin");
    const oldOwnerSession = await sessionOf(siteOwner.token);
    assert.equal(oldOwnerSession.user.hubRole, "hub_admin");
    assert.equal(oldOwnerSession.capabilities.canTransferOwnership, false);
    assert.equal(oldOwnerSession.capabilities.canManageSettings, false);
    assert.equal(oldOwnerSession.capabilities.canManageSite, true);
    await expectApiError(siteOwner.token, "GET", "/v1/site/settings", undefined, 403, "OWNER_REQUIRED");
    await expectApiError(
      siteOwner.token,
      "POST",
      "/v1/site/ownership/transfer",
      { targetUserId: guestUser.userId, requestId: crypto.randomUUID() },
      403,
      "OWNER_REQUIRED"
    );
    const newOwnerSession = await sessionOf(transferTarget.token);
    assert.equal(newOwnerSession.user.hubRole, "owner");
    assert.equal(newOwnerSession.capabilities.canTransferOwnership, true);
    assert.equal(await ownerPage.getByTestId("site-tab-owner").count(), 0, "Demoted owner must lose owner-only tab");
    assert.equal(await ownerPage.getByTestId("ownership-transfer-card").count(), 0);
    // Transfer back to the original owner and confirm uniqueness + UI restoration.
    const transferredBack = await api(transferTarget.token, "POST", "/v1/site/ownership/transfer", {
      targetUserId: siteOwner.userId,
      requestId: crypto.randomUUID()
    });
    assert.equal(transferredBack.status, 200);
    assert.equal(transferredBack.data.ownerUserId, siteOwner.userId);
    assert.equal((await sessionOf(siteOwner.token)).user.hubRole, "owner");
    assert.equal((await sessionOf(transferTarget.token)).user.hubRole, "hub_admin");
    usersAfterTransfer = (await api(siteOwner.token, "GET", "/v1/site/users")).data.users;
    assert.equal(usersAfterTransfer.filter((u) => u.hubRole === "owner").length, 1, "Owner must remain unique after transfer back");
    await refresh(ownerPage);
    await ownerPage.getByTestId("panel-home").waitFor();
    await ownerPage.getByTestId("hub-role-badge").filter({ hasText: "站长" }).waitFor();
    await navigate(ownerPage, "nav-site-admin");
    await ownerPage.getByTestId("panel-site-admin").waitFor();
    await ownerPage.getByTestId("site-tab-owner").waitFor();
    await matrix(ownerPage, "admin");
    await ownerPage.getByTestId("site-tab-migration").click();
    await ownerPage.getByRole("button", { name: "运行对账检查" }).waitFor();
    await matrix(ownerPage, "audit");

    // 8b-vii. Fresh-site onboarding: only the owner completes mode selection; the
    // owner picks 纯私有, dashboard reflects it, second submission is ONBOARDING_CLOSED.
    const onboardOwner = hub._testing.issueUserToken("e2e_onboard_owner", "owner");
    hub._testing.setHubMode("approval", false);
    await refresh(guestPage);
    await guestPage.getByTestId("panel-home").waitFor();
    await openRepo(guestPage, "org/step3-demo");
    assert.equal(
      await guestPage.getByTestId("access-mode-onboarding").count(),
      0,
      "Non-owner must not be gated by access-mode onboarding"
    );
    await expectApiError(
      guestUser.token,
      "POST",
      "/v1/onboarding/access-mode",
      { mode: "public", requestId: crypto.randomUUID() },
      403,
      "OWNER_REQUIRED"
    );
    await expectApiError(
      adminUser.token,
      "POST",
      "/v1/onboarding/access-mode",
      { mode: "public", requestId: crypto.randomUUID() },
      403,
      "OWNER_REQUIRED"
    );
    const onboard = await openUserPage(onboardOwner);
    const onboardPage = onboard.page;
    await onboardPage.getByTestId("access-mode-onboarding").waitFor();
    assert.equal(await onboardPage.getByTestId("nav-home").count(), 0, "Onboarding gate must hide workspace nav");
    for (const mode of ["public", "approval", "private"]) {
      await onboardPage.getByTestId(`access-mode-option-${mode}`).waitFor();
    }
    for (const themeName of ["light", "dark"]) {
      await setTheme(onboardPage, themeName);
      await shot(onboardPage, `e2e-onboarding-${themeName}-1280`);
    }
    await onboardPage.getByRole("radiogroup", { name: "主题模式" }).getByRole("radio", { name: /自动/ }).click();
    const onboardSession = await sessionOf(onboardOwner.token);
    assert.equal(onboardSession.onboarding.required, true);
    assert.equal(onboardSession.capabilities.canCompleteOnboarding, true);
    await matrix(onboardPage, "onboarding");
    await onboardPage.getByTestId("access-mode-option-private").click();
    await onboardPage.getByTestId("access-mode-onboarding-submit").click();
    await onboardPage.getByTestId("panel-home").waitFor();
    await onboardPage.getByTestId("hub-role-badge").filter({ hasText: "站长" }).waitFor();
    await onboardPage.getByTestId("hub-mode-badge").filter({ hasText: "纯私有" }).waitFor();
    assert.equal(await onboardPage.getByTestId("access-mode-onboarding").count(), 0);
    for (const navId of ["nav-home", "nav-usage", "nav-my-repos", "nav-site-admin"]) {
      await onboardPage.getByTestId(navId).waitFor();
    }
    await openRepo(onboardPage, "org/step3-demo");
    await expectApiError(
      onboardOwner.token,
      "POST",
      "/v1/onboarding/access-mode",
      { mode: "public", requestId: crypto.randomUUID() },
      403,
      "ONBOARDING_CLOSED"
    );
    const afterOnboarding = await sessionOf(onboardOwner.token);
    assert.equal(afterOnboarding.onboarding.complete, true);
    assert.equal(afterOnboarding.onboarding.required, false);
    assert.equal(afterOnboarding.hubAccessMode, "private");
    assert.equal(afterOnboarding.capabilities.canCompleteOnboarding, false);
    await onboard.context.close();
    // Restore mode for the setup-wizard section; guest still lands in dashboard.
    hub._testing.setHubMode("approval", true);
    await refresh(guestPage);
    await guestPage.getByTestId("panel-home").waitFor();
    await openRepo(guestPage, "org/step3-demo");
    await guestPage.getByTestId("hub-mode-badge").filter({ hasText: "审批模式" }).waitFor();
    await userCtx.context.close();
    await adminCtx.context.close();
    await ownerCtx.context.close();
    await guest.context.close();

    // 8c. First-run setup wizard: previous-step actions on every step after step 1.
    setupProxy = createHttpsProxy(webPort);
    await new Promise((resolve) => setupProxy.listen(0, "127.0.0.1", resolve));
    const secureOrigin = `https://127.0.0.1:${setupProxy.address().port}`;
    const setupContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 860 }
    });
    const setupPage = await setupContext.newPage();
    const setupErrors = [];
    setupPage.on("pageerror", (err) => setupErrors.push(err.message));
    setupPage.setDefaultTimeout(12000);
    const setupDialogs = [];
    setupPage.on("dialog", (dialog) => {
      setupDialogs.push(dialog.message());
      void dialog.accept();
    });
    const setupBinding = "b".repeat(43);
    const registeredApp = {
      login: "fixture-registrant",
      githubId: 4242,
      slug: "fixture-tongqi",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    };
    let locked = true;
    let unlockApp = null;
    const setupCalls = [];
    await setupContext.route("**/v1/setup/**", (route) => {
      const url = new URL(route.request().url());
      const action = url.pathname.split("/").pop();
      setupCalls.push(action);
      if (action === "status") return route.fulfill({ json: locked ? { phase: "locked" } : { phase: "setup" } });
      if (action === "unlock")
        return route.fulfill({
          json: { binding: setupBinding, app: unlockApp, expired: false }
        });
      if (action === "authorize") {
        const challenge = crypto.randomBytes(32).toString("base64url");
        const query = new URLSearchParams({ state: challenge, redirect_uri: secureOrigin + "/github/callback" });
        return route.fulfill({ json: {
          state: challenge, validForMs: setupCalls.filter(a => a === "authorize").length === 1 ? 150 : 60000,
          authorizeUrl: "https://github.com/login/oauth/authorize?" + query
        } });
      }
      if (action === "finish") return route.fulfill({ json: {
        ...siteOwner, username: registeredApp.login, hubAccessMode: "approval", onboardingRequired: true
      } });
      if (action === "stop" || action === "cancel" || action === "reset") return route.fulfill({ json: { ok: true } });
      return route.fulfill({
        status: 404,
        json: { error: { code: "NOT_FOUND", message: `Unexpected setup action ${action}` } }
      });
    });
    await setupPage.goto(secureOrigin, { waitUntil: "networkidle" });
    await setupPage.getByRole("heading", { name: "欢迎使用同契" }).waitFor();
    await setupPage.getByRole("button", { name: "重新检查" }).waitFor();
    await matrix(setupPage, "setup-locked");
    locked = false;
    await setupPage.getByRole("button", { name: "重新检查" }).click();
    await setupPage.getByRole("button", { name: "验证并继续" }).waitFor();
    await matrix(setupPage, "setup-welcome");
    assert.equal(await setupPage.getByTestId("setup-prev-btn").count(), 0);
    await setupPage.getByLabel(/安装口令/).fill("e2e-setup-token");
    await setupPage.getByRole("button", { name: "验证并继续", exact: true }).click();
    await setupPage.getByRole("heading", { name: "注册 GitHub 应用" }).waitFor();
    await matrix(setupPage, "setup-app");
    const setupPrev = setupPage.getByTestId("setup-prev-btn");
    await setupPrev.waitFor();
    assert.equal((await setupPrev.innerText()).trim(), "上一步");
    const setupPrevBox = await setupPrev.boundingBox();
    const setupPrimaryBox = await setupPage
      .getByRole("button", { name: "前往 GitHub 注册", exact: true })
      .boundingBox();
    assert.ok(setupPrevBox && setupPrimaryBox);
    assert.ok(setupPrevBox.x < setupPrimaryBox.x, "Setup previous action should sit before primary");
    assert.ok(
      Math.abs(
        setupPrevBox.y + setupPrevBox.height / 2 - (setupPrimaryBox.y + setupPrimaryBox.height / 2)
      ) < 2
    );
    await setupPrev.click();
    await setupPage.getByRole("heading", { name: "欢迎使用同契" }).waitFor();
    assert.ok(setupCalls.includes("cancel"));

    unlockApp = registeredApp;
    await setupPage.getByLabel(/安装口令/).fill("e2e-setup-token");
    await setupPage.getByRole("button", { name: "验证并继续", exact: true }).click();
    await setupPage.getByRole("heading", { name: "确认管理员账号" }).waitFor();
    await matrix(setupPage, "setup-confirm");
    await setupPage.getByTestId("setup-prev-btn").waitFor();
    assert.equal(await setupPage.getByRole("button", { name: "重新注册", exact: true }).count(), 0);
    await setupPage.setViewportSize({ width: 375, height: 812 });
    const setupTheme = setupPage.getByRole("radiogroup", { name: "主题模式" });
    for (const themeName of ["light", "dark"]) {
      await setupTheme
        .getByRole("radio", { name: themeName === "light" ? /浅色模式/ : /深色模式/ })
        .click();
      await setupPage.waitForFunction(
        (theme) => document.documentElement.dataset.theme === theme,
        themeName
      );
      const metrics = await setupPage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assertNoHorizontalOverflow(metrics, `setup step 2 ${themeName}`);
      const box = await setupPage.getByTestId("setup-prev-btn").boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= metrics.innerWidth + 1);
    }
    await setupPage.getByTestId("setup-prev-btn").click();
    await setupPage.getByRole("heading", { name: "注册 GitHub 应用" }).waitFor();
    assert.ok(setupCalls.includes("reset"));
    assert.equal(setupDialogs.length, 1);
    await setupPage.getByTestId("setup-prev-btn").click();
    await setupPage.getByRole("heading", { name: "欢迎使用同契" }).waitFor();
    await setupPage.getByLabel(/安装口令/).fill(crypto.randomBytes(32).toString("hex"));
    await setupPage.getByRole("button", { name: "验证并继续" }).click();

    // Exercise timeout, retry and the final mode step without sending a popup off-site.
    await setupPage.evaluate(() => {
      let attempts = 0;
      window.open = () => ({
        close() {},
        location: { replace(url) {
          if (++attempts === 1) return;
          const state = new URL(url).searchParams.get("state");
          const channel = new BroadcastChannel("tongqi.github." + state);
          channel.postMessage({ state, code: "synthetic" });
          channel.close();
        } }
      });
    });
    const verifyAccount = setupPage.getByRole("button", { name: "验证 GitHub 账号" });
    await verifyAccount.click();
    await setupPage.getByRole("alert").filter({ hasText: /已取消或超时/ }).waitFor();
    assert.ok(setupCalls.includes("stop"));
    await matrix(setupPage, "setup-timeout");
    await verifyAccount.click();
    await setupPage.getByTestId("setup-enter-btn").waitFor();
    assert.equal(await setupPage.getByTestId("access-mode-option-approval").getAttribute("aria-checked"), "true");
    await matrix(setupPage, "setup-mode");
    assert.equal(setupErrors.length, 0, `Setup page errors: ${setupErrors.join("; ")}`);
    await setupContext.close();

    // 9. Verify zero uncaught errors and zero credential leakage anywhere.
    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join("; ")}`);
    assert.equal(extraPageErrors.length, 0, `Access-model page errors: ${extraPageErrors.join("; ")}`);
    const allLogs = [...consoleLogs, ...extraConsoleLogs, ...serverLogs].join("\n");
    const allUrls = [...requestedUrls, ...extraRequestedUrls, page.url()].join("\n");
    for (const secret of [
      testPassword,
      issuedTokenValue,
      devReg.token,
      devSes.token,
      guestUser.token,
      adminUser.token,
      regularUser.token,
      transferTarget.token,
      siteOwner.token
    ]) {
      assert.equal(allLogs.includes(secret), false, "Secret leaked into logs!");
      assert.equal(allUrls.includes(secret), false, "Secret leaked into URLs!");
    }
    assert.equal(/\b(?:usr|agt|ses|mcp)_[0-9a-f]{24,}\b/.test(allUrls), false, "Token pattern found in URLs");
    assert.equal(/\b(?:usr|agt|ses|mcp)_[0-9a-f]{24,}\b/.test(allLogs), false, "Token pattern found in logs");

    console.info("✓ E2E browser suite passed all assertions (desktop + mobile + WS live + reconnect + access model + zero leaks)");
  } finally {
    if (browser) await browser.close();
    setupProxy?.closeAllConnections?.();
    setupProxy?.close();
    webProc.kill("SIGTERM");
    await new Promise((resolve) => mockServer.close(() => resolve()));
  }
}

run().catch((err) => {
  console.error("✗ E2E failed:", err.name, err.stack?.match(/e2e[.]mjs:[0-9:]+/g));
  process.exit(1);
});
