import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TongqiService } from "../src/service.mjs";

const execFileAsync = promisify(execFile);
const worker = fileURLToPath(new URL("./fixtures/worker.mjs", import.meta.url));

function runWorker(root, sessionId, mode, taskId) {
  return execFileAsync(process.execPath, [worker, root, mode, ...(taskId ? [taskId] : [])], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TONGQI_LITE_SESSION_ID: sessionId, TONGQI_LITE_HARNESS: "codex" },
    timeout: 30_000,
  }).then(({ stdout }) => JSON.parse(stdout));
}

test("10 host processes can start and update tasks concurrently without losing writes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tongqi-concurrency-"));
  await fs.mkdir(path.join(root, ".git"));
  const sessions = Array.from({ length: 10 }, (_, index) => `worker-${index + 1}`);
  const started = await Promise.all(sessions.map((sessionId) => runWorker(root, sessionId, "start")));

  const taskIds = started.map((result) => result.taskId);
  assert.equal(new Set(taskIds).size, 10, "task ids must be unique across processes");
  assert.equal(started.reduce((sum, result) => sum + result.conflicts, 0) > 0, true);

  const state = new TongqiService({ env: {}, cwd: root });
  const ctx = await state.handleTool("tongqi_context", { root });
  assert.equal(ctx.tasks.length, 10);
  assert.equal(ctx.counts.conflicts, 45, "each of the 45 pairs shares one file");
  assert.equal(new Set(ctx.tasks.map((task) => task.sessionId)).size, 10);

  const updated = await Promise.all(
    sessions.map((sessionId, index) => runWorker(root, sessionId, "scope", taskIds[index])),
  );
  assert.equal(updated.every((result) => result.changed === true), true);
  const after = state.store.read();
  assert.equal(after.tasks.length, 10);
  for (const task of after.tasks) {
    assert.equal(task.actual.length, 1, `task ${task.taskId} lost its actual scope update`);
    assert.equal(task.actual[0].path.startsWith("src/unique-"), true);
  }
  assert.equal(fsSync.existsSync(path.join(root, ".git", "tongqi-lite", "state.lock")), false);
});
