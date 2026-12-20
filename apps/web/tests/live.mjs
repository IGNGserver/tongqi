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
const nav = (name) =>
  page.getByRole("navigation", { name: "看板导航" }).getByRole("button", { name }).click();
const fill = (placeholder, value) => page.getByPlaceholder(placeholder).fill(value);
const visible = (text) => page.getByText(text).filter({ visible: true }).first().waitFor();
const synced = () => page.getByTestId("sync-status-badge").filter({ hasText: "实时同步" }).waitFor();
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
  await nav(/项目与凭据/);
  const remote=dev;
  await visible("demo/atlas");
  await visible(dev.username);
  const {
    projects: [{ projectId }],
  } = await call("list_projects", {}, remote.token);
  const p = { projectId };
  const write = () => ({ ...p, requestId: randomUUID() });
  const identity = { device: "lab", harness: "OpenCode" };
  await fill("例如 workstation-1", identity.device);
  await fill("例如 Codex / ClaudeCode / OpenCode", identity.harness);
  await button("签发新的 Agent 凭据").click();
  const agent = (await page.getByTestId("issued-agent-token").innerText()).trim();
  assert.ok(agent.length >= 32);
  await button("我已妥善保存，立即隐藏").click();
  await button("签发 Webhook").click();
  const hookSecret = await page.getByTestId("hook-secret").innerText();
  const hookURL = await page.getByText(/^http:.*\/hooks\/github\//).innerText();
  assert.ok(hookURL.startsWith(origin + "/hooks/github/"));
  await button("隐藏 Webhook 密钥").click();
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
  await nav(/设备与会话/);
  await button("开启本项目 Web 协作会话").click();
  await visible("面板会话在线");
  await synced();
  await nav(/任务与范围/);
  await button("新建并认领任务").click();
  await fill("例如 分页接口与游标契约", "分页接口");
  await fill("例如 src/api/list.ts", "lib/list.ts");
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
  const strip = page.getByLabel("任务独立状态");
  await strip.getByText("检查通过 (passed)").waitFor();
  const second = await call("open_session", { ...p, device: "lab2", harness: "Codex" }, remote.token);
  const overlap = await call(
    "start_task",
    { ...write(), title: "导航面板", planned: [{ kind: "file", path: "lib/list.ts", repo: "demo/atlas" }] },
    second.token,
  );
  assert.equal(overlap.conflicts[0].level, "warn");
  await visible("导航面板");
  await nav(/沟通与决策/);
  await page.getByLabel("记录类型").selectOption("decision");
  await page.getByLabel("关联任务（必选）").selectOption({ label: "分页接口" });
  await fill(/游标缺失时统一读取第一页/, "游标为空时返回第一页");
  await button("提交协作记录").click();
  await visible("游标为空时返回第一页");
  await nav(/冲突雷达/);
  await visible("lib/list.ts");
  if (process.env.TONGQI_EVIDENCE) {
    await nav(/总览/);
    await page.getByLabel("项目协作指标").waitFor();
    await visible("send_message");
    await page.mouse.move(0, 0);
    await page.screenshot({ path: process.env.TONGQI_EVIDENCE, fullPage: true });
  }
  assert.ok(sockets.some((ws) => ws.url().endsWith("/ws")));
  await nav(/任务与范围/);
  await page.getByRole("tab", { name: "交接与完成" }).click();
  await page.getByRole("textbox", { name: /改动总结/ }).fill("增加分页");
  await fill("贴真实命令与结论", "模拟测试通过");
  await fill("说明合并顺序、风险或回滚要点", "待合入");
  await button("提交完成结果并释放租约").click();
  await strip.getByText("开发完成 (finished)").waitFor();
  await deliver("pull_request", {
    number: 18,
    pull_request: { ...pr, updated_at: new Date().toISOString(), state: "closed", merged: true },
  });
  await strip.getByText("已合入 (merged)").waitFor();
  console.info("Signed synthetic PR, CI and merge events reached live browser");
  await nav(/沟通与决策/);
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
  await nav(/项目与凭据/);
  const state = await call("get_context", p, second.token);
  assert.equal(state.tasks.length, 2);
  assert.equal(state.sessions.length, 3);
  await button("撤销 Webhook").click();
  await button("签发 Webhook").waitFor();
  const access = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem("tongqi.web.userAuth.v1")).token,
  );
  const panel = await page.evaluate(
    (id) => JSON.parse(sessionStorage.getItem("tongqi.web.panelSessions.v1"))[id].token,
    projectId,
  );
  await page.getByLabel("切换当前项目").selectOption(other.projectId);
  await visible("zz/other");
  assert.equal(await page.getByText("demo/atlas", { exact: true }).count(), 0);
  await page.getByLabel("切换当前项目").selectOption(projectId);
  await visible("demo/atlas");
  await expectLockedWizard(async () => {
    await page.getByRole("button", { name: /用户菜单/ }).click();
    await button("退出").click();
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
