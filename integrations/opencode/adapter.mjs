// OpenCode adapter: project-local opencode.json MCP local-server block.
// This module returns a snippet; it never writes global OpenCode config.

export const metadata = {
  id: "opencode",
  harness: "OpenCode",
  supported: {
    mcp: { transport: "local stdio", configuredVia: "project opencode.json mcp block" },
    gitHooks: ["post-commit", "post-merge", "post-checkout"],
    automaticPushIntoConversation: false,
  },
  unverified: ["real OpenCode launch with this host's version and the generated opencode.json block"],
};

export function render(input) {
  const environment = {
    TONGQI_STATE_DIR: input.stateDir,
    TONGQI_URL: input.baseUrl,
  };
  if (input.sessionId !== undefined) environment.TONGQI_SESSION = input.sessionId;
  const config = {
    $schema: "https://opencode.ai/config.json",
    mcp: {
      tongqi: {
        type: "local",
        command: [input.nodePath, input.cliEntry, "mcp"],
        enabled: true,
        environment,
      },
    },
  };
  return {
    ...metadata,
    format: "json",
    target: "project opencode.json (mcp.tongqi block; project-local, not global config)",
    config,
    snippet: JSON.stringify(config, null, 2) + "\n",
    capabilities: {
      mcp: {
        supported: true,
        transport: "local stdio",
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
      sessionCredentials: "private state file selected by per-conversation TONGQI_SESSION; tokens never appear in opencode.json",
    },
    nextSteps: [
      "tongqi session open --device <device> --harness OpenCode (once per conversation)",
      "Merge the mcp.tongqi block into a project-local opencode.json and launch with TONGQI_SESSION=<session id>",
      "Install Git hooks with tongqi hooks install inside the task worktree",
    ],
    notes: [
      "If one long-lived OpenCode server handles multiple conversations, do not share one tongqi MCP process/session; start separate harness processes or sessions with distinct TONGQI_SESSION values.",
      "Real OpenCode launch with this block is not verified here; confirm schema support for the installed version.",
    ],
  };
}
