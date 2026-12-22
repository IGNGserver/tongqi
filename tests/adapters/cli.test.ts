import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { output as outputSchemas } from "../../packages/protocol/v1.ts";
import { git, initTempRepo, onboard, readStateJson, runCli, runJson, startHub, stateFileExists } from "./helpers.ts";

function fileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

test("onboarding, private per-session credentials, and the full task protocol flow", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());

  const ob = await onboard(hub, repo);
  const stateDir = ob.stateDir;
  const userFile = join(stateDir, "user.json");
  const agentFile = join(stateDir, `agents/${ob.agentId}.json`);
  const sessionFile = join(stateDir, `sessions/${ob.sessionId}.json`);
  assert.equal(existsSync(userFile), true);
  assert.equal(existsSync(agentFile), true);
  assert.equal(existsSync(sessionFile), true);
  assert.equal(fileMode(userFile), 0o600);
  assert.equal(fileMode(agentFile), 0o600);
  assert.equal(fileMode(sessionFile), 0o600);
  assert.equal(fileMode(stateDir), 0o700);
  assert.equal(fileMode(join(stateDir, "sessions")), 0o700);

  const userCred = readStateJson<Record<string, unknown>>(stateDir, "user.json");
  const agentCred = readStateJson<Record<string, unknown>>(stateDir, `agents/${ob.agentId}.json`);
  const sessionCred = readStateJson<Record<string, unknown>>(stateDir, `sessions/${ob.sessionId}.json`);
  const userState = [...hub.users.values()].find((item) => item.username === ob.username)!;
  const agentState = hub.agents.get(ob.agentId)!;
  const sessionState = hub.sessions.get(ob.sessionId)!;
  const tokens = [userCred.token as string, agentCred.token as string, sessionCred.token as string];
  assert.equal(
    tokens.every((token) => typeof token === "string" && token.length >= 32),
    true,
  );
  assert.equal(new Set(tokens).size, 3, "user, agent, and session credentials must be distinct");
  assert.equal(userCred.token, userState.token);
  assert.equal(agentCred.token, agentState.token);
  assert.equal(sessionCred.token, sessionState.token);
  assert.notEqual(sessionCred.token, userCred.token);
  assert.notEqual(sessionCred.token, agentCred.token);

  const configText = await import("node:fs").then((fs) => fs.readFileSync(join(stateDir, "config.json"), "utf8"));
  for (const secret of [...tokens, ob.password]) {
    assert.equal(configText.includes(secret), false, "config.json must not contain secrets");
  }
  assert.equal(hub.requests.find((item) => item.op === "add_repo")?.authKind, "user");
  assert.equal(hub.requests.find((item) => item.op === "issue_agent")?.authKind, "user");
  assert.equal(hub.requests.find((item) => item.op === "open_session")?.authKind, "agent");

  const sessionList = await runJson(["session", "list"], { cwd: repo });
  assert.equal((sessionList.json as { sessions: unknown[] }).sessions.length, 1);
  const agentList = await runJson(["agent", "list"], { cwd: repo });
  assert.equal((agentList.json as { agents: unknown[] }).agents.length, 1);
  const status = await runJson(["session", "status"], { cwd: repo });
  const doctor = await runJson(["doctor"], { cwd: repo });
  for (const result of [sessionList, agentList, status, doctor]) {
    const combined = result.result.stdout + result.result.stderr;
    for (const secret of [...tokens, ob.password]) assert.equal(combined.includes(secret), false);
  }
  assert.equal((doctor.json as { credentials: { user: { username: string } } }).credentials.user.username, ob.username);
  assert.equal((doctor.json as { server: { ok: boolean } }).server.ok, true);

  const contextResult = await runJson(["context"], { cwd: repo });
  const context = outputSchemas.get_context.parse(contextResult.json);
  assert.equal(context.project.projectId, ob.projectId);
  assert.deepEqual(context.repos, ["demo/atlas"]);
  assert.equal(context.sessionId, ob.sessionId);

  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  const startResult = await runJson(
    [
      "task",
      "start",
      "--title",
      "分页接口",
      "--scope",
      "file:demo/atlas:lib/list.ts",
      "--binding",
      `demo/atlas:feature/pages:main:${baseSha}`,
    ],
    { cwd: repo },
  );
  const started = outputSchemas.start_task.parse(startResult.json);
  const taskId = started.task.taskId;
  assert.equal(started.task.sessionId, ob.sessionId);
  assert.equal(started.task.leaseActive, true);
  assert.equal(started.task.planned[0].path, "lib/list.ts");
  assert.equal(started.task.bindings[0].branch, "feature/pages");
  assert.equal(readStateJson<{ taskId: string }>(stateDir, `sessions/${ob.sessionId}.json`).taskId, taskId);

  const scopeResult = await runJson(
    ["task", "scope", "--source", "actual", "--scope", "file:demo/atlas:lib/extra.ts"],
    { cwd: repo },
  );
  const scopeUpdated = outputSchemas.update_scope.parse(scopeResult.json);
  assert.deepEqual(
    scopeUpdated.task.actual.map((scope) => scope.path),
    ["lib/extra.ts"],
  );

  const progressResult = await runJson(
    [
      "task",
      "progress",
      "--progress",
      "testing",
      "--note",
      "分页参数校验中",
      "--binding",
      `demo/atlas:feature/pages:main:${baseSha}`,
    ],
    { cwd: repo },
  );
  const progressed = outputSchemas.report_progress.parse(progressResult.json);
  assert.equal(progressed.task.progress, "testing");
  assert.equal(progressed.task.note, "分页参数校验中");

  const conflictsResult = await runJson(["task", "conflicts"], { cwd: repo });
  assert.deepEqual(outputSchemas.check_conflicts.parse(conflictsResult.json).conflicts, []);

  const before = hub.requests.length;
  assert.deepEqual(await runCli(["conflicts", "--quiet"], { cwd: repo }), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(hub.requests.slice(before).map((item) => item.op), ["check_conflicts"]);
  const clean = await runCli(["task", "conflicts", "--check"], { cwd: repo });
  assert.equal(clean.code, 0);
  assert.match(clean.stdout, /no conflicts/);

  const depsResult = await runJson(["task", "deps", "--clear"], { cwd: repo });
  assert.deepEqual(outputSchemas.set_dependencies.parse(depsResult.json).task.dependsOn, []);

  const contractResult = await runJson(
    [
      "task",
      "contract",
      "--key",
      "pages",
      "--before",
      "无分页",
      "--after",
      "cursor 可选",
      "--compatibility",
      "省略时从第一页开始",
      "--example",
      "GET /pages",
      "--evidence",
      "分页测试通过",
      "--expected-version",
      "0",
    ],
    { cwd: repo },
  );
  const contract = outputSchemas.put_contract.parse(contractResult.json);
  assert.equal(contract.key, "pages");
  assert.equal(contract.version, 1);
  assert.equal(contract.taskId, taskId);

  const staleContract = await runCli(
    [
      "--json",
      "task",
      "contract",
      "--key",
      "pages",
      "--before",
      "again",
      "--after",
      "again",
      "--compatibility",
      "again",
      "--example",
      "again",
      "--evidence",
      "again",
      "--expected-version",
      "0",
    ],
    { cwd: repo },
  );
  assert.equal(staleContract.code, 6);
  const staleError = JSON.parse(staleContract.stderr) as { error: { code: string; message: string } };
  assert.equal(staleError.error.code, "CONFLICT");
  for (const secret of [...tokens, ob.password]) assert.equal(staleContract.stderr.includes(secret), false);

  const messageResult = await runJson(
    ["task", "message", "--kind", "decision", "--text", "游标缺失时读取第一页", "--task", "current"],
    { cwd: repo },
  );
  const message = outputSchemas.send_message.parse(messageResult.json);
  assert.equal(message.kind, "decision");
  assert.equal(message.taskId, taskId);
  assert.equal(message.needsReply, false);

  const updatesResult = await runJson(["updates", "--after", "0"], { cwd: repo });
  const page = outputSchemas.get_updates.parse(updatesResult.json);
  const types = page.events.map((event) => event.type);
  for (const expected of [
    "open_session",
    "start_task",
    "update_scope",
    "report_progress",
    "put_contract",
    "send_message",
  ]) {
    assert.equal(types.includes(expected), true, `expected event ${expected}`);
  }
  assert.equal(
    page.events.every((event) => event.cursor > 0 && event.projectId === ob.projectId),
    true,
  );

  const finishResult = await runJson(
    ["task", "finish", "--summary", "完成分页", "--tests", "分页测试通过", "--handoff", "无"],
    { cwd: repo },
  );
  const finished = outputSchemas.finish_task.parse(finishResult.json);
  assert.equal(finished.task.progress, "finished");
  assert.equal(finished.task.result?.summary, "完成分页");
  assert.equal(finished.task.leaseActive, false);

  const mergeResult = await runJson(["task", "merge"], { cwd: repo });
  const merged = outputSchemas.record_merge.parse(mergeResult.json);
  assert.equal(merged.task.merge, "merged");
  assert.equal(merged.task.checks, "unknown");

  const afterFinish = await runCli(
    ["--json", "task", "scope", "--source", "actual", "--scope", "file:demo/atlas:late.ts"],
    { cwd: repo },
  );
  assert.equal(afterFinish.code, 6);
  const afterFinishError = JSON.parse(afterFinish.stderr) as { error: { code: string } };
  assert.equal(afterFinishError.error.code, "CONFLICT");
  for (const secret of [...tokens, ob.password]) assert.equal(afterFinish.stderr.includes(secret), false);
});

test("multiple sessions keep independent credentials, conflicts, and message threading", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);

  const agent2Result = await runJson(["agent", "issue", "--device", "lab-1", "--harness", "DSH"], { cwd: repo });
  const agent2Id = (agent2Result.json as { agent: { agentId: string } }).agent.agentId;
  const session2Result = await runJson(["session", "open", "--device", "lab-1", "--harness", "DSH"], { cwd: repo });
  const session2Id = (session2Result.json as { sessionId: string }).sessionId;
  assert.notEqual(session2Id, ob.sessionId);

  const cred1 = readStateJson<{ token: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`);
  const cred2 = readStateJson<{ token: string }>(ob.stateDir, `sessions/${session2Id}.json`);
  const agent2Cred = readStateJson<{ token: string }>(ob.stateDir, `agents/${agent2Id}.json`);
  assert.equal(new Set([cred1.token, cred2.token, agent2Cred.token]).size, 3);
  assert.equal(hub.sessions.get(session2Id)!.token, cred2.token);
  assert.equal(hub.sessions.get(session2Id)!.agentId, agent2Id);
  const list = await runJson(["session", "list"], { cwd: repo });
  assert.equal((list.json as { sessions: unknown[] }).sessions.length, 2);

  const task1 = outputSchemas.start_task.parse(
    (
      await runJson(
        ["--session", ob.sessionId, "task", "start", "--title", "任务一", "--scope", "file:demo/atlas:lib/list.ts"],
        { cwd: repo },
      )
    ).json,
  );
  const task2 = outputSchemas.start_task.parse(
    (
      await runJson(
        ["--session", session2Id, "task", "start", "--title", "任务二", "--scope", "file:demo/atlas:lib/list.ts"],
        { cwd: repo },
      )
    ).json,
  );
  assert.equal(task1.task.sessionId, ob.sessionId);
  assert.equal(task2.task.sessionId, session2Id);
  assert.equal(task2.conflicts.length > 0, true);
  assert.equal(task2.conflicts[0].otherTaskId, task1.task.taskId);
  assert.equal(task2.conflicts[0].level, "warn");

  const check = outputSchemas.check_conflicts.parse(
    (await runJson(["--session", session2Id, "task", "conflicts"], { cwd: repo })).json,
  );
  assert.equal(check.conflicts.length > 0, true);
  const quiet = await runCli(["--session", session2Id, "task", "conflicts", "--quiet"], { cwd: repo });
  assert.equal(quiet.code, 6);
  assert.equal(quiet.stdout, "");
  assert.match(quiet.stderr, /^tongqi: 1 conflict.*\n$/);
  const detailed = await runCli(["--session", session2Id, "conflicts", "--check", "--json"], { cwd: repo });
  assert.equal(detailed.code, 6);
  assert.deepEqual(outputSchemas.check_conflicts.parse(JSON.parse(detailed.stdout)), check);
  const missing = await runCli(["conflicts", "--quiet", "--task", "bad-id"], { cwd: repo });
  assert.notEqual(missing.code, 0);
  assert.equal(missing.stdout, "");
  assert.ok(missing.stderr);

  const context1 = outputSchemas.get_context.parse(
    (await runJson(["--session", ob.sessionId, "context"], { cwd: repo })).json,
  );
  assert.equal(context1.conflicts.length > 0, true);

  const ask = outputSchemas.send_message.parse(
    (
      await runJson(
        [
          "--session",
          ob.sessionId,
          "task",
          "message",
          "--kind",
          "ask",
          "--text",
          "请确认分页游标契约",
          "--to",
          session2Id,
          "--task",
          "current",
        ],
        { cwd: repo },
      )
    ).json,
  );
  assert.equal(ask.kind, "ask");
  assert.equal(ask.toSessionId, session2Id);
  assert.equal(ask.needsReply, true);

  const reply = outputSchemas.send_message.parse(
    (
      await runJson(
        [
          "--session",
          session2Id,
          "task",
          "message",
          "--kind",
          "reply",
          "--text",
          "确认，游标缺省从第一页开始",
          "--reply-to",
          ask.messageId,
        ],
        { cwd: repo },
      )
    ).json,
  );
  assert.equal(reply.replyTo, ask.messageId);
  assert.equal(reply.toSessionId, ob.sessionId);
  const original = [...hub.projects.get(ob.projectId)!.messages.values()].find(
    (item) => item.messageId === ask.messageId,
  )!;
  assert.equal(original.needsReply, false);
});

test("retries reuse requestId, unsafe issuance never retries, and 401 discards the exact credential", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const userCred = readStateJson<{ token: string }>(ob.stateDir, "user.json");
  const sessionCred = readStateJson<{ token: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`);
  const agentCred = readStateJson<{ token: string }>(ob.stateDir, `agents/${ob.agentId}.json`);

  hub.failOnce("failOnceBefore", "start_task", 1);
  const startResult = await runJson(
    ["task", "start", "--title", "重试任务", "--scope", "file:demo/atlas:lib/retry.ts"],
    { cwd: repo },
  );
  const started = outputSchemas.start_task.parse(startResult.json);
  const startRequests = hub.requests.filter((item) => item.op === "start_task");
  assert.equal(startRequests.length, 2);
  const reqIds = startRequests.map((item) => (item.body as { requestId: string }).requestId);
  assert.equal(reqIds[0], reqIds[1], "retry must reuse the same requestId");
  assert.equal(hub.projects.get(ob.projectId)!.tasks.size, 1);

  hub.failOnce("failOnceAfterApply", "update_scope", 1);
  const actualResult = await runJson(
    ["task", "scope", "--source", "actual", "--scope", "file:demo/atlas:lib/retry.ts"],
    { cwd: repo },
  );
  const updated = outputSchemas.update_scope.parse(actualResult.json);
  assert.equal(updated.task.taskId, started.task.taskId);
  const scopeRequests = hub.requests.filter((item) => item.op === "update_scope");
  assert.equal(scopeRequests.length, 2);
  assert.equal(
    (scopeRequests[0].body as { requestId: string }).requestId,
    (scopeRequests[1].body as { requestId: string }).requestId,
  );
  assert.equal(hub.projects.get(ob.projectId)!.tasks.get(started.task.taskId)!.actual.length, 1);

  hub.failOnce("failOnceBefore", "redeem_cli_code", 1);
  const failedLogin = await runCli(["--json", "login", "--code-stdin"], {
    cwd: repo,
    env: { TONGQI_URL: hub.url },
    input: hub.loginCode(ob.username),
  });
  assert.equal(failedLogin.code, 8);
  assert.equal(hub.requests.filter((item) => item.op === "redeem_cli_code").length, 2, "login must not retry");
  const loginError = JSON.parse(failedLogin.stderr) as { error: { code: string } };
  assert.equal(loginError.error.code, "INTERNAL");
  assert.equal(failedLogin.stderr.includes(ob.password), false);
  await runJson(["login", "--code-stdin"], {
    cwd: repo,
    env: { TONGQI_URL: hub.url },
    input: hub.loginCode(ob.username),
  });
  assert.equal(hub.requests.filter((item) => item.op === "redeem_cli_code").length, 3);

  hub.invalidateUserToken(userStateId(hub, ob.username));
  const userUnauthorized = await runCli(["--json", "projects"], { cwd: repo });
  assert.equal(userUnauthorized.code, 3);
  const userError = JSON.parse(userUnauthorized.stderr) as { error: { code: string; message: string } };
  assert.equal(userError.error.code, "UNAUTHENTICATED");
  assert.match(userError.error.message, /discarded/);
  assert.equal(stateFileExists(ob.stateDir, "user.json"), false);
  assert.equal((userUnauthorized.stdout + userUnauthorized.stderr).includes(userCred.token), false);
  await runJson(["login", "--code-stdin"], {
    cwd: repo,
    env: { TONGQI_URL: hub.url },
    input: hub.loginCode(ob.username),
  });

  hub.invalidateSessionToken(ob.sessionId);
  const sessionUnauthorized = await runCli(["--json", "context"], { cwd: repo });
  assert.equal(sessionUnauthorized.code, 3);
  const sessionError = JSON.parse(sessionUnauthorized.stderr) as { error: { code: string; message: string } };
  assert.equal(sessionError.error.code, "UNAUTHENTICATED");
  assert.match(sessionError.error.message, /discarded/);
  assert.equal(stateFileExists(ob.stateDir, `sessions/${ob.sessionId}.json`), false);
  assert.equal((sessionUnauthorized.stdout + sessionUnauthorized.stderr).includes(sessionCred.token), false);

  hub.invalidateAgentToken(ob.agentId);
  const agentUnauthorized = await runCli(["--json", "session", "open", "--device", "lab-0", "--harness", "Codex"], {
    cwd: repo,
  });
  assert.equal(agentUnauthorized.code, 3);
  const agentError = JSON.parse(agentUnauthorized.stderr) as { error: { code: string; message: string } };
  assert.equal(agentError.error.code, "UNAUTHENTICATED");
  assert.match(agentError.error.message, /discarded/);
  assert.equal(stateFileExists(ob.stateDir, `agents/${ob.agentId}.json`), false);
  assert.equal((agentUnauthorized.stdout + agentUnauthorized.stderr).includes(agentCred.token), false);

  const reopened = await runJson(["session", "open", "--device", "lab-0", "--harness", "Codex"], { cwd: repo });
  const session = (reopened.json as { session: { agentId: string | null } }).session;
  assert.equal(session.agentId, null, "fallback user token opens a session with no agent binding");
});

function userStateId(hub: Awaited<ReturnType<typeof startHub>>, username: string): string {
  return [...hub.users.values()].find((user) => user.username === username)!.userId;
}

test("account, MCP selector and error output stay isolated", async (t) => {
  const { repo, cleanup } = initTempRepo();
  t.after(cleanup);
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const wrong = await runCli(["--json", "login", "--code-stdin"], {
    cwd: repo,
    input: hub.loginCode("other"),
  });
  assert.equal(JSON.parse(wrong.stderr).error.code, "ACCOUNT_MISMATCH");
  await runJson(["session", "open", "--device", "another", "--harness", "DSH"], { cwd: repo });
  const ambiguous = await runCli(["--json", "mcp"], { cwd: repo, input: "" });
  assert.equal(JSON.parse(ambiguous.stderr).error.code, "SESSION_REQUIRED");
  const { callOperation } = await import("../../apps/cli/src/client.ts");
  const sensitive = crypto.randomUUID();
  await assert.rejects(
    callOperation(
      "list_projects",
      {},
      {
        baseUrl: hub.url,
        token: sensitive,
        fetchImpl: async (_url, options) => {
          assert.equal(options?.redirect, "error");
          return Response.json({ error: { code: "FORBIDDEN", message: sensitive } }, { status: 403 });
        },
      },
    ),
    (error: Error) => error.message.includes("FORBIDDEN") && !error.message.includes(sensitive),
  );
});
