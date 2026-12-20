import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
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
    await page.getByTestId("sync-status-badge").filter({ hasText: "实时同步" }).waitFor({ timeout: 10_000 });

    // 3b. Verify ThemeSwitcher 3-state capsule persists to localStorage and toggles dataset.theme
    const themeGroup = page.getByRole("radiogroup", { name: "主题模式" });
    await themeGroup.getByRole("radio", { name: /深色模式/ }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    assert.equal(await page.evaluate(() => localStorage.getItem("tongqi.web.theme.v1")), "dark");
    await themeGroup.getByRole("radio", { name: /浅色模式/ }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    assert.equal(await page.evaluate(() => localStorage.getItem("tongqi.web.theme.v1")), "light");
    await themeGroup.getByRole("radio", { name: /Auto/ }).click();
    assert.equal(await page.evaluate(() => localStorage.getItem("tongqi.web.theme.v1")), "system");

    // 3c. Verify Cmd/Ctrl+K Command Palette opens, filters, navigates, and closes on Escape
    await page.keyboard.press("Control+k");
    const cmdDialog = page.getByRole("dialog", { name: "命令面板" });
    await cmdDialog.waitFor({ timeout: 5_000 });
    await cmdDialog.getByRole("combobox").fill("冲突雷达");
    await page.keyboard.press("Enter");
    await cmdDialog.waitFor({ state: "detached", timeout: 5_000 });
    await page.getByText("lib/list.ts").first().waitFor({ timeout: 10_000 });
    await page.keyboard.press("Control+k");
    await cmdDialog.waitFor({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await cmdDialog.waitFor({ state: "detached", timeout: 5_000 });

    // 3d. Verify User Menu dropdown reveals 退出 and closes on Escape
    await page.getByRole("button", { name: /用户菜单/ }).click();
    await page.getByRole("button", { name: "退出", exact: true }).waitFor({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "退出", exact: true }).waitFor({ state: "detached", timeout: 5_000 });

    const nav = page.getByRole("navigation", { name: "看板导航" });

    // Check Conflicts Radar renders fixture warn conflict
    await nav.getByRole("button", { name: /冲突雷达/ }).click();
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
    await nav.getByRole("button", { name: /项目与凭据/ }).click();
    await page.getByText("e2e_member").first().waitFor({ timeout: 10_000 });

    await page.getByPlaceholder("例如 workstation-1").fill("mac-studio");
    await page.getByPlaceholder("例如 Codex / ClaudeCode / OpenCode").fill("Codex");
    await page.getByRole("button", { name: "签发新的 Agent 凭据" }).click();
    const tokenEl = page.getByTestId("issued-agent-token");
    await tokenEl.waitFor({ timeout: 10_000 });
    const issuedTokenValue = (await tokenEl.textContent())?.trim() || "";
    assert.ok(issuedTokenValue.length >= 32, "Issued agent token should be >= 32 chars");

    await page.getByRole("button", { name: "我已妥善保存，立即隐藏" }).click();
    await tokenEl.waitFor({ state: "detached", timeout: 5_000 });

    // 5. Open panel session for this project
    await nav.getByRole("button", { name: /设备与会话/ }).click();
    await page.getByRole("button", { name: "开启本项目 Web 协作会话" }).click();
    await page.getByText("面板会话在线").waitFor({ timeout: 10_000 });
    await page.getByTestId("sync-status-badge").filter({ hasText: "实时同步" }).waitFor({ timeout: 10_000 });

    // 6. Start task, precheck conflicts, update actual scope with drift, post decision, finish & record merge
    await nav.getByRole("button", { name: /任务与范围/ }).click();
    await page.getByRole("button", { name: "新建并认领任务" }).click();
    await page.getByPlaceholder("例如 分页接口与游标契约").fill("支付网关接口");
    await page.getByPlaceholder("例如 src/api/list.ts").fill("src/gateway.ts");
    await page.getByPlaceholder("feature/pages").fill("feat/gateway");
    await page.getByPlaceholder("abc1234").fill("abc1234");
    await page.getByPlaceholder("42").fill("18");
    await page.getByRole("button", { name: "创建并认领" }).click();
    await page.getByRole("heading", { name: "支付网关接口" }).waitFor({ timeout: 10_000 });

    // Independent status badges visible
    const statusStrip = page.getByLabel("任务独立状态");
    await statusStrip.getByText("检查未知 (unknown)").waitFor({ timeout: 5_000 });
    await statusStrip.getByText("未合入 (open)").waitFor({ timeout: 5_000 });

    // Switch to actual scope, add unplanned file, precheck, save -> verify drift badge
    await page.getByLabel("选择编辑计划范围还是实际范围").selectOption("actual");
    await page.getByPlaceholder("例如 lib/list.ts 或 api/pages").fill("src/gateway-extra.ts");
    await page.getByRole("button", { name: "加入待提交列表" }).click();
    await page.getByRole("button", { name: "预检冲突（无副作用）" }).click();
    await page.getByText("预检完成：拟提交范围与其他任务无冲突。").waitFor({ timeout: 5_000 });
    await page.getByRole("button", { name: /保存 实际范围/ }).click();
    await page.getByText("超出计划").waitFor({ timeout: 5_000 });

    // Post decision in Messages & Decisions (and verify untrusted-text disclaimer)
    await nav.getByRole("button", { name: /沟通与决策/ }).click();
    await page.getByText("非可信协作记录声明").waitFor({ timeout: 5_000 });
    await page.getByLabel("记录类型").selectOption("decision");
    await page.getByPlaceholder(/游标缺失时统一读取第一页/).fill("网关错误码统一按 v1 Failure 返回");
    await page.getByRole("button", { name: "提交协作记录" }).click();
    await page.getByText("网关错误码统一按 v1 Failure 返回").waitFor({ timeout: 5_000 });

    // Finish task & record merge
    await nav.getByRole("button", { name: /任务与范围/ }).click();
    await page.getByRole("tab", { name: "交接与完成" }).click();
    await page.getByRole("textbox", { name: /改动总结/ }).fill("完成网关路由与契约验证");
    await page.getByPlaceholder("贴真实命令与结论").fill("npm test 通过");
    await page.getByPlaceholder("说明合并顺序、风险或回滚要点").fill("无前置依赖，可直接合入");
    await page.getByRole("button", { name: "提交完成结果并释放租约" }).click();
    await statusStrip.getByText("开发完成 (finished)").waitFor({ timeout: 5_000 });

    await page.getByRole("button", { name: "记录已合入" }).click();
    await statusStrip.getByText("已合入 (merged)").waitFor({ timeout: 5_000 });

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
    await page.getByTestId("sync-status-badge").filter({ hasText: "实时同步" }).waitFor({ timeout: 10_000 });

    // 8. Mobile readability check (375x812)
    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForTimeout(200);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    }));
    assert.ok(
      overflow.scrollWidth <= overflow.innerWidth + 2,
      `Mobile horizontal overflow detected: scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth}`
    );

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
    webProc.kill("SIGTERM");
    await new Promise((resolve) => mockServer.close(() => resolve()));
  }
}

run().catch((err) => {
  console.error("✗ E2E failed:", err);
  process.exit(1);
});
