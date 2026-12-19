import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Operation, Request, Response } from "../../../packages/protocol/v1.ts";
import { callOperation } from "./client.ts";
import { ApiError, CliError, UsageError } from "./errors.ts";
import {
  parseScopeSpecs,
  validateScopes,
  type Scope,
} from "./scopes.ts";
import {
  assertCredentialBaseUrl,
  deleteAgentCredential,
  deleteSessionCredential,
  deleteUserCredential,
  loadConfig,
  readAgentCredential,
  readSessionCredential,
  readUserCredential,
  resolveBaseUrl,
  selectSessionCredential,
  stateDirFromEnv,
  type CliConfig,
  type SessionCredential,
  type UserCredential,
  updateConfig,
  writeSessionCredential,
  writeUserCredential,
} from "./state.ts";

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface GlobalOptions {
  json: boolean;
  url?: string;
  stateDir?: string;
  session?: string;
  project?: string;
  version?: boolean;
  help?: boolean;
}

export interface CliContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  io: CliIo;
  json: boolean;
  stateDir: string;
  baseUrl: string;
  config: CliConfig;
  sessionOption?: string;
  projectOption?: string;
  fetchImpl?: typeof fetch;
}

export interface BuildContextOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  io: CliIo;
  global: GlobalOptions;
  fetchImpl?: typeof fetch;
}

export function buildContext(options: BuildContextOptions): CliContext {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const stateDir = stateDirFromEnv(cwd, env, options.global.stateDir);
  const config = loadConfig(stateDir);
  const baseUrl = resolveBaseUrl(options.global.url, env, config);
  return {
    cwd,
    env,
    io: options.io,
    json: options.global.json,
    stateDir,
    baseUrl,
    config,
    sessionOption: options.global.session,
    projectOption: options.global.project,
    fetchImpl: options.fetchImpl,
  };
}

export function outJson(ctx: CliContext, value: unknown): void {
  ctx.io.stdout(`${JSON.stringify(value)}\n`);
}

export function outLine(ctx: CliContext, line: string): void {
  ctx.io.stdout(`${line}\n`);
}

export function warnLine(ctx: CliContext, line: string): void {
  ctx.io.stderr(`tongqi: ${line}\n`);
}

export function refreshConfig(ctx: CliContext): CliConfig {
  ctx.config = loadConfig(ctx.stateDir);
  return ctx.config;
}

export function patchConfig(ctx: CliContext, patch: Partial<CliConfig>): CliConfig {
  const next = updateConfig(ctx.stateDir, patch);
  ctx.config = next;
  return next;
}

function annotateDiscard(error: ApiError, what: string): ApiError {
  return new ApiError(error.status ?? 401, error.protocolCode, `${error.message}; local ${what} credential discarded`);
}

export async function callUser<K extends Operation>(
  ctx: CliContext,
  op: K,
  input: Request<K>,
): Promise<Response<K>> {
  if (ctx.sessionOption || ctx.env.TONGQI_SESSION || ctx.env.TONGQI_AGENT) {
    throw new CliError("FORBIDDEN", "use a human login outside the selected session or agent", 4);
  }
  const credential = readUserCredential(ctx.stateDir);
  if (credential === undefined) {
    throw new CliError("CREDENTIAL_MISSING", "no local user credential; run `tongqi login` first", 1);
  }
  assertCredentialBaseUrl(credential, ctx.baseUrl, "user");
  try {
    return await callOperation(op, input, {
      baseUrl: ctx.baseUrl,
      token: credential.token,
      fetchImpl: ctx.fetchImpl,
    });
  } catch (error) {
    if (error instanceof ApiError && error.unauthenticated) {
      deleteUserCredential(ctx.stateDir);
      throw annotateDiscard(error, "user");
    }
    throw error;
  }
}

export async function callAgent<K extends Operation>(
  ctx: CliContext,
  agentId: string,
  op: K,
  input: Request<K>,
): Promise<Response<K>> {
  const credential = readAgentCredential(ctx.stateDir, agentId);
  if (credential === undefined) {
    throw new CliError("CREDENTIAL_MISSING", `no local agent credential ${agentId}; issue an agent first`, 1);
  }
  assertCredentialBaseUrl(credential, ctx.baseUrl, "agent");
  try {
    return await callOperation(op, input, {
      baseUrl: ctx.baseUrl,
      token: credential.token,
      fetchImpl: ctx.fetchImpl,
    });
  } catch (error) {
    if (error instanceof ApiError && error.unauthenticated) {
      deleteAgentCredential(ctx.stateDir, agentId);
      throw annotateDiscard(error, "agent");
    }
    throw error;
  }
}

export async function callSessionCredential<K extends Operation>(
  ctx: CliContext,
  credential: SessionCredential,
  op: K,
  input: Request<K>,
): Promise<Response<K>> {
  assertCredentialBaseUrl(credential, ctx.baseUrl, "session");
  try {
    return await callOperation(op, input, {
      baseUrl: ctx.baseUrl,
      token: credential.token,
      fetchImpl: ctx.fetchImpl,
    });
  } catch (error) {
    if (error instanceof ApiError && error.unauthenticated) {
      deleteSessionCredential(ctx.stateDir, credential.sessionId);
      throw annotateDiscard(error, "session");
    }
    throw error;
  }
}

export async function callSession<K extends Operation>(
  ctx: CliContext,
  sessionId: string | undefined,
  op: K,
  input: Request<K>,
): Promise<{ credential: SessionCredential; response: Response<K> }> {
  const credential = selectSessionCredential(ctx.stateDir, {
    sessionId: sessionId ?? ctx.sessionOption,
    env: ctx.env,
  });
  const response = await callSessionCredential(ctx, credential, op, input);
  return { credential, response };
}

export function updateStoredSession(
  ctx: CliContext,
  sessionId: string,
  patch: Partial<SessionCredential>,
): SessionCredential | undefined {
  const latest = readSessionCredential(ctx.stateDir, sessionId);
  if (latest === undefined) return undefined;
  const next: SessionCredential = { ...latest, ...patch };
  for (const key of Object.keys(patch) as Array<keyof SessionCredential>) {
    if (patch[key] === undefined) delete next[key];
  }
  writeSessionCredential(ctx.stateDir, next);
  return next;
}

export function storeUserCredential(
  ctx: CliContext,
  credential: UserCredential,
): void {
  writeUserCredential(ctx.stateDir, credential);
  patchConfig(ctx, { baseUrl: ctx.baseUrl });
}

export function requireProjectId(ctx: CliContext, sessionCredential?: SessionCredential): string {
  const explicit = ctx.projectOption ?? ctx.env.TONGQI_PROJECT;
  const candidate = explicit ?? sessionCredential?.projectId ?? ctx.config.activeProjectId;
  if (candidate === undefined || candidate.trim().length === 0) {
    throw new UsageError("no project selected; pass --project <projectId> or run `tongqi project use <projectId>`");
  }
  return candidate.trim();
}

export interface ReadAuth {
  kind: "session" | "user";
  token: string;
  projectId: string;
  session?: SessionCredential;
}

export function resolveReadAuth(ctx: CliContext): ReadAuth {
  const requested = ctx.sessionOption ?? ctx.env.TONGQI_SESSION;
  let session: SessionCredential | undefined;
  if (requested !== undefined && requested.trim().length > 0) {
    session = selectSessionCredential(ctx.stateDir, { sessionId: requested, env: ctx.env });
  } else {
    try {
      session = selectSessionCredential(ctx.stateDir, { env: ctx.env });
    } catch (error) {
      if (!(error instanceof CliError) || (error.code !== "SESSION_NOT_FOUND" && error.code !== "SESSION_REQUIRED")) {
        throw error;
      }
    }
  }
  if (session !== undefined) {
    assertCredentialBaseUrl(session, ctx.baseUrl, "session");
    const projectId = requireProjectId(ctx, session);
    if (projectId !== session.projectId) {
      throw new CliError(
        "PROJECT_MISMATCH",
        `session ${session.sessionId} belongs to project ${session.projectId}, not ${projectId}`,
        1,
      );
    }
    return {
      kind: "session",
      token: session.token,
      projectId,
      session,
    };
  }
  const user = readUserCredential(ctx.stateDir);
  if (user === undefined) {
    throw new CliError(
      "CREDENTIAL_MISSING",
      "no local session or user credential; run `tongqi login` and `tongqi session open` first",
      1,
    );
  }
  assertCredentialBaseUrl(user, ctx.baseUrl, "user");
  return {
    kind: "user",
    token: user.token,
    projectId: requireProjectId(ctx),
  };
}

export async function callRead<K extends Operation>(
  ctx: CliContext,
  auth: ReadAuth,
  op: K,
  input: Request<K>,
): Promise<Response<K>> {
  try {
    return await callOperation(op, input, {
      baseUrl: ctx.baseUrl,
      token: auth.token,
      fetchImpl: ctx.fetchImpl,
    });
  } catch (error) {
    if (error instanceof ApiError && error.unauthenticated) {
      if (auth.kind === "session" && auth.session !== undefined) {
        deleteSessionCredential(ctx.stateDir, auth.session.sessionId);
        throw annotateDiscard(error, "session");
      }
      deleteUserCredential(ctx.stateDir);
      throw annotateDiscard(error, "user");
    }
    throw error;
  }
}

function parseScopeSpecList(specs: string[]): Scope[] {
  return validateScopes(parseScopeSpecs(specs), "--scope");
}

export function parseNonEmptyLabel(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 200) {
    throw new UsageError(`${label} must be 1..200 characters`);
  }
  return trimmed;
}

export function readScopesOption(
  options: Record<string, string | boolean | Array<string | boolean> | undefined>,
  ctx: CliContext,
): Scope[] | undefined {
  const specs = collectStrings(options, "scope");
  const file = singleString(options, "scopes-file");
  if (specs === undefined && file === undefined) return undefined;
  if (specs !== undefined && file !== undefined) {
    throw new UsageError("use either --scope or --scopes-file, not both");
  }
  if (file !== undefined) {
    const text = file === "-" ? readStdinText() : readFileUtf8(file, ctx.cwd);
    return parseScopesFileText(text, "--scopes-file");
  }
  return parseScopeSpecList(specs ?? []);
}

function parseScopesFileText(text: string, context: string): Scope[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError(`${context}: invalid JSON`);
  }
  return validateScopes(parsed, context);
}

export function readStdinText(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    throw new UsageError("cannot read standard input");
  }
}

export function readFileUtf8(path: string, cwd: string): string {
  const resolved = path === "" ? path : resolve(cwd, path);
  try {
    return readFileSync(resolved, "utf8");
  } catch {
    throw new UsageError(`cannot read file ${path}`);
  }
}

export function collectStrings(
  options: Record<string, string | boolean | Array<string | boolean> | undefined>,
  key: string,
): string[] | undefined {
  const value = options[key];
  if (value === undefined) return undefined;
  const list = Array.isArray(value) ? value : [value];
  const result: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") throw new UsageError(`--${key} requires a value`);
    result.push(item);
  }
  return result;
}

export function singleString(
  options: Record<string, string | boolean | Array<string | boolean> | undefined>,
  key: string,
): string | undefined {
  const list = collectStrings(options, key);
  if (list === undefined) return undefined;
  if (list.length > 1) throw new UsageError(`--${key} may be supplied only once`);
  return list[0];
}

export function singleBoolean(
  options: Record<string, string | boolean | Array<string | boolean> | undefined>,
  key: string,
): boolean {
  const value = options[key];
  if (value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "boolean")) return value.length > 0 && value[value.length - 1] === true;
    throw new UsageError(`--${key} is a flag and takes no value`);
  }
  throw new UsageError(`--${key} is a flag and takes no value`);
}

export function requireString(
  options: Record<string, string | boolean | Array<string | boolean> | undefined>,
  key: string,
): string {
  const value = singleString(options, key);
  if (value === undefined || value.length === 0) throw new UsageError(`--${key} is required`);
  return value;
}

export function optionalString(
  options: Record<string, string | boolean | Array<string | boolean> | undefined>,
  key: string,
): string | undefined {
  const value = singleString(options, key);
  if (value === undefined || value.length === 0) return undefined;
  return value;
}

export { UsageError };
