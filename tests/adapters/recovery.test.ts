import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { output as outputSchemas } from "../../packages/protocol/v1.ts";
import {
  CLI_PATH,
  cleanEnv,
  initTempRepo,
  onboard,
  readStateJson,
  runCli,
  runJson,
  startHub,
} from "./helpers.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

test("recover heartbeats before context, never auto-reclaims, and explains lost ownership", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const task = outputSchemas.start_task.parse(
    (
      await runJson(
        ["task", "start", "--title", "恢复任务", "--scope", "file:demo/atlas:lib/recover.ts"],
        { cwd: repo },
      )
    ).json,
  );
  const taskId = task.task.taskId;

  hub.simulateOffline(ob.sessionId, { loseLease: false });
  const beforeRecover = hub.requests.length;
  const recovered = await runJson(["recover"], { cwd: repo });
  const recoveredJson = recovered.json as {
    status: string;
    autoReclaimed: boolean;
    taskId: string;
    session: { online: boolean; leaseActive: boolean };
    task: { leaseActive: boolean; sessionId: string };
  };
  assert.equal(recoveredJson.status, "recovered");
  assert.equal(recoveredJson.autoReclaimed, false);
  assert.equal(recoveredJson.taskId, taskId);
  assert.equal(recoveredJson.session.online, true);
  assert.equal(recoveredJson.session.leaseActive, true);
  assert.equal(recoveredJson.task.sessionId, ob.sessionId);
  const recoveryOps = hub.requests.slice(beforeRecover).map((item) => item.op);
  assert.equal(recoveryOps[0], "heartbeat");
  assert.equal(recoveryOps[1], "get_context");
  assert.equal(recoveryOps.includes("claim_task"), false);
  assert.equal(recoveryOps.includes("update_scope"), false);
  assert.equal(recoveryOps.includes("start_task"), false);

  hub.simulateOffline(ob.sessionId, { loseLease: true });
  const beforeLost = hub.requests.length;
  const lostResult = await runJson(["recover"], { cwd: repo });
  const lost = lostResult.json as {
    status: string;
    ok: boolean;
    autoReclaimed: boolean;
    message: string;
    taskId: string;
    task: { leaseActive: boolean; sessionId: string };
    session: { leaseActive: boolean };
  };
  assert.equal(lost.status, "lease_expired");
  assert.equal(lost.ok, false);
  assert.equal(lost.autoReclaimed, false);
  assert.equal(lost.taskId, taskId);
  assert.equal(lost.task.leaseActive, false);
  assert.equal(lost.session.leaseActive, false);
  assert.match(lost.message, /not auto-reclaimed/);
  const lostOps = hub.requests.slice(beforeLost).map((item) => item.op);
  assert.equal(lostOps[0], "heartbeat");
  assert.equal(lostOps[1], "get_context");
  assert.equal(lostOps.includes("claim_task"), false);
  assert.equal(
    readStateJson<{ taskId: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`).taskId,
    taskId,
    "recover must keep the local task reference for a manual decision",
  );

  // A task taken by another owner is reported as not owned, again without claim_task.
  const project = hub.projects.get(ob.projectId)!;
  const rawTask = project.tasks.get(taskId)!;
  rawTask.sessionId = crypto.randomUUID();
  const beforeNotOwned = hub.requests.length;
  const notOwnedResult = await runJson(["recover"], { cwd: repo });
  const notOwned = notOwnedResult.json as {
    status: string;
    autoReclaimed: boolean;
    message: string;
    task: { sessionId: string };
  };
  assert.equal(notOwned.status, "task_not_owned");
  assert.equal(notOwned.autoReclaimed, false);
  assert.match(notOwned.message, /not auto-reclaimed/);
  assert.equal(notOwned.task.sessionId, rawTask.sessionId);
  const notOwnedOps = hub.requests.slice(beforeNotOwned).map((item) => item.op);
  assert.equal(notOwnedOps[0], "heartbeat");
  assert.equal(notOwnedOps[1], "get_context");
  assert.equal(notOwnedOps.includes("claim_task"), false);
});

test("session run heartbeats while the harness runs, stops cleanly on exit/signal, and never auto-finishes", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const existingSessionIds = new Set(hub.sessions.keys());

  const childScript = [
    "console.log(JSON.stringify({session:process.env.TONGQI_SESSION,url:process.env.TONGQI_URL,state:process.env.TONGQI_STATE_DIR}));",
    "setTimeout(()=>process.exit(0),260);",
  ].join("");
  const normal = await runCli(
    [
      "session",
      "run",
      "--device",
      "lab-run",
      "--harness",
      "Codex",
      "--interval",
      "0.05",
      "--",
      process.execPath,
      "-e",
      childScript,
    ],
    { cwd: repo, timeoutMs: 10_000 },
  );
  assert.equal(normal.code, 0, normal.stderr);
  const envInfo = JSON.parse(normal.stdout) as { session: string; url: string; state: string };
  assert.equal(envInfo.url, hub.url);
  assert.equal(envInfo.state, resolve(ob.stateDir));
  const newSession = [...hub.sessions.values()].find((session) => !existingSessionIds.has(session.sessionId))!;
  assert.equal(envInfo.session, newSession.sessionId);
  assert.equal(newSession.device, "lab-run");
  assert.equal(newSession.harness, "Codex");
  assert.equal(existsSync(join(ob.stateDir, `sessions/${newSession.sessionId}.json`)), true);
  assert.equal(statSync(join(ob.stateDir, `sessions/${newSession.sessionId}.json`)).mode & 0o777, 0o600);
  const heartbeatCount = hub.requests.filter(
    (item) => item.op === "heartbeat" && item.authId === `session:${newSession.sessionId}`,
  ).length;
  assert.equal(heartbeatCount >= 2, true, `expected repeated heartbeats, got ${heartbeatCount}`);
  assert.match(normal.stderr, /Nothing was auto-finished/);
  assert.match(normal.stderr, new RegExp(`recover --session ${newSession.sessionId}`));
  const secrets = [
    readStateJson<{ token: string }>(ob.stateDir, "user.json").token,
    readStateJson<{ token: string }>(ob.stateDir, "agents/" + ob.agentId + ".json").token,
    readStateJson<{ token: string }>(ob.stateDir, `sessions/${newSession.sessionId}.json`).token,
    ob.password,
  ];
  for (const secret of secrets) {
    assert.equal((normal.stdout + normal.stderr).includes(secret), false);
  }
  await sleep(180);
  assert.equal(
    hub.requests.filter(
      (item) => item.op === "heartbeat" && item.authId === `session:${newSession.sessionId}`,
    ).length,
    heartbeatCount,
    "heartbeats must stop when the harness exits",
  );

  const abnormal = await runCli(
    [
      "session",
      "run",
      "--device",
      "lab-abnormal",
      "--harness",
      "DSH",
      "--interval",
      "0.05",
      "--",
      process.execPath,
      "-e",
      "setTimeout(()=>process.exit(7), 120);",
    ],
    { cwd: repo, timeoutMs: 10_000 },
  );
  assert.equal(abnormal.code, 7);
  assert.match(abnormal.stderr, /harness exited \(code=7\)/);
  assert.match(abnormal.stderr, /Nothing was auto-finished/);
  const abnormalSession = [...hub.sessions.values()].find((session) => session.device === "lab-abnormal")!;
  assert.equal(
    hub.requests.filter(
      (item) => item.op === "heartbeat" && item.authId === `session:${abnormalSession.sessionId}`,
    ).length >= 1,
    true,
  );

  // Signal handling forwards SIGTERM to the harness, waits, and reports signal exit.
  const signalChild = spawn(
    process.execPath,
    [
      CLI_PATH,
      "session",
      "run",
      "--device",
      "lab-signal",
      "--harness",
      "OpenCode",
      "--interval",
      "0.05",
      "--",
      process.execPath,
      "-e",
      "setTimeout(()=>{}, 10000);",
    ],
    { cwd: repo, env: { ...cleanEnv(), TONGQI_URL: hub.url }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let signalStderr = "";
  signalChild.stderr.setEncoding("utf8");
  const started = await new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise(false), 5000);
    signalChild.stderr.on("data", (chunk: string) => {
      signalStderr += chunk;
      if (signalStderr.includes(`tongqi run: session `)) {
        clearTimeout(timer);
        resolvePromise(true);
      }
    });
  });
  assert.equal(started, true, `session run did not start: ${signalStderr}`);
  await sleep(100);
  signalChild.kill("SIGTERM");
  const signalClose = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => {
    signalChild.once("close", (code, signal) => resolvePromise({ code, signal }));
  });
  assert.equal(signalClose.code, 143, signalStderr);
  assert.match(signalStderr, /harness exited \(signal=SIGTERM\)/);
  assert.match(signalStderr, /Nothing was auto-finished/);
});

test("heartbeat loop stops cleanly on signal and reports lease semantics", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const child = spawn(
    process.execPath,
    [CLI_PATH, "heartbeat", "--loop", "--interval", "0.05"],
    { cwd: repo, env: { ...cleanEnv(), TONGQI_URL: hub.url }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  let stdout = "";
  child.stderr.setEncoding("utf8");
  child.stdout.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  const before = hub.requests.length;
  const sawHeartbeats = await new Promise<boolean>((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise(false), 4000);
    const check = setInterval(() => {
      const beats = hub.requests
        .slice(before)
        .filter((item) => item.op === "heartbeat" && item.authId === `session:${ob.sessionId}`).length;
      if (beats >= 2) {
        clearTimeout(timer);
        clearInterval(check);
        resolvePromise(true);
      }
    }, 25);
  });
  assert.equal(sawHeartbeats, true, stderr);
  child.kill("SIGTERM");
  const exit = await new Promise<number | null>((resolvePromise) => {
    child.once("close", (code) => resolvePromise(code));
  });
  assert.equal(exit, 0, stderr);
  assert.match(stderr, /stopped by signal/);
  assert.match(stderr, /not auto-reclaimed/);
  const token = readStateJson<{ token: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`).token;
  assert.equal((stdout + stderr).includes(token), false);
});
