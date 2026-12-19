// Codex adapter: project/session-owned MCP stdio config fragment and capability facts.
// This module never writes ~/.codex or any global Harness configuration.

function tomlString(value) {
  return JSON.stringify(String(value));
}

function tomlArray(values) {
  return `[${values.map(tomlString).join(", ")}]`;
}

function tomlInlineTable(entries) {
  return `{ ${Object.entries(entries)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key} = ${tomlString(value)}`)
    .join(", ")} }`;
}

export const metadata = {
  id: "codex",
  harness: "Codex",
  supported: {
    mcp: { transport: "stdio", configuredVia: "Codex mcp_servers TOML fragment" },
    gitHooks: ["post-commit", "post-merge", "post-checkout"],
    automaticPushIntoConversation: false,
  },
  unverified: ["real Codex CLI end-to-end launch with this host's version"],
};

export function render(input) {
  const env = {
    TONGQI_STATE_DIR: input.stateDir,
    TONGQI_URL: input.baseUrl,
  };
  if (input.sessionId !== undefined) env.TONGQI_SESSION = input.sessionId;
  const lines = [
    "# Per-session Tongqi MCP config fragment (merge into a project-owned CODEX_HOME config,",
    "# or pass equivalent overrides; never edit global Codex config automatically).",
    "# The bearer token stays in the private state file, never in this config or argv.",
    ...(input.sessionId !== undefined
      ? ["# This render embeds one session id; never reuse it for another conversation."]
      : ["# TONGQI_SESSION is intentionally omitted: launch each conversation with its own session env."]),
    "[mcp_servers.tongqi]",
    `command = ${tomlString(input.nodePath)}`,
    `args = ${tomlArray([input.cliEntry, "mcp"])}`,
    `env = ${tomlInlineTable(env)}`,
    ...(input.sessionId === undefined ? ['env_vars = ["TONGQI_SESSION"]'] : []),
    "startup_timeout_sec = 15",
    "",
  ];
  return {
    ...metadata,
    format: "toml",
    target: "project-owned Codex config.toml (mcp_servers table)",
    snippet: lines.join("\n"),
    capabilities: {
      mcp: {
        supported: true,
        transport: "stdio",
        pullOnly: true,
        note: "Codex calls Tongqi MCP tools when it chooses. Hub updates/messages are not pushed into model context.",
      },
      automaticNotifications: {
        intoModelConversation: false,
        hostOnly: ["tongqi watch"],
        note: "This adapter does not install Codex notify/global hooks; use pull tools or tongqi watch for a human console.",
      },
      gitHooks: {
        supported: true,
        events: ["post-commit", "post-merge", "post-checkout"],
        note: "Installed with tongqi hooks install; a failed hook is reported but cannot rewrite a commit.",
      },
      sessionCredentials: "private state file selected by per-conversation TONGQI_SESSION; tokens never appear in config",
    },
    nextSteps: [
      "tongqi session open --device <device> --harness Codex (once per conversation)",
      "Launch Codex with TONGQI_SESSION=<that session id> and this project-owned config fragment",
      "Install Git hooks with tongqi hooks install inside the task worktree",
    ],
    notes: [
      "Real Codex CLI end-to-end launch is not verified here; config shape must be checked against the installed Codex version.",
    ],
  };
}
