import { TongqiService } from "../../src/service.mjs";

const root = process.argv[2];
const mode = process.argv[3];
const taskId = process.argv[4];
const sessionId = process.env.TONGQI_LITE_SESSION_ID;
const svc = new TongqiService({ env: process.env, cwd: root });
await svc.handleTool("tongqi_context", { root });
if (mode === "start") {
  const result = await svc.handleTool("tongqi_start", {
    root,
    title: `并发任务 ${sessionId}`,
    planned: [{ kind: "file", path: "src/shared.js" }],
  });
  process.stdout.write(JSON.stringify({ taskId: result.task.taskId, conflicts: result.conflicts.length }));
} else if (mode === "scope") {
  const result = await svc.handleTool("tongqi_scope", {
    root,
    taskId,
    source: "actual",
    add: [{ kind: "file", path: `src/unique-${sessionId}.js` }],
  });
  process.stdout.write(JSON.stringify({ taskId: result.task.taskId, actual: result.task.actual.length, changed: result.changed }));
} else {
  throw new Error(`unknown mode ${mode}`);
}
