import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const serverScript = fileURLToPath(new URL("../src/bin/tongqi-mcp.mjs", import.meta.url));

async function makeRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tongqi-mcp-"));
  await fs.mkdir(path.join(root, ".git"));
  return root;
}

function spawnServer({ cwd, env = {}, args = [], roots = null }) {
  const child = spawn(process.execPath, [serverScript, ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  const messages = [];
  const listeners = new Set();
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at < 0) break;
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      messages.push(message);
      for (const listener of [...listeners]) listener(message);
    }
  });
  let nextId = 1;
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  if (roots) {
    listeners.add((message) => {
      if (message.method === "roots/list") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { roots: roots.map((root) => ({ uri: pathToFileURL(root).href, name: path.basename(root) })) },
        });
      }
    });
  }
  function waitFor(predicate, timeout = 5000) {
    const found = messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(listener);
        reject(new Error(`timeout waiting for MCP message. stderr=${stderr.slice(-2000)}`));
      }, timeout);
      const listener = (message) => {
        if (predicate(message)) {
          clearTimeout(timer);
          listeners.delete(listener);
          resolve(message);
        }
      };
      listeners.add(listener);
    });
  }
  function request(method, params) {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method, params });
    return waitFor((message) => message.id === id);
  }
  function notify(method, params) {
    send({ jsonrpc: "2.0", method, params });
  }
  async function close() {
    if (child.exitCode !== null) return;
    const exited = once(child, "exit");
    child.stdin.end();
    const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), 1500));
    const winner = await Promise.race([exited, timeout]);
    if (winner === "timeout") child.kill("SIGKILL");
  }
  return { child, messages, stderr: () => stderr, request, notify, waitFor, send, close };
}

const parseText = (result) => JSON.parse(result.content[0].text);

test("MCP stdio e2e: initialize, tools/list, tools/call and tool errors", async (t) => {
  const root = await makeRepo();
  const a = spawnServer({
    cwd: root,
    args: ["--root", root],
    env: { TONGQI_LITE_SESSION_ID: "mcp-a", TONGQI_LITE_HARNESS: "codex" },
  });
  t.after(() => a.close());

  const init = await a.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "codex-mcp-client", version: "0.1.0" },
  });
  assert.equal(init.error, undefined);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "tongqi-lite");
  assert.equal(init.result.capabilities.tools.listChanged, false);
  assert.ok(init.result.instructions.includes("tongqi_context"));
  a.notify("notifications/initialized", {});

  const ping = await a.request("ping", {});
  assert.deepEqual(ping.result, {});

  const listed = await a.request("tools/list", {});
  assert.equal(listed.result.tools.length, 9);
  const names = listed.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    "tongqi_context",
    "tongqi_start",
    "tongqi_scope",
    "tongqi_progress",
    "tongqi_message",
    "tongqi_contract",
    "tongqi_conflicts",
    "tongqi_claim",
    "tongqi_finish",
  ]);
  for (const tool of listed.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.ok(tool.description.length > 20, `${tool.name} should have a description`);
  }

  const ctx = await a.request("tools/call", { name: "tongqi_context", arguments: { root } });
  assert.equal(ctx.result.isError, undefined);
  const context = parseText(ctx.result);
  assert.equal(context.you.harness, "codex");
  assert.equal(context.you.sessionId.length, 14);
  assert.equal(context.project.root, await fs.realpath(root));

  const started = await a.request("tools/call", {
    name: "tongqi_start",
    arguments: { title: "e2e 任务", planned: [{ kind: "file", path: "src/x.js" }] },
  });
  const task = parseText(started.result).task;
  assert.equal(task.progress, "active");

  const bad = await a.request("tools/call", { name: "tongqi_finish", arguments: { summary: "x" } });
  assert.equal(bad.result.isError, true);
  assert.ok(bad.result.content[0].text.includes("[INVALID_INPUT]"), bad.result.content[0].text);

  const unknown = await a.request("tools/call", { name: "no_such_tool", arguments: {} });
  assert.equal(unknown.error.code, -32602);
  assert.ok(unknown.error.message.includes("Unknown tool"));

  const unknownMethod = await a.request("no/such/method", {});
  assert.equal(unknownMethod.error.code, -32601);

  a.child.stdin.write("this is not json\n");
  const parseError = await a.waitFor((message) => message.error && message.error.code === -32700);
  assert.equal(parseError.id, null);

  // A second host process sees the task and gets the conflict from shared state.
  const b = spawnServer({
    cwd: root,
    args: ["--root", root],
    env: { TONGQI_LITE_SESSION_ID: "mcp-b", TONGQI_LITE_HARNESS: "claude-code" },
  });
  t.after(() => b.close());
  await b.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "2.1" },
  });
  b.notify("notifications/initialized", {});
  const bctx = parseText((await b.request("tools/call", { name: "tongqi_context", arguments: { root } })).result);
  assert.equal(bctx.tasks.some((x) => x.taskId === task.taskId), true);
  const bstart = parseText(
    (
      await b.request("tools/call", {
        name: "tongqi_start",
        arguments: { title: "b 任务", planned: [{ kind: "file", path: "src/x.js" }] },
      })
    ).result,
  );
  assert.equal(bstart.conflicts.length, 1);
  assert.equal(bstart.conflicts[0].level, "warn");
});

test("MCP roots/list supplies the workspace root and clientInfo hints the harness", async (t) => {
  const root = await makeRepo();
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "tongqi-mcp-cwd-"));
  const s = spawnServer({
    cwd: base,
    roots: [root],
    env: { TONGQI_LITE_SESSION_ID: "roots-test" },
  });
  t.after(() => s.close());
  await s.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: { roots: { listChanged: true } },
    clientInfo: { name: "claude-code", version: "2.1.0" },
  });
  s.notify("notifications/initialized", {});
  const rootsRequest = await s.waitFor((message) => message.method === "roots/list");
  assert.equal(typeof rootsRequest.id, "string");

  const result = await s.request("tools/call", { name: "tongqi_context", arguments: {} });
  assert.equal(result.result.isError, undefined, JSON.stringify(result.result));
  const ctx = parseText(result.result);
  assert.equal(ctx.project.root, await fs.realpath(root));
  assert.equal(ctx.you.harness, "claude-code");
});

test("MCP server survives more than one in-flight request per line order and exits on stdin close", async (t) => {
  const root = await makeRepo();
  const s = spawnServer({
    cwd: root,
    args: ["--root", root],
    env: { TONGQI_LITE_SESSION_ID: "pipeline" },
  });
  t.after(() => s.close());
  await s.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dsh", version: "1" } });
  s.notify("notifications/initialized", {});
  const id1 = 100;
  const id2 = 101;
  s.send({ jsonrpc: "2.0", id: id1, method: "tools/list", params: {} });
  s.send({ jsonrpc: "2.0", id: id2, method: "tools/call", params: { name: "tongqi_context", arguments: { root } } });
  const first = await s.waitFor((m) => m.id === id1);
  const second = await s.waitFor((m) => m.id === id2);
  assert.equal(first.result.tools.length, 9);
  assert.equal(parseText(second.result).you.sessionId.length, 14);
  const exited = once(s.child, "exit");
  s.child.stdin.end();
  const [code] = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve(["timeout"]), 1500)),
  ]);
  assert.notEqual(code, "timeout", "server should exit once stdin is closed");
});
