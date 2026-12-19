import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  validateBaseSha,
  validateBinding,
  validatePassword,
  validateRepo,
  validateScope,
  validateScopePath,
  validateUsername,
  type Context,
  type Event,
  type Session,
  type Task
} from "../src/lib/protocol.ts";
import { assertUrlHasNoSecrets, redactSensitive } from "../src/lib/redaction.ts";
import { IdempotentRequestTracker } from "../src/lib/api.ts";
import { hasStateChangingEvent, mergeDedupedEvents } from "../src/lib/realtime.ts";
import {
  assignableRolesFor,
  canModifyMember,
  canRecordMerge,
  canRevokeAgent,
  canWriteCollaboration,
  computeScopeDiff,
  isSessionOnlineAt,
  isTaskLeaseActiveAt
} from "../src/lib/presence.ts";

const flowPath = path.resolve(
  import.meta.dirname,
  "../../../packages/protocol/fixtures/flow.json"
);
const flow = JSON.parse(fs.readFileSync(flowPath, "utf8")) as Array<{
  op: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
}>;

test("official flow.json fixture passes all client-side validators", () => {
  const ctx = flow[0].output as unknown as Context;
  assert.equal(ctx.project.name, "图册");
  for (const m of ctx.members) {
    assert.equal(validateUsername(m.username), null);
  }
  for (const repo of ctx.repos) {
    assert.equal(validateRepo(repo), null);
  }
  for (const task of ctx.tasks) {
    for (const s of [...task.planned, ...task.actual]) {
      assert.equal(validateScope(s), null);
    }
    for (const b of task.bindings) {
      assert.equal(validateBinding(b), null);
    }
  }
});

test("protocol validators reject malformed usernames, passwords, repos, paths, and SHAs", () => {
  assert.notEqual(validateUsername("Ab"), null);
  assert.notEqual(validateUsername("1user"), null);
  assert.notEqual(validateUsername("BadUser"), null);
  assert.equal(validateUsername("dev_alice-01"), null);

  assert.notEqual(validatePassword("short11char"), null);
  assert.equal(validatePassword("valid-password-12+"), null);

  assert.notEqual(validateRepo("Demo/Atlas"), null);
  assert.notEqual(validateRepo("no-slash"), null);
  assert.equal(validateRepo("demo/atlas"), null);

  for (const badPath of ["/etc", "a/../b", "../b", ".", "a//b", "a\\b", "dir/"]) {
    assert.notEqual(validateScopePath(badPath), null, `should reject ${badPath}`);
  }
  assert.equal(validateScopePath("lib/list.ts"), null);
  assert.equal(validateScopePath("api/v1/pages"), null);

  assert.notEqual(validateBaseSha("ABCDEF1"), null);
  assert.notEqual(validateBaseSha("abc123"), null);
  assert.equal(validateBaseSha("abc1234"), null);
});

test("redaction removes tokens, passwords, and blocks secrets in URLs", () => {
  const secret = "agt_0123456789abcdef0123456789abcdef01234567";
  const raw = `Auth failed for Bearer ${secret} with {"password":"my-super-secret-pass","token":"${secret}"} at /ws?token=${secret}`;
  const clean = redactSensitive(raw, [secret]);
  assert.equal(clean.includes(secret), false);
  assert.equal(clean.includes("my-super-secret-pass"), false);

  assert.throws(() => assertUrlHasNoSecrets("/ws?token=abcdef1234567890"));
  assert.doesNotThrow(() => assertUrlHasNoSecrets("/ws"));
  assert.doesNotThrow(() => assertUrlHasNoSecrets("/v1/get_context"));
});

test("IdempotentRequestTracker reuses requestId for retries and rotates on param change", () => {
  const tracker = new IdempotentRequestTracker();
  const id1 = tracker.getRequestId("add_repo", { repo: "demo/atlas" });
  const id2 = tracker.getRequestId("add_repo", { repo: "demo/atlas" });
  assert.equal(id1, id2);

  const id3 = tracker.getRequestId("add_repo", { repo: "demo/other" });
  assert.notEqual(id1, id3);

  tracker.complete("add_repo");
  const id4 = tracker.getRequestId("add_repo", { repo: "demo/other" });
  assert.notEqual(id3, id4);
});

test("cursor deduplication tolerates skipped cursors and filters heartbeat noise", () => {
  const mkEvent = (cursor: number, type: string): Event => ({
    cursor,
    projectId: "00000000-0000-4000-8000-000000000001",
    at: "2026-01-01T10:00:00.000Z",
    type,
    userId: "00000000-0000-4000-8000-000000000002",
    sessionId: null,
    subject: "sub"
  });

  const r1 = mergeDedupedEvents([], [mkEvent(10, "start_task"), mkEvent(14, "update_scope")], 5);
  assert.equal(r1.cursor, 14);
  assert.deepEqual(r1.added.map((e) => e.cursor), [10, 14]);

  const r2 = mergeDedupedEvents(r1.merged, [mkEvent(14, "update_scope"), mkEvent(19, "heartbeat")], 14);
  assert.equal(r2.cursor, 19);
  assert.deepEqual(r2.added.map((e) => e.cursor), [19]);
  assert.equal(hasStateChangingEvent(r2.added), false);
  assert.equal(hasStateChangingEvent(r1.added), true);
});

test("90s presence clock and scope drift computation follow v1 rules", () => {
  const baseMs = Date.parse("2026-01-01T10:00:00.000Z");
  const session: Session = {
    sessionId: "00000000-0000-4000-8000-000000000006",
    userId: "00000000-0000-4000-8000-000000000002",
    agentId: null,
    device: "lab-0",
    harness: "Codex",
    lastSeen: "2026-01-01T10:00:00.000Z",
    online: true
  };
  assert.equal(isSessionOnlineAt(session, baseMs + 89_000), true);
  assert.equal(isSessionOnlineAt(session, baseMs + 90_000), false);

  const task = (flow[0].output as unknown as Context).tasks[0] as Task;
  const sessionsMap = new Map([[session.sessionId, session]]);
  assert.equal(isTaskLeaseActiveAt(task, sessionsMap, baseMs + 30_000), true);
  assert.equal(isTaskLeaseActiveAt(task, sessionsMap, baseMs + 95_000), false);

  const diff = computeScopeDiff(
    [{ repo: "demo/atlas", kind: "file", path: "lib/list.ts" }],
    [
      { repo: "demo/atlas", kind: "file", path: "lib/list.ts" },
      { repo: "demo/atlas", kind: "file", path: "lib/extra.ts" }
    ]
  );
  assert.equal(diff.matched.length, 1);
  assert.equal(diff.plannedOnly.length, 0);
  assert.equal(diff.unplannedActual.length, 1);
  assert.equal(diff.unplannedActual[0].path, "lib/extra.ts");
});

test("role permission guards match docs/v1.md", () => {
  assert.equal(canWriteCollaboration("observer"), false);
  assert.equal(canWriteCollaboration("developer"), true);
  assert.equal(canRecordMerge("developer"), false);
  assert.equal(canRecordMerge("admin"), true);
  assert.deepEqual(assignableRolesFor("owner"), ["admin", "developer", "observer"]);
  assert.deepEqual(assignableRolesFor("admin"), ["developer", "observer"]);
  assert.equal(canModifyMember("admin", "admin"), false);
  assert.equal(canModifyMember("admin", "developer"), true);
  assert.equal(canModifyMember("owner", "owner"), false);
  assert.equal(
    canRevokeAgent("developer", "u1", {
      agentId: "a1",
      userId: "u2",
      device: "d",
      harness: "h",
      revoked: false
    }),
    false
  );
  assert.equal(
    canRevokeAgent("admin", "u1", {
      agentId: "a1",
      userId: "u2",
      device: "d",
      harness: "h",
      revoked: false
    }),
    true
  );
});
