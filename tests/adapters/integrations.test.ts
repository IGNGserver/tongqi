import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initTempRepo,
  onboard,
  readStateJson,
  runJson,
  startHub,
} from "./helpers.ts";

test("integration adapters generate dual-mode (stdio + http) fragments without secrets or global config writes", async (t) => {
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

  const fakeBin = mkdtempSync(join(tmpdir(), "tongqi-bin-"));
  t.after(() => rmSync(fakeBin, { recursive: true, force: true }));
  const fakeTongqi = join(fakeBin, process.platform === "win32" ? "tongqi.exe" : "tongqi");
  writeFileSync(fakeTongqi, "#!/usr/bin/env sh\nexit 0\n");
  chmodSync(fakeTongqi, 0o755);
  const envWithPath = { PATH: `${fakeBin}:${process.env.PATH ?? ""}` };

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

  // --- stdio mode (pinned session, PATH fallback when tongqi is absent) ---
  const codex = await runJson(["integration", "render", "codex", "--mode", "stdio", "--session", ob.sessionId], { cwd: repo });
  const codexJson = codex.json as {
    mode: string;
    format: string;
    snippet: string;
    notes: string[];
    capabilities: { mcp: { pullOnly: boolean }; automaticNotifications: { intoModelConversation: boolean } };
  };
  assert.equal(codexJson.mode, "stdio");
  assert.equal(codexJson.format, "toml");
  assert.match(codexJson.snippet, /\[mcp_servers\.tongqi\]/);
  assert.match(codexJson.snippet, /TONGQI_STATE_DIR = /);
  assert.match(codexJson.snippet, new RegExp(`TONGQI_SESSION = "${ob.sessionId}"`));
  assert.match(codexJson.snippet, /"mcp"/);
  assert.equal(codexJson.snippet.includes("~/.codex"), false);
  assert.equal(codexJson.capabilities.mcp.pullOnly, true);
  assert.equal(codexJson.capabilities.automaticNotifications.intoModelConversation, false);

  // --- stdio mode (PATH prefers `tongqi` binary when available) ---
  const codexOnPath = await runJson(["integration", "render", "codex", "--mode", "stdio", "--session", ob.sessionId], {
    cwd: repo,
    env: envWithPath,
  });
  const codexOnPathJson = codexOnPath.json as { snippet: string; notes: string[] };
  assert.match(codexOnPathJson.snippet, /command = "tongqi"/);
  assert.match(codexOnPathJson.snippet, /args = \["mcp"\]/);
  assert.equal(codexOnPathJson.notes.some((n) => n.includes("Dev checkout fallback")), false);

  const dsh = await runJson(["integration", "render", "dsh", "--mode", "stdio", "--session", ob.sessionId], {
    cwd: repo,
    env: envWithPath,
  });
  const dshJson = dsh.json as { mode: string; format: string; snippet: string };
  assert.equal(dshJson.mode, "stdio");
  assert.equal(dshJson.format, "yaml");
  assert.match(dshJson.snippet, /name: '@deepseek-ai\/dsh-mcp-client'/);
  assert.match(dshJson.snippet, /serverName: tongqi/);
  assert.match(dshJson.snippet, /transport: stdio/);
  assert.match(dshJson.snippet, /command: "tongqi"/);
  assert.match(dshJson.snippet, /args: \["mcp"\]/);
  assert.match(dshJson.snippet, new RegExp(`TONGQI_SESSION: "${ob.sessionId}"`));
  assert.match(dshJson.snippet, /TONGQI_STATE_DIR:/);

  const opencode = await runJson(["integration", "render", "opencode", "--mode", "stdio", "--session", ob.sessionId], {
    cwd: repo,
    env: envWithPath,
  });
  const opencodeJson = opencode.json as { mode: string; format: string; config: Record<string, unknown>; snippet: string };
  assert.equal(opencodeJson.mode, "stdio");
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
  assert.deepEqual(parsedConfig.mcp.tongqi.command, ["tongqi", "mcp"]);
  assert.equal(parsedConfig.mcp.tongqi.environment.TONGQI_URL, hub.url);
  assert.equal(parsedConfig.mcp.tongqi.environment.TONGQI_SESSION, ob.sessionId);
  assert.equal(opencodeJson.config !== undefined, true);

  // --- stdio mode (unpinned session isolation) ---
  const codexGeneric = await runJson(["integration", "render", "codex"], { cwd: repo, env: envWithPath });
  const dshGeneric = await runJson(["integration", "render", "dsh"], { cwd: repo, env: envWithPath });
  const opencodeGeneric = await runJson(["integration", "render", "opencode"], { cwd: repo, env: envWithPath });
  for (const rendered of [codexGeneric, dshGeneric, opencodeGeneric]) {
    assert.equal(rendered.result.stdout.includes(ob.sessionId), false);
  }
  assert.match((codexGeneric.json as { snippet: string }).snippet, /env_vars = \["TONGQI_SESSION"\]/);
  const genericOpenCodeConfig = JSON.parse(
    (opencodeGeneric.json as { snippet: string }).snippet,
  ) as { mcp: { tongqi: { environment: Record<string, string> } } };
  assert.equal(genericOpenCodeConfig.mcp.tongqi.environment.TONGQI_SESSION, "{env:TONGQI_SESSION}");

  // --- http mode (bearer token via env/credential placeholder only, no plaintext secrets) ---
  const codexHttp = await runJson(["integration", "render", "codex", "--mode", "http"], { cwd: repo });
  const codexHttpJson = codexHttp.json as { mode: string; snippet: string };
  assert.equal(codexHttpJson.mode, "http");
  assert.match(codexHttpJson.snippet, new RegExp(`url = "${hub.url}/mcp"`));
  assert.match(codexHttpJson.snippet, /bearer_token_env_var = "TONGQI_TOKEN"/);

  const dshHttp = await runJson(["integration", "render", "dsh", "--mode", "http"], { cwd: repo });
  const dshHttpJson = dshHttp.json as { mode: string; snippet: string };
  assert.equal(dshHttpJson.mode, "http");
  assert.match(dshHttpJson.snippet, /transport: streamable-http/);
  assert.match(dshHttpJson.snippet, new RegExp(`url: "${hub.url}/mcp"`));
  assert.match(dshHttpJson.snippet, /expandTemplates: true/);
  assert.match(dshHttpJson.snippet, /Authorization: "Bearer \$\{credential:TONGQI_TOKEN\}"/);

  const opencodeHttp = await runJson(["integration", "render", "opencode", "--mode", "http"], { cwd: repo });
  const opencodeHttpJson = opencodeHttp.json as { mode: string; snippet: string };
  assert.equal(opencodeHttpJson.mode, "http");
  const parsedHttpOpenCode = JSON.parse(opencodeHttpJson.snippet) as {
    mcp: {
      tongqi: {
        type: string;
        url: string;
        oauth: boolean;
        headers: Record<string, string>;
      };
    };
  };
  assert.equal(parsedHttpOpenCode.mcp.tongqi.type, "remote");
  assert.equal(parsedHttpOpenCode.mcp.tongqi.url, `${hub.url}/mcp`);
  assert.equal(parsedHttpOpenCode.mcp.tongqi.oauth, false);
  assert.equal(parsedHttpOpenCode.mcp.tongqi.headers.Authorization, "Bearer {env:TONGQI_TOKEN}");

  // --mode http must reject --session
  await assert.rejects(
    () => runJson(["integration", "render", "codex", "--mode", "http", "--session", ob.sessionId], { cwd: repo }),
    /--session is only supported with --mode stdio/,
  );

  // Zero secret leaks across all rendered outputs
  for (const rendered of [codex, codexOnPath, dsh, opencode, codexGeneric, dshGeneric, opencodeGeneric, codexHttp, dshHttp, opencodeHttp]) {
    const text = rendered.result.stdout + rendered.result.stderr;
    for (const secret of secrets) assert.equal(text.includes(secret), false);
  }

  // --- Slim shared instructions ---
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
