import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TongqiService } from "../src/service.mjs";

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tongqi-service-"));
  await fs.mkdir(path.join(root, ".git"));
  const mk = (sessionId, harness, extraEnv = {}) =>
    new TongqiService({
      env: {
        TONGQI_LITE_SESSION_ID: sessionId,
        TONGQI_LITE_HARNESS: harness,
        ...extraEnv,
      },
      cwd: root,
    });
  return { root, alice: mk("alice", "claude-code"), bob: mk("bob", "codex") };
}

const scope = (file, symbol) => (symbol ? { kind: "file", path: file, symbol } : { kind: "file", path: file });
const expectCode = (code) => (error) => {
  assert.equal(error.code, code);
  return true;
};

test("start -> conflicting scope -> messages -> contract -> finish flow", async () => {
  const { root, alice, bob } = await setup();

  const a0 = await alice.handleTool("tongqi_context", { root });
  assert.equal(a0.you.harness, "claude-code");
  assert.equal(a0.you.label, "claude-code-" + a0.you.sessionId.slice(-4));
  assert.equal(a0.tasks.length, 0);
  assert.equal(a0.notice.includes("不可信"), true);

  const started = await alice.handleTool("tongqi_start", {
    root,
    title: "实现用户接口",
    planned: [scope("src/a.js", "foo")],
  });
  assert.equal(started.task.progress, "active");
  assert.equal(started.task.mine, true);
  assert.equal(started.conflicts.length, 0);
  const aliceSid = a0.you.sessionId;
  const aTaskId = started.task.taskId;

  const b0 = await bob.handleTool("tongqi_context", { root });
  assert.equal(b0.you.harness, "codex");
  assert.equal(b0.sessions.some((s) => s.sessionId === aliceSid), true);
  assert.equal(b0.tasks.some((t) => t.taskId === aTaskId), true);

  const b1 = await bob.handleTool("tongqi_start", {
    root,
    title: "修改同一个函数",
    planned: [scope("src/a.js", "foo")],
  });
  assert.equal(b1.conflicts.length, 1);
  assert.equal(b1.conflicts[0].level, "coordinate");
  assert.equal(b1.conflicts[0].otherTaskId, aTaskId);
  assert.equal(b1.conflicts[0].otherSessionId, aliceSid);
  assert.ok(b1.conflicts[0].otherSessionLabel.includes("claude-code"));
  assert.ok(b1.hint.includes("coordinate"));
  const bTaskId = b1.task.taskId;

  const a1 = await alice.handleTool("tongqi_context", { root });
  assert.equal(
    a1.conflicts.some((c) => c.level === "coordinate" && (c.taskId === bTaskId || c.otherTaskId === bTaskId)),
    true,
    "project-wide conflicts are stored once with a canonical pair order",
  );
  assert.equal(a1.counts.yourConflicts >= 1, true);

  const b2 = await bob.handleTool("tongqi_scope", {
    root,
    source: "actual",
    add: [scope("src/a.js", "foo"), { kind: "file", path: "src/b.js" }],
  });
  assert.equal(b2.changed, true);
  assert.deepEqual(b2.task.actual.map((s) => s.path).sort(), ["src/a.js", "src/b.js"]);
  const b2again = await bob.handleTool("tongqi_scope", {
    root,
    source: "actual",
    add: [scope("src/a.js", "foo")],
  });
  assert.equal(b2again.changed, false);
  const bReplaced = await bob.handleTool("tongqi_scope", {
    root,
    source: "planned",
    scopes: [{ kind: "api", path: "POST /users" }],
  });
  assert.equal(bReplaced.task.planned.length, 1);
  assert.equal(
    bReplaced.conflicts.some((c) => c.level === "coordinate"),
    true,
    "actual scope still overlaps alice's planned scope",
  );

  await assert.rejects(
    alice.handleTool("tongqi_start", { root, title: "第二个任务" }),
    expectCode("TASK_ACTIVE"),
  );
  await assert.rejects(
    alice.handleTool("tongqi_scope", { root, taskId: bTaskId, add: [scope("x.js")] }),
    expectCode("NOT_OWNER"),
  );
  await assert.rejects(
    bob.handleTool("tongqi_progress", { root, progress: "finished" }),
    expectCode("INVALID_INPUT"),
  );
  const progress = await bob.handleTool("tongqi_progress", { root, progress: "testing", note: "跑测试中" });
  assert.equal(progress.task.progress, "testing");

  const ask = await bob.handleTool("tongqi_message", {
    root,
    kind: "ask",
    to: aliceSid,
    text: "我们是不是都在改 foo？",
    taskId: bTaskId,
  });
  assert.equal(ask.message.kind, "ask");
  assert.equal(ask.message.toSessionId, aliceSid);
  assert.equal(ask.message.needsReply, true);
  const askId = ask.message.messageId;

  const a2 = await alice.handleTool("tongqi_context", { root });
  assert.equal(a2.counts.inbox, 1);
  assert.equal(a2.inbox[0].messageId, askId);
  assert.equal(a2.inbox[0].fromLabel, a1.sessions.find((s) => s.sessionId === b0.you.sessionId)?.label ?? a2.inbox[0].fromLabel);
  const a3 = await alice.handleTool("tongqi_context", { root });
  assert.equal(a3.counts.inbox, 0, "inbox cursor should advance after delivery");

  const reply = await alice.handleTool("tongqi_message", {
    root,
    kind: "reply",
    replyTo: askId,
    text: "是的，我先改 scope 到 api。",
  });
  assert.equal(reply.message.kind, "reply");
  assert.equal(reply.message.toSessionId, b0.you.sessionId);
  assert.equal(reply.message.taskId, bTaskId);
  await assert.rejects(
    alice.handleTool("tongqi_message", { root, kind: "reply", replyTo: askId, text: "重发" }),
    expectCode("ASK_ALREADY_ANSWERED"),
  );
  const b3 = await bob.handleTool("tongqi_context", { root });
  assert.equal(b3.counts.inbox, 1);
  assert.equal(b3.inbox[0].messageId, reply.message.messageId);

  const c1 = await alice.handleTool("tongqi_contract", {
    root,
    key: "api.users",
    summary: "GET /users 返 {items}",
    compatibility: "兼容 v1 响应",
    expectedVersion: 0,
  });
  assert.equal(c1.contract.version, 1);
  await assert.rejects(
    bob.handleTool("tongqi_contract", {
      root,
      key: "api.users",
      summary: "换成 {data}",
      expectedVersion: 0,
    }),
    expectCode("VERSION_CONFLICT"),
  );
  const c2 = await bob.handleTool("tongqi_contract", {
    root,
    key: "api.users",
    summary: "GET /users 返 {data}",
    compatibility: "不兼容 v1；给 7 天窗口",
    expectedVersion: 1,
  });
  assert.equal(c2.contract.version, 2);
  assert.equal(c2.contract.taskId, bTaskId);

  const c3 = await bob.handleTool("tongqi_contract", {
    root,
    key: "api.users",
    summary: "GET /users 返 {data}",
    compatibility: "不兼容 v1；给 7 天窗口",
  });
  assert.equal(c3.changed, false);
  assert.equal(c3.contract.version, 2, "identical content must not bump version");

  const hyp = await bob.handleTool("tongqi_conflicts", {
    root,
    scopes: [{ kind: "file", path: "src/a.js", symbol: "foo" }],
  });
  assert.equal(hyp.conflicts.length, 1, "hypothetical scope is compared against alice, not bob's own task");
  assert.equal(hyp.conflicts[0].level, "coordinate");
  assert.equal(hyp.conflicts[0].otherTaskId, aTaskId);

  await assert.rejects(bob.handleTool("tongqi_finish", { root, summary: "done" }), expectCode("INVALID_INPUT"));
  await assert.rejects(
    bob.handleTool("tongqi_finish", { root, summary: "done", tests: " ", handoff: "x" }),
    expectCode("INVALID_INPUT"),
  );
  const finished = await bob.handleTool("tongqi_finish", {
    root,
    summary: "接口改完",
    tests: "npm test 通过",
    handoff: "alice 继续接 api",
  });
  assert.equal(finished.released, true);
  assert.equal(finished.task.progress, "finished");
  assert.equal(finished.task.result.tests, "npm test 通过");

  const a4 = await alice.handleTool("tongqi_context", { root });
  assert.equal(a4.recentFinished.some((t) => t.taskId === bTaskId), true);
  assert.equal(a4.tasks.some((t) => t.taskId === bTaskId), false);

  const aFinished = await alice.handleTool("tongqi_finish", {
    root,
    taskId: aTaskId,
    summary: "alice done",
    tests: "未运行：本测试未起子进程",
    handoff: "无需交接",
  });
  assert.equal(aFinished.task.progress, "finished");
});

test("claim is refused while the owner is online and allowed after its lease expires", async () => {
  const { root, alice, bob } = await setup();
  const a0 = await alice.handleTool("tongqi_context", { root });
  const aTask = (await alice.handleTool("tongqi_start", { root, title: "alice task", planned: [] })).task;
  await bob.handleTool("tongqi_context", { root });
  await assert.rejects(bob.handleTool("tongqi_claim", { root, taskId: aTask.taskId }), expectCode("TASK_OWNED"));

  await alice.store.update((state) => {
    const session = state.sessions.find((s) => s.sessionId === a0.you.sessionId);
    session.lastSeen = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  });
  const b0 = await bob.handleTool("tongqi_context", { root });
  assert.equal(b0.sessions.some((s) => s.sessionId === a0.you.sessionId), false, "offline sessions are not listed");
  assert.equal(b0.tasks.some((t) => t.taskId === aTask.taskId), true, "offline tasks remain visible for claiming");
  const claimed = await bob.handleTool("tongqi_claim", { root, taskId: aTask.taskId, note: "接手" });
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.task.sessionId, b0.you.sessionId);
  assert.equal(claimed.task.claimedFrom, a0.you.sessionId);
  await assert.rejects(
    alice.handleTool("tongqi_scope", { root, taskId: aTask.taskId, add: [scope("late.js")] }),
    expectCode("NOT_OWNER"),
  );
  const noop = await bob.handleTool("tongqi_claim", { root, taskId: aTask.taskId });
  assert.equal(noop.claimed, false);
});

test("recipient resolution, broadcasts and decisions validate properly", async () => {
  const { root, alice, bob } = await setup();
  const a0 = await alice.handleTool("tongqi_context", { root });
  const b0 = await bob.handleTool("tongqi_context", { root });
  const alert = await alice.handleTool("tongqi_message", {
    root,
    kind: "fyi",
    text: "今晚八点后别动 main",
  });
  assert.equal(alert.message.toSessionId, null);
  assert.equal(alert.message.kind, "fyi");
  await assert.rejects(
    alice.handleTool("tongqi_message", { root, kind: "ask", text: "问所有人" }),
    expectCode("INVALID_INPUT"),
  );
  await assert.rejects(
    alice.handleTool("tongqi_message", { root, kind: "ask", to: "no-such-recipient", text: "hi" }),
    expectCode("RECIPIENT_UNKNOWN"),
  );
  const b1 = await bob.handleTool("tongqi_context", { root });
  assert.equal(b1.inbox.some((m) => m.messageId === alert.message.messageId), true);
  const bTask = await bob.handleTool("tongqi_start", { root, title: "决策任务" });
  const decision = await alice.handleTool("tongqi_message", {
    root,
    kind: "decision",
    taskId: bTask.task.taskId,
    text: "统一用 GET /v2/users",
  });
  assert.equal(decision.message.toSessionId, null);
  assert.equal(decision.message.taskId, bTask.task.taskId);
  await assert.rejects(
    alice.handleTool("tongqi_message", { root, kind: "decision", text: "no task" }),
    expectCode("INVALID_INPUT"),
  );
  // label-based resolution reaches an online session
  const byLabel = await alice.handleTool("tongqi_message", {
    root,
    kind: "ask",
    to: b0.you.label,
    text: "按标签寻人",
  });
  assert.equal(byLabel.message.toSessionId, b0.you.sessionId);
  assert.equal(a0.you.sessionId !== b0.you.sessionId, true);
});

test("workspace discovery: walks up from cwd to git root and honors env override", async () => {
  const { root } = await setup();
  const nested = path.join(root, "a", "b", "c");
  await fs.mkdir(nested, { recursive: true });
  const svc = new TongqiService({ env: { TONGQI_LITE_SESSION_ID: "walker" }, cwd: nested });
  const ctx = await svc.handleTool("tongqi_context", {});
  assert.equal(ctx.project.root, await fs.realpath(root));
  assert.equal(ctx.project.stateSource, "git");
  assert.ok(ctx.project.stateDir.includes(path.join(".git", "tongqi-lite")));

  const customState = await fs.mkdtemp(path.join(os.tmpdir(), "tongqi-state-"));
  const svc2 = new TongqiService({
    env: { TONGQI_LITE_SESSION_ID: "custom", TONGQI_LITE_STATE_DIR: customState },
    cwd: root,
  });
  const ctx2 = await svc2.handleTool("tongqi_context", {});
  assert.equal(ctx2.project.stateSource, "env");
  assert.equal(ctx2.project.stateDir, customState);
  await assert.rejects(
    svc.handleTool("tongqi_context", { root: path.join(root, "does-not-exist") }),
    expectCode("ROOT_NOT_FOUND"),
  );
});

test("session lease heartbeat keeps an idle task alive", async () => {
  const { root } = await setup();
  const alice = new TongqiService({ env: { TONGQI_LITE_SESSION_ID: "hb", TONGQI_LITE_HARNESS: "codex" }, cwd: root });
  const c = await alice.handleTool("tongqi_context", { root });
  assert.equal(c.you.harness, "codex");
  await alice.handleTool("tongqi_start", { root, title: "long job", planned: [] });
  const before = alice.store.read().sessions.find((s) => s.sessionId === c.you.sessionId).lastSeen;
  await new Promise((resolve) => setTimeout(resolve, 8));
  assert.equal(alice.heartbeat(), true);
  const after = alice.store.read().sessions.find((s) => s.sessionId === c.you.sessionId).lastSeen;
  assert.equal(Date.parse(after) >= Date.parse(before), true);
  assert.equal(alice.heartbeat(), true);
});
