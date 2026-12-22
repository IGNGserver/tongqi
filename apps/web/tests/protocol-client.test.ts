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
import { callRest, IdempotentRequestTracker, TongqiApiError } from "../src/lib/api.ts";
import {
  ACCESS_MODE_META,
  ACCESS_REASON_META,
  HUB_ROLE_META,
  MIN_ROLE_META,
  PRECEDENCE_STEPS
} from "../src/lib/access.ts";
import { githubCallback, setupRequest } from "../src/lib/setup.ts";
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

test("setup requests stay on this origin, disable caching and use only safe error codes", async (t) => {
  const token = crypto.randomUUID();
  const request = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/v1/setup/unlock");
    assert.equal(init.method, "POST");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.referrerPolicy, "strict-origin");
    assert.ok(init.body === JSON.stringify({ token }));
    return Response.json({ error: { code: "UNAUTHENTICATED", message: token } }, { status: 401 });
  });
  await assert.rejects(setupRequest("unlock", { token }), { message: "UNAUTHENTICATED" });
  assert.equal(request.mock.callCount(), 1);
});

test("setup keeps a previous Hub's login available without treating failed reads as an empty site", async (t) => {
  let response = Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await setupRequest("status", {}), { phase: "configured" });
  response = new Response("<h1>Missing proxy route</h1>", { status: 404 });
  await assert.rejects(setupRequest("status", {}));
  response = Response.json({ error: { code: "NOT_FOUND" } }, { status: 503 });
  await assert.rejects(setupRequest("status", {}), { message: "FAILED" });
});

test("setup accepts only the expected GitHub callback, supports cancellation and rejects late replies", async (t) => {
  const origin = "https://hub.example.test";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL(origin) });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  });
  const state = "s".repeat(43);
  const query = new URLSearchParams({ state, redirect_uri: origin + "/github/callback" });
  const start = { state, authorizeUrl: "https://github.com/login/oauth/authorize?" + query, validForMs: 5000 };
  const targets: string[] = [];
  const popup = { location: { replace: (url: string) => targets.push(url) } } as unknown as Window;
  const controller = new AbortController();
  for (const authorizeUrl of [
    start.authorizeUrl.replace("github.com", "example.test"),
    start.authorizeUrl.replace("hub.example.test", "other.example.test"),
    start.authorizeUrl.replace(state, "t".repeat(43))
  ]) {
    await assert.rejects(githubCallback(popup, { ...start, authorizeUrl }, controller.signal), /CALLBACK/);
  }
  assert.equal(targets.length, 0);
  const cancelled = githubCallback(popup, start, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, /CANCELLED/);
  const retryState = "r".repeat(43);
  const retry = { ...start, state: retryState, authorizeUrl: start.authorizeUrl.replace(state, retryState) };
  const response = githubCallback(popup, retry, new AbortController().signal);
  const channel = new BroadcastChannel("tongqi.github." + retry.state);
  t.after(() => channel.close());
  channel.postMessage({ state, code: "late" });
  channel.postMessage({ state: retry.state, code: "current" });
  assert.deepEqual(await response, { state: retry.state, code: "current" });
  assert.deepEqual(targets, [start.authorizeUrl, retry.authorizeUrl]);
});

test("callRest sends query params only on GET and JSON body on DELETE/PATCH/POST", async (t) => {
  const seen: Array<{ url: string; method: string; contentType: string | null; body: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    seen.push({
      url,
      method: init.method ?? "GET",
      contentType: headers.get("content-type"),
      body: init.body ? JSON.parse(String(init.body)) : undefined
    });
    return Response.json({ ok: true });
  });

  await callRest({
    method: "GET",
    path: "/v1/repos",
    query: { limit: 20, search: "demo", empty: undefined },
    options: { token: "tok_test" }
  });
  await callRest({
    method: "DELETE",
    path: "/v1/settings/mcp/tokens/00000000-0000-4000-8000-000000000001",
    body: { requestId: "00000000-0000-4000-8000-000000000002" },
    options: { token: "tok_test" }
  });

  assert.equal(seen[0].url, "/v1/repos?limit=20&search=demo");
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].contentType, null);
  assert.equal(seen[0].body, undefined);

  assert.equal(seen[1].method, "DELETE");
  assert.equal(seen[1].contentType, "application/json");
  assert.deepEqual(seen[1].body, { requestId: "00000000-0000-4000-8000-000000000002" });
});

test("callRest maps Step 2 access-model error codes cleanly", async (t) => {
  const codes = [
    ["ACCOUNT_DISABLED", 403],
    ["OWNER_DEMOTION_FORBIDDEN", 400],
    ["MCP_REPO_BLACKLISTED", 403]
  ] as const;
  for (const [code, status] of codes) {
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({ error: { code, message: code } }, { status })
    );
    await assert.rejects(
      callRest({ method: "GET", path: "/v1/session", options: { token: "tok" } }),
      (err: unknown) => err instanceof TongqiApiError && err.code === code && err.status === status
    );
    t.mock.restoreAll();
  }
});

test("access.ts label maps match SPEC.md Chinese labels and precedence", () => {
  assert.equal(HUB_ROLE_META.guest.label, "访客");
  assert.equal(HUB_ROLE_META.user.label, "普通用户");
  assert.equal(HUB_ROLE_META.hub_admin.label, "中枢管理员");
  assert.equal(HUB_ROLE_META.owner.label, "站长");
  assert.equal(ACCESS_MODE_META.public.label, "公开模式");
  assert.equal(ACCESS_MODE_META.approval.label, "审批模式");
  assert.equal(ACCESS_MODE_META.private.label, "纯私有");
  assert.deepEqual(
    PRECEDENCE_STEPS.map((s) => s.label),
    ["黑名单", "白名单", "最低角色层级"]
  );
  assert.equal(MIN_ROLE_META.whitelist_only.label, "仅白名单可访问");
  assert.equal(ACCESS_REASON_META.REPO_BLACKLISTED.label, "黑名单拦截");
});

test("threads group nested replies once and order conversations by last activity", async () => {
  const { groupThreads } = await import("../src/components/threads.ts");
  const message = (messageId: string, replyTo: string | null, at: string, needsReply = false) =>
    ({ messageId, replyTo, at, needsReply } as Parameters<typeof groupThreads>[0][number]);
  const rows = groupThreads([
    message("leaf", "child", "04", true),
    message("parent", null, "01"),
    message("other", "missing", "03"),
    message("child", "parent", "02")
  ]);
  assert.deepEqual(rows.map(t => [t.root.messageId, t.hasNeedsReply]), [["parent", true], ["other", false]]);
  assert.deepEqual(rows[0].replies.map(m => m.messageId), ["child", "leaf"]);
  assert.deepEqual(groupThreads([]), []);
});
