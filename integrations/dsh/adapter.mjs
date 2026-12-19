// DSH adapter: Cordis config fragment for @deepseek-ai/dsh-mcp-client (stdio).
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
    mcp: { transport: "stdio", configuredVia: "@deepseek-ai/dsh-mcp-client Cordis config entry" },
    gitHooks: ["post-commit", "post-merge", "post-checkout"],
    automaticPushIntoConversation: false,
  },
  unverified: ["real DSH end-to-end launch against the mock Hub with this adapter snippet"],
};

export function render(input) {
  const envLines = [
    `      TONGQI_STATE_DIR: ${yamlString(input.stateDir)}`,
    `      TONGQI_URL: ${yamlString(input.baseUrl)}`,
  ];
  if (input.sessionId !== undefined) {
    envLines.push(`      TONGQI_SESSION: ${yamlString(input.sessionId)}`);
  }
  const lines = [
    "# Project/profile-owned Cordis item for this DSH session; merge it in user-managed config.",
    "# Do not overwrite global ~/.dsh profiles automatically. The session token stays in the private state file.",
    "# DSH scrubs TOKEN/KEY/SECRET/PASSWORD/DSH_* child env names; TONGQI_* values here are non-secret.",
    ...(input.sessionId !== undefined
      ? ["# This render embeds one session id; never reuse it for another conversation."]
      : ["# TONGQI_SESSION is intentionally omitted: launch each conversation with its own session env."]),
    "- id: mcp-tongqi",
    "  name: '@deepseek-ai/dsh-mcp-client'",
    "  config:",
    "    serverName: tongqi",
    "    transport: stdio",
    `    command: ${yamlString(input.nodePath)}`,
    `    args: ${yamlInlineValues([input.cliEntry, "mcp"])}`,
    "    env:",
    ...envLines,
    "    startupTimeoutMs: 15000",
    "",
  ];
  return {
    ...metadata,
    format: "yaml",
    target: "project/profile-owned Cordis config entry for @deepseek-ai/dsh-mcp-client",
    snippet: lines.join("\n"),
    capabilities: {
      mcp: {
        supported: true,
        transport: "stdio",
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
      sessionCredentials: "private state file selected by per-conversation TONGQI_SESSION; tokens never appear in config",
    },
    nextSteps: [
      "tongqi session open --device <device> --harness DSH (once per conversation)",
      "Merge this fragment into the project/session DSH profile manually and launch with TONGQI_SESSION=<session id>",
      "Install Git hooks with tongqi hooks install inside the task worktree",
    ],
    notes: [
      "Verified against the installed dsh-mcp-client config schema by inspection, not by launching the real DSH harness end to end.",
    ],
  };
}
