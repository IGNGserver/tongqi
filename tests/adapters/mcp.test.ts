import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { output as outputSchemas, tools as protocolTools } from "../../packages/protocol/v1.ts";
import {
  CLI_PATH,
  cleanEnv,
  initTempRepo,
  onboard,
  readStateJson,
  runCli,
  runJson,
  startHub,
} from "./helpers.ts";

interface McpRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runMcpProxy(
  repo: string,
  hubUrl: string,
  lines: string[],
): Promise<McpRunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      cwd: repo,
      env: { ...cleanEnv(), TONGQI_URL: hubUrl },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(`${lines.join("\n")}\n`);
  });
}

test("MCP stdio proxy forwards strict JSON-RPC to /mcp with session auth and enforces tool whitelist", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const started = outputSchemas.start_task.parse(
    (
      await runJson(
        ["task", "start", "--title", "MCP任务", "--scope", "file:demo/atlas:lib/mcp.ts"],
        { cwd: repo },
      )
    ).json,
  );
  const taskId = started.task.taskId;
  const sessionToken = readStateJson<{ token: string }>(
    ob.stateDir,
    `sessions/${ob.sessionId}.json`,
  ).token;

  const requestId = randomUUID();
  const lines = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_context", arguments: { projectId: ob.projectId } },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "update_scope",
        arguments: {
          projectId: ob.projectId,
          requestId,
          taskId,
          source: "actual",
          scopes: [{ repo: "demo/atlas", kind: "file", path: "lib/mcp.ts" }],
        },
      },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "claim_task",
        arguments: { projectId: ob.projectId, requestId: randomUUID(), taskId: randomUUID() },
      },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "login", arguments: { username: "alice", password: ob.password } },
    }),
    "{not json",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "get_context", arguments: { projectId: "not-a-uuid" } },
    }),
  ];
  const result = await runMcpProxy(repo, hub.url, lines);
  assert.equal(result.code, 0, result.stderr);
  const responses = result.stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { id?: unknown; result?: unknown; error?: { code: number; message: string } });
  const byId = new Map<unknown, (typeof responses)[number]>();
  for (const response of responses) byId.set(response.id, response);

  const init = byId.get(1);
  assert.equal((init?.result as { protocolVersion: string }).protocolVersion, "2025-03-26");
  assert.equal((init?.result as { serverInfo: { name: string } }).serverInfo.name, "tongqi-mock");

  const list = byId.get(2)?.result as { tools: Array<{ name: string }> };
  assert.deepEqual(
    list.tools.map((tool) => tool.name).sort(),
    [...protocolTools].sort(),
  );
  assert.equal(list.tools.some((tool) => (tool.name as string) === "login"), false);

  const contextResponse = byId.get(3)?.result as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  assert.notEqual(contextResponse.isError, true);
  const context = outputSchemas.get_context.parse(JSON.parse(contextResponse.content[0].text));
  assert.equal(context.project.projectId, ob.projectId);

  const updateResponse = byId.get(4)?.result as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  assert.notEqual(updateResponse.isError, true);
  const updated = outputSchemas.update_scope.parse(JSON.parse(updateResponse.content[0].text));
  assert.deepEqual(updated.task.actual.map((scope) => scope.path), ["lib/mcp.ts"]);
  const rawTask = hub.projects.get(ob.projectId)!.tasks.get(taskId)!;
  assert.deepEqual(rawTask.actual.map((scope) => scope.path), ["lib/mcp.ts"]);
  const mcpRequest = hub.requests.find((item) => item.op === "mcp/update_scope");
  assert.equal(mcpRequest?.authKind, "session");
  assert.equal(mcpRequest?.authId, `session:${ob.sessionId}`);
  assert.equal((mcpRequest?.body as { requestId: string }).requestId, requestId);

  const businessFailure = byId.get(5)?.result as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  assert.equal(businessFailure.isError, true);
  const failureBody = JSON.parse(businessFailure.content[0].text) as { error: { code: string } };
  assert.equal(failureBody.error.code, "NOT_FOUND");

  const unknownTool = byId.get(6);
  assert.equal(unknownTool?.error?.code, -32602);
  assert.match(unknownTool?.error?.message ?? "", /Unknown tool/);

  const parseError = responses.find((response) => response.id === null);
  assert.equal(parseError?.error?.code, -32700);

  const invalidArgs = byId.get(7)?.result as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  assert.equal(invalidArgs.isError, true);
  assert.equal(
    (JSON.parse(invalidArgs.content[0].text) as { error: { code: string } }).error.code,
    "INVALID",
  );

  const allText = result.stdout + result.stderr;
  assert.equal(allText.includes(sessionToken), false, "MCP output must not leak the session token");
  assert.equal(allText.includes(ob.password), false);
});

test("MCP auth failure discards the session credential, replies with a clear JSON-RPC error, and exits 3", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const sessionFile = `${ob.stateDir}/sessions/${ob.sessionId}.json`;
  const token = readStateJson<{ token: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`).token;
  hub.invalidateSessionToken(ob.sessionId);

  const result = await runMcpProxy(repo, hub.url, [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 42,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }),
  ]);
  assert.equal(result.code, 3, result.stderr);
  assert.equal(existsSync(sessionFile), false, "rejected session credential must be deleted");
  assert.match(result.stderr, /UNAUTHENTICATED/);
  assert.match(result.stderr, /local credential discarded/);
  const response = JSON.parse(result.stdout.trim()) as { id: number; error: { code: number; message: string } };
  assert.equal(response.id, 42);
  assert.equal(response.error.code, -32001);
  assert.match(response.error.message, /UNAUTHENTICATED/);
  assert.equal((result.stdout + result.stderr).includes(token), false);
});
