import { acceptanceIdentity } from "../../../tests/acceptance/identity.mjs";
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { chromium } from "playwright-core";

const origin = process.env.TONGQI_TEST_ORIGIN;
assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/, "Set a disposable Compose loopback URL");
assert.deepEqual(await fetch(origin + "/health").then((r) => r.json()), { ok: true });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
const page = await context.newPage();
await page.addInitScript(() => {
  // Chromium offline mode leaves existing sockets alive. Drop this tab's stream
  // explicitly while new connections are unavailable.
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      if (this.url.endsWith("/ws")) window.testStream = this;
    }
  };
});
page.setDefaultTimeout(12000);
const errors = [],
  logs = [],
  urls = [],
  sockets = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (message) => logs.push(message.text()));
page.on("request", (r) => urls.push(r.url()));
page.on("websocket", (ws) => {
  sockets.push(ws);
  urls.push(ws.url());
});
const testId = randomUUID().slice(0, 8);
const {admin:owner,dev,other,repository}=acceptanceIdentity("demo/atlas");
async function call(op, body, token, status = 200) {
  const r = await fetch(origin + "/v1/" + op, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal(r.status, status, op + " returned " + r.status);
  return r.json();
}
const button = (name) => page.getByRole("button", { name, exact: typeof name === "string" });
const nav = (testId) => page.getByTestId(testId).click();
const fill = (placeholder, value) => page.getByPlaceholder(placeholder).fill(value);
const visible = (text) => page.getByText(text).filter({ visible: true }).first().waitFor();
const synced = () => page.getByTestId("sync-status-badge").filter({ hasText: /已同步|实时同步/ }).waitFor();
// This stack has synthetic sessions but no App credentials. Setup stays
// locked before the seeded session and after logout.
async function expectLockedWizard(open) {
  const [status] = await Promise.all([
    page.waitForResponse((r) => r.url() === origin + "/v1/setup/status" && r.status() === 200),
    open(),
  ]);
  assert.equal((await status.json()).phase, "locked");
  await page.getByRole("heading", { name: "欢迎使用同契" }).waitFor();
  await button("重新检查").waitFor();
  assert.equal(await button("使用 GitHub 登录").count(), 0);
}
try {
  await expectLockedWizard(() => page.goto(origin, { waitUntil: "networkidle" }));
  await page.evaluate(user=>sessionStorage.setItem("tongqi.web.userAuth.v1",JSON.stringify(user)),owner);
  await page.reload();
  await synced();
  await nav("nav-admin");
  const remote=dev;
  await visible("demo/atlas");
  await visible(dev.username);
  const {
    projects: [{ projectId }],
  } = await call("list_projects", {}, remote.token);
  const p = { projectId };
  const write = () => ({ ...p, requestId: randomUUID() });
  const identity = { device: "lab", harness: "OpenCode" };
  await page.getByTestId("admin-tab-agents").click();
  await page.getByTestId("agent-device-input").fill(identity.device);
  await page.getByTestId("agent-harness-input").fill(identity.harness);
  await page.getByTestId("issue-agent-btn").click();
  const agent = (await page.getByTestId("issued-agent-token").innerText()).trim();
  assert.ok(agent.length >= 32);
  await page.getByTestId("dismiss-agent-token-btn").click();
  await page.getByTestId("admin-tab-github").click();
  await page.getByTestId("admin-advanced-integrations").locator("summary").click();
  await button("开启 Webhook").click();
  const hookSecret = await page.getByTestId("hook-secret").innerText();
  const hookURL = await page.getByText(/^http:.*\/hooks\/github\//).innerText();
  assert.ok(hookURL.startsWith(origin + "/hooks/github/"));
  await page.getByTestId("webhook-hide-secret-btn").click();
  async function deliver(event, fields, status = 200) {
    const body = JSON.stringify({ repository, ...fields });
    const signature = "sha256=" + createHmac("sha256", hookSecret).update(body).digest("hex");
    const r = await fetch(hookURL, {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": randomUUID(),
        "X-Hub-Signature-256": signature,
      },
    });
    assert.equal(r.status, status);
    if (status === 200) assert.ok((await r.json()).applied);
  }
  const session = await call("open_session", { ...p, ...identity }, agent);
  const mcp = await fetch(origin + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_context", arguments: p } }),
  });
  assert.equal(mcp.status, 200);
  assert.equal(JSON.parse((await mcp.json()).result.content[0].text).sessionId, session.session.sessionId);
  const mismatch = await fetch(origin + "/v1/list_projects", {
    method: "POST", headers: { Origin: "https://unrelated.invalid", "Content-Type": "application/json",
      Authorization: "Bearer " + remote.token }, body: "{}",
  });
  assert.equal(mismatch.status, 403);
  console.info("Web proxy verified MCP session identity and enforced browser origin");
  await nav("nav-sessions");
  await page.getByTestId("open-session-btn").click();
  await page.getByTestId("panel-session-status").filter({ hasText: "协作中" }).waitFor();
  await synced();
  await nav("nav-tasks");
  await page.getByTestId("new-task-btn").click();
  await page.getByTestId("new-task-title").fill("分页接口");
  await page.getByTestId("new-task-scope-path").fill("lib/list.ts");
  await page.getByTestId("new-task-advanced").locator("summary").click();
  await fill("feature/pages", "feat/list");
  await fill("abc1234", "abc1234");
  await fill("42", "18");
  await button("创建并认领").click();
  await page.getByRole("heading", { name: "分页接口" }).waitFor();
  console.info("Browser verified synced membership and issued an agent, opened session and created bound task");
  const sha = "a".repeat(40);
  const pr = { head: { ref: "feat/list", sha, repo: { full_name: "demo/atlas" } }, base: { ref: "main" } };
  await deliver("pull_request", {
    repository: { full_name: repository.full_name },
    number: 18,
    pull_request: { ...pr, updated_at: new Date().toISOString(), state: "open", merged: false },
  }, 403);
  await deliver("pull_request", {
    number: 18,
    pull_request: { ...pr, updated_at: new Date().toISOString(), state: "open", merged: false },
  });
  await deliver("status", {
    id: 12,
    sha,
    updated_at: new Date().toISOString(),
    context: "unit",
    state: "success",
  });
  await page.getByTestId("task-status-checks").filter({ hasText: "检查通过" }).waitFor();
  const second = await call("open_session", { ...p, device: "lab2", harness: "Codex" }, remote.token);
  const overlap = await call(
    "start_task",
    { ...write(), title: "导航面板", planned: [{ kind: "file", path: "lib/list.ts", repo: "demo/atlas" }] },
    second.token,
  );
  assert.equal(overlap.conflicts[0].level, "warn");
  await visible("导航面板");
  await nav("nav-messages");
  await page.getByTestId("message-composer-toggle").click();
  await page.getByTestId("message-kind-select").getByRole("radio", { name: "拍板结论" }).click();
  await page.getByTestId("message-task-select").click();
  await page.getByRole("listbox").getByRole("option", { name: "分页接口" }).first().click();
  await page.getByTestId("message-text-input").fill("游标为空时返回第一页");
  await page.getByTestId("send-message-btn").click();
  await visible("游标为空时返回第一页");
  await nav("nav-conflicts");
  await visible("lib/list.ts");
  if (process.env.TONGQI_EVIDENCE) {
    await nav("nav-overview");
    await page.getByLabel("项目协作指标").waitFor();
    await page.getByTestId("activity-feed").getByText("发送了消息或结论").first().waitFor();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: process.env.TONGQI_EVIDENCE, fullPage: true });
  }
  assert.ok(sockets.some((ws) => ws.url().endsWith("/ws")));
  await nav("nav-tasks");
  await page.getByRole("listitem").filter({ hasText: "分页接口" }).first().click();
  await page.getByRole("heading", { name: "分页接口" }).waitFor();
  await page.getByTestId("task-tab-handoff").click();
  await page.getByRole("textbox", { name: /改动总结/ }).fill("增加分页");
  await fill("例如：测试已通过", "模拟测试通过");
  await fill("例如：无前置依赖，可直接合并", "待合入");
  await page.getByTestId("finish-task-btn").click();
  await page.getByTestId("task-status-progress").filter({ hasText: "开发完成" }).waitFor();
  await deliver("pull_request", {
    number: 18,
    pull_request: { ...pr, updated_at: new Date().toISOString(), state: "closed", merged: true },
  });
  await page.getByTestId("task-status-merge").filter({ hasText: "已合并" }).waitFor();
  console.info("Signed synthetic PR, CI and merge events reached live browser");
  await nav("nav-messages");
  await page.waitForURL(/\/r\/demo\/atlas\/messages/);
  await synced();
  const socket = sockets.findLast((ws) => !ws.isClosed());
  assert.ok(socket);
  const disconnected = socket.waitForEvent("close", { timeout: 8000 });
  await context.setOffline(true);
  await page.evaluate(() => window.testStream.close(1000));
  await disconnected;
  await call("send_message", { ...write(), kind: "fyi", text: "断线补读 " + testId }, second.token);
  await context.setOffline(false);
  await synced();
  await visible("断线补读 " + testId);
  console.info("Second member overlap delivered, WebSocket disconnected and recovered missed message");
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2));
  await page.setViewportSize({ width: 1280, height: 860 });
  await nav("nav-admin");
  const state = await call("get_context", p, second.token);
  assert.equal(state.tasks.length, 2);
  assert.equal(state.sessions.length, 3);
  await page.getByTestId("admin-tab-github").click();
  await page.getByTestId("admin-advanced-integrations").locator("summary").click();
  await page.getByTestId("webhook-toggle-btn").click();
  await button("开启 Webhook").waitFor();
  const access = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem("tongqi.web.userAuth.v1")).token,
  );
  const panel = await page.evaluate(
    (id) => JSON.parse(sessionStorage.getItem("tongqi.web.panelSessions.v1"))[id].token,
    projectId,
  );
  await page.getByTestId("sidebar-repo-zz/other").click();
  await page.waitForURL(/\/r\/zz\/other/);
  await nav("nav-admin");
  await page.getByTestId("admin-tab-members").click();
  await visible("zz/other");
  assert.equal(await page.getByRole("heading", { name: "demo/atlas", exact: true }).count(), 0);
  await page.getByTestId("sidebar-repo-demo/atlas").click();
  await page.waitForURL(/\/r\/demo\/atlas/);
  await visible("demo/atlas");
  await expectLockedWizard(async () => {
    await page.getByTestId("user-menu-trigger").click();
    await page.getByTestId("user-menu-signout").click();
  });
  await call("list_projects", {}, access, 401);
  await call("get_context", p, panel, 401);
  await call("get_context", p, session.token);
  assert.equal(errors.length, 0);
  for (const key of [
    owner.token,
    agent,
    hookSecret,
    access,
    panel,
    remote.token,
    session.token,
    second.token,
  ])
    assert.ok(
      ![...logs, ...urls].some((line) => line.includes(key)),
      "credential appeared in a URL or browser log",
    );
  console.info("Mobile width, credential checks and real MySQL snapshot passed");
} finally {
  await browser.close();
}
