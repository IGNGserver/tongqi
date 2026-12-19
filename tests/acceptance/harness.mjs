// Optional local harness probes. Use only a fresh synthetic checkout and an empty HOME.
// No model turn, account sign-in, provider keys, user profiles or persisted traces.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";

export async function inspectCodex(client, session) {
  const { snippet } = await client.cli("integration", "render", "codex", "--session", session.sessionId);
  const dir = join(client.home, "codex");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "config.toml"), "[analytics]\nenabled = false\n[feedback]\nenabled = false\n" + snippet, {
    mode: 0o600,
  });
  const local = "http://127.0.0.1:1";
  const proc = spawn("codex", ["app-server", "--listen", "stdio://"], {
    cwd: client.cwd,
    env: {
      ...client.env,
      CODEX_HOME: dir,
      OPENAI_BASE_URL: local,
      HTTP_PROXY: local,
      HTTPS_PROXY: local,
      ALL_PROXY: local,
      NO_PROXY: "localhost,127.0.0.1",
    },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 25000,
  });
  const lines = createInterface({ input: proc.stdout });
  const send = (msg) => proc.stdin.write(JSON.stringify(msg) + "\n");
  try {
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "tongqi_lab", version: "1.0.0" }, capabilities: { experimentalApi: true } },
    });
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (response.id === 1) {
        assert.ok(response.result, "Codex initialize");
        send({ method: "initialized" });
        send({ id: 2, method: "mcpServerStatus/list", params: { serverName: "tongqi" } });
      }
      if (response.id === 2) {
        const server = response.result?.data.find((item) => item.name === "tongqi");
        assert.ok(
          server?.tools.get_context && server.tools.start_task && !server.tools.record_merge,
          "Codex MCP tools",
        );
        return Object.keys(server.tools).length;
      }
    }
    throw Error("Codex MCP inventory unavailable");
  } finally {
    lines.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      const closed = once(proc, "close");
      proc.stdin.end();
      proc.kill();
      await closed;
    }
  }
}

export async function inspectDsh(client, session, root) {
  const { snippet } = await client.cli("integration", "render", "dsh", "--session", session.sessionId);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {createRequire} from "node:module";
    import {readFileSync} from "node:fs";
    const load=createRequire(process.argv[1]+"/package.json");
    const {Config,probeServer}=await import(load.resolve("@deepseek-ai/dsh-mcp-client"));
    const [{config}]=load("yaml").parse(readFileSync(0,"utf8"));
    const result=await probeServer({},Config(config),{timeoutMs:12000});
    if(!result.ok || !result.toolNames.includes("get_context") || !result.toolNames.includes("claim_task")
       || result.toolNames.includes("record_merge")) process.exit(1);
    console.log(result.toolNames.length);
  `,
      root,
    ],
    {
      cwd: client.cwd,
      env: { ...client.env, DSH_HOME: join(client.home, "dsh") },
      encoding: "utf8",
      input: snippet,
      timeout: 18000,
    },
  );
  assert.equal(result.status, 0, "DSH MCP client probe");
  return Number(result.stdout.trim());
}
