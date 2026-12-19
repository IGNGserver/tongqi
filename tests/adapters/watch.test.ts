import { test } from "node:test";
import assert from "node:assert/strict";
import { output as outputSchemas } from "../../packages/protocol/v1.ts";
import {
  git,
  initTempRepo,
  onboard,
  readStateJson,
  runCli,
  runJson,
  startHub,
  writeRepoFile,
} from "./helpers.ts";

test("watch polling prints protocol events as NDJSON with bounded exit and no secret leak", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  await runJson(
    ["task", "start", "--title", "监听任务", "--scope", "file:demo/atlas:lib/watch.ts"],
    { cwd: repo },
  );
  const sessionToken = readStateJson<{ token: string }>(
    ob.stateDir,
    `sessions/${ob.sessionId}.json`,
  ).token;

  const once = await runCli(["--json", "watch", "--after", "0", "--once"], { cwd: repo });
  assert.equal(once.code, 0, once.stderr);
  const lines = once.stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { cursor: number; type: string; projectId: string });
  assert.equal(lines.length > 0, true);
  assert.equal(lines.some((event) => event.type === "start_task"), true);
  assert.equal(lines.every((event) => event.projectId === ob.projectId), true);
  assert.equal((once.stdout + once.stderr).includes(sessionToken), false);

  const bounded = await runCli(
    ["--json", "watch", "--after", "0", "--max-events", "1", "--poll", "20"],
    { cwd: repo },
  );
  assert.equal(bounded.code, 0, bounded.stderr);
  const boundedLines = bounded.stdout.split("\n").filter((line) => line.trim().length > 0);
  assert.equal(boundedLines.length, 1);
  const first = JSON.parse(boundedLines[0]) as { cursor: number; projectId: string };
  assert.equal(first.projectId, ob.projectId);
  assert.equal((bounded.stdout + bounded.stderr).includes(sessionToken), false);
});

test("task scope --from-git computes repository-relative scopes and can include worktree files", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const started = outputSchemas.start_task.parse(
    (
      await runJson(
        ["task", "start", "--title", "Git范围任务", "--scope", "file:demo/atlas:lib/watch.ts"],
        { cwd: repo },
      )
    ).json,
  );

  writeRepoFile(repo, "lib/git-scope.ts", "export const scoped = true;\n");
  git(repo, ["add", "lib/git-scope.ts"]);
  git(repo, ["commit", "-q", "-m", "feat: add git scope file"]);
  const committed = await runJson(
    ["task", "scope", "--source", "actual", "--from-git", "--base", "HEAD~1"],
    { cwd: repo },
  );
  const committedResult = outputSchemas.update_scope.parse(committed.json);
  assert.deepEqual(
    committedResult.task.actual.map((scope) => `${scope.kind}:${scope.repo}:${scope.path}`),
    ["file:demo/atlas:lib/git-scope.ts"],
  );

  writeRepoFile(repo, "lib/wip.ts", "export const wip = true;\n");
  const withWorktree = await runJson(
    [
      "task",
      "scope",
      "--source",
      "actual",
      "--from-git",
      "--range",
      "HEAD~1..HEAD",
      "--include-worktree",
    ],
    { cwd: repo },
  );
  const worktreeResult = outputSchemas.update_scope.parse(withWorktree.json);
  assert.deepEqual(
    worktreeResult.task.actual.map((scope) => scope.path),
    ["lib/git-scope.ts", "lib/wip.ts"],
  );
  assert.equal(worktreeResult.task.taskId, started.task.taskId);
});

test("watch --ws receives the initial page without putting the token in the URL and discards on 4401", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  await runJson(
    ["task", "start", "--title", "WS任务", "--scope", "file:demo/atlas:lib/ws.ts"],
    { cwd: repo },
  );
  const token = readStateJson<{ token: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`).token;

  const once = await runCli(["--json", "watch", "--ws", "--after", "0", "--once"], {
    cwd: repo,
    timeoutMs: 8000,
  });
  assert.equal(once.code, 0, once.stderr);
  const lines = once.stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { type: string; projectId: string });
  assert.equal(lines.some((event) => event.type === "start_task"), true);
  assert.equal(lines.every((event) => event.projectId === ob.projectId), true);
  assert.equal((once.stdout + once.stderr).includes(token), false);
  const wsRequest = hub.requests.find((item) => item.op === "ws/subscribe");
  assert.equal(wsRequest?.authKind, "session");
  assert.equal(wsRequest?.authId, `session:${ob.sessionId}`);

  hub.invalidateSessionToken(ob.sessionId);
  const unauthorized = await runCli(["--json", "watch", "--ws", "--after", "0", "--once"], {
    cwd: repo,
    timeoutMs: 8000,
  });
  assert.equal(unauthorized.code, 3, unauthorized.stderr);
  const error = JSON.parse(unauthorized.stderr.trim()) as { error: { code: string; message: string } };
  assert.equal(error.error.code, "UNAUTHENTICATED");
  assert.match(error.error.message, /discarded/);
  assert.equal((unauthorized.stdout + unauthorized.stderr).includes(token), false);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(`${ob.stateDir}/sessions/${ob.sessionId}.json`), false);
});
