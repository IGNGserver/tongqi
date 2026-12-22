import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { readSessionCredential, writeSessionCredential } from "../apps/cli/src/state.ts";
import { server } from "../apps/server/http.ts";
import { restOutput } from "../packages/protocol/access.ts";
import { output, tools } from "../packages/protocol/v1.ts";
import { runCli } from "./adapters/helpers.ts";
import { fixtures } from "./fixtures.ts";
import { memoryDatabase } from "./memory.ts";

const initialize = {
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1" } },
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const call = (id: number, name: string, args: object) => ({
  jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
});

async function liveHub(t: TestContext) {
  const pool = memoryDatabase();
  const now = Date.now();
  const clock = () => now;
  const app = server(pool, clock);
  t.after(async () => {
    await app.close();
    await pool.end();
  });
  const seed = fixtures(pool, clock);
  const user = await seed.account();
  // Same user administers both repos. Only the bearer scope should block the second.
  const project = await seed.project(user.userId, "lab/scoped");
  const other = await seed.project(user.userId, "lab/other");
  app.http.listen(0, "127.0.0.1");
  await once(app.http, "listening");
  const address = app.http.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = "http://127.0.0.1:" + address.port;

  async function send(path: string, token: string, body: object, status = 200, method = "POST") {
    const response = await fetch(baseUrl + path, {
      method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status, method + " " + path);
    const text = await response.text();
    assert.ok(!text.includes(token), "response exposed its bearer");
    if (status === 202) {
      assert.equal(text, "");
      return;
    }
    return JSON.parse(text);
  }

  const { session } = output.open_session.parse(await send("/v1/open_session", user.token, {
    ...project, device: "test", harness: "test",
  }));
  const tokens = "/v1/settings/mcp/tokens";
  const minted = restOutput.createToken.parse(await send(tokens, user.token, {
    ...project, scope: "repo", label: "synthetic", requestId: randomUUID(),
  }, 201));
  assert.equal(minted.scope, "repo");
  assert.equal(minted.projectId, project.projectId);
  const { token } = minted;
  assert.ok(token);
  const revoke = () => send(tokens + "/" + minted.tokenId, user.token, { requestId: randomUUID() }, 200, "DELETE");
  const rpc = (body: object, status = 200) => send("/mcp", token, body, status);
  return { baseUrl, project, other, session, token, revoke, rpc };
}

function result(reply: unknown, id: number) {
  return z.strictObject({
    jsonrpc: z.literal("2.0"), id: z.literal(id), result: z.looseObject({}),
  }).parse(reply).result;
}

function toolPayload(reply: unknown, id: number) {
  const { content } = z.object({
    isError: z.literal(false),
    content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
  }).parse(result(reply, id));
  return JSON.parse(content[0].text);
}

function checkReads(init: unknown, catalog: unknown, read: unknown, projectId: string) {
  assert.equal(result(init, 1).protocolVersion, initialize.params.protocolVersion);
  const names = z.array(z.object({ name: z.string() })).parse(result(catalog, 2).tools);
  assert.deepEqual(names.map(t => t.name).sort(), [...tools].sort());
  const context = output.get_context.parse(toolPayload(read, 3));
  assert.equal(context.project.projectId, projectId);
  assert.deepEqual(context.repos, ["lab/scoped"]);
  assert.deepEqual(context.tasks, []);
}

test("standard MCP over HTTP with a Web repo token and no params.auth (WS1 write gate)", async t => {
  const { rpc, project } = await liveHub(t);
  const init = await rpc(initialize);
  await rpc(initialized, 202);
  const catalog = await rpc(list);
  const read = await rpc(call(3, "get_context", project));
  checkReads(init, catalog, read, project.projectId);

  const title = "standard client";
  const write = await rpc(call(4, "start_task", { ...project, requestId: randomUUID(), title }));
  const after = output.get_context.parse(toolPayload(await rpc(call(5, "get_context", project)), 5));
  // WS1: repo bearer can start a task without params.auth.sessionToken.
  const supportsStandardWrites = true;
  if (supportsStandardWrites) {
    const { task } = output.start_task.parse(toolPayload(write, 4));
    assert.equal(task.title, title);
    assert.deepEqual(after.tasks.map(t => t.taskId), [task.taskId]);
  } else {
    assert.deepEqual(write, {
      jsonrpc: "2.0", id: 4,
      error: { code: -32040, message: "An active project session is required", data: { code: "MCP_SESSION_REQUIRED" } },
    });
    assert.deepEqual(after.tasks, []);
  }
});

test("real CLI stdio forwards scoped reads and ACL errors, distinguishes revocation from HTTP 401", async t => {
  const { baseUrl, project, other, session, token, revoke } = await liveHub(t);
  const stateDir = mkdtempSync(join(tmpdir(), "tongqi-mcp-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  // The CLI currently has only a session credential slot. Seed it with the Web
  // bearer so the real bridge uses hub_mcp_tokens, never the open_session secret.
  function store(bearer: string) {
    writeSessionCredential(stateDir, {
      ...session, ...project, baseUrl, token: bearer, createdAt: session.lastSeen,
    });
  }
  async function proxy(...messages: object[]) {
    const { stdout, stderr, code } = await runCli(["mcp"], {
      cwd: stateDir, env: { TONGQI_URL: baseUrl, TONGQI_STATE_DIR: stateDir },
      input: messages.map(message => JSON.stringify(message) + "\n").join(""),
    });
    for (const secret of [token, invalid]) assert.ok(!(stdout + stderr).includes(secret), "CLI exposed a bearer");
    const replies = stdout.trim().split("\n").map(line => JSON.parse(line));
    return { replies, stderr, code };
  }

  const invalid = "tok_test_invalid_" + randomUUID();
  store(token);
  const read = call(3, "get_context", project);
  const run = await proxy(initialize, initialized, list, call(4, "get_context", other), read);
  assert.equal(run.code, 0);
  assert.equal(run.replies.length, 4, "initialized notification must not produce a reply");
  const [init, catalog, denied, context] = run.replies;
  assert.deepEqual(denied, {
    jsonrpc: "2.0", id: 4,
    error: { code: -32030, message: "Repository access has been revoked", data: { code: "MCP_REPO_ACCESS_REVOKED" } },
  });
  checkReads(init, catalog, context, project.projectId);

  await revoke();
  const revoked = await proxy(read);
  assert.deepEqual(revoked.replies, [{
    jsonrpc: "2.0", id: 3,
    error: { code: -32001, message: "Token has been revoked", data: { code: "MCP_TOKEN_REVOKED" } },
  }]);
  // WS3: HTTP 200 with a native -32001 exits 3 and discards the local session credential.
  assert.equal(revoked.code, 3);
  assert.match(revoked.stderr, /JSON-RPC -32001: token revoked; local credential discarded/);
  assert.ok(!readSessionCredential(stateDir, session.sessionId));

  store(invalid);
  const rejected = await proxy(initialize, list);
  assert.equal(rejected.code, 3);
  assert.match(rejected.stderr, /UNAUTHENTICATED.*HTTP 401.*discarded/);
  assert.ok(!readSessionCredential(stateDir, session.sessionId));
  assert.deepEqual(rejected.replies, [{
    jsonrpc: "2.0", id: 1,
    error: { code: -32001, message: "UNAUTHENTICATED: HTTP 401; local credential discarded; sign in again and run tongqi session open" },
  }]);
});
