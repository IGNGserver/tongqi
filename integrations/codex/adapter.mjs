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
    mcp: { transports: ["stdio", "http"], configuredVia: "Codex mcp_servers TOML fragment" },
    gitHooks: ["post-commit", "post-merge", "post-checkout"],
    automaticPushIntoConversation: false,
  },
  unverified: ["real Codex CLI end-to-end launch with this host's version"],
};

export function render(input) {
  const http = input.mode === "http";
  const lines = ["[mcp_servers.tongqi]"];
  if (http) {
    lines.push(`url = ${tomlString(input.endpoint)}`, 'bearer_token_env_var = "TONGQI_TOKEN"');
  } else {
    lines.push(
      `command = ${tomlString(input.command)}`,
      `args = ${tomlArray(input.args)}`,
      `env = ${tomlInlineTable({
        TONGQI_STATE_DIR: input.stateDir,
        TONGQI_URL: input.baseUrl,
        TONGQI_SESSION: input.sessionId,
      })}`,
    );
    if (!input.sessionId) lines.push('env_vars = ["TONGQI_SESSION"]');
  }
  lines.push("startup_timeout_sec = 15", "");
  return {
    ...metadata,
    mode: input.mode,
    format: "toml",
    target: "project-owned Codex config.toml (mcp_servers table)",
    snippet: lines.join("\n"),
    capabilities: {
      mcp: {
        supported: true,
        transport: input.mode,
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
      "Use a separate project-owned CODEX_HOME for each conversation.",
    ],
  };
}
