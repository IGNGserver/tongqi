import type { ErrorCode, Failure, Operation, Request, Response } from "./protocol.ts";
import { assertUrlHasNoSecrets, redactSensitive } from "./redaction.ts";

export class TongqiApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, status: number, message: string) {
    super(redactSensitive(message));
    this.name = "TongqiApiError";
    this.code = code;
    this.status = status;
  }
}

export interface CallOptions {
  token?: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

const KNOWN_ERROR_CODES = new Set<ErrorCode>([
  "INVALID",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "CYCLE",
  "DEPENDENCY_PENDING",
  "EXCLUSIVE_BUSY",
  "NOT_OWNER",
  "STALE_SESSION",
  "INTERNAL"
]);

const ERROR_CODE_LABELS: Record<ErrorCode, string> = {
  INVALID: "请求参数不符合契约校验",
  UNAUTHENTICATED: "登录态或会话凭据已失效，请重新验证",
  FORBIDDEN: "当前角色或作用域无权限执行此操作",
  NOT_FOUND: "在当前项目中未找到目标对象",
  CONFLICT: "资源版本或幂等请求发生冲突，请刷新后重试",
  CYCLE: "检测到依赖环（或自依赖），已拒绝保存",
  DEPENDENCY_PENDING: "存在尚未合入的前置依赖，无法记录合并",
  EXCLUSIVE_BUSY: "独占资源正被其他活跃会话占用，已阻止写入",
  NOT_OWNER: "只有当前任务持有会话可以修改该任务",
  STALE_SESSION: "会话已过期离线，请先执行心跳并刷新快照核实归属",
  INTERNAL: "中枢服务内部错误"
};

export function describeErrorCode(code: ErrorCode, serverMessage?: string): string {
  const base = ERROR_CODE_LABELS[code] ?? "请求失败";
  if (!serverMessage) return base;
  const clean = redactSensitive(serverMessage).trim();
  if (!clean || clean === base) return base;
  return `${base}（${clean}）`;
}

export function formatErrorForUser(error: unknown, knownSecrets: readonly string[] = []): string {
  if (error instanceof TongqiApiError) {
    return redactSensitive(describeErrorCode(error.code, error.message), knownSecrets);
  }
  if (error instanceof Error) {
    if (error.name === "AbortError") return "请求已取消";
    return redactSensitive(error.message || "网络连接失败", knownSecrets);
  }
  return "发生未知错误";
}

function statusToFallbackCode(status: number): ErrorCode {
  if (status === 400) return "INVALID";
  if (status === 401) return "UNAUTHENTICATED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  return "INTERNAL";
}

export async function callV1<K extends Operation>(
  op: K,
  payload: Request<K>,
  options: CallOptions = {}
): Promise<Response<K>> {
  const baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
  const url = `${baseUrl}/v1/${op}`;
  assertUrlHasNoSecrets(url);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json"
  };
  if (options.token && op !== "register" && op !== "login") {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  let response: globalThis.Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: options.signal,
      cache: "no-store"
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err;
    throw new Error(redactSensitive(err instanceof Error ? err.message : "无法连接到同契中枢"));
  }

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const maybeFailure = parsed as Partial<Failure> | null;
    const rawCode = maybeFailure?.error?.code;
    const code: ErrorCode =
      rawCode && KNOWN_ERROR_CODES.has(rawCode)
        ? rawCode
        : statusToFallbackCode(response.status);
    const msg =
      typeof maybeFailure?.error?.message === "string"
        ? maybeFailure.error.message
        : `HTTP ${response.status}`;
    throw new TongqiApiError(code, response.status, msg);
  }

  if (parsed === null || typeof parsed !== "object") {
    throw new TongqiApiError("INTERNAL", response.status, "中枢返回了无效的 JSON 响应");
  }

  return parsed as Response<K>;
}

export interface HealthStatus {
  ok: boolean;
  status: number;
  mode?: string;
  checkedAt: string;
}

export async function checkHealth(
  options: Pick<CallOptions, "baseUrl" | "signal" | "fetchImpl"> = {}
): Promise<HealthStatus> {
  const baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
  const url = `${baseUrl}/health`;
  assertUrlHasNoSecrets(url);
  const fetchFn = options.fetchImpl ?? fetch;
  const checkedAt = new Date().toISOString();
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: options.signal,
      cache: "no-store"
    });
    let mode: string | undefined;
    try {
      const data = (await response.json()) as Record<string, unknown>;
      if (typeof data?.mode === "string") mode = data.mode;
    } catch {
      // Plain 200 OK without JSON body is valid.
    }
    return { ok: response.ok, status: response.status, mode, checkedAt };
  } catch {
    return { ok: false, status: 0, checkedAt };
  }
}

/**
 * Tracks idempotent requestId per logical action & payload fingerprint.
 * Retrying the exact same write reuses the same requestId; modifying parameters
 * or starting a new write issues a fresh randomUUID.
 */
export class IdempotentRequestTracker {
  private readonly pending = new Map<string, { fingerprint: string; requestId: string }>();

  getRequestId(actionKey: string, payloadWithoutRequestId: unknown): string {
    const fingerprint = JSON.stringify(payloadWithoutRequestId);
    const existing = this.pending.get(actionKey);
    if (existing && existing.fingerprint === fingerprint) {
      return existing.requestId;
    }
    const requestId = generateUuid();
    this.pending.set(actionKey, { fingerprint, requestId });
    return requestId;
  }

  complete(actionKey: string): void {
    this.pending.delete(actionKey);
  }

  clear(): void {
    this.pending.clear();
  }
}

export function generateUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // RFC 4122 v4 fallback for environments without randomUUID
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
