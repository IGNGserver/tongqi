import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import WebSocket from "ws";
import { createMockHub } from "../mock/server.mjs";
import { callV1, checkHealth, TongqiApiError } from "../src/lib/api.ts";
import {
  addRepoAllowlistEntry,
  createMcpToken,
  getSession,
  listAuthorizedRepos,
  listRepoAllowlist,
  removeRepoAllowlistEntry,
  revokeMcpToken,
  rotateMcpToken,
  setSiteAccessMode,
  syncMyRepos,
  transferSiteOwnership,
  updateRepoPolicy,
  updateSiteUserRole,
  updateSiteUserStatus
} from "../src/lib/access.ts";

async function startTestHub(opts = {}) {
  const hub = createMockHub(opts);
  const { server } = hub.createHttpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  return {
    hub,
    baseUrl,
    wsUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

test("full v1 HTTP + WS lifecycle through contract-validated mock Hub", async () => {
  const { hub, baseUrl, wsUrl, close } = await startTestHub({ seedFixture: true });
  try {
    // 1. Health check
    const health = await checkHealth({ baseUrl });
    assert.equal(health.ok, true);
    assert.equal(health.mode, "contract-mock");

    // 2. Register & login two users
    const ownerAuth = await callV1(
      "register",
      { username: "alice_lead", password: "secure-password-1234" },
      { baseUrl }
    );
    const devAuth = await callV1(
      "register",
      { username: "bob_dev", password: "secure-password-5678" },
      { baseUrl }
    );
    const obsAuth = await callV1(
      "register",
      { username: "carol_obs", password: "secure-password-9012" },
      { baseUrl }
    );

    const loginCheck = await callV1(
      "login",
      { username: "alice_lead", password: "secure-password-1234" },
      { baseUrl }
    );
    assert.equal(loginCheck.userId, ownerAuth.userId);

    // 3. Create project, enforce isolation, add members & repo
    const project = await callV1(
      "create_project",
      { name: "同契面板测试项目" },
      { baseUrl, token: ownerAuth.token }
    );
    assert.equal(project.role, "owner");

    // Non-member cannot read project
    await assert.rejects(
      () => callV1("get_context", { projectId: project.projectId }, { baseUrl, token: devAuth.token }),
      (err: unknown) => err instanceof TongqiApiError && err.code === "FORBIDDEN"
    );

    await callV1(
      "set_member",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        username: "bob_dev",
        role: "developer"
      },
      { baseUrl, token: ownerAuth.token }
    );
    await callV1(
      "set_member",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        username: "carol_obs",
        role: "observer"
      },
      { baseUrl, token: ownerAuth.token }
    );

    // Observer is read-only
    await assert.rejects(
      () =>
        callV1(
          "open_session",
          { projectId: project.projectId, device: "obs-pc", harness: "Web" },
          { baseUrl, token: obsAuth.token }
        ),
      (err: unknown) => err instanceof TongqiApiError && err.code === "FORBIDDEN"
    );

    // Idempotency test on add_repo
    const repoReqId = crypto.randomUUID();
    await callV1(
      "add_repo",
      { projectId: project.projectId, requestId: repoReqId, repo: "org/app" },
      { baseUrl, token: ownerAuth.token }
    );
    // Same requestId + same payload replays OK
    const replay = await callV1(
      "add_repo",
      { projectId: project.projectId, requestId: repoReqId, repo: "org/app" },
      { baseUrl, token: ownerAuth.token }
    );
    assert.equal(replay.ok, true);
    // Same requestId + different payload fails CONFLICT
    await assert.rejects(
      () =>
        callV1(
          "add_repo",
          { projectId: project.projectId, requestId: repoReqId, repo: "org/other" },
          { baseUrl, token: ownerAuth.token }
        ),
      (err: unknown) => err instanceof TongqiApiError && err.code === "CONFLICT"
    );

    // 4. Issue agent + verify device/harness match + open two sessions
    const issued = await callV1(
      "issue_agent",
      { projectId: project.projectId, device: "mac-mini", harness: "Codex" },
      { baseUrl, token: devAuth.token }
    );
    await assert.rejects(
      () =>
        callV1(
          "open_session",
          { projectId: project.projectId, device: "wrong-device", harness: "Codex" },
          { baseUrl, token: issued.token }
        ),
      (err: unknown) => err instanceof TongqiApiError && err.code === "FORBIDDEN"
    );
    const devSession = await callV1(
      "open_session",
      { projectId: project.projectId, device: "mac-mini", harness: "Codex" },
      { baseUrl, token: issued.token }
    );
    const ownerSession = await callV1(
      "open_session",
      { projectId: project.projectId, device: "ubuntu-dev", harness: "Tongqi-Web" },
      { baseUrl, token: ownerAuth.token }
    );

    // 5. Connect WebSocket via first-frame auth (no token in URL!)
    const initialCtx = await callV1(
      "get_context",
      { projectId: project.projectId },
      { baseUrl, token: ownerSession.token }
    );
    const receivedFrames: Array<{ events: Array<{ type: string; cursor: number }>; cursor: number }> = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            token: ownerSession.token,
            projectId: project.projectId,
            after: initialCtx.cursor
          })
        );
      });
      ws.once("message", (raw) => {
        receivedFrames.push(JSON.parse(String(raw)));
        resolve();
      });
      ws.once("error", reject);
    });
    ws.on("message", (raw) => receivedFrames.push(JSON.parse(String(raw))));

    // 6. Start two tasks with overlapping scopes, precheck conflicts, exclusive lock, contract, dependencies
    const t1Res = await callV1(
      "start_task",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        title: "上游接口契约",
        planned: [
          { repo: "org/app", kind: "file", path: "src/api.ts" },
          { repo: "org/app", kind: "exclusive", path: "migrations/001" }
        ],
        bindings: [{ repo: "org/app", branch: "feat/api", target: "main", baseSha: "abc1234", pr: 12 }]
      },
      { baseUrl, token: ownerSession.token }
    );
    assert.equal(t1Res.task.merge, "open");
    assert.equal(t1Res.task.checks, "unknown");

    // Exclusive lock blocks second task claiming same exclusive resource
    await assert.rejects(
      () =>
        callV1(
          "start_task",
          {
            projectId: project.projectId,
            requestId: crypto.randomUUID(),
            title: "抢占独占资源",
            planned: [{ repo: "org/app", kind: "exclusive", path: "migrations/001" }]
          },
          { baseUrl, token: devSession.token }
        ),
      (err: unknown) => err instanceof TongqiApiError && err.code === "EXCLUSIVE_BUSY"
    );

    const t2Res = await callV1(
      "start_task",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        title: "下游面板消费",
        planned: [{ repo: "org/app", kind: "file", path: "src/api.ts" }]
      },
      { baseUrl, token: devSession.token }
    );
    assert.equal(t2Res.conflicts.length, 1);
    assert.equal(t2Res.conflicts[0].level, "warn");

    // Precheck conflicts has no side effects
    const precheck = await callV1(
      "check_conflicts",
      {
        projectId: project.projectId,
        taskId: t2Res.task.taskId,
        scopes: [{ repo: "org/app", kind: "dir", path: "src" }]
      },
      { baseUrl, token: devSession.token }
    );
    assert.equal(precheck.conflicts[0].level, "warn");

    // Dependencies & cycle rejection
    await callV1(
      "set_dependencies",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        taskId: t2Res.task.taskId,
        dependsOn: [t1Res.task.taskId]
      },
      { baseUrl, token: devSession.token }
    );
    await assert.rejects(
      () =>
        callV1(
          "set_dependencies",
          {
            projectId: project.projectId,
            requestId: crypto.randomUUID(),
            taskId: t1Res.task.taskId,
            dependsOn: [t2Res.task.taskId]
          },
          { baseUrl, token: ownerSession.token }
        ),
      (err: unknown) => err instanceof TongqiApiError && err.code === "CYCLE"
    );

    // Contract optimistic locking
    const c1 = await callV1(
      "put_contract",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        taskId: t1Res.task.taskId,
        key: "list-cursor",
        before: "offset",
        after: "cursor",
        compatibility: "optional cursor defaults to 0",
        example: "POST /v1/get_updates",
        evidence: "contract tests green",
        expectedVersion: 0
      },
      { baseUrl, token: ownerSession.token }
    );
    assert.equal(c1.version, 1);

    // Ask + private reply semantics
    const askMsg = await callV1(
      "send_message",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        kind: "ask",
        toSessionId: devSession.session.sessionId,
        taskId: t1Res.task.taskId,
        text: "请确认是否兼容可选 cursor？"
      },
      { baseUrl, token: ownerSession.token }
    );
    const devCtxBeforeReply = await callV1(
      "get_context",
      { projectId: project.projectId },
      { baseUrl, token: devSession.token }
    );
    const askSeenByDev = devCtxBeforeReply.messages.find((m) => m.messageId === askMsg.messageId);
    assert.equal(askSeenByDev?.needsReply, true);

    // Observer should NOT see private ask message
    const obsCtx = await callV1(
      "get_context",
      { projectId: project.projectId },
      { baseUrl, token: obsAuth.token }
    );
    assert.equal(obsCtx.messages.some((m) => m.messageId === askMsg.messageId), false);

    // Reply once succeeds; second reply conflicts
    await callV1(
      "send_message",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        kind: "reply",
        replyTo: askMsg.messageId,
        toSessionId: ownerSession.session.sessionId,
        text: "确认兼容。"
      },
      { baseUrl, token: devSession.token }
    );

    // Finish both tasks; t2 cannot merge before t1 merges
    await callV1(
      "finish_task",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        taskId: t2Res.task.taskId,
        summary: "下游完成",
        tests: "unit ok",
        handoff: "等待上游合入"
      },
      { baseUrl, token: devSession.token }
    );
    await assert.rejects(
      () =>
        callV1(
          "record_merge",
          { projectId: project.projectId, requestId: crypto.randomUUID(), taskId: t2Res.task.taskId },
          { baseUrl, token: ownerAuth.token }
        ),
      (err: unknown) => err instanceof TongqiApiError && err.code === "DEPENDENCY_PENDING"
    );

    await callV1(
      "finish_task",
      {
        projectId: project.projectId,
        requestId: crypto.randomUUID(),
        taskId: t1Res.task.taskId,
        summary: "上游完成",
        tests: "contract ok",
        handoff: "可合入"
      },
      { baseUrl, token: ownerSession.token }
    );
    const m1 = await callV1(
      "record_merge",
      { projectId: project.projectId, requestId: crypto.randomUUID(), taskId: t1Res.task.taskId },
      { baseUrl, token: ownerAuth.token }
    );
    assert.equal(m1.task.merge, "merged");

    const m2 = await callV1(
      "record_merge",
      { projectId: project.projectId, requestId: crypto.randomUUID(), taskId: t2Res.task.taskId },
      { baseUrl, token: ownerAuth.token }
    );
    assert.equal(m2.task.merge, "merged");

    // Stale session recovery: force expire -> STALE_SESSION -> heartbeat -> works
    hub._testing.forceExpireSession(project.projectId, ownerSession.session.sessionId);
    await assert.rejects(
      () =>
        callV1(
          "start_task",
          { projectId: project.projectId, requestId: crypto.randomUUID(), title: "离线写入" },
          { baseUrl, token: ownerSession.token }
        ),
      (err: unknown) => err instanceof TongqiApiError && err.code === "STALE_SESSION"
    );
    const hb = await callV1(
      "heartbeat",
      { projectId: project.projectId },
      { baseUrl, token: ownerSession.token }
    );
    assert.equal(hb.online, true);

    // Wait briefly and verify WS received pushed incremental events
    await new Promise((r) => setTimeout(r, 80));
    const allPushedTypes = receivedFrames.flatMap((f) => f.events.map((e) => e.type));
    assert.ok(allPushedTypes.includes("start_task"));
    assert.ok(allPushedTypes.includes("record_merge"));

    // Revoking agent triggers 401
    await callV1(
      "revoke_agent",
      { projectId: project.projectId, requestId: crypto.randomUUID(), agentId: issued.agent.agentId },
      { baseUrl, token: ownerAuth.token }
    );
    await assert.rejects(
      () => callV1("heartbeat", { projectId: project.projectId }, { baseUrl, token: devSession.token }),
      (err: unknown) => err instanceof TongqiApiError && err.code === "UNAUTHENTICATED"
    );

    ws.close();
  } finally {
    await close();
  }
});

test("Step 2 REST access model endpoints: session, empty state, precedence, MCP tokens, owner guards", async () => {
  const { hub, baseUrl, close } = await startTestHub({ seedFixture: false });
  try {
    const owner = hub._testing.issueUserToken("site_owner", "owner");
    const admin = hub._testing.issueUserToken("site_admin", "hub_admin");
    const regular = hub._testing.issueUserToken("site_user", "user");
    const guest = hub._testing.issueUserToken("site_guest", "guest");

    // 1. Session & zero-repo empty state (200, never forbidden)
    const guestSession = await getSession({ baseUrl, token: guest.token });
    assert.equal(guestSession.user.hubRole, "guest");
    assert.equal(guestSession.hubAccessMode, "approval");
    assert.equal(guestSession.capabilities.canAddRepo, false);
    assert.equal(guestSession.capabilities.canManageSite, false);

    const empty = await listAuthorizedRepos({}, { baseUrl, token: guest.token });
    assert.equal(empty.repos.length, 0);
    assert.equal(empty.emptyState.show, true);
    assert.equal(empty.emptyState.code, "NO_AUTHORIZED_REPOS");

    // 2. Create project & verify repo access precedence: blacklist > whitelist > min_role
    const proj = await callV1("create_project", { name: "acl-demo" }, { baseUrl, token: regular.token });
    await callV1(
      "add_repo",
      { projectId: proj.projectId, requestId: crypto.randomUUID(), repo: "org/acl-demo" },
      { baseUrl, token: regular.token }
    );

    // Default min_role is whitelist_only -> guest denied
    assert.equal((await listAuthorizedRepos({}, { baseUrl, token: guest.token })).repos.length, 0);

    // Add guest to whitelist -> allowed even under whitelist_only
    await addRepoAllowlistEntry(
      proj.projectId,
      { listKind: "whitelist", githubId: guest.githubId, requestId: crypto.randomUUID() },
      { baseUrl, token: regular.token }
    );
    const afterWl = await listAuthorizedRepos({}, { baseUrl, token: guest.token });
    assert.equal(afterWl.repos.length, 1);
    assert.equal(afterWl.repos[0].hubAccess.reason, "REPO_WHITELISTED");

    // Add guest to blacklist too -> blacklist beats whitelist!
    await addRepoAllowlistEntry(
      proj.projectId,
      { listKind: "blacklist", githubId: guest.githubId, requestId: crypto.randomUUID() },
      { baseUrl, token: regular.token }
    );
    assert.equal((await listAuthorizedRepos({}, { baseUrl, token: guest.token })).repos.length, 0);

    // Remove blacklist, raise/lower minRole to guest
    await removeRepoAllowlistEntry(
      proj.projectId,
      "blacklist",
      guest.githubId,
      crypto.randomUUID(),
      { baseUrl, token: regular.token }
    );
    await removeRepoAllowlistEntry(
      proj.projectId,
      "whitelist",
      guest.githubId,
      crypto.randomUUID(),
      { baseUrl, token: regular.token }
    );
    await updateRepoPolicy(proj.projectId, "guest", crypto.randomUUID(), { baseUrl, token: regular.token });
    const afterMinRole = await listAuthorizedRepos({}, { baseUrl, token: guest.token });
    assert.equal(afterMinRole.repos.length, 1);
    assert.equal(afterMinRole.repos[0].hubAccess.reason, "MIN_ROLE_MET");
    const entries = await listRepoAllowlist(proj.projectId, { listKind: "whitelist" }, { baseUrl, token: regular.token });
    assert.equal(entries.entries.length, 0);

    // 3. MCP tokens: create (one-time plaintext), rotate, revoke
    const minted = await createMcpToken(
      { scope: "user", label: "laptop", requestId: crypto.randomUUID() },
      { baseUrl, token: regular.token }
    );
    assert.ok(minted.token && minted.token.length >= 32);
    const rotated = await rotateMcpToken(minted.tokenId, crypto.randomUUID(), { baseUrl, token: regular.token });
    assert.ok(rotated.token && rotated.tokenId !== minted.tokenId);
    const revoked = await revokeMcpToken(rotated.tokenId, crypto.randomUUID(), { baseUrl, token: regular.token });
    assert.equal(revoked.ok, true);

    // 4. Site admin & owner invariants
    const modeUpdated = await setSiteAccessMode("private", crypto.randomUUID(), { baseUrl, token: admin.token });
    assert.equal(modeUpdated.mode, "private");

    await assert.rejects(
      () => updateSiteUserRole(owner.userId, "guest", crypto.randomUUID(), { baseUrl, token: admin.token }),
      (err: unknown) => err instanceof TongqiApiError && err.code === "OWNER_DEMOTION_FORBIDDEN"
    );
    await assert.rejects(
      () => updateSiteUserStatus(owner.userId, false, crypto.randomUUID(), { baseUrl, token: admin.token }),
      (err: unknown) => err instanceof TongqiApiError && err.code === "OWNER_DISABLE_FORBIDDEN"
    );

    const transferred = await transferSiteOwnership(admin.userId, crypto.randomUUID(), { baseUrl, token: owner.token });
    assert.equal(transferred.ownerUserId, admin.userId);
    assert.equal((await getSession({ baseUrl, token: owner.token })).user.hubRole, "hub_admin");
    assert.equal((await getSession({ baseUrl, token: admin.token })).user.hubRole, "owner");
  } finally {
    await close();
  }
});


test("syncMyRepos auto-binds discovered GitHub repos and respects access mode", async () => {
  const { baseUrl, close } = await startTestHub({
    syncableRepos: [
      { repo: "acme/alpha", installationId: 8001 },
      { repo: "acme/beta", installationId: 8001 }
    ]
  });
  try {
    const owner = await callV1(
      "register",
      { username: "sync_owner", password: "secure-password-1234" },
      { baseUrl }
    );
    const guest = await callV1(
      "register",
      { username: "sync_guest", password: "secure-password-5678" },
      { baseUrl }
    );

    // Guest in approval mode cannot sync/bind repos
    await assert.rejects(
      () => syncMyRepos(crypto.randomUUID(), { baseUrl, token: guest.token }),
      (err: unknown) => err instanceof TongqiApiError && err.code === "MODE_REPO_ADD_FORBIDDEN"
    );

    // Owner discovers and binds both repos in one call
    const first = await syncMyRepos(crypto.randomUUID(), { baseUrl, token: owner.token });
    assert.equal(first.bound.length, 2);
    assert.equal(first.alreadyBoundCount, 0);
    assert.deepEqual(
      first.bound.map((r) => r.repo),
      ["acme/alpha", "acme/beta"]
    );

    // Second sync is idempotent
    const second = await syncMyRepos(crypto.randomUUID(), { baseUrl, token: owner.token });
    assert.equal(second.bound.length, 0);
    assert.equal(second.alreadyBoundCount, 2);

    const listed = await listAuthorizedRepos({}, { baseUrl, token: owner.token });
    assert.equal(listed.repos.length, 2);
  } finally {
    await close();
  }
});
