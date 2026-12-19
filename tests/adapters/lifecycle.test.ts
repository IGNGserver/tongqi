import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { output as outputSchemas } from "../../packages/protocol/v1.ts";
import {
  initTempRepo,
  onboard,
  readStateJson,
  runJson,
  startHub,
} from "./helpers.ts";

test("member management, handoff/recover, claim, agent revoke, and logout work through the real CLI", async (t) => {
  const aliceInfo = initTempRepo();
  const bobInfo = initTempRepo();
  t.after(() => {
    aliceInfo.cleanup();
    bobInfo.cleanup();
  });
  const aliceRepo = aliceInfo.repo;
  const bobRepo = bobInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const alice = await onboard(hub, aliceRepo);

  await runJson(["login", "--code-stdin"], {
    cwd: bobRepo,
    env: { TONGQI_URL: hub.url },
    input: hub.loginCode("bob"),
  });
  const bobProjects = await runJson(["projects"], { cwd: bobRepo });
  assert.equal((bobProjects.json as { projects: unknown[] }).projects.length, 0);

  const memberResult = await runJson(["member", "set", "bob", "developer"], { cwd: aliceRepo });
  assert.deepEqual(memberResult.json, { ok: true });
  const bobUse = await runJson(["project", "use", alice.projectId], { cwd: bobRepo });
  assert.equal((bobUse.json as { projectId: string }).projectId, alice.projectId);
  const bobAgent = await runJson(["agent", "issue", "--device", "bob-box", "--harness", "DSH"], { cwd: bobRepo });
  const bobAgentId = (bobAgent.json as { agent: { agentId: string } }).agent.agentId;
  const bobSession = await runJson(["session", "open", "--device", "bob-box", "--harness", "DSH"], { cwd: bobRepo });
  const bobSessionId = (bobSession.json as { sessionId: string }).sessionId;
  const bobStateDir = join(bobRepo, ".git/tongqi");
  assert.equal(existsSync(join(bobStateDir, `agents/${bobAgentId}.json`)), true);

  const task1 = outputSchemas.start_task.parse(
    (await runJson(["task", "start", "--title", "交接任务", "--scope", "file:demo/atlas:lib/handoff.ts"], { cwd: aliceRepo })).json,
  );
  const handoff = outputSchemas.handoff_task.parse(
    (
      await runJson(
        ["task", "handoff", "--note", "交给 bob", "--to", bobSessionId],
        { cwd: aliceRepo },
      )
    ).json,
  );
  assert.equal(handoff.task.sessionId, bobSessionId);
  assert.equal(handoff.task.leaseActive, true);
  assert.equal(
    readStateJson<{ taskId?: string }>(alice.stateDir, `sessions/${alice.sessionId}.json`).taskId,
    undefined,
  );

  const bobRecover = await runJson(["recover"], { cwd: bobRepo });
  const recovered = bobRecover.json as { status: string; taskId: string; task: { taskId: string } };
  assert.equal(recovered.status, "recovered");
  assert.equal(recovered.taskId, task1.task.taskId);
  assert.equal(recovered.task.taskId, task1.task.taskId);
  const bobFinish = outputSchemas.finish_task.parse(
    (
      await runJson(
        ["task", "finish", "--summary", "bob 完成", "--tests", "合成测试通过", "--handoff", "无"],
        { cwd: bobRepo },
      )
    ).json,
  );
  assert.equal(bobFinish.task.progress, "finished");
  assert.equal(bobFinish.task.taskId, task1.task.taskId);

  const task2 = outputSchemas.start_task.parse(
    (await runJson(["task", "start", "--title", "接手任务", "--scope", "file:demo/atlas:lib/claim.ts"], { cwd: aliceRepo })).json,
  );
  const released = await runJson(["task", "handoff", "--note", "释放给团队"], { cwd: aliceRepo });
  assert.equal((released.json as { task: { sessionId: string | null } }).task.sessionId, null);
  const claimed = outputSchemas.claim_task.parse(
    (await runJson(["task", "claim", task2.task.taskId], { cwd: bobRepo })).json,
  );
  assert.equal(claimed.task.sessionId, bobSessionId);
  assert.equal(claimed.task.leaseActive, true);

  const revoke = await runJson(["agent", "revoke", bobAgentId], { cwd: aliceRepo });
  assert.deepEqual(revoke.json, { ok: true });
  assert.equal(existsSync(join(bobStateDir, `agents/${bobAgentId}.json`)), true, "revoker does not delete another machine's local file");
  assert.equal(hub.agents.get(bobAgentId)?.revoked, true);

  const logout = await runJson(["logout"], { cwd: bobRepo });
  assert.deepEqual(logout.json, { ok: true, removed: true });
  assert.equal(existsSync(join(bobStateDir, "user.json")), false);
  const relogin = await runJson(["login", "--code-stdin"], {
    cwd: bobRepo,
    input: hub.loginCode("bob"),
  });
  assert.equal((relogin.json as { ok: boolean }).ok, true);
  assert.equal(existsSync(join(bobStateDir, "user.json")), true);
});
