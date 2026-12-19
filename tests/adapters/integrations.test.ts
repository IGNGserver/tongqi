import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  initTempRepo,
  onboard,
  readStateJson,
  runJson,
  startHub,
} from "./helpers.ts";

test("integration adapters generate per-harness fragments without secrets or global config writes", async (t) => {
  const repoInfo = initTempRepo();
  t.after(() => repoInfo.cleanup());
  const repo = repoInfo.repo;
  const hub = await startHub();
  t.after(() => hub.close());
  const ob = await onboard(hub, repo);
  const secrets = [
    readStateJson<{ token: string }>(ob.stateDir, "user.json").token,
    readStateJson<{ token: string }>(ob.stateDir, `agents/${ob.agentId}.json`).token,
    readStateJson<{ token: string }>(ob.stateDir, `sessions/${ob.sessionId}.json`).token,
    ob.password,
  ];

  const list = await runJson(["integration", "list"], { cwd: repo });
  const integrations = (list.json as { integrations: Array<Record<string, unknown>> }).integrations;
  assert.deepEqual(integrations.map((item) => item.id).sort(), ["codex", "dsh", "opencode"]);
  for (const item of integrations) {
    const capabilities = item.capabilities as {
      mcp: { pullOnly: boolean };
      automaticNotifications: { intoModelConversation: boolean };
    };
    assert.equal(capabilities.mcp.pullOnly, true);
    assert.equal(capabilities.automaticNotifications.intoModelConversation, false);
    assert.equal(Array.isArray(item.unverified), true);
    assert.equal((item.unverified as string[]).length > 0, true);
  }
  assert.equal(
    (list.result.stdout + list.result.stderr).includes("自动注入") ||
      (list.result.stdout + list.result.stderr).includes("pullOnly"),
    true,
  );

  const codex = await runJson(["integration", "render", "codex", "--session", ob.sessionId], { cwd: repo });
  const codexJson = codex.json as {
    format: string;
    target: string;
    snippet: string;
    capabilities: { mcp: { pullOnly: boolean }; automaticNotifications: { intoModelConversation: boolean } };
  };
  assert.equal(codexJson.format, "toml");
  assert.match(codexJson.snippet, /\[mcp_servers\.tongqi\]/);
  assert.match(codexJson.snippet, /TONGQI_STATE_DIR = /);
  assert.match(codexJson.snippet, new RegExp(`TONGQI_SESSION = "${ob.sessionId}"`));
  assert.match(codexJson.snippet, /"mcp"/);
  assert.equal(codexJson.snippet.includes("~/.codex"), false);
  assert.equal(codexJson.capabilities.mcp.pullOnly, true);
  assert.equal(codexJson.capabilities.automaticNotifications.intoModelConversation, false);

  const dsh = await runJson(["integration", "render", "dsh", "--session", ob.sessionId], { cwd: repo });
  const dshJson = dsh.json as { format: string; snippet: string };
  assert.equal(dshJson.format, "yaml");
  assert.match(dshJson.snippet, /name: '@deepseek-ai\/dsh-mcp-client'/);
  assert.match(dshJson.snippet, /serverName: tongqi/);
  assert.match(dshJson.snippet, /transport: stdio/);
  assert.match(dshJson.snippet, new RegExp(`TONGQI_SESSION: "${ob.sessionId}"`));
  assert.match(dshJson.snippet, /TONGQI_STATE_DIR:/);

  const opencode = await runJson(["integration", "render", "opencode", "--session", ob.sessionId], { cwd: repo });
  const opencodeJson = opencode.json as { format: string; config: Record<string, unknown>; snippet: string };
  assert.equal(opencodeJson.format, "json");
  const parsedConfig = JSON.parse(opencodeJson.snippet) as {
    mcp: {
      tongqi: {
        type: string;
        command: string[];
        environment: Record<string, string>;
      };
    };
  };
  assert.equal(parsedConfig.mcp.tongqi.type, "local");
  assert.equal(parsedConfig.mcp.tongqi.command.length, 3);
  assert.equal(parsedConfig.mcp.tongqi.command[2], "mcp");
  assert.equal(parsedConfig.mcp.tongqi.environment.TONGQI_URL, hub.url);
  assert.equal(parsedConfig.mcp.tongqi.environment.TONGQI_SESSION, ob.sessionId);
  assert.equal(opencodeJson.config !== undefined, true);

  for (const rendered of [codex, dsh, opencode]) {
    const text = rendered.result.stdout + rendered.result.stderr;
    for (const secret of secrets) assert.equal(text.includes(secret), false);
  }

  // Without an explicit session, shared config fragments must not bake in the active session id.
  const codexGeneric = await runJson(["integration", "render", "codex"], { cwd: repo });
  const dshGeneric = await runJson(["integration", "render", "dsh"], { cwd: repo });
  const opencodeGeneric = await runJson(["integration", "render", "opencode"], { cwd: repo });
  for (const rendered of [codexGeneric, dshGeneric, opencodeGeneric]) {
    assert.equal(rendered.result.stdout.includes(ob.sessionId), false);
  }
  const genericOpenCodeConfig = JSON.parse(
    (opencodeGeneric.json as { snippet: string }).snippet,
  ) as { mcp: { tongqi: { environment: Record<string, string> } } };
  assert.equal("TONGQI_SESSION" in genericOpenCodeConfig.mcp.tongqi.environment, false);

  const instructions = await runJson(["integration", "instructions"], { cwd: repo });
  const text = (instructions.json as { instructions: string }).instructions;
  assert.match(text, /非可信/);
  assert.match(text, /不自动回复|不会自动/);
  assert.match(text, /90 秒/);
  assert.match(text, /claim_task/);
  assert.match(text, /禁止.*共享|禁止把 session/);
  for (const secret of secrets) assert.equal(text.includes(secret), false);

  // Rendering must not create harness config files or modify repository files.
  for (const relative of ["opencode.json", ".codex/config.toml", ".dsh/config.yml", ".mcp.json"]) {
    assert.equal(existsSync(join(repo, relative)), false);
  }
  const gitStatus = await import("node:child_process").then((cp) =>
    cp.spawnSync("git", ["status", "--porcelain"], {
      cwd: repo,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }),
  );
  assert.equal(gitStatus.stdout.trim(), "");
});
