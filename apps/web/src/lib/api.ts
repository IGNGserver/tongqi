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
  "INTERNAL",
  "ACCOUNT_DISABLED",
  "INVALID_MODE",
  "OWNER_REQUIRED",
  "ONBOARDING_CLOSED",
  "INVALID_CURSOR",
  "REPO_ACCESS_DENIED",
  "REPO_NOT_FOUND",
  "TOKEN_NOT_FOUND",
  "MODE_REPO_ADD_FORBIDDEN",
  "GITHUB_OWNER_REQUIRED",
  "REPO_ALREADY_BOUND",
  "REPO_POLICY_FORBIDDEN",
  "INVALID_GITHUB_ID",
  "ENTRY_EXISTS",
  "ENTRY_NOT_FOUND",
  "SITE_ADMIN_REQUIRED",
  "OWNER_DEMOTION_FORBIDDEN",
  "OWNER_DISABLE_FORBIDDEN",
  "OWNER_DELETE_FORBIDDEN",
  "MIGRATION_NOT_READY",
  "GITHUB_UNAVAILABLE",
  "OAUTH_STATE_INVALID",
  "OAUTH_EXPIRED",
  "OAUTH_DIRECTORY_CHANGED",
  "MCP_TOKEN_REVOKED",
  "MCP_TOKEN_EXPIRED",
  "MCP_ACCOUNT_DISABLED",
  "MCP_REPO_UNAVAILABLE",
  "MCP_REPO_ACCESS_REVOKED",
  "MCP_REPO_BLACKLISTED",
  "MCP_ROLE_TOO_LOW",
  "MCP_SESSION_REQUIRED"
]);

const ERROR_CODE_LABELS: Partial<Record<ErrorCode, string>> = {
  INVALID: "填写的信息格式不对，请检查后重试",
  UNAUTHENTICATED: "登录已失效，请重新登录",
  FORBIDDEN: "你暂时没有权限执行这个操作",
  NOT_FOUND: "在当前项目中没有找到这项内容",
  CONFLICT: "内容刚刚被其他人改过，请刷新后再试",
  CYCLE: "不能形成循环依赖（或依赖自己），已取消保存",
  DEPENDENCY_PENDING: "还有需要先合并的任务未完成，暂时不能标记为已合并",
  EXCLUSIVE_BUSY: "这一处正在被其他人独占修改，暂时不能保存",
  NOT_OWNER: "只有当前负责人可以修改这个任务",
  STALE_SESSION: "你的连接已离线，请先点击“恢复连接”确认任务状态",
  INTERNAL: "服务暂时出错，请稍后再试",
  ACCOUNT_DISABLED: "当前账号已被站点管理员停用，请联系站长或管理员恢复",
  INVALID_MODE: "无效的站点访问模式，请重新选择",
  OWNER_REQUIRED: "此操作仅限站长执行",
  ONBOARDING_CLOSED: "首次访问模式引导已完成，如需调整请前往“站点管理”",
  INVALID_CURSOR: "分页游标已失效，请刷新列表重试",
  REPO_ACCESS_DENIED: "你暂时无权访问此仓库",
  REPO_NOT_FOUND: "未找到该仓库，或仓库已被解绑",
  TOKEN_NOT_FOUND: "未找到该 MCP 令牌，可能已被吊销或不存在",
  MODE_REPO_ADD_FORBIDDEN: "当前访问模式或角色不允许添加新仓库",
  GITHUB_OWNER_REQUIRED: "只有该仓库在 GitHub 上的所有者或管理员才能绑定此仓库",
  REPO_ALREADY_BOUND: "该仓库已经绑定到本站",
  REPO_POLICY_FORBIDDEN: "你无权修改该仓库的访问规则",
  INVALID_GITHUB_ID: "GitHub 数字 ID 格式不正确，请输入正整数",
  ENTRY_EXISTS: "该 GitHub ID 已在当前名单中",
  ENTRY_NOT_FOUND: "名单中未找到该 GitHub ID，请刷新后重试",
  SITE_ADMIN_REQUIRED: "此操作仅限中枢管理员或站长执行",
  OWNER_DEMOTION_FORBIDDEN: "站长是唯一角色，不能降级或移除",
  OWNER_DISABLE_FORBIDDEN: "不能停用站长账号，请先转让站长身份",
  OWNER_DELETE_FORBIDDEN: "不能删除站长账号，请先转让站长身份",
  MIGRATION_NOT_READY: "当前迁移条件尚未满足，请先完成对账检查",
  GITHUB_UNAVAILABLE: "暂时无法连接 GitHub，请稍后重试",
  OAUTH_STATE_INVALID: "授权校验信息无效，请重新发起登录",
  OAUTH_EXPIRED: "本次 GitHub 授权已超时，请重新登录",
  OAUTH_DIRECTORY_CHANGED: "授权期间站点配置已更新，请重新登录",
  MCP_TOKEN_REVOKED: "该 MCP 令牌已被吊销，请重新签发或轮换",
  MCP_TOKEN_EXPIRED: "该 MCP 令牌已过期，请重新签发",
  MCP_ACCOUNT_DISABLED: "账号已被停用，MCP 访问已立即终止",
  MCP_REPO_UNAVAILABLE: "仓库已解绑或暂停，MCP 无法访问",
  MCP_REPO_ACCESS_REVOKED: "你对该仓库的访问权限已撤回，MCP 调用已拦截",
  MCP_REPO_BLACKLISTED: "该账号位于仓库黑名单中，MCP 访问已被拦截",
  MCP_ROLE_TOO_LOW: "当前中枢角色低于仓库要求的最低角色层级",
  MCP_SESSION_REQUIRED: "仓库级令牌需要先在“在线设备”中开启该仓库的有效协作会话"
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
    throw new Error(redactSensitive(err instanceof Error ? err.message : "无法连接到服务，请检查网络"));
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
    throw new TongqiApiError("INTERNAL", response.status, "服务返回了无法识别的响应");
  }

  return parsed as Response<K>;
}

export interface RestCallArgs {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  options?: CallOptions;
}

/**
 * Calls the Step 2 REST endpoints under `/v1/...`.
 * Backend contract rule: query params are only accepted on GET; all mutating
 * methods (including DELETE) must send Content-Type: application/json and a
 * JSON body (defaulting to `{}`).
 */
export async function callRest<T>({
  method,
  path,
  query,
  body,
  options = {}
}: RestCallArgs): Promise<T> {
  const baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
  let url = `${baseUrl}${path}`;
  if (method === "GET" && query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== "") params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }
  assertUrlHasNoSecrets(url);

  const headers: Record<string, string> = {
    Accept: "application/json"
  };
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
  }
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  let response: globalThis.Response;
  try {
    response = await fetchFn(url, {
      method,
      headers,
      ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
      signal: options.signal,
      cache: "no-store"
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err;
    throw new Error(redactSensitive(err instanceof Error ? err.message : "无法连接到服务，请检查网络"));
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
    throw new TongqiApiError("INTERNAL", response.status, "服务返回了无法识别的响应");
  }

  return parsed as T;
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
