import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockHub, type MockHub, type MockOptions } from "./mock-hub.ts";

export const CLI_PATH = fileURLToPath(new URL("../../apps/cli/bin/tongqi.mjs", import.meta.url));

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunCliOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
}

const STRIP_ENV = [
  "TONGQI_URL",
  "TONGQI_STATE_DIR",
  "TONGQI_SESSION",
  "TONGQI_PROJECT",
  "TONGQI_PASSWORD",
  "TONGQI_HARNESS",
  "TONGQI_DEVICE",
  "TONGQI_AGENT",
  "TONGQI_REPO",
  "TONGQI_SESSION_TOKEN",
  "TONGQI_USER_TOKEN",
];

export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIP_ENV) delete env[key];
  return env;
}

export function runCli(args: string[], options: RunCliOptions): Promise<CliResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: options.cwd,
      env: { ...cleanEnv(), ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 15_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      if (timedOut) {
        reject(new Error(`CLI timed out: ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`));
        return;
      }
      const exitCode = code ?? (signal !== null ? 128 : 1);
      resolvePromise({ code: exitCode, stdout, stderr });
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

export async function runJson(
  args: string[],
  options: RunCliOptions,
): Promise<{ result: CliResult; json: unknown }> {
  const result = await runCli(["--json", ...args], options);
  if (result.code !== 0) {
    throw new Error(`CLI failed (${result.code}): ${args.join(" ")}\nstdout=${result.stdout}\nstderr=${result.stderr}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    throw new Error(`CLI stdout was not JSON for ${args.join(" ")}: ${JSON.stringify(result.stdout)}\nstderr=${result.stderr}`);
  }
  return { result, json };
}

export function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...cleanEnv(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", args, {
    cwd,
    env: gitEnv(env),
    encoding: "utf8",
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
  }
  return (result.stdout ?? "").trim();
}

export function gitAsync(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: gitEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`));
      else resolvePromise(stdout.trim());
    });
  });
}

export function initTempRepo(prefix = "tongqi-test-"): { repo: string; cleanup: () => void } {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  const cleanup = (): void => {
    rmSync(repo, { recursive: true, force: true });
  };
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Synthetic Tester"]);
  git(repo, ["config", "user.email", "tester@example.invalid"]);
  git(repo, ["remote", "add", "origin", "https://example.test/demo/atlas.git"]);
  writeFileSync(join(repo, "README.md"), "# synthetic fixture\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-q", "-m", "chore: initial synthetic commit"]);
  return { repo, cleanup };
}

export function writeRepoFile(repo: string, path: string, content: string): string {
  const full = join(repo, path);
  const dir = resolve(full, "..");
  mkdirSync(dir, { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

export async function startHub(options: MockOptions = {}): Promise<MockHub> {
  return await startMockHub(options);
}

export interface OnboardResult {
  username: string;
  password: string;
  projectId: string;
  agentId: string;
  sessionId: string;
  stateDir: string;
}

export interface OnboardOptions {
  username?: string;
  projectName?: string;
  repoSlug?: string;
  device?: string;
  harness?: string;
  env?: NodeJS.ProcessEnv;
}

export async function onboard(hub: MockHub, repo: string, options: OnboardOptions = {}): Promise<OnboardResult> {
  const username = options.username ?? "alice";
  const password = hub.loginCode(username);
  const projectName = options.projectName ?? "Synthetic Project";
  const repoSlug = options.repoSlug ?? "demo/atlas";
  const device = options.device ?? "lab-0";
  const harness = options.harness ?? "Codex";
  const env = { TONGQI_URL: hub.url, ...(options.env ?? {}) };
  await runJson(["login", "--code-stdin"], {
    cwd: repo,
    env,
    input: password,
  });
  const created = await runJson(["project", "create", projectName], { cwd: repo, env });
  const projectId = (created.json as { projectId: string }).projectId;
  await runJson(["repo", "add", repoSlug], { cwd: repo, env });
  const agentResult = await runJson(["agent", "issue", "--device", device, "--harness", harness], {
    cwd: repo,
    env,
  });
  const agentId = (agentResult.json as { agent: { agentId: string } }).agent.agentId;
  const sessionResult = await runJson(
    ["session", "open", "--device", device, "--harness", harness],
    { cwd: repo, env },
  );
  const sessionId = (sessionResult.json as { sessionId: string }).sessionId;
  const stateDir = join(repo, ".git", "tongqi");
  return { username, password, projectId, agentId, sessionId, stateDir };
}

export function readStateJson<T>(stateDir: string, relative: string): T {
  return JSON.parse(readFileSync(join(stateDir, relative), "utf8")) as T;
}

export function stateFileExists(stateDir: string, relative: string): boolean {
  return existsSync(join(stateDir, relative));
}
