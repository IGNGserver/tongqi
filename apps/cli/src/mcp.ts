import { createInterface } from "node:readline";
import { ApiError, CliError } from "./errors.ts";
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

function rpcError(id: unknown, code: number, message: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: { code, message },
  });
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

/**
 * Stdio <-> Hub /mcp JSON-RPC bridge. Each line on stdin is forwarded as-is to
 * POST /mcp with the selected session's own bearer credential. It deliberately
 * has no tool implementations, no prompt injection, and never logs the token.
 */
export async function runMcpProxy(ctx: CliContext, options: McpProxyOptions = {}): Promise<number> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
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
  const sessionId = credential.sessionId;
  const timeoutMs =
    options.timeoutMs ??
    (Number.isFinite(Number(process.env.TONGQI_MCP_TIMEOUT_MS)) && Number(process.env.TONGQI_MCP_TIMEOUT_MS) > 0
      ? Number(process.env.TONGQI_MCP_TIMEOUT_MS)
      : 60_000);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  let fatalExit: number | undefined;

  const logStderr = (message: string): void => {
    errorOutput.write(`tongqi mcp: ${message}\n`);
  };

  for await (const rawLine of lines) {
    if (fatalExit !== undefined) break;
    const line = rawLine.trim();
    if (line.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await writeLine(output, rpcError(null, -32700, "Parse error"));
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.method !== "string" || parsed.jsonrpc !== "2.0") {
      const id = isRecord(parsed) && "id" in parsed ? parsed.id : null;
      await writeLine(output, rpcError(id, -32600, "Invalid JSON-RPC request"));
      continue;
    }
    const message = parsed as unknown as JsonRpcRequest;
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
          authorization: `Bearer ${credential.token}`,
        },
        body: line,
        signal: controller.signal,
      });
      bodyText = await response.text();
    } catch (error) {
      clearTimeout(timer);
      const messageText = `Tongqi Hub unreachable: ${describeFetchError(error)}`;
      if (hasId) await writeLine(output, rpcError(id, -32000, messageText));
      else logStderr(`MCP notification failed: ${messageText}`);
      continue;
    }
    clearTimeout(timer);

    if (response.status === 401 || response.status === 403) {
      const failure = extractFailure(response.status);
      if (response.status === 401) {
        deleteSessionCredential(ctx.stateDir, sessionId);
        logStderr(
          `session ${sessionId} rejected with UNAUTHENTICATED (${failure.message}); local credential discarded`,
        );
        if (hasId) {
          await writeLine(
            output,
            rpcError(id, -32001, `UNAUTHENTICATED: ${failure.message}; local session credential discarded`),
          );
        }
        fatalExit = 3;
        break;
      }
      const messageText = `${failure.code}: ${failure.message}`;
      if (hasId) await writeLine(output, rpcError(id, -32003, messageText));
      else logStderr(`MCP notification rejected: ${messageText}`);
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      const failure = extractFailure(response.status);
      const messageText = `${failure.code}: ${failure.message}`;
      if (hasId) await writeLine(output, rpcError(id, -32000, messageText));
      else logStderr(`MCP notification failed: ${messageText}`);
      continue;
    }

    if (!hasId) {
      // JSON-RPC notifications (for example notifications/initialized) expect no response.
      continue;
    }
    if (bodyText.trim().length === 0) {
      await writeLine(output, rpcError(id, -32603, "Tongqi Hub returned an empty response"));
      continue;
    }
    let responseObject: unknown;
    try {
      responseObject = JSON.parse(bodyText);
    } catch {
      await writeLine(output, rpcError(id, -32603, "Tongqi Hub returned invalid JSON"));
      continue;
    }
    if (!isRecord(responseObject)) {
      await writeLine(output, rpcError(id, -32603, "Tongqi Hub returned a non-object JSON-RPC response"));
      continue;
    }
    try {
      trackTask(ctx, credential, message, responseObject);
    } catch {
      logStderr("could not update the local task for Git hooks; run tongqi recover");
    }
    await writeLine(output, JSON.stringify(responseObject));
  }

  return fatalExit ?? 0;
}

export function isMcpAuthError(error: unknown): boolean {
  return error instanceof ApiError && error.unauthenticated;
}
