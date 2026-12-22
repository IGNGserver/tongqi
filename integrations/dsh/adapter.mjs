// Never edits global DSH profiles or ~/.dsh configuration.

function yamlString(value) {
  return JSON.stringify(String(value));
}

function yamlInlineValues(values) {
  return `[${values.map(yamlString).join(", ")}]`;
}

export const metadata = {
  id: "dsh",
  harness: "DSH",
  supported: {
    mcp: { transports: ["stdio", "http"], configuredVia: "@deepseek-ai/dsh-mcp-client Cordis config entry" },
    gitHooks: ["post-commit", "post-merge", "post-checkout"],
    automaticPushIntoConversation: false,
  },
  unverified: ["real DSH end-to-end launch against the mock Hub with this adapter snippet"],
};

export function render(input) {
  const http = input.mode === "http";
  const lines = [
    "- id: mcp-tongqi",
    "  name: '@deepseek-ai/dsh-mcp-client'",
    "  config:",
    "    serverName: tongqi",
  ];
  if (http) {
    lines.push(
      "    transport: streamable-http",
      `    url: ${yamlString(input.endpoint)}`,
      "    expandTemplates: true",
      "    headers:",
      '      Authorization: "Bearer ${credential:TONGQI_TOKEN}"',
    );
  } else {
    lines.push(
      "    transport: stdio",
      `    command: ${yamlString(input.command)}`,
      `    args: ${yamlInlineValues(input.args)}`,
      "    env:",
      `      TONGQI_STATE_DIR: ${yamlString(input.stateDir)}`,
      `      TONGQI_URL: ${yamlString(input.baseUrl)}`,
    );
    if (input.sessionId) lines.push(`      TONGQI_SESSION: ${yamlString(input.sessionId)}`);
  }
  lines.push("    startupTimeoutMs: 15000", "");
  return {
    ...metadata,
    mode: input.mode,
    format: "yaml",
    target: "project/profile-owned Cordis config entry for @deepseek-ai/dsh-mcp-client",
    snippet: lines.join("\n"),
    capabilities: {
      mcp: {
        supported: true,
        transport: input.mode,
        pullOnly: true,
        note: "DSH exposes Tongqi tools under mcp__tongqi__* when the model calls them; no Hub event is injected into prompts.",
      },
      automaticNotifications: {
        intoModelConversation: false,
        hostOnly: ["tongqi watch"],
        note: "No DSH global plugin or config is installed by this adapter; MCP tools and CLI/Hook remain pull/event triggered.",
      },
      gitHooks: {
        supported: true,
        events: ["post-commit", "post-merge", "post-checkout"],
        note: "Installed with tongqi hooks install; reports failures without rewriting the commit.",
      },
      sessionCredentials: http
        ? "Host resolves TONGQI_TOKEN at launch"
        : "Private state file selected by TONGQI_SESSION",
    },
    nextSteps: [
      "Open 使用设置 in the Tongqi Web UI and follow the setup for this project.",
      http
        ? "Provide TONGQI_TOKEN through the host environment before starting the harness."
        : input.sessionId
          ? "Use this pinned snippet for one conversation only. Run tongqi heartbeat --loop for that session."
          : "Start one harness process per conversation with tongqi session run and a distinct TONGQI_SESSION.",
    ],
    notes: [
      "For HTTP use dsh-credentials-local with no stored override for TONGQI_TOKEN.",
    ],
  };
}
