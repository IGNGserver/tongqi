import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Context, Operation, Request, Response, Task } from "../../../packages/protocol/v1.ts";
import { checkHealth, callOperation } from "./client.ts";
import {
  callAgent,
  callRead,
  callSessionCredential,
  callUser,
  collectStrings,
  optionalString,
  outJson,
  outLine,
  parseNonEmptyLabel,
  patchConfig,
  readFileUtf8,
  readScopesOption,
  readStdinText,
  requireProjectId,
  requireString,
  resolveReadAuth,
  singleBoolean,
  singleString,
  storeUserCredential,
  updateStoredSession,
  warnLine,
  type CliContext,
} from "./context.ts";
import { ApiError, CliError, EXIT_CONFLICT, NetworkError, UsageError, exitCodeOf, messageOf, codeOf } from "./errors.ts";
import {
  changedFilesForCommit,
  changedFilesForRange,
  detectRepoSlug,
  isValidRepoSlug,
  resolveCommit,
  workingTreeFiles,
} from "./git.ts";
import {
  HOOK_NAMES,
  hooksStatus,
  installHooks,
  runHook,
  uninstallHooks,
  type HookName,
} from "./hooks.ts";
import {
  integrationInstructions,
  listIntegrations,
  renderIntegration,
} from "./integrations.ts";
import { runMcpProxy } from "./mcp.ts";
import {
  filesToScopes,
  parseBindingSpec,
  unionScopes,
  validateBindings,
  validateScopes,
  type Binding,
  type Scope,
} from "./scopes.ts";
import {
  assertCredentialBaseUrl,
  deleteAgentCredential,
  deleteUserCredential,
  findAgentCredential,
  listAgentCredentials,
  listSessionCredentials,
  loadConfig,
  readAgentCredential,
  readSessionCredential,
  readUserCredential,
  selectSessionCredential,
  writeAgentCredential,
  writeSessionCredential,
  type AgentCredential,
  type SessionCredential,
} from "./state.ts";
import { runWatch, sanitizeForTerminal } from "./watch.ts";

type OptMap = Record<string, string | boolean | Array<string | boolean> | undefined>;

const USERNAME_RE = /^[a-z][a-z0-9_-]{2,39}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROGRESS_VALUES = ["active", "testing", "blocked", "review"] as const;
const MESSAGE_KINDS = ["fyi", "ask", "reply", "decision"] as const;
const ROLE_VALUES = ["admin", "developer", "observer"] as const;

function emitResult(ctx: CliContext, value: unknown, lines: string[]): void {
  if (ctx.json) outJson(ctx, value);
  else {
    for (const line of lines) outLine(ctx, line);
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function requireOneOf<T extends string>(value: string, allowed: readonly T[], label: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new UsageError(`${label} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function parseNonNegativeIntegerText(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new UsageError(`--${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new UsageError(`--${name} is too large`);
  return parsed;
}

function parsePositiveIntegerText(value: string, name: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) throw new UsageError(`--${name} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new UsageError(`--${name} is too large`);
  return parsed;
}

function sessionProjectId(ctx: CliContext, session: SessionCredential): string {
  const explicit = ctx.projectOption ?? ctx.env.TONGQI_PROJECT;
  const projectId = explicit ?? session.projectId;
  if (projectId !== session.projectId) {
    throw new CliError(
      "PROJECT_MISMATCH",
      `session ${session.sessionId} belongs to project ${session.projectId}, not ${projectId}`,
      1,
    );
  }
  return projectId;
}

async function cmdAuth(ctx:CliContext,opts:OptMap):Promise<number> {
  if (!singleBoolean(opts,"code-stdin"))
    throw new UsageError("Sign in with GitHub in the Web UI, generate a CLI code and use tongqi login --code-stdin");
  const prior = readUserCredential(ctx.stateDir);
  if (prior && prior.baseUrl !== ctx.baseUrl)
    throw new CliError("ACCOUNT_MISMATCH","use a separate private state directory for each Hub",1);
  const code = readStdinText().trim();
  if (!/^[a-zA-Z0-9_-]{43}$/.test(code)) throw new UsageError("invalid CLI code");
  const access = await callOperation("redeem_cli_code",{code},{
    baseUrl:ctx.baseUrl,token:"",retry:false,fetchImpl:ctx.fetchImpl,
  });
  const {username} = access;
  const stored = [...listAgentCredentials(ctx.stateDir), ...listSessionCredentials(ctx.stateDir)];
  if ((prior && prior.userId !== access.userId) || stored.some(c => c.userId !== access.userId || c.baseUrl !== ctx.baseUrl)) {
    await callOperation("logout", {}, {baseUrl:ctx.baseUrl, token:access.token, fetchImpl:ctx.fetchImpl});
    throw new CliError("ACCOUNT_MISMATCH", "use a separate private state directory for each user and Hub", 1);
  }
  storeUserCredential(ctx, {
    baseUrl: ctx.baseUrl,
    userId: access.userId,
    username,
    token: access.token,
    createdAt: nowIso(),
  });
  const result = {
    ok: true,
    userId: access.userId,
    username,
    credentialStored: true,
  };
  emitResult(ctx, result, [
    `user ${username} logged in: ${access.userId}`,
    `credential stored privately under ${ctx.stateDir}`,
  ]);
  return 0;
}

async function cmdLogout(ctx: CliContext): Promise<number> {
  const user = readUserCredential(ctx.stateDir);
  if (user) await callUser(ctx, "logout", {});
  const removed = !!user && deleteUserCredential(ctx.stateDir);
  const result = { ok: true, removed };
  emitResult(ctx, result, [removed ? "local user credential removed" : "no local user credential was stored"]);
  return 0;
}

async function cmdProject(ctx: CliContext, opts: OptMap, args: string[]): Promise<number> {
  const sub = args[0] ?? "list";
  const rest = args.slice(1);
  if (sub === "list") {
    const result = await callUser(ctx, "list_projects", {});
    emitResult(
      ctx,
      result,
      result.projects.length === 0
        ? ["no projects"]
        : result.projects.map((project) => `${project.role}\t${project.projectId}\t${sanitizeForTerminal(project.name)}`),
    );
    return 0;
  }
  if (sub === "create") {
    const nameRaw = singleString(opts, "name") ?? rest.join(" ");
    if (nameRaw.trim().length === 0) throw new UsageError("project name is required: tongqi project create <name>");
    const name = parseNonEmptyLabel(nameRaw, "--name");
    const project = await callUser(ctx, "create_project", { name });
    patchConfig(ctx, { activeProjectId: project.projectId, activeSessionId: undefined });
    emitResult(ctx, project, [
      `project created: ${project.projectId} (${sanitizeForTerminal(project.name)}) role=${project.role}`,
      `active project set to ${project.projectId}`,
    ]);
    return 0;
  }
  if (sub === "use") {
    const requested = rest[0] ?? optionalString(opts, "project");
    if (requested === undefined || requested.trim().length === 0) {
      throw new UsageError("project id or name is required: tongqi project use <projectId|name>");
    }
    const list = await callUser(ctx, "list_projects", {});
    const matches = list.projects.filter((item) => item.projectId === requested || item.name === requested);
    if (matches.length === 0) throw new CliError("PROJECT_NOT_FOUND", `no accessible project matches ${requested}`, 1);
    if (matches.length > 1) throw new UsageError(`multiple projects are named ${requested}; use the projectId`);
    const project = matches[0];
    const config = loadConfig(ctx.stateDir);
    const next: { activeProjectId: string; activeSessionId?: undefined } = { activeProjectId: project.projectId };
    if (config.activeSessionId !== undefined) {
      const activeSession = readSessionCredential(ctx.stateDir, config.activeSessionId);
      if (activeSession !== undefined && activeSession.projectId !== project.projectId) next.activeSessionId = undefined;
    }
    patchConfig(ctx, next);
    emitResult(ctx, project, [`active project: ${project.projectId} (${sanitizeForTerminal(project.name)}) role=${project.role}`]);
    return 0;
  }
  throw new UsageError(`unknown project command "${sub}"; expected list, create, use`);
}

async function cmdMember(ctx: CliContext, opts: OptMap, args: string[]): Promise<number> {
  if (args[0] !== "set") throw new UsageError("usage: tongqi member set <username> <admin|developer|observer|none>");
  const usernameRaw = args[1] ?? singleString(opts, "username");
  const roleRaw = args[2] ?? singleString(opts, "role");
  if (usernameRaw === undefined || roleRaw === undefined) {
    throw new UsageError("usage: tongqi member set <username> <admin|developer|observer|none>");
  }
  const username = usernameRaw.trim();
  if (!USERNAME_RE.test(username)) throw new UsageError("invalid member username");
  let role: (typeof ROLE_VALUES)[number] | null;
  if (roleRaw === "none" || roleRaw === "null") role = null;
  else role = requireOneOf(roleRaw, ROLE_VALUES, "role");
  const projectId = requireProjectId(ctx);
  const result = await callUser(ctx, "set_member", {
    projectId,
    requestId: randomUUID(),
    username,
    role,
  });
  emitResult(ctx, result, [`member ${username} role=${role ?? "removed"} applied`]);
  return 0;
}

async function cmdRepo(ctx: CliContext, opts: OptMap, args: string[]): Promise<number> {
  if (args[0] !== "add") throw new UsageError("usage: tongqi repo add <owner/repo>");
  const value = args[1] ?? singleString(opts, "repo");
  if (value === undefined) throw new UsageError("usage: tongqi repo add <owner/repo>");
  const repo = value.trim();
  if (!isValidRepoSlug(repo)) throw new UsageError("repository must be lowercase owner/repo");
  const projectId = requireProjectId(ctx);
  const result = await callUser(ctx, "add_repo", {
    projectId,
    requestId: randomUUID(),
    repo,
  });
  emitResult(ctx, result, [`repository ${repo} registered for project ${projectId}`]);
  return 0;
}

function readDeviceAndHarness(opts: OptMap, ctx: CliContext): { device: string; harness: string } {
  const deviceRaw = singleString(opts, "device") ?? ctx.env.TONGQI_DEVICE ?? hostname();
  const harnessRaw = singleString(opts, "harness") ?? ctx.env.TONGQI_HARNESS;
  if (harnessRaw === undefined || harnessRaw.trim().length === 0) {
    throw new UsageError("--harness is required (for example Codex, DSH, or OpenCode)");
  }
  return {
    device: parseNonEmptyLabel(deviceRaw, "--device"),
    harness: parseNonEmptyLabel(harnessRaw, "--harness"),
  };
}

async function openSessionCore(
  ctx: CliContext,
  opts: OptMap,
): Promise<{ response: Response<"open_session">; credential: SessionCredential }> {
  const projectId = requireProjectId(ctx);
  const { device, harness } = readDeviceAndHarness(opts, ctx);
  const explicitAgent = singleString(opts, "agent") ?? ctx.env.TONGQI_AGENT;
  let token: string;
  let source: { kind: "agent"; agent: AgentCredential } | { kind: "user" } = { kind: "user" };

  if (explicitAgent !== undefined && explicitAgent.trim().length > 0) {
    const agent = readAgentCredential(ctx.stateDir, explicitAgent.trim());
    if (agent === undefined) {
      throw new CliError("CREDENTIAL_MISSING", `no local agent credential ${explicitAgent.trim()}`, 1);
    }
    if (agent.projectId !== projectId) {
      throw new CliError("AGENT_PROJECT_MISMATCH", `agent ${agent.agentId} belongs to another project`, 1);
    }
    assertCredentialBaseUrl(agent, ctx.baseUrl, "agent");
    token = agent.token;
    source = { kind: "agent", agent };
  } else {
    const agent = findAgentCredential(ctx.stateDir, { projectId, device, harness });
    if (agent !== undefined) {
      assertCredentialBaseUrl(agent, ctx.baseUrl, "agent");
      token = agent.token;
      source = { kind: "agent", agent };
    } else {
      const user = readUserCredential(ctx.stateDir);
      if (user === undefined) {
        throw new CliError(
          "CREDENTIAL_MISSING",
          "no local agent or user credential; run `tongqi login` and `tongqi agent issue` first",
          1,
        );
      }
      assertCredentialBaseUrl(user, ctx.baseUrl, "user");
      token = user.token;
    }
  }

  let response: Response<"open_session">;
  try {
    response = await callOperation("open_session", { projectId, device, harness }, {
      baseUrl: ctx.baseUrl,
      token,
      retry: false,
      fetchImpl: ctx.fetchImpl,
    });
  } catch (error) {
    if (error instanceof ApiError && error.unauthenticated) {
      if (source.kind === "agent") {
        deleteAgentCredential(ctx.stateDir, source.agent.agentId);
        throw new ApiError(error.status ?? 401, error.protocolCode, `${error.message}; local agent credential discarded`);
      }
      deleteUserCredential(ctx.stateDir);
      throw new ApiError(error.status ?? 401, error.protocolCode, `${error.message}; local user credential discarded`);
    }
    throw error;
  }
  const credential: SessionCredential = {
    baseUrl: ctx.baseUrl,
    sessionId: response.session.sessionId,
    projectId,
    userId: response.session.userId,
    agentId: response.session.agentId,
    device: response.session.device,
    harness: response.session.harness,
    token: response.token,
    createdAt: nowIso(),
    journal: {},
  };
  // Check the state directory before accepting the account: the token is never printed.
  writeSessionCredential(ctx.stateDir, credential);
  patchConfig(ctx, { activeProjectId: projectId, activeSessionId: credential.sessionId });
  return { response, credential };
}

async function cmdAgent(ctx: CliContext, opts: OptMap, args: string[]): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "issue") {
    const projectId = requireProjectId(ctx);
    const { device, harness } = readDeviceAndHarness(opts, ctx);
    const response = await callUser(ctx, "issue_agent", { projectId, device, harness });
    const credential: AgentCredential = {
      baseUrl: ctx.baseUrl,
      agentId: response.agent.agentId,
      projectId,
      userId: response.agent.userId,
      device: response.agent.device,
      harness: response.agent.harness,
      token: response.token,
      createdAt: nowIso(),
    };
    writeAgentCredential(ctx.stateDir, credential);
    const result = { agent: response.agent, credentialStored: true };
    emitResult(ctx, result, [
      `agent issued: ${response.agent.agentId} device=${sanitizeForTerminal(response.agent.device)} harness=${sanitizeForTerminal(response.agent.harness)}`,
      `agent credential stored privately under ${ctx.stateDir}`,
    ]);
    return 0;
  }
  if (sub === "revoke") {
    const agentIdRaw = rest[0] ?? singleString(opts, "agent");
    if (agentIdRaw === undefined || agentIdRaw.trim().length === 0) {
      throw new UsageError("usage: tongqi agent revoke <agentId>");
    }
    const agentId = agentIdRaw.trim();
    if (!UUID_RE.test(agentId)) throw new UsageError("agentId must be a UUID");
    let projectId = ctx.projectOption ?? ctx.env.TONGQI_PROJECT ?? loadConfig(ctx.stateDir).activeProjectId;
    if (projectId === undefined) {
      const local = readAgentCredential(ctx.stateDir, agentId);
      projectId = local?.projectId;
    }
    if (projectId === undefined) {
      throw new UsageError("no project selected; pass --project <projectId>");
    }
    const result = await callUser(ctx, "revoke_agent", {
      projectId,
      requestId: randomUUID(),
      agentId,
    });
    deleteAgentCredential(ctx.stateDir, agentId);
    emitResult(ctx, result, [`agent revoked: ${agentId}; local agent credential removed if present`]);
    return 0;
  }
  if (sub === "list") {
    const agents = listAgentCredentials(ctx.stateDir).map((agent) => ({
      agentId: agent.agentId,
      projectId: agent.projectId,
      userId: agent.userId,
      device: agent.device,
      harness: agent.harness,
      createdAt: agent.createdAt,
    }));
    emitResult(
      ctx,
      { agents },
      agents.length === 0
        ? ["no local agent credentials"]
        : agents.map((agent) => `${agent.agentId}\t${sanitizeForTerminal(agent.device)}\t${sanitizeForTerminal(agent.harness)}\t${agent.projectId}`),
    );
    return 0;
  }
  throw new UsageError(`unknown agent command "${sub ?? ""}"; expected issue, revoke, list`);
}

async function cmdSession(ctx: CliContext, opts: OptMap, args: string[], passthrough?: string[]): Promise<number> {
  const sub = args[0] ?? "status";
  const rest = args.slice(1);
  if (sub === "open") {
    const { response, credential } = await openSessionCore(ctx, opts);
    const result = {
      session: response.session,
      sessionId: credential.sessionId,
      projectId: credential.projectId,
      credentialStored: true,
    };
    emitResult(ctx, result, [
      `session opened: ${credential.sessionId} device=${sanitizeForTerminal(credential.device)} harness=${sanitizeForTerminal(credential.harness)}`,
      `session credential stored privately under ${ctx.stateDir}`,
      `use it with --session ${credential.sessionId} or TONGQI_SESSION=${credential.sessionId}`,
    ]);
    return 0;
  }
  if (sub === "list") {
    const config = loadConfig(ctx.stateDir);
    const sessions = listSessionCredentials(ctx.stateDir).map((item) => {
      const summary = {
        sessionId: item.sessionId,
        projectId: item.projectId,
        userId: item.userId,
        agentId: item.agentId,
        device: item.device,
        harness: item.harness,
        createdAt: item.createdAt,
        active: config.activeSessionId === item.sessionId,
        ...(item.lastHeartbeatAt !== undefined ? { lastHeartbeatAt: item.lastHeartbeatAt } : {}),
        ...(item.taskId !== undefined ? { taskId: item.taskId } : {}),
        ...(item.cursor !== undefined ? { cursor: item.cursor } : {}),
      };
      return summary;
    });
    const result = { sessions, activeSessionId: config.activeSessionId ?? null };
    emitResult(
      ctx,
      result,
      sessions.length === 0
        ? ["no local sessions"]
        : sessions.map(
            (item) =>
              `${item.active ? "*" : " "} ${item.sessionId}\t${sanitizeForTerminal(item.device)}\t${sanitizeForTerminal(item.harness)}\tproject=${item.projectId}${item.taskId ? `\ttask=${item.taskId}` : ""}`,
          ),
    );
    return 0;
  }
  if (sub === "use") {
    const requested = rest[0] ?? singleString(opts, "session");
    if (requested === undefined || requested.trim().length === 0) {
      throw new UsageError("usage: tongqi session use <sessionId>");
    }
    const credential = readSessionCredential(ctx.stateDir, requested.trim());
    if (credential === undefined) throw new CliError("SESSION_NOT_FOUND", `local session ${requested.trim()} not found`, 1);
    patchConfig(ctx, { activeSessionId: credential.sessionId, activeProjectId: credential.projectId });
    const result = {
      ok: true,
      session: {
        sessionId: credential.sessionId,
        projectId: credential.projectId,
        device: credential.device,
        harness: credential.harness,
      },
    };
    emitResult(ctx, result, [
      `active session: ${credential.sessionId} project=${credential.projectId} device=${sanitizeForTerminal(credential.device)} harness=${sanitizeForTerminal(credential.harness)}`,
    ]);
    return 0;
  }
  if (sub === "status") {
    const config = loadConfig(ctx.stateDir);
    const credential = selectLocalSession(ctx, opts);
    const result = {
      sessionId: credential.sessionId,
      projectId: credential.projectId,
      userId: credential.userId,
      agentId: credential.agentId,
      device: credential.device,
      harness: credential.harness,
      baseUrlMatches: credential.baseUrl === ctx.baseUrl,
      taskId: credential.taskId ?? null,
      lastHeartbeatAt: credential.lastHeartbeatAt ?? null,
      cursor: credential.cursor ?? null,
      active: config.activeSessionId === credential.sessionId,
    };
    emitResult(ctx, result, [
      `session ${result.sessionId} project=${result.projectId} device=${sanitizeForTerminal(result.device)} harness=${sanitizeForTerminal(result.harness)}`,
      `active=${String(result.active)} task=${result.taskId ?? "-"} lastHeartbeatAt=${result.lastHeartbeatAt ?? "never"}`,
    ]);
    // status is local-only; use `tongqi recover` or `tongqi context` for a server-side check.
    return 0;
  }
  if (sub === "run") {
    if (passthrough === undefined || passthrough.length === 0) {
      throw new UsageError("usage: tongqi session run [session options] -- <command> [args...]");
    }
    return await runHarnessSession(ctx, opts, passthrough);
  }
  throw new UsageError(`unknown session command "${sub}"; expected open, list, use, status, run`);
}

function formatHumanTask(task: Task): string {
  const blockers = task.blockers.length > 0 ? ` blockers=${task.blockers.join(",")}` : "";
  const merge = ` merge=${task.merge} checks=${task.checks}`;
  const owner = task.sessionId ?? "-";
  const result = task.result !== null ? " result=present" : "";
  return `${task.taskId} [${task.progress}] ${sanitizeForTerminal(task.title)} owner=${owner} leaseActive=${String(task.leaseActive)}${merge}${blockers}${result}`;
}

function printConflicts(ctx: CliContext, conflicts: Context["conflicts"]): void {
  if (conflicts.length === 0) return;
  for (const conflict of conflicts) {
    const line = `conflict ${conflict.level}: ${sanitizeForTerminal(conflict.scope.repo)}/${sanitizeForTerminal(conflict.scope.path)} vs task ${conflict.otherTaskId} (${sanitizeForTerminal(conflict.otherScope.repo)}/${sanitizeForTerminal(conflict.otherScope.path)})`;
    if (ctx.json) ctx.io.stderr(`${line}\n`);
    else ctx.io.stderr(`tongqi: ${line}\n`);
  }
}

async function cmdHeartbeat(ctx: CliContext, opts: OptMap): Promise<number> {
  const loop = singleBoolean(opts, "loop");
  const intervalRaw = singleString(opts, "interval");
  let intervalSec = 30;
  if (intervalRaw !== undefined) {
    const parsed = Number(intervalRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new UsageError("--interval must be a positive number of seconds");
    if (parsed < 0.05) throw new UsageError("--interval must be at least 0.05 seconds");
    intervalSec = parsed;
  }
  const parentPidRaw = singleString(opts, "parent-pid");
  const parentPid =
    parentPidRaw === undefined ? undefined : parsePositiveIntegerText(parentPidRaw, "parent-pid");

  const credential = selectLocalSession(ctx, opts);
  if (!loop) {
    const session = await callSessionCredential(ctx, credential, "heartbeat", {
      projectId: sessionProjectId(ctx, credential),
    });
    updateStoredSession(ctx, credential.sessionId, { lastHeartbeatAt: nowIso() });
    emitResult(ctx, session, [
      `heartbeat ok: session=${session.sessionId} online=${String(session.online)} lastSeen=${session.lastSeen}`,
    ]);
    return 0;
  }

  const controller = new AbortController();
  let fatalExit: number | undefined;
  const stopWithSignal = (): void => controller.abort();
  process.once("SIGINT", stopWithSignal);
  process.once("SIGTERM", stopWithSignal);
  try {
    while (!controller.signal.aborted) {
      if (parentPid !== undefined && !processAlive(parentPid)) {
        ctx.io.stderr(
          `tongqi heartbeat: parent pid ${parentPid} is no longer alive; stopped (session will be offline after 90s without heartbeats; tasks are not auto-reclaimed)\n`,
        );
        break;
      }
      try {
        const session = await callSessionCredential(ctx, credential, "heartbeat", {
          projectId: sessionProjectId(ctx, credential),
        });
        updateStoredSession(ctx, credential.sessionId, { lastHeartbeatAt: nowIso() });
        if (ctx.json) outJson(ctx, session);
        else outLine(ctx, `heartbeat ok: session=${session.sessionId} online=${String(session.online)} lastSeen=${session.lastSeen}`);
      } catch (error) {
        const transient = error instanceof NetworkError || (error instanceof ApiError && ((error.status ?? 0) >= 500 || error.status === 429));
        if (transient) {
          ctx.io.stderr(`tongqi heartbeat: transient failure, will retry: ${messageOf(error)}\n`);
        } else {
          ctx.io.stderr(`tongqi heartbeat: stopped: ${messageOf(error)}\n`);
          fatalExit = exitCodeOf(error);
          break;
        }
      }
      await delayUnlessAborted(intervalSec * 1000, controller.signal);
    }
    if (controller.signal.aborted) {
      ctx.io.stderr(
        "tongqi heartbeat: stopped by signal; the session will be offline after 90s without heartbeats; tasks are not auto-reclaimed\n",
      );
    }
    return fatalExit ?? 0;
  } finally {
    process.removeListener("SIGINT", stopWithSignal);
    process.removeListener("SIGTERM", stopWithSignal);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function delayUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function signalExitCode(signal: NodeJS.Signals): number {
  const numbers: Record<string, number> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGABRT: 6,
    SIGKILL: 9,
    SIGTERM: 15,
  };
  return 128 + (numbers[signal] ?? 1);
}

async function runHarnessSession(ctx: CliContext, opts: OptMap, command: string[]): Promise<number> {
  const intervalRaw = singleString(opts, "interval");
  let intervalMs = 30_000;
  if (intervalRaw !== undefined) {
    const parsed = Number(intervalRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new UsageError("--interval must be a positive number of seconds");
    if (parsed < 0.05) throw new UsageError("--interval must be at least 0.05 seconds");
    intervalMs = parsed * 1000;
  }
  const { credential } = await openSessionCore(ctx, opts);
  const childEnv: NodeJS.ProcessEnv = {
    ...ctx.env,
    TONGQI_STATE_DIR: ctx.stateDir,
    TONGQI_URL: ctx.baseUrl,
    TONGQI_SESSION: credential.sessionId,
  };
  for (const key of ["TONGQI_PASSWORD", "TONGQI_USER_TOKEN", "TONGQI_AGENT_TOKEN", "TONGQI_SESSION_TOKEN"])
    delete childEnv[key];
  ctx.io.stderr(
    `tongqi run: session ${credential.sessionId} opened (device=${credential.device} harness=${credential.harness}); heartbeat interval ${intervalMs / 1000}s\n`,
  );
  let child: ChildProcess;
  try {
    child = spawn(command[0], command.slice(1), {
      cwd: ctx.cwd,
      env: childEnv,
      stdio: "inherit",
    });
  } catch (error) {
    ctx.io.stderr(`tongqi run: cannot start command: ${messageOf(error)}\n`);
    return 1;
  }

  let stopping = false;
  let heartbeatFatal: number | undefined;
  const heartbeatAbort = new AbortController();
  const heartbeatLoop = (async () => {
    while (!stopping && !heartbeatAbort.signal.aborted) {
      try {
        await callSessionCredential(ctx, credential, "heartbeat", {
          projectId: sessionProjectId(ctx, credential),
        });
        updateStoredSession(ctx, credential.sessionId, { lastHeartbeatAt: nowIso() });
      } catch (error) {
        const transient = error instanceof NetworkError || (error instanceof ApiError && ((error.status ?? 0) >= 500 || error.status === 429));
        if (transient) {
          ctx.io.stderr(`tongqi run: heartbeat transient failure: ${messageOf(error)}\n`);
        } else {
          ctx.io.stderr(`tongqi run: heartbeat stopped: ${messageOf(error)}\n`);
          heartbeatFatal = exitCodeOf(error);
          stopping = true;
          break;
        }
      }
      if (stopping) break;
      await delayUnlessAborted(intervalMs, heartbeatAbort.signal);
    }
  })();

  let forwardedSignal: NodeJS.Signals | undefined;
  const signalHandler = (signal: NodeJS.Signals): void => {
    forwardedSignal = signal;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
        // Child may have just exited.
      }
    }
  };
  process.on("SIGINT", signalHandler);
  process.on("SIGTERM", signalHandler);
  process.on("SIGHUP", signalHandler);

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, spawnError: error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  stopping = true;
  heartbeatAbort.abort();
  await heartbeatLoop;
  process.removeListener("SIGINT", signalHandler);
  process.removeListener("SIGTERM", signalHandler);
  process.removeListener("SIGHUP", signalHandler);

  if (exit.spawnError !== undefined) {
    ctx.io.stderr(`tongqi run: command failed to start: ${exit.spawnError.message}\n`);
    return 1;
  }
  const code = exit.code ?? (exit.signal !== null ? signalExitCode(exit.signal) : 1);
  const reason = exit.signal !== null ? `signal=${exit.signal}` : `code=${exit.code ?? "null"}`;
  const fatalNote = heartbeatFatal !== undefined ? `; heartbeat had failed fatally (exit ${heartbeatFatal})` : "";
  ctx.io.stderr(
    `tongqi run: harness exited (${reason}); stopped heartbeats for session ${credential.sessionId}. Nothing was auto-finished, auto-handoffed, or auto-reclaimed${fatalNote}; tasks remain until finish_task or 90s lease expiry. Recover with: tongqi recover --session ${credential.sessionId}\n`,
  );
  if (forwardedSignal !== undefined && exit.signal !== null && exit.signal !== forwardedSignal) {
    return signalExitCode(exit.signal);
  }
  return code;
}

async function cmdTask(ctx: CliContext, opts: OptMap, args: string[]): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === undefined) throw new UsageError("usage: tongqi task <start|claim|handoff|scope|progress|conflicts|deps|contract|message|finish|merge>");

  if (sub === "start") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const titleRaw = singleString(opts, "title") ?? rest.join(" ");
    if (titleRaw.trim().length === 0) throw new UsageError("task title is required");
    const title = parseNonEmptyLabel(titleRaw, "--title");
    const planned = readScopesOption(opts, ctx);
    const bindings = readBindingsOption(opts, ctx);
    const input: Request<"start_task"> = { projectId, requestId: randomUUID(), title };
    if (planned !== undefined) input.planned = planned;
    if (bindings !== undefined) input.bindings = bindings;
    const result = await callSessionCredential(ctx, session, "start_task", input);
    updateStoredSession(ctx, session.sessionId, {
      taskId: result.task.taskId,
      taskFinishedAt: undefined,
      journal: {},
    });
    printConflicts(ctx, result.conflicts);
    emitResult(ctx, result, [`task started: ${formatHumanTask(result.task)}`]);
    return 0;
  }

  if (sub === "claim") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const taskIdRaw = rest[0] ?? singleString(opts, "task") ?? optionalString(opts, "task-id");
    if (taskIdRaw === undefined || taskIdRaw.trim().length === 0) {
      throw new UsageError("usage: tongqi task claim <taskId>");
    }
    const result = await callSessionCredential(ctx, session, "claim_task", {
      projectId,
      requestId: randomUUID(),
      taskId: taskIdRaw.trim(),
    });
    updateStoredSession(ctx, session.sessionId, {
      taskId: result.task.taskId,
      taskFinishedAt: undefined,
      journal: {},
    });
    printConflicts(ctx, result.conflicts);
    emitResult(ctx, result, [`task claimed: ${formatHumanTask(result.task)}`]);
    return 0;
  }

  if (sub === "handoff") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const taskId = resolveTaskIdForSession(ctx, opts, session);
    const noteRaw = requireString(opts, "note").trim();
    if (noteRaw.length < 1 || noteRaw.length > 4000) throw new UsageError("--note must be 1..4000 characters");
    const toSessionId = optionalString(opts, "to") ?? optionalString(opts, "to-session");
    const input: Request<"handoff_task"> = {
      projectId,
      requestId: randomUUID(),
      taskId,
      note: noteRaw,
    };
    if (toSessionId !== undefined) input.toSessionId = toSessionId;
    const result = await callSessionCredential(ctx, session, "handoff_task", input);
    if (result.task.sessionId === session.sessionId) {
      updateStoredSession(ctx, session.sessionId, { taskId: result.task.taskId });
    } else {
      updateStoredSession(ctx, session.sessionId, { taskId: undefined, taskFinishedAt: undefined, journal: {} });
    }
    printConflicts(ctx, result.conflicts);
    emitResult(ctx, result, [`task handed off: ${formatHumanTask(result.task)}`]);
    return 0;
  }

  if (sub === "scope") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const sourceRaw = requireString(opts, "source");
    if (sourceRaw !== "planned" && sourceRaw !== "actual") throw new UsageError("--source must be planned or actual");
    const source = sourceRaw;
    const taskId = resolveTaskIdForSession(ctx, opts, session);
    const explicitScopes = readScopesOption(opts, ctx);
    const fromGit = singleBoolean(opts, "from-git");
    if (explicitScopes !== undefined && fromGit) throw new UsageError("use either explicit scopes or --from-git, not both");
    if (explicitScopes === undefined && !fromGit) throw new UsageError("provide --scope/--scopes-file or --from-git");
    let scopes: Scope[];
    if (explicitScopes !== undefined) {
      scopes = explicitScopes;
    } else {
      const includeWorktree = singleBoolean(opts, "include-worktree");
      let repo = optionalString(opts, "repo") ?? detectRepoSlug(ctx.cwd, ctx.env.TONGQI_REPO);
      if (repo !== undefined && !isValidRepoSlug(repo)) throw new UsageError("--repo/TONGQI_REPO must be lowercase owner/repo");
      let context: Response<"get_context"> | undefined;
      let task: Task | undefined;
      if (repo === undefined || source === "actual") {
        context = await callSessionCredential(ctx, session, "get_context", { projectId });
        task = context.tasks.find((item) => item.taskId === taskId);
        if (repo === undefined && task !== undefined) {
          const bindingRepos = [...new Set(task.bindings.map((item) => item.repo))];
          if (bindingRepos.length === 1) repo = bindingRepos[0];
        }
        if (repo === undefined && context.repos.length === 1) repo = context.repos[0];
      }
      if (repo === undefined) {
        throw new UsageError("cannot determine repository; pass --repo owner/repo or set TONGQI_REPO");
      }
      if (task === undefined && context !== undefined) task = context.tasks.find((item) => item.taskId === taskId);
      const range = optionalString(opts, "range");
      const base = optionalString(opts, "base");
      let files: string[];
      if (range !== undefined) {
        const parts = range.split("..");
        if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) {
          throw new UsageError("--range must be <from>..<to>");
        }
        files = changedFilesForRange(ctx.cwd, parts[0], parts[1]);
      } else if (base !== undefined) {
        files = changedFilesForRange(ctx.cwd, base, "HEAD");
      } else {
        let bindingBase: string | undefined;
        if (task !== undefined) {
          const binding = task.bindings.find((item) => item.repo === repo);
          if (binding !== undefined && resolveCommit(ctx.cwd, binding.baseSha) !== undefined) bindingBase = binding.baseSha;
        }
        if (bindingBase !== undefined) {
          try {
            files = changedFilesForRange(ctx.cwd, bindingBase, "HEAD");
          } catch {
            files = changedFilesForCommit(ctx.cwd, "HEAD");
          }
        } else {
          files = changedFilesForCommit(ctx.cwd, "HEAD");
        }
      }
      if (includeWorktree) files = files.concat(workingTreeFiles(ctx.cwd));
      const converted = filesToScopes(repo, files);
      for (const warning of converted.warnings) warnLine(ctx, warning);
      scopes = converted.scopes;
      if (source === "actual" && task !== undefined) {
        scopes = unionScopes(task.actual, scopes);
        if (scopes.length > 256) throw new UsageError("actual scopes exceed protocol limit of 256");
      }
    }
    const result = await callSessionCredential(ctx, session, "update_scope", {
      projectId,
      requestId: randomUUID(),
      taskId,
      source,
      scopes: validateScopes(scopes, "scopes"),
    });
    updateStoredSession(ctx, session.sessionId, { lastScopeAt: nowIso() });
    printConflicts(ctx, result.conflicts);
    emitResult(ctx, result, [
      `task ${result.task.taskId} ${source} scopes updated (${source === "planned" ? result.task.planned.length : result.task.actual.length}); conflicts=${result.conflicts.length}`,
    ]);
    return 0;
  }

  if (sub === "progress") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const taskId = resolveTaskIdForSession(ctx, opts, session);
    const progress = requireOneOf(requireString(opts, "progress"), PROGRESS_VALUES, "--progress");
    const note = requireString(opts, "note").trim();
    if (note.length < 1 || note.length > 4000) throw new UsageError("--note must be 1..4000 characters");
    const bindings = readBindingsOption(opts, ctx);
    const input: Request<"report_progress"> = {
      projectId,
      requestId: randomUUID(),
      taskId,
      progress,
      note,
    };
    if (bindings !== undefined) input.bindings = bindings;
    const result = await callSessionCredential(ctx, session, "report_progress", input);
    printConflicts(ctx, result.conflicts);
    emitResult(ctx, result, [`task progress: ${formatHumanTask(result.task)} note=${sanitizeForTerminal(note.slice(0, 160))}`]);
    return 0;
  }

  if (sub === "conflicts") {
    if (rest.length) throw new UsageError("conflicts accepts only options");
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const taskId = resolveTaskIdForSession(ctx, opts, session);
    const scopes = readScopesOption(opts, ctx);
    const input: Request<"check_conflicts"> = { projectId, taskId };
    if (scopes !== undefined) input.scopes = scopes;
    const result = await callSessionCredential(ctx, session, "check_conflicts", input);
    if (singleBoolean(opts, "quiet")) {
      if (!result.conflicts.length) return 0;
      warnLine(ctx, `${result.conflicts.length} conflict(s); run tongqi conflicts for details`);
      return EXIT_CONFLICT;
    }
    emitResult(
      ctx,
      result,
      result.conflicts.length === 0
        ? ["no conflicts"]
        : result.conflicts.map(
            (conflict) =>
              sanitizeForTerminal(`${conflict.level}: ${conflict.scope.repo}/${conflict.scope.path} vs ${conflict.otherTaskId} (${conflict.otherScope.repo}/${conflict.otherScope.path})`),
          ),
    );
    return singleBoolean(opts, "check") && result.conflicts.length ? EXIT_CONFLICT : 0;
  }

  if (sub === "deps") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const taskId = resolveTaskIdForSession(ctx, opts, session);
    const optionDeps = collectStrings(opts, "dep") ?? collectStrings(opts, "dependency") ?? [];
    const dependsOn = singleBoolean(opts, "clear") ? [] : [...rest, ...optionDeps].map((item) => item.trim()).filter(Boolean);
    if (!singleBoolean(opts, "clear") && dependsOn.length === 0) {
      throw new UsageError("usage: tongqi task deps <taskId>... [--task <currentTaskId>] (or --clear)");
    }
    const result = await callSessionCredential(ctx, session, "set_dependencies", {
      projectId,
      requestId: randomUUID(),
      taskId,
      dependsOn,
    });
    printConflicts(ctx, result.conflicts);
    emitResult(ctx, result, [`dependencies for ${taskId}: ${dependsOn.length === 0 ? "(none)" : dependsOn.join(", ")}`]);
    return 0;
  }

  if (sub === "contract") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const taskId = resolveTaskIdForSession(ctx, opts, session);
    const expectedVersionText = requireString(opts, "expected-version");
    const expectedVersion = parseNonNegativeIntegerText(expectedVersionText, "expected-version") ?? 0;
    const fields: Record<string, string> = {};
    for (const key of ["key", "before", "after", "compatibility", "example", "evidence"]) {
      const value = requireString(opts, key).trim();
      const max = key === "key" ? 200 : 4000;
      if (value.length < 1 || value.length > max) throw new UsageError(`--${key} must be 1..${max} characters`);
      fields[key] = value;
    }
    const result = await callSessionCredential(ctx, session, "put_contract", {
      projectId,
      requestId: randomUUID(),
      taskId,
      key: fields.key,
      before: fields.before,
      after: fields.after,
      compatibility: fields.compatibility,
      example: fields.example,
      evidence: fields.evidence,
      expectedVersion,
    });
    emitResult(ctx, result, [
      `contract ${sanitizeForTerminal(result.key)} v${result.version} stored by task ${result.taskId} session ${result.sessionId}`,
      `before: ${sanitizeForTerminal(result.before)}`,
      `after: ${sanitizeForTerminal(result.after)}`,
      `compatibility: ${sanitizeForTerminal(result.compatibility)}`,
    ]);
    return 0;
  }

  if (sub === "message") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const kindRaw = singleString(opts, "kind") ?? "fyi";
    const kind = requireOneOf(kindRaw, MESSAGE_KINDS, "--kind");
    const textOption = singleString(opts, "text");
    const textFile = singleString(opts, "text-file");
    if (textOption !== undefined && textFile !== undefined) throw new UsageError("use either --text or --text-file");
    let textRaw: string | undefined;
    if (textFile !== undefined) textRaw = textFile === "-" ? readStdinText() : readFileUtf8(textFile, ctx.cwd);
    else textRaw = textOption ?? rest.join(" ");
    if (textRaw === undefined || textRaw.trim().length === 0) throw new UsageError("message text is required");
    const text = textRaw.trim();
    if (text.length > 4000) throw new UsageError("message text must be at most 4000 characters");
    const explicitTask = optionalString(opts, "task") ?? optionalString(opts, "task-id");
    let taskId = explicitTask;
    if (taskId === "current") {
      taskId = session.taskId;
      if (taskId === undefined) throw new UsageError("no active task selected");
    }
    const toSessionId = optionalString(opts, "to") ?? optionalString(opts, "to-session");
    const replyTo = optionalString(opts, "reply-to");
    const input: Request<"send_message"> = {
      projectId,
      requestId: randomUUID(),
      kind,
      text,
    };
    if (toSessionId !== undefined) input.toSessionId = toSessionId;
    if (taskId !== undefined) input.taskId = taskId;
    if (replyTo !== undefined) input.replyTo = replyTo;
    const result = await callSessionCredential(ctx, session, "send_message", input);
    emitResult(ctx, result, [`message ${result.messageId} (${result.kind}) sent${result.toSessionId ? ` to ${result.toSessionId}` : ""}; needsReply=${String(result.needsReply)}`]);
    return 0;
  }

  if (sub === "finish") {
    const session = selectLocalSession(ctx, opts);
    const projectId = sessionProjectId(ctx, session);
    const taskId = resolveTaskIdForSession(ctx, opts, session);
    const resultInput: { summary: string; tests: string; handoff: string } = {
      summary: requireString(opts, "summary").trim(),
      tests: requireString(opts, "tests").trim(),
      handoff: requireString(opts, "handoff").trim(),
    };
    for (const [name, value] of Object.entries(resultInput)) {
      if (value.length < 1 || value.length > 4000) throw new UsageError(`--${name} must be 1..4000 characters`);
    }
    const result = await callSessionCredential(ctx, session, "finish_task", {
      projectId,
      requestId: randomUUID(),
      taskId,
      ...resultInput,
    });
    updateStoredSession(ctx, session.sessionId, {
      taskFinishedAt: nowIso(),
      taskId: result.task.taskId,
    });
    printConflicts(ctx, result.conflicts);
    emitResult(ctx, result, [`task finished: ${formatHumanTask(result.task)}`]);
    return 0;
  }

  if (sub === "merge") {
    // Recording a merge is a human management action. No session or MCP fallback.
    const explicit = optionalString(opts, "task") ?? optionalString(opts, "task-id");
    const session = !explicit || explicit === "current" ? selectLocalSession(ctx, opts) : undefined;
    const projectId = session ? sessionProjectId(ctx, session) : requireProjectId(ctx);
    const taskId = session ? resolveTaskIdForSession(ctx, opts, session) : explicit!;
    if (!UUID_RE.test(taskId)) throw new UsageError("taskId must be a UUID");
    const result = await callUser(ctx, "record_merge", {
      projectId,
      requestId: randomUUID(),
      taskId,
    });
    printConflicts(ctx, result.conflicts);
    emitResult(ctx, result, [`merge recorded: ${formatHumanTask(result.task)}`]);
    return 0;
  }

  throw new UsageError(`unknown task command "${sub}"`);
}

function selectLocalSession(ctx: CliContext, opts: OptMap): SessionCredential {
  return selectSessionCredential(ctx.stateDir, {
    sessionId: singleString(opts, "session") ?? ctx.sessionOption,
    env: ctx.env,
  });
}

function resolveTaskIdForSession(ctx: CliContext, opts: OptMap, session: SessionCredential): string {
  let explicit = optionalString(opts, "task") ?? optionalString(opts, "task-id");
  if (explicit === "current") explicit = undefined;
  const candidate = explicit ?? session.taskId;
  if (candidate === undefined || candidate.trim().length === 0) {
    throw new UsageError("no active task; pass --task <taskId> or start/claim a task first");
  }
  const trimmed = candidate.trim();
  if (!UUID_RE.test(trimmed)) throw new UsageError("taskId must be a UUID");
  return trimmed;
}

function readBindingsOption(opts: OptMap, ctx: CliContext): Binding[] | undefined {
  const specs = collectStrings(opts, "binding");
  const file = singleString(opts, "bindings-file");
  if (specs === undefined && file === undefined) return undefined;
  if (specs !== undefined && file !== undefined) throw new UsageError("use either --binding or --bindings-file");
  if (file !== undefined) {
    const text = file === "-" ? readStdinText() : readFileUtf8(file, ctx.cwd);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new UsageError("--bindings-file: invalid JSON");
    }
    return validateBindings(parsed, "--bindings-file");
  }
  return validateBindings((specs ?? []).map(parseBindingSpec), "--binding");
}

async function cmdContext(ctx: CliContext): Promise<number> {
  const auth = resolveReadAuth(ctx);
  const context = await callRead(ctx, auth, "get_context", { projectId: auth.projectId });
  if (auth.kind === "session" && auth.session !== undefined) {
    updateStoredSession(ctx, auth.session.sessionId, {
      lastContextAt: nowIso(),
    });
  }
  if (ctx.json) {
    outJson(ctx, context);
    return 0;
  }
  outLine(ctx, `project ${sanitizeForTerminal(context.project.name)} (${context.project.projectId}) role=${context.project.role} cursor=${context.cursor}`);
  outLine(ctx, `user=${context.userId} session=${context.sessionId ?? "-"} repos=${context.repos.join(",") || "-"}`);
  outLine(ctx, `members=${context.members.length} agents=${context.agents.length} sessions=${context.sessions.length} tasks=${context.tasks.length} messages=${context.messages.length}`);
  for (const task of context.tasks) outLine(ctx, `task ${formatHumanTask(task)}`);
  for (const conflict of context.conflicts) {
    outLine(ctx, `conflict ${conflict.level} ${conflict.scope.repo}/${conflict.scope.path} vs task ${conflict.otherTaskId}`);
  }
  return 0;
}

async function cmdUpdates(ctx: CliContext, opts: OptMap): Promise<number> {
  const auth = resolveReadAuth(ctx);
  let after = parseNonNegativeIntegerText(optionalString(opts, "after"), "after");
  if (after === undefined) {
    after = auth.session?.cursor ?? 0;
    if (auth.session?.cursor === undefined) after = 0;
  }
  const page = await callRead(ctx, auth, "get_updates", { projectId: auth.projectId, after });
  if (auth.kind === "session" && auth.session !== undefined) {
    updateStoredSession(ctx, auth.session.sessionId, { cursor: page.cursor, lastContextAt: nowIso() });
  }
  if (ctx.json) {
    outJson(ctx, page);
    return 0;
  }
  if (page.events.length === 0) outLine(ctx, `no updates after cursor ${after}; cursor=${page.cursor} more=${String(page.more)}`);
  for (const event of page.events) {
    const message = event.message === undefined ? "" : ` text=${sanitizeForTerminal(event.message.text.replace(/\s+/g, " ").slice(0, 200))}`;
    outLine(ctx, `#${event.cursor} ${sanitizeForTerminal(event.type)} ${sanitizeForTerminal(event.subject)} session=${event.sessionId ?? "-"}${message}`);
  }
  return 0;
}

async function cmdWatch(ctx: CliContext, opts: OptMap): Promise<number> {
  const auth = resolveReadAuth(ctx);
  return await runWatch(ctx, auth, opts);
}

async function cmdRecover(ctx: CliContext): Promise<number> {
  const session = selectLocalSession(ctx, {});
  const projectId = sessionProjectId(ctx, session);
  assertCredentialBaseUrl(session, ctx.baseUrl, "session");
  // Offline recovery order is contractually heartbeat first, then get_context.
  const heartbeat = await callSessionCredential(ctx, session, "heartbeat", { projectId });
  updateStoredSession(ctx, session.sessionId, { lastHeartbeatAt: nowIso() });
  const context = await callSessionCredential(ctx, session, "get_context", { projectId });
  const latest = readSessionCredential(ctx.stateDir, session.sessionId) ?? session;
  const serverSession = context.sessions.find((item) => item.sessionId === session.sessionId);
  let localTaskId = latest.taskId;
  let task = localTaskId === undefined ? undefined : context.tasks.find((item) => item.taskId === localTaskId);
  if (localTaskId === undefined || task?.progress === "finished") {
    const candidates = context.tasks.filter((item) => item.sessionId === session.sessionId && item.progress !== "finished");
    if (candidates.length > 1) throw new CliError("AMBIGUOUS_TASK", "multiple tasks are owned; inspect context and specify --task", 1);
    const owned = candidates[0];
    if (owned !== undefined) {
      localTaskId = owned.taskId;
      task = owned;
    }
  }
  const owned = task !== undefined && task.sessionId === session.sessionId;
  const leaseActive = task?.leaseActive === true;
  let status: "recovered" | "lease_expired" | "task_not_owned" | "task_not_found" | "session_recovered_no_task";
  let message: string;
  if (localTaskId === undefined) {
    status = "session_recovered_no_task";
    message = "heartbeat succeeded and context was read; this session has no recorded or owned active task";
  } else if (task === undefined) {
    status = "task_not_found";
    message = `heartbeat succeeded, but local task ${localTaskId} is not in the project context; it was not auto-reclaimed`;
  } else if (!owned && task.sessionId !== null) {
    status = "task_not_owned";
    message = `heartbeat succeeded, but task ${localTaskId} is held by session ${task.sessionId ?? "-"}; expired reservations are not auto-reclaimed`;
  } else if (!leaseActive) {
    status = "lease_expired";
    message = `heartbeat succeeded, but task ${localTaskId} has no active lease; it was not auto-reclaimed. Only released unfinished tasks can be claimed manually`;
  } else {
    status = "recovered";
    message = `heartbeat succeeded; task ${localTaskId} is still owned by this session and its lease is active`;
  }
  updateStoredSession(ctx, session.sessionId, {
    lastContextAt: nowIso(),
    ...(owned && task && latest.taskId !== task.taskId ? {taskId: task.taskId, taskFinishedAt: undefined, journal: {}} : {}),
  });
  const publicTask = task === undefined ? null : {
    taskId: task.taskId,
    title: task.title,
    sessionId: task.sessionId,
    progress: task.progress,
    leaseActive: task.leaseActive,
    blockers: task.blockers,
    merge: task.merge,
    checks: task.checks,
  };
  const result = {
    ok: status === "recovered" || status === "session_recovered_no_task",
    status,
    autoReclaimed: false,
    message,
    session: {
      sessionId: session.sessionId,
      online: serverSession?.online ?? heartbeat.online,
      lastSeen: serverSession?.lastSeen ?? heartbeat.lastSeen,
      leaseActive,
    },
    taskId: localTaskId ?? null,
    task: publicTask,
    contextCursor: context.cursor,
    conflicts: context.conflicts.length,
    blockers: task?.blockers ?? [],
  };
  emitResult(ctx, result, [
    `recover: ${status} (autoReclaimed=false)`,
    message,
    `session=${session.sessionId} online=${String(result.session.online)} cursor=${context.cursor} conflicts=${context.conflicts.length}`,
    ...(task !== undefined ? [`task: ${formatHumanTask(task)}`] : []),
    ...(status !== "recovered" && status !== "session_recovered_no_task"
      ? [`next: inspect context with tongqi context; do not assume ownership; task claim is manual only when released`]
      : []),
  ]);
  return 0;
}

async function cmdDoctor(ctx: CliContext): Promise<number> {
  const health = await checkHealth(ctx.baseUrl, ctx.fetchImpl);
  const config = loadConfig(ctx.stateDir);
  const credentials: {
    user: null | { present: true; userId: string; username: string; baseUrlMatches: boolean };
    agents: number;
    sessions: number;
  } = { user: null, agents: 0, sessions: 0 };
  try {
    const user = readUserCredential(ctx.stateDir);
    if (user !== undefined) {
      credentials.user = {
        present: true,
        userId: user.userId,
        username: user.username,
        baseUrlMatches: user.baseUrl === ctx.baseUrl,
      };
    }
  } catch (error) {
    credentials.user = null;
    ctx.io.stderr(`tongqi doctor: user credential unreadable: ${messageOf(error)}\n`);
  }
  try {
    credentials.agents = listAgentCredentials(ctx.stateDir).length;
  } catch {
    credentials.agents = 0;
  }
  try {
    credentials.sessions = listSessionCredentials(ctx.stateDir).length;
  } catch {
    credentials.sessions = 0;
  }
  let repo: string | null = null;
  let hooks: Array<{ name: string; state: string }> = [];
  try {
    repo = detectRepoSlug(ctx.cwd, ctx.env.TONGQI_REPO) ?? null;
    hooks = hooksStatus(ctx).map((item) => ({ name: item.name, state: item.state }));
  } catch {
    hooks = [];
  }
  const result = {
    ok: health.ok,
    server: { ok: health.ok, status: health.status },
    credentials,
    activeProjectId: config.activeProjectId ?? null,
    activeSessionId: config.activeSessionId ?? null,
    git: { repo, hooks },
    notes: [
      "doctor is read-only and never prints passwords or tokens",
      "MCP tools are pull-only; Git hooks only react to local Git events",
    ],
  };
  emitResult(ctx, result, [
    `doctor: server=${health.ok ? "ok" : "unreachable"}${health.error ? ` (${health.error})` : ""}`,
    `state=${ctx.stateDir} user=${credentials.user?.username ?? "(none)"} agents=${credentials.agents} sessions=${credentials.sessions}`,
    `activeProject=${config.activeProjectId ?? "-"} activeSession=${config.activeSessionId ?? "-"}`,
    `gitRepo=${repo ?? "-"} hooks=${hooks.map((item) => `${item.name}:${item.state}`).join(",") || "-"}`,
  ]);
  return 0;
}

async function cmdIntegration(ctx: CliContext, opts: OptMap, args: string[]): Promise<number> {
  const sub = args[0] ?? "list";
  const rest = args.slice(1);
  if (sub === "list") {
    const integrations = await listIntegrations(ctx);
    emitResult(
      ctx,
      { integrations },
      integrations.map((item) => {
        const value = item as {
          id: unknown;
          harness: unknown;
          format: unknown;
          target: unknown;
          capabilities?: { mcp?: { pullOnly?: boolean }; automaticNotifications?: { intoModelConversation?: boolean } };
          unverified?: unknown[];
        };
        const pullOnly = value.capabilities?.mcp?.pullOnly === true;
        const autoInject = value.capabilities?.automaticNotifications?.intoModelConversation === true;
        return `${String(value.id)}\t${String(value.harness)}\tformat=${String(value.format)}\tpullOnly=${String(pullOnly)}\tautoInject=${String(autoInject)}\tunverified=${(value.unverified ?? []).length}\ttarget=${String(value.target)}`;
      }),
    );
    return 0;
  }
  if (sub === "render") {
    const id = rest[0] ?? optionalString(opts, "harness");
    if (id === undefined) throw new UsageError("usage: tongqi integration render <codex|dsh|opencode> [--mode http|stdio] [--session <id>]");
    const rendered = await renderIntegration(ctx, id, { sessionId: ctx.sessionOption, mode: singleString(opts, "mode") });
    if (ctx.json) {
      outJson(ctx, rendered);
    } else {
      outLine(ctx, `# target: ${String(rendered.target)}`);
      outLine(ctx, String(rendered.snippet));
    }
    return 0;
  }
  if (sub === "instructions") {
    const instructions = integrationInstructions();
    if (ctx.json) outJson(ctx, { instructions });
    else ctx.io.stdout(instructions);
    return 0;
  }
  throw new UsageError(`unknown integration command "${sub}"; expected list, render, instructions`);
}

async function cmdHooks(ctx: CliContext, opts: OptMap, args: string[]): Promise<number> {
  const sub = args[0] ?? "status";
  if (sub === "install") {
    const result = installHooks(ctx, { force: singleBoolean(opts, "force") });
    emitResult(
      ctx,
      result,
      [
        `hooks installed in ${result.hooksDir}`,
        ...result.installed.map((item) => `${item.name}: ${item.path}${item.backup ? ` (backup: ${item.backup})` : ""}`),
      ],
    );
    return 0;
  }
  if (sub === "status") {
    const hooks = hooksStatus(ctx);
    emitResult(
      ctx,
      { hooks },
      hooks.map((item) => `${item.name}\t${item.state}\t${item.path}${item.backup ? `\tbackup=${item.backup}` : ""}`),
    );
    return 0;
  }
  if (sub === "uninstall") {
    const result = uninstallHooks(ctx);
    emitResult(
      ctx,
      result,
      [`hooks removed: ${result.removed.join(", ") || "(none)"}`, `backups restored: ${result.restored.join(", ") || "(none)"}`],
    );
    return 0;
  }
  throw new UsageError(`unknown hooks command "${sub}"; expected install, status, uninstall`);
}

async function cmdHook(ctx: CliContext, args: string[]): Promise<number> {
  const hookName = args[0];
  if (hookName === undefined || !(HOOK_NAMES as readonly string[]).includes(hookName)) {
    throw new UsageError(`usage: tongqi hook <${HOOK_NAMES.join("|")}>`);
  }
  try {
    return await runHook(ctx, hookName as HookName);
  } catch (error) {
    const code = codeOf(error);
    const message = messageOf(error);
    ctx.io.stderr(
      `tongqi hook ${hookName}: failed: ${code}: ${message}; the Git operation is not rewritten and any local journal is retained for retry\n`,
    );
    return exitCodeOf(error);
  }
}

export async function dispatchCommand(
  ctx: CliContext,
  positionals: string[],
  opts: OptMap,
  passthrough?: string[],
): Promise<number> {
  const command = positionals[0];
  const args = positionals.slice(1);
  if (command === undefined) throw new UsageError("missing command; run `tongqi --help`");
  switch (command) {
    case "login":
      return await cmdAuth(ctx, opts);
    case "logout":
      return await cmdLogout(ctx);
    case "projects":
      return await cmdProject(ctx, opts, ["list", ...args]);
    case "project":
      return await cmdProject(ctx, opts, args);
    case "member":
      return await cmdMember(ctx, opts, args);
    case "repo":
      return await cmdRepo(ctx, opts, args);
    case "agent":
      return await cmdAgent(ctx, opts, args);
    case "session":
      return await cmdSession(ctx, opts, args, passthrough);
    case "run":
      return await cmdSession(ctx, opts, ["run", ...args], passthrough);
    case "heartbeat":
      return await cmdHeartbeat(ctx, opts);
    case "context":
      return await cmdContext(ctx);
    case "updates":
      return await cmdUpdates(ctx, opts);
    case "watch":
      return await cmdWatch(ctx, opts);
    case "recover":
      return await cmdRecover(ctx);
    case "doctor":
      return await cmdDoctor(ctx);
    case "conflicts":
      return await cmdTask(ctx, opts, ["conflicts", ...args]);
    case "task":
      return await cmdTask(ctx, opts, args);
    case "hooks":
      return await cmdHooks(ctx, opts, args);
    case "hook":
      return await cmdHook(ctx, args);
    case "integration":
      return await cmdIntegration(ctx, opts, args);
    case "mcp":
      return await runMcpProxy(ctx, {});
    default:
      throw new UsageError(`unknown command "${command}"; run \`tongqi --help\``);
  }
}
