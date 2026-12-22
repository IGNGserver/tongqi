export function mcpSnippets(endpoint: string) {
  // Use only the origin and the fixed MCP route, never credentials or query parameters.
  const { origin } = new URL(endpoint);
  const url = `${origin}/mcp`;
  const openCode = (tongqi: object) => JSON.stringify({ mcp: { servers: { tongqi } } }, null, 2);
  const dsh = `- id: mcp-tongqi
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: tongqi`;

  return {
    codex: {
      file: "config.toml",
      http: `[mcp_servers.tongqi]
url = "${url}"
bearer_token_env_var = "TONGQI_MCP_TOKEN"`,
      stdio: `[mcp_servers.tongqi]
command = "tongqi"
args = ["mcp"]
env = { TONGQI_URL = "${origin}" }
env_vars = ["TONGQI_STATE_DIR", "TONGQI_SESSION"]`
    },
    opencode: {
      file: "opencode.json",
      http: openCode({
        type: "remote",
        url,
        oauth: false,
        headers: { Authorization: "Bearer {env:TONGQI_MCP_TOKEN}" }
      }),
      stdio: openCode({
        type: "local",
        command: ["tongqi", "mcp"],
        environment: { TONGQI_URL: origin }
      })
    },
    dsh: {
      file: "Cordis YAML",
      http: `${dsh}
    transport: streamable-http
    url: "${url}"
    expandTemplates: true
    headers:
      Authorization: 'Bearer \${credential:TONGQI_MCP_TOKEN}'`,
      stdio: `${dsh}
    transport: stdio
    command: tongqi
    args: ["mcp"]
    env:
      TONGQI_URL: "${origin}"`
    },
    // Read the header from stdin so the expanded bearer stays out of curl's argv.
    verify: `set +x
curl -q -sS '${url}' \\
  -H 'Content-Type: application/json' \\
  -H 'Accept: application/json, text/event-stream' \\
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"quick-connect","version":"1"}}}' \\
  -w '\\nHTTP %{http_code}\\n' -H @- <<EOF
Authorization: Bearer $TONGQI_MCP_TOKEN
EOF`
  };
}
