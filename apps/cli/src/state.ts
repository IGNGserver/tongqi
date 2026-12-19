import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CliError, UsageError } from "./errors.ts";
import { findGitDir } from "./git.ts";
import type { Scope } from "./scopes.ts";

export const DEFAULT_BASE_URL = "http://127.0.0.1:8787";
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface CliConfig {
  baseUrl?: string;
  activeProjectId?: string;
  activeSessionId?: string;
  updatedAt?: string;
}

export interface UserCredential {
  baseUrl: string;
  userId: string;
  username: string;
  token: string;
  createdAt: string;
}

export interface AgentCredential {
  baseUrl: string;
  agentId: string;
  projectId: string;
  userId: string;
  device: string;
  harness: string;
  token: string;
  createdAt: string;
}

export interface SessionCredential {
  baseUrl: string;
  sessionId: string;
  projectId: string;
  userId: string;
  agentId: string | null;
  device: string;
  harness: string;
  token: string;
  createdAt: string;
  lastHeartbeatAt?: string;
  cursor?: number;
  taskId?: string;
  taskFinishedAt?: string;
  lastScopeAt?: string;
  lastContextAt?: string;
  journal?: Record<string, Scope[]>;
}

export interface SessionSummary {
  sessionId: string;
  projectId: string;
  userId: string;
  agentId: string | null;
  device: string;
  harness: string;
  createdAt: string;
  lastHeartbeatAt?: string;
  taskId?: string;
  cursor?: number;
  active: boolean;
}

export function normalizeBaseUrl(raw: string, context = "server URL"): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new UsageError(`${context} must not be empty`);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new UsageError(`${context} is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UsageError(`${context} must use http or https`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new UsageError(`${context} must not contain credentials`);
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new UsageError(`${context} must not contain a query string or fragment`);
  }
  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname}`;
}

export function resolveBaseUrl(flag: string | undefined, env: NodeJS.ProcessEnv, config?: CliConfig): string {
  const candidate = flag ?? env.TONGQI_URL ?? config?.baseUrl ?? DEFAULT_BASE_URL;
  return normalizeBaseUrl(candidate);
}

export function assertCredentialBaseUrl(
  credential: { baseUrl: string },
  currentBaseUrl: string,
  kind: string,
): void {
  if (normalizeBaseUrl(credential.baseUrl) !== normalizeBaseUrl(currentBaseUrl)) {
    throw new CliError(
      "SERVER_MISMATCH",
      `${kind} credential was issued for a different server; use a separate state directory`,
      1,
    );
  }
}

export function stateDirFromEnv(
  cwd: string,
  env: NodeJS.ProcessEnv,
  flag: string | undefined,
): string {
  const configured = flag ?? env.TONGQI_STATE_DIR;
  if (configured !== undefined && configured.trim().length > 0) {
    return ensureStateDir(resolve(cwd, configured.trim()));
  }
  const gitDir = findGitDir(cwd, env);
  if (gitDir === undefined) {
    throw new UsageError(
      "not inside a Git repository; run from a Git worktree or set TONGQI_STATE_DIR to a private directory outside version control",
    );
  }
  return ensureStateDir(join(gitDir, "tongqi"));
}

function ensureStateDir(path: string): string {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new CliError("STATE_ERROR", `cannot access state directory ${path}`, 1);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new CliError("STATE_ERROR", `state directory ${path} must be a real private directory`, 1);
  }
  try {
    if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o700);
  } catch {
    throw new CliError("STATE_ERROR", `cannot secure permissions on state directory ${path}`, 1);
  }
  return path;
}

export function configPath(stateDir: string): string {
  return join(stateDir, "config.json");
}

export function userCredentialPath(stateDir: string): string {
  return join(stateDir, "user.json");
}

function assertSafeId(label: string, value: string): string {
  if (!SAFE_ID_RE.test(value)) throw new UsageError(`${label} is not a valid identifier`);
  return value;
}

export function agentCredentialPath(stateDir: string, agentId: string): string {
  return join(stateDir, "agents", `${assertSafeId("agentId", agentId)}.json`);
}

export function sessionCredentialPath(stateDir: string, sessionId: string): string {
  return join(stateDir, "sessions", `${assertSafeId("sessionId", sessionId)}.json`);
}

function readPrivateJson<T>(path: string): T | undefined {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new CliError("STATE_ERROR", `refusing to read non-regular credential path ${path}`, 1);
  }
  if ((stat.mode & 0o077) !== 0) {
    try {
      chmodSync(path, 0o600);
    } catch {
      throw new CliError("STATE_ERROR", `credential file ${path} is not private and cannot be secured`, 1);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new CliError("STATE_ERROR", `credential/state file ${path} is corrupt JSON`, 1);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError("STATE_ERROR", `credential/state file ${path} must contain a JSON object`, 1);
  }
  return parsed as T;
}

function writePrivateJson(path: string, value: unknown, dirMode = 0o700): void {
  const parent = dirname(path);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: dirMode });
  try {
    const parentStat = lstatSync(parent);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new CliError("STATE_ERROR", `state directory ${parent} must be a real directory`, 1);
    }
    if ((parentStat.mode & 0o077) !== 0) chmodSync(parent, dirMode);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("STATE_ERROR", `cannot secure state directory ${parent}`, 1);
  }
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  try {
    writeFileSync(temp, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
    chmodSync(path, 0o600);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort removal of our own unpublished temp file.
    }
    if (error instanceof CliError) throw error;
    throw new CliError("STATE_ERROR", `cannot write private state file ${path}`, 1);
  }
}

function removePrivateFile(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function loadConfig(stateDir: string): CliConfig {
  const raw = readPrivateJson<CliConfig>(configPath(stateDir));
  if (raw === undefined) return {};
  const config: CliConfig = {};
  if (typeof raw.baseUrl === "string") config.baseUrl = raw.baseUrl;
  if (typeof raw.activeProjectId === "string") config.activeProjectId = raw.activeProjectId;
  if (typeof raw.activeSessionId === "string") config.activeSessionId = raw.activeSessionId;
  if (typeof raw.updatedAt === "string") config.updatedAt = raw.updatedAt;
  return config;
}

export function updateConfig(stateDir: string, patch: Partial<CliConfig>): CliConfig {
  const next: CliConfig = { ...loadConfig(stateDir), ...patch, updatedAt: new Date().toISOString() };
  for (const key of Object.keys(patch) as Array<keyof CliConfig>) {
    if (patch[key] === undefined) delete next[key];
  }
  writePrivateJson(configPath(stateDir), next);
  return next;
}

export function readUserCredential(stateDir: string): UserCredential | undefined {
  const raw = readPrivateJson<UserCredential>(userCredentialPath(stateDir));
  if (raw === undefined) return undefined;
  if (
    typeof raw.baseUrl !== "string" ||
    typeof raw.userId !== "string" ||
    typeof raw.username !== "string" ||
    typeof raw.token !== "string" ||
    raw.token.length === 0
  ) {
    throw new CliError("STATE_ERROR", "stored user credential is incomplete", 1);
  }
  return raw;
}

export function writeUserCredential(stateDir: string, credential: UserCredential): void {
  writePrivateJson(userCredentialPath(stateDir), credential);
}

export function deleteUserCredential(stateDir: string): boolean {
  return removePrivateFile(userCredentialPath(stateDir));
}

export function writeAgentCredential(stateDir: string, credential: AgentCredential): void {
  writePrivateJson(agentCredentialPath(stateDir, credential.agentId), credential);
}

export function readAgentCredential(stateDir: string, agentId: string): AgentCredential | undefined {
  const raw = readPrivateJson<AgentCredential>(agentCredentialPath(stateDir, agentId));
  if (raw === undefined) return undefined;
  if (
    typeof raw.baseUrl !== "string" ||
    typeof raw.agentId !== "string" ||
    typeof raw.projectId !== "string" ||
    typeof raw.device !== "string" ||
    typeof raw.harness !== "string" ||
    typeof raw.token !== "string" ||
    raw.token.length === 0
  ) {
    throw new CliError("STATE_ERROR", `stored agent credential ${agentId} is incomplete`, 1);
  }
  return raw;
}

export function deleteAgentCredential(stateDir: string, agentId: string): boolean {
  return removePrivateFile(agentCredentialPath(stateDir, agentId));
}

export function listAgentCredentials(stateDir: string): AgentCredential[] {
  const dir = join(stateDir, "agents");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const agents: AgentCredential[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!SAFE_ID_RE.test(id)) continue;
    const cred = readAgentCredential(stateDir, id);
    if (cred !== undefined) agents.push(cred);
  }
  return agents;
}

export function findAgentCredential(
  stateDir: string,
  query: { projectId: string; device: string; harness: string },
): AgentCredential | undefined {
  return listAgentCredentials(stateDir)
    .filter(
      (agent) =>
        agent.projectId === query.projectId &&
        agent.device === query.device &&
        agent.harness === query.harness,
    )
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))[0];
}

export function writeSessionCredential(stateDir: string, credential: SessionCredential): void {
  writePrivateJson(sessionCredentialPath(stateDir, credential.sessionId), credential);
}

export function readSessionCredential(stateDir: string, sessionId: string): SessionCredential | undefined {
  const raw = readPrivateJson<SessionCredential>(sessionCredentialPath(stateDir, sessionId));
  if (raw === undefined) return undefined;
  if (
    typeof raw.baseUrl !== "string" ||
    typeof raw.sessionId !== "string" ||
    typeof raw.projectId !== "string" ||
    typeof raw.device !== "string" ||
    typeof raw.harness !== "string" ||
    typeof raw.token !== "string" ||
    raw.token.length === 0
  ) {
    throw new CliError("STATE_ERROR", `stored session credential ${sessionId} is incomplete`, 1);
  }
  return raw;
}

export function deleteSessionCredential(stateDir: string, sessionId: string): boolean {
  const removed = removePrivateFile(sessionCredentialPath(stateDir, sessionId));
  try {
    const config = loadConfig(stateDir);
    if (config.activeSessionId === sessionId) {
      updateConfig(stateDir, { activeSessionId: undefined });
    }
  } catch {
    // Credential deletion succeeded; config cleanup is best-effort.
  }
  return removed;
}

export function listSessionCredentials(stateDir: string): SessionCredential[] {
  const dir = join(stateDir, "sessions");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const sessions: SessionCredential[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!SAFE_ID_RE.test(id)) continue;
    const cred = readSessionCredential(stateDir, id);
    if (cred !== undefined) sessions.push(cred);
  }
  sessions.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return sessions;
}

export function summarizeSession(credential: SessionCredential, activeSessionId?: string): SessionSummary {
  const summary: SessionSummary = {
    sessionId: credential.sessionId,
    projectId: credential.projectId,
    userId: credential.userId,
    agentId: credential.agentId,
    device: credential.device,
    harness: credential.harness,
    createdAt: credential.createdAt,
    active: activeSessionId === credential.sessionId,
  };
  if (credential.lastHeartbeatAt !== undefined) summary.lastHeartbeatAt = credential.lastHeartbeatAt;
  if (credential.taskId !== undefined) summary.taskId = credential.taskId;
  if (credential.cursor !== undefined) summary.cursor = credential.cursor;
  return summary;
}

export interface SelectSessionOptions {
  sessionId?: string;
  env: NodeJS.ProcessEnv;
}

export function selectSessionCredential(stateDir: string, options: SelectSessionOptions): SessionCredential {
  const config = loadConfig(stateDir);
  const requested = options.sessionId ?? options.env.TONGQI_SESSION;
  if (requested !== undefined && requested.trim().length > 0) {
    const id = assertSafeId("sessionId", requested.trim());
    const credential = readSessionCredential(stateDir, id);
    if (credential === undefined) {
      throw new CliError(
        "SESSION_NOT_FOUND",
        `local session ${id} not found; run \`tongqi session list\` or open a session first`,
        1,
      );
    }
    return credential;
  }
  if (config.activeSessionId !== undefined) {
    const active = readSessionCredential(stateDir, config.activeSessionId);
    if (active && (!config.activeProjectId || active.projectId === config.activeProjectId)) return active;
  }
  const all = listSessionCredentials(stateDir).filter(s => !config.activeProjectId || s.projectId === config.activeProjectId);
  if (all.length === 1) return all[0];
  if (all.length === 0) {
    throw new CliError(
      "SESSION_NOT_FOUND",
      "no local session credential; run `tongqi session open --device ... --harness ...` first",
      1,
    );
  }
  throw new CliError(
    "SESSION_REQUIRED",
    "multiple local sessions exist; pass --session <id> or set TONGQI_SESSION so credentials are never mixed",
    1,
  );
}

export function statePathInsideWorkspace(stateDir: string, cwd: string): boolean {
  const resolved = resolve(stateDir);
  const cwdResolved = resolve(cwd);
  return resolved === cwdResolved || resolved.startsWith(`${cwdResolved}/`);
}

export function isAbsolutePath(value: string): boolean {
  return isAbsolute(value);
}
