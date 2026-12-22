import { test } from "node:test";
import assert from "node:assert/strict";
import { mcpSnippets } from "../src/lib/mcpSnippets.ts";

test("mcpSnippets normalizes endpoint to origin + /mcp and strips secrets/query", () => {
  const s = mcpSnippets("https://user:pass@tongqi.example.com:8443/custom/path?token=leaked#frag");

  assert.ok(s.codex.http.includes('url = "https://tongqi.example.com:8443/mcp"'));
  assert.ok(!s.codex.http.includes("leaked"));
  assert.ok(!s.codex.http.includes("user:pass"));
  assert.ok(s.codex.http.includes('bearer_token_env_var = "TONGQI_MCP_TOKEN"'));
  assert.ok(s.codex.stdio.includes('TONGQI_URL = "https://tongqi.example.com:8443"'));
  assert.ok(s.codex.stdio.includes('args = ["mcp"]'));

  const opencodeHttp = JSON.parse(s.opencode.http);
  assert.equal(opencodeHttp.mcp.servers.tongqi.type, "remote");
  assert.equal(opencodeHttp.mcp.servers.tongqi.url, "https://tongqi.example.com:8443/mcp");
  assert.equal(opencodeHttp.mcp.servers.tongqi.oauth, false);
  assert.equal(
    opencodeHttp.mcp.servers.tongqi.headers.Authorization,
    "Bearer {env:TONGQI_MCP_TOKEN}",
  );

  const opencodeStdio = JSON.parse(s.opencode.stdio);
  assert.equal(opencodeStdio.mcp.servers.tongqi.type, "local");
  assert.deepEqual(opencodeStdio.mcp.servers.tongqi.command, ["tongqi", "mcp"]);
  assert.equal(opencodeStdio.mcp.servers.tongqi.environment.TONGQI_URL, "https://tongqi.example.com:8443");

  assert.ok(s.dsh.http.includes("transport: streamable-http"));
  assert.ok(s.dsh.http.includes('url: "https://tongqi.example.com:8443/mcp"'));
  assert.ok(s.dsh.http.includes("expandTemplates: true"));
  assert.ok(s.dsh.http.includes("${credential:TONGQI_MCP_TOKEN}"));
  assert.ok(s.dsh.stdio.includes("transport: stdio"));
  assert.ok(s.dsh.stdio.includes("command: tongqi"));

  assert.ok(s.verify.includes("https://tongqi.example.com:8443/mcp"));
  assert.ok(s.verify.includes("-H @- <<EOF"));
  assert.ok(s.verify.includes("Authorization: Bearer $TONGQI_MCP_TOKEN"));
  assert.ok(s.verify.includes('"method":"initialize"'));
});
