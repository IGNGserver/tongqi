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

    // 1. Open app & verify auth screen + mock notice
    await page.goto(webOrigin, { waitUntil: "networkidle" });
    await page.getByRole("button",{name:"使用 GitHub 登录"}).waitFor();

    // Keyboard check on auth page: Tab reaches skip-link first
    await page.keyboard.press("Tab");
    const firstFocused = await page.evaluate(() => document.activeElement?.className || "");
    assert.ok(firstFocused.includes("skip-link"), `Expected skip-link focus, got: ${firstFocused}`);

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

    // 3. Verify seeded official fixture data renders accurately
    await page.getByText("分页接口").first().waitFor({ timeout: 10_000 });
    await page.getByText("导航面板").first().waitFor({ timeout: 10_000 });
    await page.getByText("游标缺失时读取第一页").first().waitFor({ timeout: 10_000 });
    await page.getByTestId("sync-status-badge").filter({ hasText: "已同步" }).waitFor({ timeout: 10_000 });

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

    const nav = page.getByRole("navigation", { name: "看板导航" });

    // Check Conflicts view renders fixture warn conflict
    await page.getByTestId("nav-conflicts").click();
    await page.getByText("lib/list.ts").first().waitFor({ timeout: 10_000 });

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
    await page.getByLabel("切换当前项目").selectOption(projectId);
    await page.getByTestId("nav-admin").click();
    await page.getByText("e2e_member").first().waitFor({ timeout: 10_000 });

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

    // 5. Open panel session for this project (verify no "发送心跳" button when online)
    await page.getByTestId("nav-sessions").click();
    await page.getByTestId("open-session-btn").click();
    await page.getByTestId("panel-session-status").filter({ hasText: "协作中" }).waitFor({ timeout: 10_000 });
    assert.equal(await page.getByRole("button", { name: "发送心跳" }).count(), 0);
    await page.getByTestId("sync-status-badge").filter({ hasText: "已同步" }).waitFor({ timeout: 10_000 });

    // 6. Start task, precheck conflicts, update actual scope with drift, post decision, finish & record merge
    await page.getByTestId("nav-tasks").click();
    await page.getByTestId("new-task-btn").click();
    await page.getByTestId("new-task-title").fill("支付网关接口");
    await page.getByTestId("new-task-scope-path").fill("src/gateway.ts");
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

    // Switch to actual scope, add unplanned file, precheck, save -> verify drift badge
    await page.getByTestId("scope-source-select").selectOption("actual");
    await page.getByTestId("scope-path-input").fill("src/gateway-extra.ts");
    await page.getByTestId("add-scope-btn").click();
    await page.getByTestId("precheck-conflicts-btn").click();
    await page.getByText("检查完成：这些改动目前与其他任务没有冲突。").waitFor({ timeout: 5_000 });
    await page.getByTestId("save-scopes-btn").click();
    await page.getByText("超出计划").waitFor({ timeout: 5_000 });

    // Post decision in Messages & Decisions (verify single calm safety note, no repeated card warning)
    await page.getByTestId("nav-messages").click();
    await page.getByTestId("messages-safety-note").waitFor({ timeout: 5_000 });
    await page.getByTestId("message-kind-select").selectOption("decision");
    await page.getByTestId("message-text-input").fill("网关错误码统一按 v1 Failure 返回");
    await page.getByTestId("send-message-btn").click();
    await page.getByText("网关错误码统一按 v1 Failure 返回").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByText("非可信文本记录").count(), 0);

    // Finish task & record merge
    await page.getByTestId("nav-tasks").click();
    await page.getByTestId("task-tab-handoff").click();
    await page.getByRole("textbox", { name: /改动总结/ }).fill("完成网关路由与契约验证");
    await page.getByPlaceholder("例如：测试已通过").fill("npm test 通过");
    await page.getByPlaceholder("例如：无前置依赖，可直接合并").fill("无前置依赖，可直接合入");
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
    await page.getByTestId("sync-status-badge").filter({ hasText: "已同步" }).waitFor({ timeout: 10_000 });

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
    await page.getByTestId("mobile-back-to-tasks").click();
    await page.getByRole("list", { name: "项目任务列表" }).waitFor({ timeout: 5_000 });

    // Verify unused nav variable isn't broken by referencing it
    assert.ok(await nav.isVisible());

    // 8b. Onboarding stepper: every step after step 1 has a consistent previous-step
    // button that preserves drafts/lists and fits 375px in both themes.
    const onboardingContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const onboardingPage = await onboardingContext.newPage();
    const onboardingErrors = [];
    onboardingPage.on("pageerror", (err) => onboardingErrors.push(err.message));
    onboardingPage.setDefaultTimeout(12000);
    await onboardingPage.addInitScript((auth) => {
      sessionStorage.setItem("tongqi.web.userAuth.v1", JSON.stringify(auth));
    }, {
      token: "usr_e2e_onboarding_local_token_1234567890",
      userId: "onboarding-admin",
      username: "e2e_onboarding_admin"
    });
    const admissions = { users: [], repositories: [] };
    const githubStatus = {
      githubId: 4242,
      admin: true,
      installUrl: "https://github.com/apps/fixture-tongqi/installations/new",
      pending: [],
      transfers: [],
      stale: false
    };
    await onboardingContext.route("https://github.com/**", (route) => route.abort());
    await onboardingContext.route("**/v1/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== webOrigin) return route.abort();
      const op = url.pathname.slice("/v1/".length);
      const body = req.postDataJSON?.() ?? {};
      if (op === "list_projects") return route.fulfill({ json: { projects: [] } });
      if (op === "github_status") return route.fulfill({ json: githubStatus });
      if (op === "list_hub_admissions") return route.fulfill({ json: admissions });
      if (op === "set_hub_user") {
        const index = admissions.users.findIndex(
          (u) => u.ownerId === body.ownerId && u.githubId === body.githubId
        );
        if (body.allow && index === -1)
          admissions.users.push({ ownerId: body.ownerId, githubId: body.githubId });
        if (!body.allow && index !== -1) admissions.users.splice(index, 1);
        return route.fulfill({ json: { ok: true } });
      }
      if (op === "set_hub_repository") {
        const index = admissions.repositories.findIndex((r) => r.repoId === body.repoId);
        const next = {
          ownerId: body.ownerId,
          installationId: body.installationId,
          repoId: body.repoId
        };
        if (body.allow && index === -1) admissions.repositories.push(next);
        if (!body.allow && index !== -1) admissions.repositories.splice(index, 1);
        return route.fulfill({ json: { ok: true } });
      }
      if (op === "refresh_github") return route.fulfill({ json: { complete: true } });
      return route.fulfill({
        status: 404,
        json: { error: { code: "NOT_FOUND", message: `Unexpected ${op}` } }
      });
    });
    const onboardingDialogs = [];
    onboardingPage.on("dialog", (dialog) => {
      onboardingDialogs.push(dialog.message());
      void dialog.accept();
    });
    await onboardingPage.goto(webOrigin, { waitUntil: "networkidle" });
    await onboardingPage
      .getByTestId("onboarding-heading")
      .filter({ hasText: "接入你的第一个项目" })
      .waitFor();
    await onboardingPage.getByTestId("onboarding-install-link").waitFor();
    assert.equal(await onboardingPage.getByRole("button", { name: "上一步", exact: true }).count(), 0);
    assert.equal(await onboardingPage.getByTestId("onboarding-step-1-prev").count(), 0);

    await onboardingPage.getByTestId("onboarding-step-1-next").click();
    await onboardingPage.getByTestId("hub-admissions").waitFor();
    const step2Prev = onboardingPage.getByTestId("onboarding-step-2-prev");
    const step2Next = onboardingPage.getByTestId("onboarding-step-2-next");
    await step2Prev.waitFor();
    assert.equal(await onboardingPage.getByRole("button", { name: "上一步", exact: true }).count(), 1);
    const desktopStep2Prev = await step2Prev.boundingBox();
    const desktopStep2Next = await step2Next.boundingBox();
    assert.ok(desktopStep2Prev && desktopStep2Next);
    assert.ok(desktopStep2Prev.x < desktopStep2Next.x, "Previous action should sit before primary action");
    assert.ok(
      Math.abs(desktopStep2Prev.y - desktopStep2Next.y) < 2,
      "Previous and primary actions should share a row on desktop"
    );

    await onboardingPage.getByTestId("fill-my-owner-id").click();
    await onboardingPage.getByTestId("fill-my-user-id").click();
    assert.equal(
      await onboardingPage.getByPlaceholder("个人或组织的数字 ID").inputValue(),
      "4242"
    );
    assert.equal(await onboardingPage.getByPlaceholder("成员的 GitHub 数字 ID").inputValue(), "4242");
    await onboardingPage.getByTestId("add-member-btn").click();
    await onboardingPage.getByText(/已添加。完成成员和仓库添加后/).waitFor();
    await onboardingPage.getByPlaceholder("安装后地址栏末尾的数字").fill("9001");
    await onboardingPage.getByPlaceholder("GitHub 仓库的数字 ID").fill("7001");
    await onboardingPage.getByTestId("add-repo-btn").click();
    await onboardingPage.getByText("✓ 已添加 1 个仓库").waitFor();
    assert.equal(await onboardingPage.getByText("✓ 本人账号已加入").count(), 1);

    // Leave unsaved drafts in every input before walking backward.
    await onboardingPage.getByPlaceholder("个人或组织的数字 ID").fill("4244");
    await onboardingPage.getByPlaceholder("成员的 GitHub 数字 ID").fill("4243");
    await onboardingPage.getByPlaceholder("安装后地址栏末尾的数字").fill("9002");
    await onboardingPage.getByPlaceholder("GitHub 仓库的数字 ID").fill("7002");

    await step2Prev.click();
    await onboardingPage.getByTestId("onboarding-install-link").waitFor();
    assert.equal(await onboardingPage.getByTestId("hub-admissions").count(), 0);
    await onboardingPage.getByTestId("onboarding-step-1-next").click();
    await onboardingPage.getByTestId("hub-admissions").waitFor();
    assert.equal(await onboardingPage.getByPlaceholder("个人或组织的数字 ID").inputValue(), "4244");
    assert.equal(await onboardingPage.getByPlaceholder("成员的 GitHub 数字 ID").inputValue(), "4243");
    assert.equal(
      await onboardingPage.getByPlaceholder("安装后地址栏末尾的数字").inputValue(),
      "9002"
    );
    assert.equal(await onboardingPage.getByPlaceholder("GitHub 仓库的数字 ID").inputValue(), "7002");
    assert.equal(await onboardingPage.getByText("✓ 本人账号已加入").count(), 1);
    assert.equal(await onboardingPage.getByText("✓ 已添加 1 个仓库").count(), 1);

    await onboardingPage.getByTestId("onboarding-step-2-next").click();
    const step3Prev = onboardingPage.getByTestId("onboarding-step-3-prev");
    const syncButton = onboardingPage.getByTestId("onboarding-sync-btn");
    await step3Prev.waitFor();
    await syncButton.waitFor();
    assert.equal(await onboardingPage.getByRole("button", { name: "上一步", exact: true }).count(), 1);
    const desktopStep3Prev = await step3Prev.boundingBox();
    const desktopSync = await syncButton.boundingBox();
    assert.ok(desktopStep3Prev && desktopSync);
    assert.ok(desktopStep3Prev.x < desktopSync.x, "Step 3 previous action should precede sync");
    assert.ok(Math.abs(desktopStep3Prev.y - desktopSync.y) < 2);
    await step3Prev.click();
    await onboardingPage.getByTestId("hub-admissions").waitFor();
    assert.equal(await onboardingPage.getByPlaceholder("个人或组织的数字 ID").inputValue(), "4244");
    assert.equal(await onboardingPage.getByPlaceholder("成员的 GitHub 数字 ID").inputValue(), "4243");
    assert.equal(
      await onboardingPage.getByPlaceholder("安装后地址栏末尾的数字").inputValue(),
      "9002"
    );
    assert.equal(await onboardingPage.getByPlaceholder("GitHub 仓库的数字 ID").inputValue(), "7002");
    assert.equal(await onboardingPage.getByText("✓ 已添加 1 个仓库").count(), 1);

    await onboardingPage.setViewportSize({ width: 375, height: 812 });
    const onboardingTheme = onboardingPage.getByRole("radiogroup", { name: "主题模式" });
    for (const themeName of ["light", "dark"]) {
      await onboardingTheme
        .getByRole("radio", { name: themeName === "light" ? /浅色模式/ : /深色模式/ })
        .click();
      await onboardingPage.waitForFunction(
        (theme) => document.documentElement.dataset.theme === theme,
        themeName
      );
      const metrics = await onboardingPage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assertNoHorizontalOverflow(metrics, `onboarding step 2 ${themeName}`);
      for (const testId of ["onboarding-step-2-prev", "onboarding-step-2-next"]) {
        const box = await onboardingPage.getByTestId(testId).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= metrics.innerWidth + 1);
      }
    }
    await onboardingPage.getByTestId("onboarding-step-2-next").click();
    await onboardingPage.getByTestId("onboarding-sync-btn").waitFor();
    for (const themeName of ["light", "dark"]) {
      await onboardingTheme
        .getByRole("radio", { name: themeName === "light" ? /浅色模式/ : /深色模式/ })
        .click();
      await onboardingPage.waitForFunction(
        (theme) => document.documentElement.dataset.theme === theme,
        themeName
      );
      const metrics = await onboardingPage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }));
      assertNoHorizontalOverflow(metrics, `onboarding step 3 ${themeName}`);
      for (const testId of ["onboarding-step-3-prev", "onboarding-sync-btn"]) {
        const box = await onboardingPage.getByTestId(testId).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= metrics.innerWidth + 1);
      }
    }
    assert.equal(onboardingErrors.length, 0, `Onboarding page errors: ${onboardingErrors.join("; ")}`);
    assert.ok(onboardingDialogs.length >= 2, "Expected confirmation dialogs while adding admissions");
    await onboardingContext.close();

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
    let unlockApp = null;
    const setupCalls = [];
    await setupContext.route("**/v1/setup/**", (route) => {
      const url = new URL(route.request().url());
      const action = url.pathname.split("/").pop();
      setupCalls.push(action);
      if (action === "status") return route.fulfill({ json: { phase: "setup" } });
      if (action === "unlock")
        return route.fulfill({
          json: { binding: setupBinding, app: unlockApp, expired: false }
        });
      if (action === "cancel" || action === "reset") return route.fulfill({ json: { ok: true } });
      return route.fulfill({
        status: 404,
        json: { error: { code: "NOT_FOUND", message: `Unexpected setup action ${action}` } }
      });
    });
    await setupPage.goto(secureOrigin, { waitUntil: "networkidle" });
    await setupPage.getByRole("heading", { name: "欢迎使用同契" }).waitFor();
    assert.equal(await setupPage.getByTestId("setup-prev-btn").count(), 0);
    await setupPage.getByLabel(/安装口令/).fill("e2e-setup-token");
    await setupPage.getByRole("button", { name: "验证并继续", exact: true }).click();
    await setupPage.getByRole("heading", { name: "注册 GitHub 应用" }).waitFor();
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
    assert.equal(setupErrors.length, 0, `Setup page errors: ${setupErrors.join("; ")}`);
    await setupContext.close();

    // 9. Verify zero uncaught errors and zero credential leakage anywhere
    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join("; ")}`);
    const allLogs = [...consoleLogs, ...serverLogs].join("\n");
    const allUrls = [...requestedUrls, page.url()].join("\n");
    for (const secret of [testPassword, issuedTokenValue, devReg.token, devSes.token]) {
      assert.equal(allLogs.includes(secret), false, "Secret leaked into logs!");
      assert.equal(allUrls.includes(secret), false, "Secret leaked into URLs!");
    }
    assert.equal(/\b(?:usr|agt|ses)_[0-9a-f]{24,}\b/.test(allUrls), false, "Token pattern found in URLs");
    assert.equal(/\b(?:usr|agt|ses)_[0-9a-f]{24,}\b/.test(allLogs), false, "Token pattern found in logs");

    console.info("✓ E2E browser suite passed all assertions (desktop + mobile + WS live + reconnect + zero leaks)");
  } finally {
    if (browser) await browser.close();
    setupProxy?.closeAllConnections?.();
    setupProxy?.close();
    webProc.kill("SIGTERM");
    await new Promise((resolve) => mockServer.close(() => resolve()));
  }
}

run().catch((err) => {
  console.error("✗ E2E failed:", err);
  process.exit(1);
});
