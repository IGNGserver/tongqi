import { fixtures } from "./fixtures.ts";
import { exerciseMcp } from "./access-mcp.ts";
import { githubFlow } from "./github-flow.ts";
import { transaction } from "../packages/database/db.ts";
import { maintain } from "../apps/server/lifecycle.ts";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import { server } from "../apps/server/http.ts";
import {
  output,
  failure,
  tools,
  type Operation,
  type Response,
  type Failure,
  type Scope,
} from "../packages/protocol/v1.ts";
import { temporaryDatabase } from "./mysql.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: ReturnType<typeof server>;
let url: string;
let now = Date.now();
before(async () => {
  process.env.TONGQI_HOOK_KEY = randomUUID();
  process.env.TONGQI_LOGIN_DAYS = "7";
  process.env.TONGQI_REGISTRATION = "open";
  db = await temporaryDatabase();
  app = server(db.pool, () => now);
  app.http.listen(0, "127.0.0.1");
  await once(app.http, "listening");
  const addr = app.http.address();
  assert.ok(addr && typeof addr === "object");
  url = "http://127.0.0.1:" + addr.port;
  assert.equal((await fetch(url + "/health")).status, 200);
});
after(async () => {
  await app?.close();
  await db?.close();
});

async function post(path: string, token: string, body: unknown) {
  return fetch(url + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body),
  });
}
async function call<K extends Operation>(op: K, token: string, body: unknown): Promise<Response<K>> {
  const r = await post("/v1/" + op, token, body);
  const data = await r.json();
  assert.equal(r.status, 200, op + " " + JSON.stringify(data.error));
  return output[op].parse(data) as Response<K>;
}
async function denied(op: Operation, token: string, body: unknown, code: Failure["error"]["code"]) {
  const r = await post("/v1/" + op, token, body);
  assert.ok(r.status >= 400 && r.status < 500, op + " " + r.status);
  assert.equal(failure.parse(await r.json()).error.code, code);
}
const write = (p: { projectId: string }) => ({ ...p, requestId: randomUUID() });
const device = { device: "lab", harness: "DSH" };
const repo = "demo/atlas";
const file: Scope = { repo, path: "src/pages.ts", kind: "file" };
const fixture = ()=>fixtures(db.pool,()=>now);
async function setup() {
  const owner = await fixture().account(), dev = await fixture().account();
  const p = await fixture().project(owner.userId,repo);
  await fixture().role(p,dev.userId,"developer");
  const agent = await call("issue_agent", dev.token, { ...p, ...device });
  const open = (token: string) => call("open_session", token, { ...p, ...device });
  const a = await open(owner.token),
    b = await open(agent.token),
    c = await open(agent.token);
  return { owner, dev, agent, p, a, b, c };
}

test("concurrent retries, same-agent sessions, scope replacement and atomic exclusive leases", async () => {
  const { p, a, b, c } = await setup();
  const start = { ...write(p), title: "新增分页", planned: [file] };
  const [first, retry] = await Promise.all([
    call("start_task", b.token, start),
    call("start_task", b.token, start),
  ]);
  assert.deepEqual(first, retry);
  await denied("start_task", b.token, { ...start, title: "另一任务" }, "CONFLICT");
  const t = await call("start_task", c.token, { ...write(p), title: "修改样式", planned: [file] });
  assert.equal(t.conflicts[0].level, "warn");
  const taskId = t.task.taskId;
  await denied("update_scope", b.token, { ...write(p), taskId, source: "actual", scopes: [] }, "NOT_OWNER");
  const other = { ...file, path: "ui/nav.ts" };
  assert.equal(
    (await call("check_conflicts", c.token, { ...p, taskId, scopes: [other] })).conflicts.length,
    0,
  );
  assert.equal(
    (await call("update_scope", c.token, { ...write(p), taskId, source: "planned", scopes: [other] }))
      .conflicts.length,
    0,
  );
  assert.equal(
    (await call("update_scope", c.token, { ...write(p), taskId, source: "actual", scopes: [file] })).conflicts
      .length,
    1,
  );
  const planned = [{ repo, path: "release/v1", kind: "exclusive" }];
  const results = await Promise.all(
    [a, b].map((s) => post("/v1/start_task", s.token, { ...write(p), title: "发版", planned })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await results.find((r) => r.status === 409)!.json()).error.code, "EXCLUSIVE_BUSY");
  const board = await call("get_context", b.token, p);
  assert.equal(board.tasks.length, 3);
  assert.equal(
    (await call("get_updates", b.token, { ...p, after: 0 })).events.filter((e) => e.type === "start_task")
      .length,
    3,
  );
});

test("contract versions, transitive cycle prevention, handoff and independent development vs merge", async () => {
  const { p, owner, a, b, c } = await setup();
  const start = async (token: string, title: string) =>
    (await call("start_task", token, { ...write(p), title })).task.taskId;
  const api = await start(a.token, "接口"),
    ui = await start(b.token, "面板"),
    plugin = await start(c.token, "插件");
  const contract = {
    taskId: api,
    key: "pages",
    before: "无",
    after: "游标可选",
    compatibility: "旧版可用",
    example: "GET /pages",
    evidence: "通过",
    expectedVersion: 0,
  };
  assert.equal((await call("put_contract", a.token, { ...write(p), ...contract })).version, 1);
  await denied("put_contract", a.token, { ...write(p), ...contract }, "CONFLICT");
  await denied(
    "put_contract",
    b.token,
    { ...write(p), ...contract, taskId: ui, expectedVersion: 1 },
    "NOT_OWNER",
  );
  const dep = (taskId: string, id: string) => ({ ...write(p), taskId, dependsOn: [id] });
  await call("set_dependencies", b.token, dep(ui, api));
  await call("set_dependencies", c.token, dep(plugin, ui));
  await denied("set_dependencies", a.token, dep(api, plugin), "CYCLE");
  await denied("set_dependencies", a.token, dep(api, api), "CYCLE");
  const status = await call("report_progress", b.token, {
    ...write(p),
    taskId: ui,
    note: "基于样例验证",
    progress: "testing",
    bindings: [{ repo, branch: "feature/ui", target: "main", baseSha: "ab12345", pr: 11 }],
  });
  assert.equal(status.task.merge, "waiting");
  assert.equal(status.task.progress, "testing");
  await call("handoff_task", b.token, {
    ...write(p),
    taskId: ui,
    toSessionId: c.session.sessionId,
    note: "移交",
  });
  const finish = (taskId: string) => ({
    ...write(p),
    taskId,
    summary: "已完成",
    tests: "通过",
    handoff: "等待审查",
  });
  await denied("finish_task", b.token, finish(ui), "NOT_OWNER");
  await call("finish_task", c.token, finish(ui));
  await denied("record_merge", owner.token, { ...write(p), taskId: ui }, "DEPENDENCY_PENDING");
  await call("finish_task", a.token, finish(api));
  await denied("record_merge", a.token, { ...write(p), taskId: api }, "FORBIDDEN");
  await call("record_merge", owner.token, { ...write(p), taskId: api });
  const board = await call("get_context", b.token, p);
  assert.equal(board.tasks.find((t) => t.taskId === ui)?.merge, "open");
  assert.equal(board.tasks.find((t) => t.taskId === plugin)?.merge, "waiting");
  assert.equal(board.contracts[0].key, "pages");
});

test("offline ownership cannot silently reacquire a released exclusive lease", async () => {
  const { p, a, b } = await setup();
  const planned = [{ repo, path: "package", kind: "exclusive" }];
  const {
    task: { taskId },
  } = await call("start_task", a.token, { ...write(p), title: "构建", planned });
  now += 91_000;
  await denied("handoff_task", a.token, { ...write(p), taskId, note: "交接" }, "STALE_SESSION");
  await call("heartbeat", b.token, p);
  assert.equal((await call("get_context", b.token, p)).tasks[0].leaseActive, false);
  const next = await call("start_task", b.token, { ...write(p), title: "接手", planned });
  await call("heartbeat", a.token, p);
  await denied("claim_task", a.token, { ...write(p), taskId }, "EXCLUSIVE_BUSY");
  await call("handoff_task", b.token, { ...write(p), taskId: next.task.taskId, note: "释放" });
  await call("claim_task", a.token, { ...write(p), taskId });
  assert.equal((await call("get_context", b.token, p)).tasks.filter((t) => t.leaseActive).length, 1);
});

async function stream(token: string, projectId: string, after = 0) {
  const ws = new WebSocket(url.replace("http:", "ws:") + "/ws");
  await once(ws, "open");
  const closed = once(ws, "close").then(([code]) => code);
  const next = () =>
    once(ws, "message", { signal: AbortSignal.timeout(5000) }).then(([data]) =>
      output.get_updates.parse(JSON.parse(data.toString())),
    );
  ws.send(JSON.stringify({ token, projectId, after }));
  return { ws, closed, next };
}
async function rpc(token: string, method: string, params: unknown = {}) {
  const r = await post("/mcp", token, { jsonrpc: "2.0", method, id: 42, params });
  assert.equal(r.status, 200);
  return (await r.json()).result;
}

test(
  "private questions only reach their session, one reply, cursor replay and revocation",
  { timeout: 20000 },
  async () => {
    const { p, dev, agent, a, b, c } = await setup();
    const sub = await stream(b.token, p.projectId);
    const first = await sub.next();
    sub.ws.close();
    await sub.closed;
    const ask = await call("send_message", a.token, {
      ...write(p),
      kind: "ask",
      toSessionId: b.session.sessionId,
      text: "请核对分页规则",
    });
    const replay = await stream(b.token, p.projectId, first.cursor);
    const page = await replay.next();
    assert.equal(page.events.length, 1);
    assert.equal(page.events[0].message?.needsReply, true);
    for (const token of [c.token, agent.token, dev.token]) {
      assert.equal((await call("get_context", token, p)).messages.length, 0);
      assert.deepEqual((await call("get_updates", token, { ...p, after: first.cursor })).events, []);
    }
    const reply = { kind: "reply", replyTo: ask.messageId, toSessionId: a.session.sessionId, text: "已核对" };
    await denied("send_message", c.token, { ...write(p), ...reply }, "NOT_FOUND");
    await call("send_message", b.token, { ...write(p), ...reply });
    await denied("send_message", b.token, { ...write(p), ...reply }, "CONFLICT");
    assert.equal((await call("get_context", b.token, p)).messages[0].needsReply, false);
    await call("revoke_agent", dev.token, { ...write(p), agentId: agent.agent.agentId });
    assert.equal(await replay.closed, 4401);
    await denied("heartbeat", b.token, p, "UNAUTHENTICATED");
    await denied("open_session", agent.token, { ...p, ...device }, "UNAUTHENTICATED");
    assert.equal((await post("/mcp", c.token, { jsonrpc: "2.0", method: "tools/list", id: 2 })).status, 401);
  },
);

test(
  "project checks apply to HTTP, MCP arguments, nested resources and live subscriptions",
  { timeout: 20000 },
  async () => {
    const { owner, dev, p, a, b, agent } = await setup();
    // MCP evaluates explicit/new ACLs only: mirror the migration-imported grant.
    await fixture().access(p, dev.githubId);
    const other = await fixture().project(owner.userId,"demo/other");
    const alien = await call("open_session", owner.token, { ...other, ...device });
    const taskId = (await call("start_task", alien.token, { ...write(other), title: "独立任务" })).task
      .taskId;
    await denied("get_context", dev.token, other, "FORBIDDEN");
    await denied("get_context", a.token, other, "FORBIDDEN");
    await denied("get_updates", agent.token, { ...other, after: 0 }, "FORBIDDEN");
    await denied("list_projects", agent.token, {}, "FORBIDDEN");
    await denied("claim_task", a.token, { ...write(p), taskId }, "NOT_FOUND");
    await denied(
      "send_message",
      b.token,
      { ...write(p), kind: "fyi", toSessionId: alien.session.sessionId, text: "隔离" },
      "NOT_FOUND",
    );
    await denied(
      "set_member",
      dev.token,
      { ...write(p), username: dev.username, role: "admin" },
      "FORBIDDEN",
    );
    await denied("open_session", agent.token, { ...p, ...device, device: "elsewhere" }, "FORBIDDEN");
    assert.equal(await (await stream(b.token, other.projectId)).closed, 4403);
    assert.equal(
      (await rpc(b.token, "initialize", { protocolVersion: "2025-06-18" })).protocolVersion,
      "2025-06-18",
    );
    assert.deepEqual(
      (await rpc(b.token, "tools/list")).tools.map((t: { name: string }) => t.name),
      tools,
    );
    const run = (name: string, args: unknown) => rpc(b.token, "tools/call", { name, arguments: args });
    const deniedProject = await post("/mcp", b.token, {
      jsonrpc: "2.0", method: "tools/call", id: 42, params: { name: "get_context", arguments: other },
    });
    assert.equal(deniedProject.status, 200);
    const blocked = await deniedProject.json();
    assert.equal(blocked.result, undefined);
    assert.equal(blocked.error.code, -32030);
    assert.equal(blocked.error.data.code, "MCP_REPO_ACCESS_REVOKED");
    const created = await run("start_task", { ...write(p), title: "从 MCP 创建" });
    const createdId = output.start_task.parse(JSON.parse(created.content[0].text)).task.taskId;
    assert.equal((await call("get_context", a.token, p)).tasks[0].taskId, createdId);
    const sub = await stream(dev.token, p.projectId);
    await sub.next();
    await fixture().role(p,dev.userId,null);
    assert.equal(await sub.closed, 4403);
    await denied("get_context", b.token, p, "UNAUTHENTICATED");
    await fixture().role(p,dev.userId,"developer");
    await call("open_session", dev.token, { ...p, ...device });
    await denied("get_context", agent.token, p, "UNAUTHENTICATED");
    assert.equal((await call("get_context", dev.token, p)).project.role, "developer");
  },
);

test("visible event pagination crosses private gaps without exposing hidden traffic", async () => {
  const { p, a, b, c } = await setup();
  const after = (await call("get_context", c.token, p)).cursor;
  for (let i = 0; i < 101; i++) {
    await call("send_message", a.token, { ...write(p), kind: "fyi", text: "进度 " + i });
    if (i === 99)
      await call("send_message", a.token, {
        ...write(p),
        kind: "ask",
        toSessionId: b.session.sessionId,
        text: "会话私信",
      });
  }
  const first = await call("get_updates", c.token, { ...p, after });
  assert.equal(first.events.length, 100);
  assert.equal(first.more, true);
  const second = await call("get_updates", c.token, { ...p, after: first.cursor });
  assert.equal(second.more, false);
  assert.deepEqual(
    second.events.map((e) => e.message?.text),
    ["进度 100"],
  );
  const board = await call("get_context", c.token, p);
  assert.equal(board.messages.length, 100);
  assert.equal(board.cursor, second.cursor);
  assert.ok(board.messages.every((m) => !m.toSessionId));
});

test("human logout/expiry invalidate the entire login across projects, not independent agent grants", async () => {
  const { p, owner, a, agent, b } = await setup();
  const other = await fixture().project(owner.userId,"demo/other");
  const sibling = await call("open_session", owner.token, { ...other, ...device });
  const sub = await stream(a.token, p.projectId);
  await sub.next();
  await denied("logout", b.token, {}, "UNAUTHENTICATED");
  await call("logout", owner.token, {});
  assert.equal(await sub.closed, 4401);
  await denied("list_projects", owner.token, {}, "UNAUTHENTICATED");
  await denied("get_context", sibling.token, other, "UNAUTHENTICATED");
  const board = await call("get_context", b.token, p);
  assert.equal(board.sessions.find((s) => s.sessionId === a.session.sessionId)?.online, false);
  const old = now;
  try {
    const { p, dev } = await setup();
    const ui = await call("open_session", dev.token, { ...p, ...device });
    now += 8 * 86400000;
    await denied("list_projects", dev.token, {}, "UNAUTHENTICATED");
    await denied("heartbeat", ui.token, p, "UNAUTHENTICATED");
    await denied("heartbeat", b.token, { projectId: board.project.projectId }, "FORBIDDEN");
    await db.pool.execute("UPDATE github_projects SET checked_at=? WHERE project_id=?",[now,board.project.projectId]);
    // The repository scan alone cannot renew the user's OAuth evidence.
    await denied("heartbeat", b.token, { projectId: board.project.projectId }, "FORBIDDEN");
    await db.pool.execute("UPDATE hub_proofs SET expires=? WHERE repo_id=(SELECT repo_id FROM github_projects WHERE project_id=?)",
      [now+3600_000,board.project.projectId]);
    await call("heartbeat", b.token, { projectId: board.project.projectId });
    await call("open_session", agent.token, { projectId: board.project.projectId, ...device });
  } finally {
    now = old;
  }
});

test("GitHub-only login and directory on MySQL", async () => {
  await githubFlow(db.pool);
});

async function github(
  hook: Response<"issue_webhook">,
  event: string,
  fields: object,
  delivery = randomUUID(),
  key = hook.secret,
) {
  const binding = await transaction(db.pool, (sql) =>
    sql.one<{ repo_id: number; account_id: number }>(
      `SELECT g.repo_id,g.account_id FROM github_projects g
       JOIN github_hooks h ON h.project_id=g.project_id WHERE h.id=?`,
      hook.hookId,
    ),
  );
  const repository = { full_name: repo, id: binding?.repo_id, owner: { id: binding?.account_id } };
  const body = JSON.stringify({ repository, ...fields });
  const signature = "sha256=" + createHmac("sha256", key).update(body).digest("hex");
  return fetch(url + "/hooks/github/" + hook.hookId, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": event,
      "X-GitHub-Delivery": delivery,
      "X-Hub-Signature-256": signature,
    },
  });
}
const binding = { repo, branch: "feature/list", target: "main", baseSha: "abc1234" };
const head = "a".repeat(40);
const stamp = (time: number) => new Date(time * 1000).toISOString();
function prEvent(pr: number, updated: number, merged = false, sha = head) {
  return {
    number: pr,
    pull_request: {
      head: { ref: binding.branch, sha, repo: { full_name: repo } },
      base: { ref: binding.target },
      state: merged ? "closed" : "open",
      merged,
      updated_at: stamp(updated),
    },
  };
}

test("GitHub hooks verify bytes, isolate identical repository names, deduplicate concurrent delivery and revoke", async () => {
  const { owner, dev, a, p } = await setup();
  const second = await setup();
  const issue = { ...p, repo };
  await denied("issue_webhook", a.token, issue, "FORBIDDEN");
  await denied("issue_webhook", dev.token, issue, "FORBIDDEN");
  await denied("issue_webhook", owner.token, { ...p, repo: "absent/tool" }, "NOT_FOUND");
  const hook = await call("issue_webhook", owner.token, issue);
  const other = await call("issue_webhook", second.owner.token, { ...second.p, repo });
  const list = await call("list_webhooks", owner.token, p);
  assert.deepEqual(list.hooks, [{ hookId: hook.hookId, repo }]);
  await denied("revoke_webhook", owner.token, { ...write(p), hookId: other.hookId }, "NOT_FOUND");
  const title = "分页接口";
  for (const s of [{ a, p }, second])
    await call("start_task", s.a.token, { ...write(s.p), title, bindings: [binding] });
  const payload = prEvent(12, 1);
  const before = await call("get_context", a.token, p);
  assert.equal((await github(hook, "pull_request", payload, randomUUID(), other.secret)).status, 401);
  assert.equal(
    (await github(hook, "pull_request", { ...payload, repository: { full_name: "alien/atlas" } })).status,
    403,
  );
  assert.equal((await github(hook, "pull_request", {})).status, 400);
  const delivery = randomUUID();
  const results = await Promise.all(
    [1, 2].map(() => github(hook, "pull_request", payload, delivery).then((r) => r.json())),
  );
  assert.equal(results.filter((r) => r.duplicate).length, 1);
  assert.equal(results.filter((r) => r.applied).length, 1);
  assert.equal((await github(hook, "pull_request", prEvent(12, 2, true), delivery)).status, 409);
  assert.equal((await (await github(hook, "pull_request", payload)).json()).duplicate, true);
  assert.equal((await call("get_updates", a.token, { ...p, after: before.cursor })).events.length, 1);
  assert.equal((await call("get_context", a.token, p)).tasks[0].bindings[0].pr, 12);
  assert.equal((await call("get_context", second.a.token, second.p)).tasks[0].bindings[0].pr, undefined);
  await call("revoke_webhook", owner.token, { ...write(p), hookId: hook.hookId });
  assert.equal((await github(hook, "pull_request", prEvent(12, 2, true))).status, 404);
});

test("GitHub CI tracks the current head; stale events, wrong targets and partial merges cannot unblock tasks", async () => {
  const { p, a, owner } = await setup();
  const hook = await call("issue_webhook", owner.token, { ...p, repo });
  const dep = await call("start_task", a.token, { ...write(p), title: "上游" });
  const downstream = await call("start_task", a.token, {
    ...write(p),
    title: "下游",
    bindings: [
      { ...binding, pr: 21 },
      { ...binding, pr: 22 },
    ],
  });
  const taskId = downstream.task.taskId;
  await call("set_dependencies", a.token, { ...write(p), taskId, dependsOn: [dep.task.taskId] });
  const state = async () => (await call("get_context", a.token, p)).tasks.find((t) => t.taskId === taskId)!;
  const deliver = async (event: string, fields: object) => {
    const r = await github(hook, event, fields);
    assert.equal(r.status, 200, event);
  };
  await deliver("pull_request", prEvent(21, 1));
  await deliver("pull_request", prEvent(22, 1));
  const check = (id: number, conclusion: string | null) => ({
    check_run: {
      id,
      name: "lint",
      app: { id: 42 },
      head_sha: head,
      status: conclusion ? "completed" : "in_progress",
      conclusion,
      started_at: stamp(id),
      completed_at: conclusion ? stamp(id + 1) : null,
    },
  });
  await deliver("check_run", check(10, null));
  assert.equal((await state()).checks, "pending");
  await deliver("check_run", check(10, "failure"));
  assert.equal((await state()).checks, "failed");
  await deliver("check_run", check(11, "success"));
  await deliver("check_run", check(9, "failure"));
  assert.equal((await state()).checks, "passed");
  const next = "b".repeat(40);
  await deliver("pull_request", prEvent(21, 3, false, next));
  await deliver("pull_request", prEvent(21, 2, false, head));
  assert.equal((await state()).checks, "unknown");
  await deliver("workflow_run", {
    workflow_run: {
      id: 40,
      head_sha: next,
      workflow_id: 5,
      updated_at: stamp(5),
      status: "completed",
      conclusion: "success",
    },
  });
  assert.equal((await state()).checks, "passed");
  const finish = (id: string) => ({
    ...write(p),
    taskId: id,
    summary: "交付",
    tests: "通过",
    handoff: "检查",
  });
  await call("finish_task", a.token, finish(taskId));
  await deliver("pull_request", prEvent(21, 6, true, next));
  assert.equal((await state()).merge, "waiting");
  await call("finish_task", a.token, finish(dep.task.taskId));
  await call("record_merge", owner.token, { ...write(p), taskId: dep.task.taskId });
  assert.equal((await state()).merge, "open");
  const wrong = prEvent(22, 7);
  wrong.pull_request.base.ref = "elsewhere";
  await deliver("pull_request", wrong);
  assert.equal((await state()).checks, "unknown");
  await deliver("pull_request", prEvent(22, 8, true));
  assert.equal((await state()).merge, "merged");
  assert.equal((await state()).checks, "passed");
});

test("administrator demotion revokes the signing authority of their repository hook", async () => {
  const { owner, dev, p } = await setup();
  const change = (role: "admin"|"developer") => fixture().role(p,dev.userId,role);
  await change("admin");
  const hook = await call("issue_webhook", dev.token, { ...p, repo });
  assert.equal((await github(hook, "ping", {})).status, 200);
  await change("developer");
  assert.equal((await github(hook, "pull_request", prEvent(42, 2))).status, 404);
  assert.deepEqual((await call("list_webhooks", owner.token, p)).hooks, []);
});

test("optional activity expiry preserves messages and live-token receipts in the temporary database", async () => {
  const { a, b, owner, p } = await setup();
  const message = { ...write(p), kind: "fyi", text: "保留这条记录" };
  const sent = await call("send_message", b.token, message);
  await call("logout", owner.token, {});
  await denied("send_message", b.token, { ...write(p), kind: "ask", toSessionId: a.session.sessionId,
    text: "注销后不再投递" }, "NOT_FOUND");
  await transaction(db.pool, (conn) => maintain(conn, now + 86400001, 86400000));
  const history = await call("get_updates", b.token, { ...p, after: 0 });
  assert.deepEqual(history.events.map(e => e.type), ["send_message"]);
  assert.deepEqual(await call("send_message", b.token, message), sent);
  await transaction(db.pool, (conn) => maintain(conn, now + 8 * 86400000, 0));
  assert.deepEqual(await call("send_message", b.token, message), sent);
});

test("MySQL enforces immediate MCP token, account, role and repo revocation", async () => {
  await exerciseMcp(db.pool);
});
