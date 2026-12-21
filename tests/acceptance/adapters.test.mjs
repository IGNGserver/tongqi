import { acceptanceIdentity } from "./identity.mjs";
import { writeUserCredential } from "../../apps/cli/src/state.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const origin = process.env.TONGQI_TEST_ORIGIN;
assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin), "Set the dedicated disposable Compose Web origin");
const entry = fileURLToPath(new URL("../../apps/cli/bin/tongqi.mjs", import.meta.url));
const slug = "fixture/atlas";
const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const tool = (id, name, args) => rpc(id, "tools/call", { name, arguments: args });
const decoded = (response) => JSON.parse(response.result.content[0].text);

// Interrupt the actual byte stream. No endpoint, message, clock or database is emulated.
async function relay(t) {
  let online = true;
  const peers = new Set();
  const server = createServer((client) => {
    if (!online) return client.destroy();
    const upstream = connect(Number(new URL(origin).port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      peers.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        peers.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  const drop = () => {
    online = false;
    for (const socket of peers) socket.destroy();
  };
  t.after(() => {
    drop();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port,
    drop,
    resume: () => {
      online = true;
    },
  };
}

function checkout(t, url) {
  const cwd = mkdtempSync(join(tmpdir(), "tongqi-live-"));
  const home = mkdtempSync(join(tmpdir(), "tongqi-home-"));
  t.after(() => {
    for (const path of [cwd, home]) rmSync(path, { recursive: true, force: true });
  });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    TONGQI_URL: url,
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  function git(...args) {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 15000 });
    assert.equal(r.status, 0, "git " + args[0]);
    return r.stdout.trim();
  }
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://example.invalid/" + slug + ".git");
  async function gitHook(...args) {
    const proc = spawn("git", args, { cwd, env, stdio: "ignore", timeout: 15000 });
    assert.equal((await once(proc, "close"))[0], 0, "git " + args[0]);
  }
  async function commit(path) {
    writeFileSync(join(cwd, path), "fixture\n");
    git("add", "--", path);
    await gitHook("commit", "-qm", "test: synthetic change");
    assert.equal(git("status", "--porcelain"), "");
  }
  git("commit", "--allow-empty", "-qm", "test: synthetic base");
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", "feature");
  const username = "member_" + randomUUID().slice(0, 10);
  const secrets = [];
  const options = { cwd, env, stdio: ["pipe", "pipe", "pipe"] };
  async function run(args, input = "", expected = 0) {
    const proc = spawn(process.execPath, [entry, "--json", ...args], { ...options, timeout: 18000 });
    let stdout = "",
      stderr = "";
    proc.stdout.setEncoding("utf8").on("data", (data) => (stdout += data));
    proc.stderr.setEncoding("utf8").on("data", (data) => (stderr += data));
    proc.stdin.end(input);
    const [exit] = await once(proc, "close");
    for (const secret of secrets) assert.ok(!(stdout + stderr).includes(secret), "credential disclosure");
    assert.equal(exit, expected, args[0] + " " + (args[1] ?? "") + " exit");
    return { stdout, stderr };
  }
  const cli = async (...args) => JSON.parse((await run(args)).stdout);
  const deny = async (code, ...args) => JSON.parse((await run(args, "", code)).stderr).error.code;
  const mcp = async (messages, exit = 0) => {
    const { stdout } = await run(["mcp"], messages.map((m) => JSON.stringify(m)).join("\n") + "\n", exit);
    return stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  };
  function remember(path) {
    const file = join(cwd, ".git", "tongqi", path + ".json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const token = JSON.parse(readFileSync(file, "utf8")).token;
    assert.ok(token?.length >= 32);
    secrets.push(token);
  }
  async function login(user) {
    const dir=join(cwd,".git","tongqi");
    writeUserCredential(dir,{...user,baseUrl:url,createdAt:new Date().toISOString()});
    remember("user");
    await cli("project","use",slug);
  }
  async function agent(harness) {
    const args = ["--device", username, "--harness", harness];
    const { agent } = await cli("agent", "issue", ...args);
    remember("agents/" + agent.agentId);
    const { session } = await cli("session", "open", ...args, "--agent", agent.agentId);
    remember("sessions/" + session.sessionId);
    assert.equal(session.agentId, agent.agentId);
    return session;
  }
  return { env, cwd, home, username, base, cli, run, deny, mcp, commit, gitHook, login, agent };
}

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(50);
  }
  assert.fail("timeout waiting for stream transition");
}

test(
  "Compose Web → Hub/MySQL: two checkouts, CLI, stdio MCP, Git and live subscriptions",
  { timeout: 200000 },
  async (t) => {
    assert.equal((await fetch(origin + "/health", { redirect: "error" })).status, 200);
    const network = await relay(t);
    const a = checkout(t, origin),
      b = checkout(t, network.url);
    const {admin:owner,dev,p,other}=acceptanceIdentity(slug);
    await Promise.all([a.login(owner), b.login(dev)]);
    const {projectId}=p;
    assert.equal(await b.deny(4,"context","--project",other.projectId),"FORBIDDEN");
    assert.equal((await b.cli("project","use",projectId)).role,"developer");
    assert.equal(await a.deny(4,"member","set",dev.username,"admin"),"FORBIDDEN");
    const alice = await a.agent("Codex"),
      bob = await b.agent("DSH");
    await a.cli("project", "use", other.projectId);
    assert.equal((await a.cli("context")).project.projectId, other.projectId);
    assert.equal(await a.deny(1, "heartbeat"), "SESSION_NOT_FOUND");
    await a.cli("project", "use", projectId);
    await a.cli("session", "use", alice.sessionId);
    assert.notEqual(alice.userId, bob.userId);
    assert.notEqual(alice.sessionId, bob.sessionId);
    assert.equal((await b.cli("context")).project.role, "developer");
    assert.equal(await b.deny(4, "repo", "add", "fixture/other"), "FORBIDDEN");
    const [init, list, cross, admin] = await b.mcp([
      rpc(1, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "fixture", version: "1" },
      }),
      rpc(undefined, "notifications/initialized"),
      rpc(2, "tools/list"),
      tool(3, "get_context", { projectId: other.projectId }),
      tool(4, "record_merge", { projectId }),
    ]);
    assert.equal(init.result.serverInfo.name, "tongqi");
    assert.ok(list.result.tools.some((x) => x.name === "claim_task"));
    assert.equal(cross.result, undefined);
    assert.equal(cross.error.code, -32030);
    assert.equal(cross.error.data.code, "MCP_REPO_ACCESS_REVOKED");
    assert.equal(admin.error.code, -32602);
    t.diagnostic("roles, cross-project HTTP/MCP denial and tool allowlist passed");
    const { task: up } = await a.cli(
      "task",
      "start",
      "--title",
      "接口",
      "--scope",
      "file:" + slug + ":shared.ts",
      "--binding",
      slug + ":feature:main:" + a.base,
    );
    const create = {
      projectId,
      requestId: randomUUID(),
      title: "面板",
      planned: [{ kind: "file", repo: slug, path: "ui/view.ts" }],
    };
    const [start, retry, overlap] = await b.mcp([
      tool(1, "start_task", create),
      tool(2, "start_task", create),
      tool(3, "start_task", { ...create, title: "changed" }),
    ]);
    const down = decoded(start).task;
    assert.equal(decoded(retry).task.taskId, down.taskId);
    assert.equal(decoded(overlap).error.code, "CONFLICT");
    assert.equal(decoded(start).conflicts.length, 0);
    assert.equal((await b.cli("session", "status")).taskId, down.taskId);
    const conflict = await b.cli("task", "scope", "--source", "planned", "--scope", "file:" + slug + ":shared.ts");
    assert.ok(conflict.conflicts.some((x) => x.otherTaskId === up.taskId && x.level === "warn"));
    await b.cli("task", "deps", up.taskId);
    assert.equal(await a.deny(6, "task", "deps", down.taskId), "CYCLE");
    await b.cli("hooks", "install");
    await b.commit("shared.ts");
    const context = async () => decoded((await a.mcp([tool(1, "get_context", { projectId })]))[0]);
    const task = async (id) => (await context()).tasks.find((x) => x.taskId === id);
    assert.ok((await task(down.taskId)).actual.some((x) => x.path === "shared.ts"));
    const progress = await b.cli("task", "progress", "--progress", "testing", "--note", "local check");
    assert.equal(progress.task.progress, "testing");
    t.diagnostic("MCP idempotency, parallel work, conflict, dependency cycle and post-commit reporting passed");
    const cursor = (await b.cli("context")).cursor;
    const watcher = spawn(
      process.execPath,
      [entry, "--json", "watch", "--ws", "--after", String(cursor), "--poll", "100", "--max-events", "2"],
      { cwd: b.cwd, env: b.env, stdio: ["ignore", "pipe", "pipe"], timeout: 35000 },
    );
    t.after(() => watcher.kill());
    let stream = "",
      interrupted = false;
    watcher.stdout.setEncoding("utf8").on("data", (d) => (stream += d));
    watcher.stderr.setEncoding("utf8").on("data", (d) => {
      if (d.includes("reconnecting")) interrupted = true;
    });
    const ended = once(watcher, "close");
    const send = async (text) => a.cli("task", "message", "--to", bob.sessionId, "--text", text);
    const first = await send("first");
    await until(() => stream.includes(first.messageId));
    network.drop();
    await until(() => interrupted);
    await b.commit("offline.ts");
    assert.ok(!(await task(down.taskId)).actual.some((x) => x.path === "offline.ts"));
    const second = await send("second"),
      third = await send("third");
    network.resume();
    assert.equal((await ended)[0], 0);
    const lines = stream
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).message.messageId);
    assert.deepEqual(lines, [first.messageId, second.messageId]);
    assert.equal((await b.cli("recover")).status, "recovered");
    await b.gitHook("switch", "-q", "-c", "retry");
    assert.ok((await task(down.taskId)).actual.some((x) => x.path === "offline.ts"));
    const remaining = await b.cli("updates");
    assert.equal(remaining.events[0].message.messageId, third.messageId);
    await b.cli("hooks", "uninstall");
    t.diagnostic("TCP drop, WS cursor resume, offline commit journal and unread tail passed");
    await b.cli("task", "finish", "--summary", "done", "--tests", "passed", "--handoff", "review");
    assert.equal(await a.deny(4, "--session", alice.sessionId, "task", "merge", "--task", down.taskId), "FORBIDDEN");
    assert.equal(await a.deny(6, "task", "merge", "--task", down.taskId), "DEPENDENCY_PENDING");
    assert.equal(await b.deny(4, "task", "merge", "--task", down.taskId), "FORBIDDEN");
    await a.cli("task", "handoff", "--note", "released");
    const claim = { projectId, taskId: up.taskId, requestId: randomUUID() };
    assert.equal(decoded((await b.mcp([tool(1, "claim_task", claim)]))[0]).task.sessionId, bob.sessionId);
    assert.equal(await a.deny(6, "task", "claim", up.taskId), "CONFLICT");
    await b.cli("task", "handoff", "--note", "back", "--to", alice.sessionId);
    assert.equal((await a.cli("recover")).taskId, up.taskId);
    await a.cli("task", "finish", "--summary", "done", "--tests", "passed", "--handoff", "review");
    for (const id of [up.taskId, down.taskId]) {
      const recorded = await a.cli("task", "merge", "--task", id);
      assert.equal(recorded.task.merge, "merged");
      assert.equal(recorded.task.checks, "unknown");
    }
    t.diagnostic("claim, handoff, explicit human merge facts and independent CI state passed");
    if (process.env.TONGQI_TEST_LEASE === "1") {
      const { task: expired } = await b.cli(
        "task",
        "start",
        "--title",
        "expires",
        "--scope",
        "exclusive:" + slug + ":release",
      );
      network.drop();
      await delay(92000);
      network.resume();
      const recovered = await b.cli("recover");
      assert.equal(recovered.status, "lease_expired");
      assert.equal(recovered.autoReclaimed, false);
      assert.equal(recovered.task.sessionId, null);
      assert.equal(recovered.session.leaseActive, false);
      await a.cli("heartbeat");
      assert.equal((await a.cli("task", "claim", expired.taskId)).task.sessionId, alice.sessionId);
      t.diagnostic("92-second real lease expiry, no implicit reacquisition, explicit claim passed");
    }
    // Keep the original MCP credential for its own 401 test. Subscribe as a
    // second conversation on the same agent before revoking both from A.
    const secondSession = await b.cli(
      "session",
      "open",
      "--device",
      bob.device,
      "--harness",
      bob.harness,
      "--agent",
      bob.agentId,
    );
    const before = (await b.cli("context")).cursor;
    const subscribed = spawn(process.execPath, [entry, "--json", "watch", "--ws", "--after", String(before)], {
      cwd: b.cwd,
      env: { ...b.env, TONGQI_SESSION: secondSession.sessionId },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 18000,
    });
    t.after(() => subscribed.kill());
    const closed = once(subscribed, "close");
    let observed = "";
    subscribed.stdout.setEncoding("utf8").on("data", (s) => (observed += s));
    const privateMessage = await send("session-private");
    const broadcast = await a.cli("task", "message", "--text", "ready");
    await until(() => observed.includes(broadcast.messageId));
    assert.ok(!observed.includes(privateMessage.messageId));
    await a.cli("agent", "revoke", bob.agentId);
    assert.equal((await closed)[0], 3);
    b.env.TONGQI_SESSION = bob.sessionId;
    assert.equal((await b.mcp([rpc(1, "tools/list")], 3))[0].error.code, -32001);
    delete b.env.TONGQI_SESSION;
    assert.equal(
      await b.deny(3, "session", "open", "--device", bob.device, "--harness", bob.harness, "--agent", bob.agentId),
      "UNAUTHENTICATED",
    );
    const human = await b.cli("session", "open", "--device", "human", "--harness", "manual");
    await b.cli("logout");
    assert.equal(await b.deny(3, "context", "--session", human.sessionId), "UNAUTHENTICATED");
    assert.equal((await a.cli("context")).project.role, "admin");
    t.diagnostic("agent revocation and human logout invalidate derived access passed");
  },
);

if (process.env.TONGQI_TEST_CODEX === "1" || process.env.TONGQI_TEST_DSH_ROOT) {
  test("optional installed harness discovery in empty homes", { timeout: 65000 }, async (t) => {
    const { inspectCodex, inspectDsh } = await import("./harness.mjs");
    for (const [name, inspect] of [
      ["Codex", process.env.TONGQI_TEST_CODEX === "1" && inspectCodex],
      ["DSH", process.env.TONGQI_TEST_DSH_ROOT && inspectDsh],
    ]) {
      if (!inspect) continue;
      await t.test(name, async (sub) => {
        const client = checkout(sub, origin);
        await client.login(acceptanceIdentity(slug).admin);
        const session = await client.agent(name);
        const count = await inspect(client, session, process.env.TONGQI_TEST_DSH_ROOT);
        assert.ok(count > 0);
        sub.diagnostic(name + " discovered " + count + " Hub tools");
      });
    }
  });
}

test("installed OpenCode connects to generated project MCP", { skip: process.env.TONGQI_TEST_OPENCODE !== "1", timeout: 65000 }, async (t) => {
  const client = checkout(t, origin);
  await client.login(acceptanceIdentity(slug).admin);
  const session = await client.agent("OpenCode");
  const out = await client.cli("integration", "render", "opencode", "--session", session.sessionId);
  writeFileSync(join(client.cwd, "opencode.json"), out.snippet, {mode: 0o600});
  const local = "http://127.0.0.1:1";
  const opts = {
    cwd: client.cwd, encoding: "utf8", timeout: 7000,
    env: { ...client.env, XDG_CONFIG_HOME: join(client.home, "config"),
      XDG_DATA_HOME: join(client.home, "data"), XDG_CACHE_HOME: join(client.home, "cache"),
      XDG_STATE_HOME: join(client.home, "state"), TERM: "dumb", NO_COLOR: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
      HTTP_PROXY: local, HTTPS_PROXY: local, ALL_PROXY: local, NO_PROXY: "localhost,127.0.0.1"},
  };
  const check = () => spawnSync("opencode", ["mcp", "list"], opts);
  const output = (r) => ((r.stdout || "") + "\n" + (r.stderr || "")).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const settled = async () => {
    let r;
    for (let i=0; i<5; i++) {
      r = check();
      if (r.status !== 0 || output(r).split(/\r?\n/).some((line) =>
        /tongqi/.test(line) && /\bconnected\b/i.test(line) && !/disconnected|not connected/i.test(line))) return r;
      await new Promise(resolve => setTimeout(resolve, 750));
    }
    return r;
  };
  let result;
  try {
    result = await settled();
  } finally {
    spawnSync("opencode", ["service", "stop"], {...opts, timeout:5000, stdio:"ignore"});
  }
  const cleanOutput = output(result);
  const found = cleanOutput.split(/\r?\n/).some((line) => /tongqi/.test(line) && /\bconnected\b/i.test(line) && !/disconnected|not connected/i.test(line));
  t.diagnostic("OpenCode MCP status: exit=" + result.status + ", targetListed=" + /tongqi/.test(cleanOutput) + ", connected=" + found + ", timeout=" + (result.error?.code === "ETIMEDOUT"));
  assert.equal(result.status, 0, "OpenCode mcp list exit");
  assert.ok(found, "OpenCode connected to tongqi");
});
