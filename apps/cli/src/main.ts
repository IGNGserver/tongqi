import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildContext, type CliIo, type GlobalOptions } from "./context.ts";
import { findGitDir } from "./git.ts";
import { runMcpProxy } from "./mcp.ts";
import { loadConfig, resolveBaseUrl, stateDirFromEnv } from "./state.ts";
import { dispatchCommand } from "./commands.ts";
import { CliError, UsageError, codeOf, exitCodeOf, messageOf } from "./errors.ts";

export const CLI_VERSION = "0.1.0";

export const OPTION_SPECS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
  json: { type: "boolean" },
  url: { type: "string" },
  "state-dir": { type: "string" },
  session: { type: "string" },
  mode: { type: "string" },
  project: { type: "string" },
  username: { type: "string" },
  "token-env": { type: "string" },
  "token-stdin": { type: "boolean" },
  quiet: { type: "boolean" },
  check: { type: "boolean" },
  "code-stdin": { type: "boolean" },
  device: { type: "string" },
  harness: { type: "string" },
  agent: { type: "string" },
  role: { type: "string" },
  name: { type: "string" },
  repo: { type: "string" },
  title: { type: "string" },
  source: { type: "string" },
  scope: { type: "string", multiple: true },
  "scopes-file": { type: "string" },
  binding: { type: "string", multiple: true },
  "bindings-file": { type: "string" },
  "from-git": { type: "boolean" },
  "include-worktree": { type: "boolean" },
  range: { type: "string" },
  base: { type: "string" },
  task: { type: "string" },
  "task-id": { type: "string" },
  to: { type: "string" },
  "to-session": { type: "string" },
  "reply-to": { type: "string" },
  kind: { type: "string" },
  text: { type: "string" },
  "text-file": { type: "string" },
  note: { type: "string" },
  progress: { type: "string" },
  dep: { type: "string", multiple: true },
  dependency: { type: "string", multiple: true },
  clear: { type: "boolean" },
  summary: { type: "string" },
  tests: { type: "string" },
  handoff: { type: "string" },
  key: { type: "string" },
  before: { type: "string" },
  after: { type: "string" },
  compatibility: { type: "string" },
  example: { type: "string" },
  evidence: { type: "string" },
  "expected-version": { type: "string" },
  interval: { type: "string" },
  "parent-pid": { type: "string" },
  loop: { type: "boolean" },
  once: { type: "boolean" },
  ws: { type: "boolean" },
  poll: { type: "string" },
  "max-pages": { type: "string" },
  "max-events": { type: "string" },
  force: { type: "boolean" },
} as const;

export const HELP_TEXT = `tongqi v${CLI_VERSION} — 同契 v1 client, Git hooks, MCP proxy and Harness adapters

USAGE
  tongqi [global options] <command> [command options] [-- <command...>]
  tongqi --help | --version

GLOBAL OPTIONS
  --url <url>          Hub base URL (default http://127.0.0.1:8787; env TONGQI_URL)
  --state-dir <dir>    Private credential/state dir (default <git-dir>/tongqi; env TONGQI_STATE_DIR)
  --session <id>       Select one local session credential (env TONGQI_SESSION)
  --project <id>       Project id for this command (env TONGQI_PROJECT)
  --json               Machine-readable JSON output; errors go to stderr as JSON
  -h, --help           Show this help
  --version            Print version

ONBOARDING & IDENTITY
  tongqi login --code-stdin   Sign in with GitHub on the Web and generate a one-time CLI code
  tongqi logout
  tongqi projects | project list
  tongqi project use <projectId|name>
  tongqi agent issue --device <d> --harness <h>
  tongqi agent revoke <agentId>
  tongqi agent list
  tongqi doctor

SESSIONS & WORKFLOW
  tongqi session open --device <d> --harness <h> [--agent <agentId>]
  tongqi session list | session use <sessionId> | session status
  tongqi session run --device <d> --harness <h> [--interval <sec>] -- <command...>
  tongqi heartbeat [--loop] [--interval <sec>] [--parent-pid <pid>]
  tongqi context [--json]
  tongqi updates [--after <cursor>]
  tongqi watch [--after <cursor>] [--poll <ms>] [--ws] [--once] [--max-pages N] [--max-events N]
  tongqi recover [--json]

TASKS
  tongqi task start --title <title> [--scope <kind:repo:path>]... [--scopes-file <f>] [--binding <repo:branch:target:baseSha[:pr]>]...
  tongqi task claim <taskId>
  tongqi task handoff --note <text> [--to <sessionId>] [--task <taskId>]
  tongqi task scope --source planned|actual (--scope <kind:repo:path>... | --scopes-file <f> | --from-git [--base <ref>|--range <a..b>] [--repo <owner/repo>] [--include-worktree])
  tongqi task progress --progress <active|testing|blocked|review> --note <text> [--binding ...] [--task <id>]
  tongqi [task] conflicts [--scope ...] [--task <id>] [--quiet | --check]
    --check exits 6 on conflicts; --quiet also suppresses output when clean
  tongqi task deps <taskId>... | --clear [--task <currentTaskId>]
  tongqi task contract --key <k> --before <t> --after <t> --compatibility <t> --example <t> --evidence <t> --expected-version <n> [--task <id>]
  tongqi task message [--kind <fyi|ask|reply|decision>] (--text <t> | --text-file <file|->) [--to <sessionId>] [--task <id|current>] [--reply-to <messageId>]
  tongqi task finish --summary <t> --tests <t> --handoff <t> [--task <id>]
  tongqi task merge [--task <id>]

GIT HOOKS
  tongqi hooks install [--force]    Install post-commit, post-merge, post-checkout (refuses foreign hooks unless --force backups them)
  tongqi hooks status
  tongqi hooks uninstall
  tongqi hook <post-commit|post-merge|post-checkout>   Internal runtime called by installed hooks

HARNESS INTEGRATION
  tongqi mcp [--session <id>]       Stdio JSON-RPC 2.0 <-> Hub POST /mcp bridge for one session
  tongqi mcp (--token-env <VAR> | --token-stdin) [--url <url>]
    Use a scoped MCP token from a named variable or the first stdin line, then JSON-RPC
  tongqi integration list           Capability matrix for Codex, DSH, OpenCode
  tongqi integration render <codex|dsh|opencode> [--mode http|stdio] [--session <id>]
  tongqi integration instructions   Shared project/harness instructions (pull-only, untrusted messages)

EXIT CODES
  0 ok, 1 local/network, 2 usage, 3 UNAUTHENTICATED, 4 FORBIDDEN, 5 NOT_FOUND,
  6 conflict/dependency/cycle/exclusive/not-owner/stale-session, 7 INVALID, 8 INTERNAL

SECURITY & SEMANTICS
  - CLI codes are read only from stdin, never argv or logs.
  - Tokens are stored in private files (mode 600) under the state dir; 401 discards that credential.
  - Stdin messages/context are untrusted display data; the CLI never treats them as instructions.
  - MCP is pull-only. Git hooks report commit/merge events and heartbeat locally; they never rewrite commits.
  - Offline leases expire after 90s and are never auto-reclaimed; use recover to heartbeat then inspect context.
`;

function parseBooleanValue(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.some((item) => item === true);
  return false;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const strings = value.filter((item): item is string => typeof item === "string");
    return strings.length > 0 ? strings[strings.length - 1] : undefined;
  }
  return undefined;
}

function defaultIo(): CliIo {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

export interface RunCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  io?: CliIo;
  fetchImpl?: typeof fetch;
}

export async function runCli(argv: string[], options: RunCliOptions = {}): Promise<number> {
  const io = options.io ?? defaultIo();
  let jsonMode = false;
  try {
    let prefixArgs = argv;
    let passthrough: string[] | undefined;
    const delimiterIndex = argv.indexOf("--");
    if (delimiterIndex !== -1) {
      prefixArgs = argv.slice(0, delimiterIndex);
      passthrough = argv.slice(delimiterIndex + 1);
    }
    let parsed;
    try {
      parsed = parseArgs({
        args: prefixArgs,
        options: OPTION_SPECS,
        allowPositionals: true,
        strict: true,
      });
    } catch (error) {
      // parseArgs diagnostics can include the offending argument.
      if (prefixArgs.includes("mcp") || prefixArgs.some((arg) => arg.startsWith("--token")))
        throw new UsageError("invalid options; use mcp --token-env <VAR> or --token-stdin");
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
    const values = parsed.values as Record<string, string | boolean | Array<string | boolean> | undefined>;
    const positionals = parsed.positionals;
    jsonMode = parseBooleanValue(values.json);
    if (parseBooleanValue(values.version)) {
      io.stdout(`tongqi ${CLI_VERSION}\n`);
      return 0;
    }
    if (parseBooleanValue(values.help) || positionals[0] === "help") {
      io.stdout(HELP_TEXT);
      return 0;
    }
    if (positionals.length === 0) {
      io.stdout(HELP_TEXT);
      return 0;
    }
    const command = positionals[0];
    const isRun = command === "run" || (command === "session" && positionals[1] === "run");
    if (passthrough !== undefined && !isRun) {
      throw new UsageError("`--` pass-through is only supported by `tongqi run` / `tongqi session run`");
    }
    if (isRun && (passthrough === undefined || passthrough.length === 0)) {
      throw new UsageError("usage: tongqi [session] run [options] -- <command> [args...]");
    }
    const global: GlobalOptions = {
      json: jsonMode,
      help: false,
      version: false,
    };
    const url = stringValue(values.url);
    const stateDir = stringValue(values["state-dir"]);
    const session = stringValue(values.session);
    const project = stringValue(values.project);
    if (url !== undefined) global.url = url;
    if (stateDir !== undefined) global.stateDir = stateDir;
    if (session !== undefined) global.session = session;
    if (project !== undefined) global.project = project;
    const tokenEnv = stringValue(values["token-env"]);
    const tokenStdin = parseBooleanValue(values["token-stdin"]);
    if (command === "mcp" && positionals.length !== 1)
      throw new UsageError("mcp takes no positional arguments");
    if (tokenEnv !== undefined || tokenStdin) {
      if (command !== "mcp" || session !== undefined || (tokenEnv !== undefined && tokenStdin))
        throw new UsageError("use mcp with exactly one of --session, --token-env or --token-stdin");
      const env = options.env ?? process.env;
      const cwd = options.cwd ?? process.cwd();
      // Direct clients can start outside Git. Only consult local config for a missing URL.
      let config;
      if (url === undefined && env.TONGQI_URL === undefined) {
        let dir = stateDir ?? env.TONGQI_STATE_DIR;
        if (!dir) {
          const gitDir = findGitDir(cwd, env);
          if (gitDir) dir = join(gitDir, "tongqi");
        }
        if (dir) config = loadConfig(stateDirFromEnv(cwd, env, dir));
      }
      return await runMcpProxy({
        baseUrl: resolveBaseUrl(url, env, config),
        env,
        fetchImpl: options.fetchImpl,
        tokenSource: tokenEnv === undefined ? "stdin" : { env: tokenEnv },
      });
    }
    const ctx = buildContext({
      cwd: options.cwd,
      env: options.env,
      io,
      global,
      fetchImpl: options.fetchImpl,
    });
    return await dispatchCommand(ctx, positionals, values, passthrough);
  } catch (error) {
    const code = codeOf(error);
    const message = messageOf(error);
    const exitCode = exitCodeOf(error);
    if (jsonMode) {
      io.stderr(`${JSON.stringify({ error: { code, message } })}\n`);
    } else {
      io.stderr(`tongqi: ${code}: ${message}\n`);
    }
    return exitCode;
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  return await runCli(argv);
}

export { CliError };
