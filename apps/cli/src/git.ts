import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";

export interface GitResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

export const REPO_SLUG_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
export const REPO_SLUG_MAX = 160;

export function isValidRepoSlug(value: string): boolean {
  return value.length <= REPO_SLUG_MAX && REPO_SLUG_RE.test(value);
}

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...extra,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

export function runGit(
  cwd: string,
  args: string[],
  options: { allowFailure?: boolean; env?: NodeJS.ProcessEnv; input?: string } = {},
): GitResult {
  const result = spawnSync("git", args, {
    cwd,
    env: gitEnv(options.env),
    input: options.input,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    if (options.allowFailure === true) {
      return { status: 127, stdout: Buffer.alloc(0), stderr: String(result.error.message ?? result.error) };
    }
    throw new Error(`git ${args[0] ?? ""} failed to start: ${String(result.error.message ?? result.error)}`);
  }
  const status = result.status ?? 1;
  const resultBuffer: GitResult = {
    status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: (result.stderr ?? Buffer.alloc(0)).toString("utf8").trim(),
  };
  if (status !== 0 && options.allowFailure !== true) {
    throw new Error(`git ${args.join(" ")} failed (exit ${status})${resultBuffer.stderr ? `: ${resultBuffer.stderr}` : ""}`);
  }
  return resultBuffer;
}

export function gitText(cwd: string, args: string[], options?: Parameters<typeof runGit>[2]): string {
  return runGit(cwd, args, options).stdout.toString("utf8").trim();
}

export function findGitDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const absolute = runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"], {
    allowFailure: true,
    env,
  });
  if (absolute.status === 0) {
    const text = absolute.stdout.toString("utf8").trim();
    if (text.length > 0) return resolve(cwd, text);
  }
  const relative = runGit(cwd, ["rev-parse", "--git-dir"], { allowFailure: true, env });
  if (relative.status === 0) {
    const text = relative.stdout.toString("utf8").trim();
    if (text.length > 0) return resolve(cwd, text);
  }
  return undefined;
}

export function hookFilePath(cwd: string, hookName: string): string {
  const result = runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-path", `hooks/${hookName}`], {
    allowFailure: true,
  });
  if (result.status === 0) {
    const text = result.stdout.toString("utf8").trim();
    if (text.length > 0) return isAbsolute(text) ? text : resolve(cwd, text);
  }
  const fallback = runGit(cwd, ["rev-parse", "--git-path", `hooks/${hookName}`], { allowFailure: true });
  const text = fallback.stdout.toString("utf8").trim();
  if (fallback.status !== 0 || text.length === 0) {
    throw new Error("cannot resolve Git hooks directory (not a Git repository?)");
  }
  return isAbsolute(text) ? text : resolve(cwd, text);
}

export function splitNulPaths(buffer: Buffer): string[] {
  const result: string[] = [];
  for (const part of buffer.toString("utf8").split("\u0000")) {
    if (part.length > 0) result.push(part);
  }
  return result;
}

function rejectOptionLike(ref: string): boolean {
  return ref.length === 0 || ref.startsWith("-") || /[\u0000-\u001f\u007f\s]/.test(ref);
}

export function resolveCommit(cwd: string, ref: string): string | undefined {
  if (rejectOptionLike(ref)) return undefined;
  const result = runGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFailure: true });
  if (result.status !== 0) return undefined;
  const sha = result.stdout.toString("utf8").trim();
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha.toLowerCase() : undefined;
}

export function currentBranch(cwd: string = process.cwd()): string {
  const symbolic = runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true });
  if (symbolic.status === 0) {
    const branch = symbolic.stdout.toString("utf8").trim();
    if (branch.length > 0) return branch;
  }
  const detached = runGit(cwd, ["rev-parse", "--short", "HEAD"], { allowFailure: true });
  if (detached.status === 0) {
    const sha = detached.stdout.toString("utf8").trim();
    if (sha.length > 0) return `detached-${sha}`;
  }
  return "HEAD";
}

export function headSha(cwd: string = process.cwd()): string | undefined {
  return resolveCommit(cwd, "HEAD");
}

export function commitParents(cwd: string, rev: string = "HEAD"): string[] {
  const sha = resolveCommit(cwd, rev);
  if (sha === undefined) return [];
  const result = runGit(cwd, ["rev-list", "--parents", "-n", "1", sha], { allowFailure: true });
  if (result.status !== 0) return [];
  const parts = result.stdout.toString("utf8").trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts.slice(1) : [];
}

export function changedFilesForCommit(cwd: string, rev: string = "HEAD"): string[] {
  const sha = resolveCommit(cwd, rev);
  if (sha === undefined) throw new Error(`cannot resolve Git commit ${rev}`);
  const parents = commitParents(cwd, sha);
  if (parents.length === 0) {
    const result = runGit(cwd, [
      "diff-tree",
      "--root",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      "--no-renames",
      sha,
    ]);
    return splitNulPaths(result.stdout);
  }
  const result = runGit(cwd, ["diff", "--name-only", "-z", "--no-renames", parents[0], sha]);
  return splitNulPaths(result.stdout);
}

export function changedFilesForRange(cwd: string, from: string, to: string = "HEAD"): string[] {
  const fromSha = resolveCommit(cwd, from);
  const toSha = resolveCommit(cwd, to);
  if (fromSha === undefined) throw new Error(`cannot resolve Git revision ${from}`);
  if (toSha === undefined) throw new Error(`cannot resolve Git revision ${to}`);
  const result = runGit(cwd, ["diff", "--name-only", "-z", "--no-renames", fromSha, toSha]);
  return splitNulPaths(result.stdout);
}

export function workingTreeFiles(cwd: string): string[] {
  const result = runGit(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], {
    allowFailure: true,
  });
  if (result.status !== 0) return [];
  const entries = result.stdout.toString("utf8").split("\u0000");
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length === 0) continue;
    if (entry.length < 4) continue;
    // With --no-renames each NUL record is "XY path".
    const path = entry.slice(3);
    if (path.length > 0) files.push(path);
  }
  return files;
}

export function gitRemoteUrl(cwd: string): string | undefined {
  const origin = gitText(cwd, ["remote", "get-url", "origin"], { allowFailure: true });
  if (origin.length > 0) return origin;
  const namesText = gitText(cwd, ["remote"], { allowFailure: true });
  for (const name of namesText.split(/\s+/).filter(Boolean)) {
    const url = gitText(cwd, ["remote", "get-url", name], { allowFailure: true });
    if (url.length > 0) return url;
  }
  return undefined;
}

export function repoSlugFromRemote(raw: string): string | undefined {
  let pathPart = raw.trim();
  if (pathPart.length === 0) return undefined;
  if (pathPart.includes("://")) {
    try {
      pathPart = new URL(pathPart).pathname;
    } catch {
      return undefined;
    }
  } else if (!pathPart.startsWith("/") && /^[^/]+@[^/]+:/.test(pathPart)) {
    pathPart = pathPart.slice(pathPart.indexOf(":") + 1);
  }
  pathPart = pathPart.replace(/^\/+|\/+$/g, "");
  if (pathPart.endsWith(".git")) pathPart = pathPart.slice(0, -4);
  const segments = pathPart.split("/").filter(Boolean);
  if (segments.length < 2) return undefined;
  const slug = `${segments[segments.length - 2]}/${segments[segments.length - 1]}`.toLowerCase();
  return isValidRepoSlug(slug) ? slug : undefined;
}

export function detectRepoSlug(cwd: string, envRepo?: string): string | undefined {
  if (envRepo !== undefined && envRepo.trim().length > 0) {
    const normalized = envRepo.trim().toLowerCase();
    if (!isValidRepoSlug(normalized)) return undefined;
    return normalized;
  }
  const remote = gitRemoteUrl(cwd);
  if (remote === undefined) return undefined;
  return repoSlugFromRemote(remote);
}

export function repoRoot(cwd: string = process.cwd()): string | undefined {
  const result = runGit(cwd, ["rev-parse", "--show-toplevel"], { allowFailure: true });
  if (result.status !== 0) return undefined;
  const text = result.stdout.toString("utf8").trim();
  return text.length > 0 ? resolve(text) : undefined;
}
