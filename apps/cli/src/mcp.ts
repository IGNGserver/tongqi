import { createInterface } from "node:readline";
import { ApiError, CliError, UsageError } from "./errors.ts";
import {
  assertCredentialBaseUrl,
  deleteSessionCredential,
  listSessionCredentials,
  selectSessionCredential,
  type SessionCredential,
} from "./state.ts";
import { updateStoredSession, type CliContext } from "./context.ts";

export interface McpProxyOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  timeoutMs?: number;
}

interface DirectMcpContext extends Pick<CliContext, "baseUrl" | "env" | "fetchImpl"> {
  tokenSource: "stdin" | { env: string };
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeLine(output: NodeJS.WritableStream, line: string): Promise<void> {
  return new Promise((resolve) => {
    const ok = output.write(`${line}\n`);
    if (ok) resolve();
    else output.once("drain", () => resolve());
  });
}

function rpcError(id: unknown, code: number, message: string) {
  return {
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: { code, message },
  };
}

function extractFailure(status: number) {
  return {
    code: status === 401 ? "UNAUTHENTICATED" : status === 403 ? "FORBIDDEN" : "INTERNAL",
    message: `HTTP ${status}`,
  };
}

function describeFetchError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "request timed out";
  }
  return "network request failed";
}

// Keep Git hooks on the task selected via stdio, without interpreting messages
// or using the response to grant access. The hook checks ownership on the Hub.
function trackTask(
  ctx: CliContext,
  session: SessionCredential,
  request: JsonRpcRequest,
  response: Record<string, unknown>,
) {
  const params = request.params;
  if (
    request.method !== "tools/call" ||
    !isRecord(params) ||
    !isRecord(params.arguments) ||
    params.arguments.projectId !== session.projectId ||
    response.id !== request.id ||
    !isRecord(response.result) ||
    response.result.isError !== false
  )
    return;
  const content = response.result.content;
  if (!Array.isArray(content) || typeof content[0]?.text !== "string") return;
  if (
    params.name !== "start_task" &&
    params.name !== "claim_task" &&
    params.name !== "handoff_task" &&
    params.name !== "finish_task"
  )
    return;
  const data: unknown = JSON.parse(content[0].text);
  if (!isRecord(data) || !isRecord(data.task)) return;
  const { taskId, sessionId } = data.task;
  if (typeof taskId !== "string" || !/^[0-9a-f-]{36}$/u.test(taskId)) return;
  if (params.name !== "start_task" && params.arguments.taskId !== taskId) return;
  if (params.name === "start_task" || params.name === "claim_task") {
    if (sessionId === session.sessionId)
      updateStoredSession(ctx, session.sessionId, { taskId, journal: {}, taskFinishedAt: undefined });
  } else {
    const active = selectSessionCredential(ctx.stateDir, { sessionId: session.sessionId, env: ctx.env });
    if (active.taskId !== taskId) return;
    if (params.name === "finish_task")
      updateStoredSession(ctx, session.sessionId, { taskFinishedAt: new Date().toISOString() });
    else if (sessionId !== session.sessionId)
      updateStoredSession(ctx, session.sessionId, { taskId: undefined, journal: {}, taskFinishedAt: undefined });
  }
}

function directToken(value: string | undefined): string {
  const token = value?.trim();
  if (!token || !/^[A-Za-z0-9._~+/-]+=*$/u.test(token))
    throw new UsageError("expected a non-empty MCP bearer token from the selected source");
  return token;
}

// packages/mcp/http.ts defines these codes. Never use Hub-provided text in diagnostics.
function recoveryHint(code: number): string {
  switch (code) {
    case -32001: return "token revoked";
    case -32002: return "token expired";
    case -32010: return "account disabled; contact the Hub administrator";
    case -32020: return "repository unavailable; check the repository binding and project";
    case -32030: return "access revoked; check the token scope and repository allowlist";
    case -32031: return "repository access blocked; ask the owner to review the blocklist";
    case -32032: return "insufficient role; ask an administrator to review your Hub role";
    case -32040: return "session required; open or renew a project session and pass params.auth.sessionToken";
    default: return "check the MCP token scope, project access and active session";
  }
}

function proxySession(ctx: CliContext): SessionCredential {
  if (!ctx.sessionOption && !ctx.env.TONGQI_SESSION && listSessionCredentials(ctx.stateDir).length > 1)
    throw new CliError("SESSION_REQUIRED", "pin the MCP session with --session or TONGQI_SESSION", 1);
  const credential: SessionCredential = selectSessionCredential(ctx.stateDir, {
    sessionId: ctx.sessionOption,
    env: ctx.env,
  });
  assertCredentialBaseUrl(credential, ctx.baseUrl, "session");
  const project = ctx.projectOption ?? ctx.env.TONGQI_PROJECT;
  if (project && project !== credential.projectId)
    throw new CliError("PROJECT_MISMATCH", "session belongs to a different project", 1);
  return credential;
}

/** One reader owns stdin throughout, including any requests buffered with the token line. */
export async function runMcpProxy(ctx: CliContext | DirectMcpContext, options: McpProxyOptions = {}): Promise<number> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const session = "tokenSource" in ctx ? undefined : { ctx, credential: proxySession(ctx) };
  let token = session?.credential.token;
  if ("tokenSource" in ctx && ctx.tokenSource !== "stdin") {
    const name = ctx.tokenSource.env;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new UsageError("--token-env requires a variable name");
    token = directToken(ctx.env[name]);
  }
  const timeoutMs =
    options.timeoutMs ??
    (Number.isFinite(Number(process.env.TONGQI_MCP_TIMEOUT_MS)) && Number(process.env.TONGQI_MCP_TIMEOUT_MS) > 0
      ? Number(process.env.TONGQI_MCP_TIMEOUT_MS)
      : 60_000);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });

  const logStderr = (message: string): void => {
    errorOutput.write(`tongqi mcp: ${message}\n`);
  };

  const rejectCredential = (): string => {
    if (!session) return "replace the MCP token and restart the bridge";
    const removed = deleteSessionCredential(session.ctx.stateDir, session.credential.sessionId);
    return (removed ? "local credential discarded" : "could not discard local credential") +
      "; sign in again and run tongqi session open";
  };

  for await (const rawLine of lines) {
    if (token === undefined) {
      token = directToken(rawLine);
      continue;
    }
    const line = rawLine.trim();
    if (line.length === 0) continue;

    // A faulty Hub may echo credentials in a message, data field or request id.
    const bearer = token;
    let sessionToken: string | undefined;
    const reply = (value: unknown) => writeLine(output, JSON.stringify(value, (_key, field: unknown) => {
      if (typeof field !== "string") return field;
      const safe = field.replaceAll(bearer, "[redacted]");
      return sessionToken ? safe.replaceAll(sessionToken, "[redacted]") : safe;
    }));
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await reply(rpcError(null, -32700, "Parse error"));
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.method !== "string" || parsed.jsonrpc !== "2.0") {
      const id = isRecord(parsed) && "id" in parsed ? parsed.id : null;
      await reply(rpcError(id, -32600, "Invalid JSON-RPC request"));
      continue;
    }
    const message = parsed as unknown as JsonRpcRequest;
    if (isRecord(message.params) && isRecord(message.params.auth) && typeof message.params.auth.sessionToken === "string")
      sessionToken = message.params.auth.sessionToken;
    const hasId = Object.prototype.hasOwnProperty.call(parsed, "id");
    const id = message.id;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
    let response: Response;
    let bodyText = "";
    try {
      response = await fetchImpl(`${ctx.baseUrl}/mcp`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
        body: line,
        signal: controller.signal,
      });
      bodyText = await response.text();
    } catch (error) {
      clearTimeout(timer);
      const messageText = `Tongqi Hub unreachable: ${describeFetchError(error)}`;
      if (hasId) await reply(rpcError(id, -32000, messageText));
      else logStderr(`MCP notification failed: ${messageText}`);
      continue;
    }
    clearTimeout(timer);

    if (response.status === 401 || response.status === 403) {
      const failure = extractFailure(response.status);
      if (response.status === 401) {
        const messageText = `UNAUTHENTICATED: HTTP 401; ${rejectCredential()}`;
        logStderr(messageText);
        if (hasId) await reply(rpcError(id, -32001, messageText));
        return 3;
      }
      const messageText = `${failure.code}: ${failure.message}`;
      logStderr(`${messageText}; check project access and token scope`);
      if (hasId) await reply(rpcError(id, -32003, messageText));
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      const failure = extractFailure(response.status);
      const messageText = `${failure.code}: ${failure.message}`;
      if (hasId) await reply(rpcError(id, -32000, messageText));
      else logStderr(`MCP notification failed: ${messageText}`);
      continue;
    }

    if (bodyText.trim().length === 0) {
      if (hasId) await reply(rpcError(id, -32603, "Tongqi Hub returned an empty response"));
      continue;
    }
    let responseObject: unknown;
    try {
      responseObject = JSON.parse(bodyText);
    } catch {
      if (hasId) await reply(rpcError(id, -32603, "Tongqi Hub returned invalid JSON"));
      continue;
    }
    const responses = Array.isArray(responseObject) ? responseObject : [responseObject];
    if (!responses.length || !responses.every(isRecord)) {
      if (hasId) await reply(rpcError(id, -32603, "Tongqi Hub returned an invalid JSON-RPC response"));
      continue;
    }
    let rejection: string | undefined;
    for (const item of responses) {
      const code = isRecord(item.error) ? item.error.code : undefined;
      if (typeof code !== "number" || !Number.isInteger(code) || code < -32040 || code > -32001) continue;
      const fatal = code === -32001 || code === -32002;
      if (fatal) rejection ??= rejectCredential();
      logStderr(`JSON-RPC ${code}: ${recoveryHint(code)}${fatal ? "; " + rejection : ""}`);
    }
    if (!rejection && hasId && session && isRecord(responseObject) && !responseObject.error) {
      try {
        trackTask(session.ctx, session.credential, message, responseObject);
      } catch {
        logStderr("could not update the local task for Git hooks; run tongqi recover");
      }
    }
    if (hasId) await reply(responseObject);
    if (rejection) return 3;
  }

  if (token === undefined) throw new UsageError("--token-stdin requires a token on the first line");
  return 0;
}

export function isMcpAuthError(error: unknown): boolean {
  return error instanceof ApiError && error.unauthenticated;
}
