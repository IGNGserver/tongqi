import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderHookScript } from "../../apps/cli/src/hooks.ts";
import { output as outputSchemas } from "../../packages/protocol/v1.ts";
import {
  git,
  gitAsync,
  gitEnv,
  initTempRepo,
  onboard,
  readStateJson,
  runCli,
  runJson,
  startHub,
  writeRepoFile,
} from "./helpers.ts";

function rawTask(hub: Awaited<ReturnType<typeof startHub>>, projectId: string, taskId: string) {
  const task = hub.projects.get(projectId)?.tasks.get(taskId);
  if (task === undefined) throw new Error(`missing raw task ${taskId}`);
  return task;
}

test("real Git hooks heartbeat first, report cumulative actual scopes, and retry failed reports", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const before = hub.requests.length;
  const idle = await runCli(["hook", "post-merge"], { cwd: repo });
  assert.equal(idle.code, 0);
  assert.deepEqual(hub.requests.slice(before).map((item) => item.op), ["heartbeat"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  const branch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const started = outputSchemas.start_task.parse(
    (
      await runJson(
        [
          "task",
          "start",
          "--title",
          "钩子任务",
          "--scope",
          "file:demo/atlas:lib/a.ts",
          "--binding",
          `demo/atlas:${branch}:main:${baseSha}`,
        ],
        { cwd: repo },
      )
    ).json,
  );
  const taskId = started.task.taskId;

  const install = await runJson(["hooks", "install"], { cwd: repo });
  const installed = install.json as { installed: Array<{ name: string; path: string }> };
  assert.deepEqual(installed.installed.map((item) => item.name).sort(), ["post-checkout", "post-commit", "post-merge"]);
  const hookText = readFileSync(join(repo, ".git/hooks/post-commit"), "utf8");
  assert.match(hookText, /tongqi-managed-hook/);
  assert.match(hookText, /hook "\$TONGQI_HOOK_NAME"/);
  const userCred = readStateJson<{ token: string }>(ob.stateDir, "user.json");
  const sessionCred = readStateJson<{ token: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`);
  for (const secret of [userCred.token, sessionCred.token, ob.password]) {
    assert.equal(hookText.includes(secret), false, "hook script must never contain secrets");
  }
  const status = await runJson(["hooks", "status"], { cwd: repo });
  assert.equal(
    (status.json as { hooks: Array<{ state: string }> }).hooks.every((item) => item.state === "managed"),
    true,
  );

  // Commit A: heartbeat -> get_context -> update_scope, all through the real post-commit hook.
  const beforeA = hub.requests.length;
  writeRepoFile(repo, "lib/a.ts", "export const a = 1;\n");
  git(repo, ["add", "lib/a.ts"]);
  await gitAsync(repo, ["commit", "-q", "-m", "feat: add a"]);
  const requestsA = hub.requests.slice(beforeA).map((item) => item.op);
  assert.equal(requestsA[0], "heartbeat");
  assert.equal(requestsA[1], "get_context");
  assert.equal(requestsA[2], "update_scope");
  assert.deepEqual(
    rawTask(hub, ob.projectId, taskId).actual.map((scope) => scope.path),
    ["lib/a.ts"],
  );
  assert.equal(stateExists(ob.stateDir, `sessions/${ob.sessionId}.json`), true);
  assert.equal(
    typeof readStateJson<{ lastScopeAt?: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`).lastScopeAt,
    "string",
  );

  // Commit B: force all update_scope attempts to fail; the commit is kept and the journal retains B.
  writeRepoFile(repo, "lib/b.ts", "export const b = 2;\n");
  git(repo, ["add", "lib/b.ts"]);
  hub.failOnce("failOnceBefore", "update_scope", 3);
  const beforeB = hub.requests.length;
  await gitAsync(repo, ["commit", "-q", "-m", "feat: add b while hub rejects"]);
  const failedScopeRequests = hub.requests.slice(beforeB).filter((item) => item.op === "update_scope");
  assert.equal(failedScopeRequests.length, 3, "hook client retried the same update_scope up to the cap");
  assert.equal(new Set(failedScopeRequests.map((item) => (item.body as { requestId: string }).requestId)).size, 1);
  assert.deepEqual(
    rawTask(hub, ob.projectId, taskId).actual.map((scope) => scope.path),
    ["lib/a.ts"],
  );
  const journal = readStateJson<{ journal?: Record<string, Array<{ path: string }>> }>(
    ob.stateDir,
    `sessions/${ob.sessionId}.json`,
  ).journal;
  assert.deepEqual(
    (journal?.["demo/atlas"] ?? []).map((scope) => scope.path),
    ["lib/a.ts", "lib/b.ts"],
  );

  // Commit C: the next hook unions the retained journal with the new commit's files.
  writeRepoFile(repo, "lib/c.ts", "export const c = 3;\n");
  git(repo, ["add", "lib/c.ts"]);
  await gitAsync(repo, ["commit", "-q", "-m", "feat: add c"]);
  assert.deepEqual(
    rawTask(hub, ob.projectId, taskId).actual.map((scope) => scope.path),
    ["lib/a.ts", "lib/b.ts", "lib/c.ts"],
  );

  // Branch checkout heartbeats and reads context without inventing scopes.
  const heartbeatsBeforeCheckout = hub.requests.filter((item) => item.op === "heartbeat").length;
  await gitAsync(repo, ["checkout", "-q", "-b", "feature/checkout"]);
  assert.equal(hub.requests.filter((item) => item.op === "heartbeat").length > heartbeatsBeforeCheckout, true);
  assert.deepEqual(
    rawTask(hub, ob.projectId, taskId).actual.map((scope) => scope.path),
    ["lib/a.ts", "lib/b.ts", "lib/c.ts"],
  );

  // A second session is selected by its own env even while another session is active.
  const agent2 = await runJson(["agent", "issue", "--device", "lab-1", "--harness", "DSH"], { cwd: repo });
  const agent2Id = (agent2.json as { agent: { agentId: string } }).agent.agentId;
  const session2 = await runJson(["session", "open", "--device", "lab-1", "--harness", "DSH"], { cwd: repo });
  const session2Id = (session2.json as { sessionId: string }).sessionId;
  const task2 = outputSchemas.start_task.parse(
    (
      await runJson(
        ["--session", session2Id, "task", "start", "--title", "第二会话任务", "--scope", "file:demo/atlas:lib/d.ts"],
        { cwd: repo },
      )
    ).json,
  );
  // Make session 1 active again; the hook env must still select session 2.
  await runJson(["session", "use", ob.sessionId], { cwd: repo });
  writeRepoFile(repo, "lib/d.ts", "export const d = 4;\n");
  git(repo, ["add", "lib/d.ts"]);
  await gitAsync(repo, ["commit", "-q", "-m", "feat: add d for session two"], {
    TONGQI_SESSION: session2Id,
  });
  assert.deepEqual(
    rawTask(hub, ob.projectId, task2.task.taskId).actual.map((scope) => scope.path),
    ["lib/d.ts"],
  );
  assert.deepEqual(
    rawTask(hub, ob.projectId, taskId).actual.map((scope) => scope.path),
    ["lib/a.ts", "lib/b.ts", "lib/c.ts"],
  );
  assert.notEqual(agent2Id, ob.agentId);
});

test("hooks install is reversible: refuses foreign hooks, backs up on --force, restores on uninstall, skips with no session", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hooksDir = join(repo, ".git/hooks");
  const postCommit = join(hooksDir, "post-commit");
  const legacy = "#!/bin/sh\necho legacy-hook\n";
  writeFileSync(postCommit, legacy, { encoding: "utf8", mode: 0o755 });
  chmodSync(postCommit, 0o755);

  const refused = await runCli(["--json", "hooks", "install"], { cwd: repo });
  assert.equal(refused.code, 1);
  const refusal = JSON.parse(refused.stderr) as { error: { code: string; message: string } };
  assert.equal(refusal.error.code, "HOOK_EXISTS");
  assert.equal(readFileSync(postCommit, "utf8"), legacy);
  assert.equal(existsSync(join(hooksDir, "post-merge")), false, "conflict must abort before partial installation");

  const forced = await runJson(["hooks", "install", "--force"], { cwd: repo });
  const forcedResult = forced.json as { installed: Array<{ name: string; backup?: string }> };
  const backup = forcedResult.installed.find((item) => item.name === "post-commit")?.backup;
  assert.equal(typeof backup, "string");
  assert.equal(readFileSync(backup!, "utf8"), legacy);
  assert.match(readFileSync(postCommit, "utf8"), /tongqi-managed-hook/);
  assert.equal(existsSync(join(hooksDir, "post-merge")), true);
  assert.equal(existsSync(join(hooksDir, "post-checkout")), true);

  const uninstalled = await runJson(["hooks", "uninstall"], { cwd: repo });
  assert.deepEqual((uninstalled.json as { restored: string[] }).restored, ["post-commit"]);
  assert.equal(readFileSync(postCommit, "utf8"), legacy);
  assert.equal(existsSync(join(hooksDir, "post-merge")), false);
  assert.equal(existsSync(join(hooksDir, "post-checkout")), false);

  // With no local session, a managed hook skips clearly and never blocks the commit.
  unlinkSync(postCommit);
  await runJson(["hooks", "install"], { cwd: repo });
  writeRepoFile(repo, "note.txt", "skip hook\n");
  git(repo, ["add", "note.txt"]);
  const commit = spawnSync("git", ["commit", "-m", "docs: commit without session"], {
    cwd: repo,
    env: gitEnv(),
    encoding: "utf8",
  });
  assert.equal(commit.status, 0, commit.stderr);
  assert.match(commit.stderr + commit.stdout, /tongqi hook post-commit: skipped: no local session/);
  assert.equal(git(repo, ["log", "-1", "--pretty=%s"]), "docs: commit without session");
});

function stateExists(stateDir: string, relative: string): boolean {
  return existsSync(join(stateDir, relative));
}

test("custom hook directory stays untouched even with force", async (t) => {
  const { repo, cleanup } = initTempRepo();
  t.after(cleanup);
  const external = initTempRepo();
  t.after(external.cleanup);
  const shared = join(external.repo, ".git", "hooks");
  git(repo, ["config", "core.hooksPath", shared]);
  for (const command of [["install", "--force"], ["uninstall"]]) {
    const result = await runCli(["--json", "hooks", ...command], { cwd: repo });
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).error.code, "HOOK_PATH");
    assert.equal(existsSync(join(shared, "post-commit")), false);
  }
});

test("managed hooks prefer PATH and preserve quoted arguments and checkout paths on fallback", async (t) => {
  const { repo, cleanup } = initTempRepo();
  t.after(cleanup);
  const entry = writeRepoFile(repo, "cli's path.mjs", "console.log(JSON.stringify(process.argv.slice(2)))");
  const script = renderHookScript("post-checkout", entry);
  assert.match(script, /^# tongqi-managed-hook v1/m);
  const args = ["old ref", "new'ref", "1"];
  const run = () => spawnSync("/bin/sh", ["-c", script, "hook", ...args], {
    cwd: repo, env: { PATH: repo }, encoding: "utf8",
  });
  const fallback = run();
  assert.equal(fallback.status, 0);
  assert.deepEqual(JSON.parse(fallback.stdout), ["hook", "post-checkout", ...args]);
  const shim = writeRepoFile(repo, "tongqi", '#!/bin/sh\nprintf "%s\\n" installed "$@"\n');
  chmodSync(shim, 0o755);
  const installed = run();
  assert.equal(installed.status, 0);
  assert.deepEqual(installed.stdout.trim().split("\n"), ["installed", "hook", "post-checkout", ...args]);
  const rendered = await runJson(["integration", "render", "opencode"], {
    cwd: repo, env: { PATH: repo + ":/usr/bin:/bin", TONGQI_STATE_DIR: join(repo, ".git/tongqi") },
  });
  const { snippet } = rendered.json as { snippet: string };
  assert.deepEqual(JSON.parse(snippet).mcp.tongqi.command, ["env", "tongqi", "mcp"]);
});
