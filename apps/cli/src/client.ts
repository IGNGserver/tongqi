import type { Operation, Request, Response as ProtocolResponse } from "../../../packages/protocol/v1.ts";
import { ApiError, NetworkError, exitCodeForProtocol } from "./errors.ts";

const NEVER_RETRY = new Set<Operation>([
  "register",
  "login",
  "create_project",
  "issue_agent",
  "open_session",
]);

const SAFE_WITHOUT_REQUEST_ID = new Set<Operation>([
  "list_projects",
  "get_context",
  "get_updates",
  "heartbeat",
]);

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 120;
const DEFAULT_TIMEOUT_MS = 10_000;

export function shouldRetryOperation(op: Operation, input: unknown): boolean {
  if (NEVER_RETRY.has(op)) return false;
  if (SAFE_WITHOUT_REQUEST_ID.has(op)) return true;
  return (
    typeof input === "object" &&
    input !== null &&
    typeof (input as { requestId?: unknown }).requestId === "string"
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 429;
}

function describeFetchError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "request timed out";
  }
  return "network request failed";
}

function parseFailure(status: number, parsed: unknown): { code: string; message: string } {
  // Reverse proxies can return arbitrary diagnostics. Only expose protocol codes.
  const code = (parsed as {error?: {code?: unknown}} | null)?.error?.code;
  if (typeof code === "string" && exitCodeForProtocol(code) !== 1)
    return {code, message: `${code} (HTTP ${status})`};
  const fallbackCode =
    status === 401
      ? "UNAUTHENTICATED"
      : status === 403
        ? "FORBIDDEN"
        : status === 404
          ? "NOT_FOUND"
          : status === 409
            ? "CONFLICT"
            : status === 400 || status === 422
              ? "INVALID"
              : "INTERNAL";
  return { code: fallbackCode, message: `server rejected the request with HTTP ${status}` };
}

export interface CallOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  retry?: boolean;
  fetchImpl?: typeof fetch;
  onRetry?: (attempt: number, reason: string) => void;
}

/**
 * POST one v1 operation. Retries only reads, heartbeat, or writes carrying a
 * caller-supplied requestId; the same JSON body (and requestId) is reused.
 * Tokens and request bodies never appear in errors or retry diagnostics.
 */
export async function callOperation<K extends Operation>(
  op: K,
  input: Request<K>,
  options: CallOptions,
): Promise<ProtocolResponse<K>> {
  const baseUrl = options.baseUrl.replace(/\/+$/u, "");
  const url = `${baseUrl}/v1/${op}`;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs =
    options.timeoutMs ??
    (Number.isFinite(Number(process.env.TONGQI_TIMEOUT_MS)) && Number(process.env.TONGQI_TIMEOUT_MS) > 0
      ? Number(process.env.TONGQI_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS);
  const retry = options.retry ?? shouldRetryOperation(op, input);
  const attempts = retry ? MAX_ATTEMPTS : 1;
  const body = JSON.stringify(input);
  let lastNetworkError: unknown;
  let lastStatusError: ApiError | undefined;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
    let response: globalThis.Response;
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
      };
      if (options.token.length > 0) headers.authorization = `Bearer ${options.token}`;
      response = await fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers,
        body,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      lastNetworkError = error;
      if (attempt < attempts) {
        options.onRetry?.(attempt, describeFetchError(error));
        await sleep(RETRY_DELAY_MS * attempt);
        continue;
      }
      throw new NetworkError(`request ${op} failed: ${describeFetchError(error)}`);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      clearTimeout(timer);
      lastNetworkError = error;
      if (attempt < attempts) {
        await sleep(RETRY_DELAY_MS * attempt);
        continue;
      }
      throw new NetworkError(`cannot read ${op} response: ${describeFetchError(error)}`);
    }
    clearTimeout(timer);
    let parsed: unknown;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok) {
      const failure = parseFailure(response.status, parsed);
      const apiError = new ApiError(response.status, failure.code, failure.message);
      if (retry && isRetryableStatus(response.status) && attempt < attempts) {
        lastStatusError = apiError;
        options.onRetry?.(attempt, `${failure.code} (HTTP ${response.status})`);
        await sleep(RETRY_DELAY_MS * attempt);
        continue;
      }
      throw apiError;
    }
    if (parsed === undefined || typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ApiError(response.status, "INVALID_RESPONSE", `server returned an invalid response for ${op}`);
    }
    return parsed as ProtocolResponse<K>;
  }

  if (lastNetworkError !== undefined) {
    throw new NetworkError(`request ${op} failed: ${describeFetchError(lastNetworkError)}`);
  }
  throw lastStatusError ?? new NetworkError(`request ${op} failed`);
}

export interface HealthResult {
  ok: boolean;
  status: number;
  body?: unknown;
  error?: string;
}

export async function checkHealth(
  baseUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = 3000,
): Promise<HealthResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/u, "")}/health`, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    const text = await response.text();
    let body: unknown;
    try {
      body = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      return { ok: false, status: response.status, body, error: `HTTP ${response.status}` };
    }
    return { ok: true, status: response.status, body };
  } catch (error) {
    return { ok: false, status: 0, error: describeFetchError(error) };
  } finally {
    clearTimeout(timer);
  }
}
