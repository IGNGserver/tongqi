// This module returns a snippet; it never writes global OpenCode config.

export const metadata = {
  id: "opencode",
  harness: "OpenCode",
  supported: {
    mcp: { transports: ["stdio", "http"], configuredVia: "project opencode.json mcp block" },
    gitHooks: ["post-commit", "post-merge", "post-checkout"],
    automaticPushIntoConversation: false,
  },
  unverified: ["real OpenCode launch with this host's version and the generated opencode.json block"],
};

export function render(input) {
  const http = input.mode === "http";
  const tongqi = http
    ? {
        type: "remote",
        url: input.endpoint,
        oauth: false,
        headers: { Authorization: "Bearer {env:TONGQI_TOKEN}" },
      }
    : {
        type: "local",
        command: [input.command, ...input.args],
        environment: {
          TONGQI_STATE_DIR: input.stateDir,
          TONGQI_URL: input.baseUrl,
          TONGQI_SESSION: input.sessionId ?? "{env:TONGQI_SESSION}",
        },
      };
  const config = {
    $schema: "https://opencode.ai/config.json",
    mcp: { tongqi: { ...tongqi, enabled: true } },
  };
  return {
    ...metadata,
    mode: input.mode,
    format: "json",
    target: "project opencode.json (mcp.tongqi block; project-local, not global config)",
    config,
    snippet: JSON.stringify(config, null, 2) + "\n",
    capabilities: {
      mcp: {
        supported: true,
        transport: input.mode,
        pullOnly: true,
        note: "OpenCode invokes Tongqi MCP tools as tool calls; Hub events are not pushed into the conversation.",
      },
      automaticNotifications: {
        intoModelConversation: false,
        hostOnly: ["tongqi watch"],
        note: "No OpenCode plugin is installed; use MCP pull tools or host-side tongqi watch. Git hooks cover local commit/merge reporting only.",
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
      "Never share one OpenCode server across conversations. Restart with each new session.",
      "If env substitution is unavailable or empty, use a separate pinned stdio config per conversation.",
    ],
  };
}
