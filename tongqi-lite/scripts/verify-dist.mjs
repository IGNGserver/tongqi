#!/usr/bin/env node
// Verify every built host package after `npm run build`.
// Each host is booted from its own manifest-derived command, then driven over MCP
// stdio: initialize -> tools/list -> tongqi_context(root=temp repo).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const need = (file) => assert.ok(fs.existsSync(file), `missing ${path.relative(ROOT, file)}`);

function verifyStatic() {
  // Claude Code: plugin manifest, strict-validated by claude plugin validate --strict separately.
  const claude = path.join(DIST, "claude");
  need(path.join(claude, ".claude-plugin", "plugin.json"));
  need(path.join(claude, "skills", "tongqi-lite", "SKILL.md"));
  const cj = readJson(path.join(claude, ".claude-plugin", "plugin.json"));
  assert.equal(cj.name, "tongqi-lite");
  const cm = readJson(path.join(claude, ".mcp.json")).mcpServers.tongqi;
  assert.equal(cm.command, "node");
  assert.match(cm.args[0], /\$\{CLAUDE_PLUGIN_ROOT\}/);
  need(cm.args[0].replace("${CLAUDE_PLUGIN_ROOT}", claude));

  // Codex: `.codex-plugin/plugin.json`; the .mcp.json command is executed with cwd = plugin root.
  const codex = path.join(DIST, "codex");
  need(path.join(codex, ".codex-plugin", "plugin.json"));
  need(path.join(codex, "skills", "tongqi-lite", "SKILL.md"));
  assert.equal(readJson(path.join(codex, ".codex-plugin", "plugin.json")).name, "tongqi-lite");
  const xm = readJson(path.join(codex, ".mcp.json")).mcpServers.tongqi;
  assert.equal(xm.cwd, ".");
  need(path.resolve(codex, xm.cwd, xm.command));

  // DSH bundle: package has dsh.bundle.patch; the generated patch points at this build.
  const dsh = path.join(DIST, "deepseek-harness");
  const dp = readJson(path.join(dsh, "package.json"));
  assert.equal(dp.name, "tongqi-lite-dsh");
  assert.equal(dp.dsh.bundle.patch, "./cordis.patch.yml");
  need(path.join(dsh, "skills", "tongqi-lite", "SKILL.md"));
  need(path.join(dsh, "README.md"));
  need(path.join(dsh, "NOTICE"));
  const patch = fs.readFileSync(path.join(dsh, "cordis.patch.yml"), "utf8");
  const command = patch.match(/^\s*command:\s*"(.+)"\s*$/m)?.[1];
  const script = patch.match(/^\s*-\s*"(.+tongqi-mcp\.mjs)"\s*$/m)?.[1];
  assert.ok(command, "DSH patch must contain the Node executable");
  assert.ok(script, "DSH patch must contain the MCP script");
  need(command);
  need(script);

  // Both local marketplaces point to a full plugin copy.
  const cmarket = path.join(DIST, "claude-marketplace", ".claude-plugin", "marketplace.json");
  const cmj = readJson(cmarket);
  const cmRoot = path.resolve(cmarket, "..", "..");
  for (const plugin of cmj.plugins) {
    need(path.resolve(cmRoot, plugin.source, ".claude-plugin", "plugin.json"));
  }
  const xmarket = path.join(DIST, "codex-marketplace", ".agents", "plugins", "marketplace.json");
  const xRoot = path.resolve(xmarket, "..", "..", "..");
  const xmj = readJson(xmarket);
  for (const plugin of xmj.plugins) {
    assert.equal(plugin.source.source, "local");
    need(path.resolve(xRoot, plugin.source.path, ".codex-plugin", "plugin.json"));
  }
  return {
    claude: { command: "node", args: [cm.args[0].replace("${CLAUDE_PLUGIN_ROOT}", claude)], cwd: undefined },
    codex: { command: xm.command, args: xm.args ?? [], cwd: path.resolve(codex, xm.cwd) },
    dsh: { command, args: [script], cwd: undefined },
  };
}

function spawnMcp(host, config, cwd) {
  const child = spawn(config.command, config.args, {
    cwd: config.cwd ?? cwd,
    env: { ...process.env, TONGQI_LITE_ROOT: cwd },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  let nextId = 1;
  const pending = new Map();
  const waiters = new Set();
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
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
      for (const waiter of [...waiters]) waiter(message);
    }
  });
  const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
  const waitFor = (predicate, ms = 5000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`${host}: timeout (stderr: ${stderr.slice(-1000)})`));
      }, ms);
      const waiter = (message) => {
        if (predicate(message)) {
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve(message);
        }
      };
      waiters.add(waiter);
    });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${host}: timeout waiting for ${method}; stderr ${stderr.slice(-1000)}`)), 6000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${host} ${method}: ${JSON.stringify(message.error)}`));
      else resolve(message.result);
    });
    send({ jsonrpc: "2.0", id, method, params });
  });
  const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
  async function close() {
    if (child.exitCode !== null) return;
    const exited = once(child, "exit");
    child.stdin.end();
    const timeout = new Promise((r) => setTimeout(() => r("timeout"), 1500));
    if ((await Promise.race([exited, timeout])) === "timeout") child.kill("SIGKILL");
  }
  return { child, request, notify, close, waitFor, stderr: () => stderr };
}

async function verifyRuntime(host, config) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `tongqi-verify-${host}-`));
  fs.mkdirSync(path.join(repo, ".git"));
  const mc = spawnMcp(host, config, repo);
  try {
    const init = await mc.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: `verify-${host}`, version: "0.1.0" },
    });
    assert.equal(init.serverInfo.name, "tongqi-lite", host);
    assert.match(init.instructions, /tongqi_context/, host);
    mc.notify("notifications/initialized", {});
    const list = await mc.request("tools/list", {});
    assert.equal(list.tools.length, 9, host);
    assert.deepEqual(list.tools.map((t) => t.name), [
      "tongqi_context", "tongqi_start", "tongqi_scope", "tongqi_progress", "tongqi_message",
      "tongqi_contract", "tongqi_conflicts", "tongqi_claim", "tongqi_finish",
    ]);
    const call = await mc.request("tools/call", { name: "tongqi_context", arguments: { root: repo } });
    assert.equal(call.isError, undefined, host);
    const context = JSON.parse(call.content[0].text);
    assert.equal(context.project.root, fs.realpathSync(repo), host);
    assert.equal(context.you.harness, { claude: "claude-code", codex: "codex", dsh: "deepseek-harness" }[host], host);
    console.log(`✔ ${host}: initialize → tools/list (9) → tongqi_context OK`);
  } finally {
    await mc.close();
  }
}

const configs = verifyStatic();
for (const host of Object.keys(configs)) await verifyRuntime(host, configs[host]);
console.log("verify-dist: all host manifests and MCP runtimes passed");
