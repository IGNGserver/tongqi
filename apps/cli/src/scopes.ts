import { posix } from "node:path";
import type { Response } from "../../../packages/protocol/v1.ts";
import { UsageError } from "./errors.ts";
import { isValidRepoSlug } from "./git.ts";

export type Scope = Response<"get_context">["tasks"][number]["planned"][number];
export type Binding = Response<"get_context">["tasks"][number]["bindings"][number];

export const SCOPE_KINDS = ["file", "dir", "module", "api", "schema", "exclusive"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

const SCOPE_PATH_RE = /^(?!\/)(?!.*\/\/)(?!.*\/$)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\\u0000-\u001f]+$/;
const LABEL_RE = /^[\s\S]{1,200}$/;
const SHA_RE = /^[a-f0-9]{7,64}$/;

export function isScopeKind(value: unknown): value is ScopeKind {
  return typeof value === "string" && (SCOPE_KINDS as readonly string[]).includes(value);
}

export function isValidScopePath(value: string): boolean {
  return value.length >= 1 && value.length <= 512 && SCOPE_PATH_RE.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateScope(value: unknown, context = "scope"): Scope {
  if (!isPlainObject(value)) throw new UsageError(`${context}: expected an object`);
  const allowed = new Set(["repo", "kind", "path", "symbol"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new UsageError(`${context}: unknown field "${key}"`);
  }
  if (typeof value.repo !== "string" || !isValidRepoSlug(value.repo)) {
    throw new UsageError(`${context}: repo must be lowercase owner/repo`);
  }
  if (!isScopeKind(value.kind)) {
    throw new UsageError(`${context}: kind must be one of ${SCOPE_KINDS.join(", ")}`);
  }
  if (typeof value.path !== "string" || !isValidScopePath(value.path)) {
    throw new UsageError(`${context}: invalid repository-relative POSIX path`);
  }
  const scope: Scope = {
    repo: value.repo,
    kind: value.kind,
    path: value.path,
  };
  if (value.symbol !== undefined) {
    if (typeof value.symbol !== "string") throw new UsageError(`${context}: symbol must be a string`);
    const trimmed = value.symbol.trim();
    if (trimmed.length < 1 || trimmed.length > 200) {
      throw new UsageError(`${context}: symbol must be 1..200 characters`);
    }
    scope.symbol = trimmed;
  }
  return scope;
}

export function validateScopes(value: unknown, context = "scopes"): Scope[] {
  if (!Array.isArray(value)) throw new UsageError(`${context}: expected a JSON array`);
  if (value.length > 256) throw new UsageError(`${context}: at most 256 scopes are allowed`);
  return value.map((item, index) => validateScope(item, `${context}[${index}]`));
}

export function scopeKey(scope: Scope): string {
  return `${scope.kind}|${scope.repo}|${scope.path}|${scope.symbol ?? ""}`;
}

export function parseScopeSpec(spec: string): Scope {
  const first = spec.indexOf(":");
  const second = first === -1 ? -1 : spec.indexOf(":", first + 1);
  if (first <= 0 || second <= first + 1) {
    throw new UsageError(`invalid --scope "${spec}": expected <kind>:<owner/repo>:<path>`);
  }
  const kind = spec.slice(0, first);
  const repo = spec.slice(first + 1, second);
  const path = spec.slice(second + 1);
  if (!isScopeKind(kind)) {
    throw new UsageError(`invalid --scope "${spec}": kind must be one of ${SCOPE_KINDS.join(", ")}`);
  }
  return validateScope({ repo, kind, path }, `--scope ${spec}`);
}

export function parseScopeSpecs(specs: string[]): Scope[] {
  return specs.map(parseScopeSpec);
}

export function validateBinding(value: unknown, context = "binding"): Binding {
  if (!isPlainObject(value)) throw new UsageError(`${context}: expected an object`);
  const allowed = new Set(["repo", "branch", "target", "baseSha", "pr"]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new UsageError(`${context}: unknown field "${key}"`);
  }
  if (typeof value.repo !== "string" || !isValidRepoSlug(value.repo)) {
    throw new UsageError(`${context}: repo must be lowercase owner/repo`);
  }
  for (const field of ["branch", "target"] as const) {
    const raw = value[field];
    if (typeof raw !== "string" || raw.trim().length < 1 || raw.trim().length > 200) {
      throw new UsageError(`${context}: ${field} must be 1..200 characters`);
    }
  }
  if (typeof value.baseSha !== "string" || !SHA_RE.test(value.baseSha)) {
    throw new UsageError(`${context}: baseSha must be 7..64 lowercase hex characters`);
  }
  const binding: Binding = {
    repo: value.repo,
    branch: (value.branch as string).trim(),
    target: (value.target as string).trim(),
    baseSha: value.baseSha,
  };
  if (value.pr !== undefined) {
    if (typeof value.pr !== "number" || !Number.isInteger(value.pr) || value.pr < 1) {
      throw new UsageError(`${context}: pr must be a positive integer`);
    }
    binding.pr = value.pr;
  }
  return binding;
}

export function validateBindings(value: unknown, context = "bindings"): Binding[] {
  if (!Array.isArray(value)) throw new UsageError(`${context}: expected a JSON array`);
  if (value.length > 64) throw new UsageError(`${context}: at most 64 bindings are allowed`);
  return value.map((item, index) => validateBinding(item, `${context}[${index}]`));
}

export function parseBindingSpec(spec: string): Binding {
  const parts = spec.split(":");
  if (parts.length < 4 || parts.length > 5) {
    throw new UsageError(`invalid --binding "${spec}": expected <repo>:<branch>:<target>:<baseSha>[:<pr>]`);
  }
  const [repo, branch, target, baseSha, prText] = parts;
  const value: Record<string, unknown> = { repo, branch, target, baseSha };
  if (prText !== undefined) {
    if (!/^[1-9][0-9]*$/.test(prText)) {
      throw new UsageError(`invalid --binding "${spec}": pr must be a positive integer`);
    }
    value.pr = Number(prText);
  }
  return validateBinding(value, `--binding ${spec}`);
}

export function parseJsonArrayFile(text: string, context: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError(`${context}: invalid JSON`);
  }
  if (!Array.isArray(parsed)) throw new UsageError(`${context}: expected a JSON array`);
  return parsed;
}

export interface FilesToScopesResult {
  scopes: Scope[];
  warnings: string[];
}

/**
 * Convert changed repository-relative paths into literal protocol scopes.
 * Invalid Git paths are skipped with warnings; when more than maxScopes files
 * changed, directory scopes are used where possible to stay within the wire cap.
 */
export function filesToScopes(repo: string, files: string[], maxScopes = 256): FilesToScopesResult {
  const warnings: string[] = [];
  const unique = [...new Set(files)].sort();
  const valid: string[] = [];
  for (const file of unique) {
    if (file.length === 0) continue;
    if (file.length > 512 || !isValidScopePath(file)) {
      warnings.push(`skipped path outside protocol scope syntax: ${JSON.stringify(file.slice(0, 80))}`);
      continue;
    }
    valid.push(file);
  }
  if (valid.length <= maxScopes) {
    return {
      scopes: valid.map((path) => ({ repo, kind: "file", path })),
      warnings,
    };
  }

  const byDir = new Map<string, string[]>();
  const rootFiles: string[] = [];
  for (const file of valid) {
    const dir = posix.dirname(file);
    if (dir === "." || dir === "") {
      rootFiles.push(file);
      continue;
    }
    const list = byDir.get(dir);
    if (list === undefined) byDir.set(dir, [file]);
    else list.push(file);
  }
  const collapsed: Scope[] = [];
  for (const dir of [...byDir.keys()].sort()) {
    const group = byDir.get(dir) ?? [];
    if (group.length === 1) {
      const only = group[0];
      if (!only.includes("/")) rootFiles.push(only);
      else collapsed.push({ repo, kind: "file", path: only });
    } else if (isValidScopePath(dir)) {
      collapsed.push({ repo, kind: "dir", path: dir });
    } else {
      for (const file of group) collapsed.push({ repo, kind: "file", path: file });
    }
  }
  for (const file of rootFiles) collapsed.push({ repo, kind: "file", path: file });
  collapsed.sort((a, b) => scopeKey(a).localeCompare(scopeKey(b)));
  if (collapsed.length <= maxScopes) return { scopes: collapsed, warnings };

  warnings.push(`too many changed paths (${collapsed.length}); truncated to the protocol limit of ${maxScopes} scopes`);
  return { scopes: collapsed.slice(0, maxScopes), warnings };
}

export function unionScopes(...lists: Scope[][]): Scope[] {
  const seen = new Map<string, Scope>();
  for (const list of lists) {
    for (const scope of list) {
      const key = scopeKey(scope);
      if (!seen.has(key)) seen.set(key, scope);
    }
  }
  return [...seen.values()].sort((a, b) => scopeKey(a).localeCompare(scopeKey(b)));
}

export function scopesEqual(a: Scope[], b: Scope[]): boolean {
  if (a.length !== b.length) return false;
  const left = a.map(scopeKey).sort();
  const right = b.map(scopeKey).sort();
  return left.every((value, index) => value === right[index]);
}

export function parseScopesJsonText(text: string, context: string): Scope[] {
  return validateScopes(parseJsonArrayFile(text, context), context);
}

export function escapeForDisplay(value: string): string {
  return JSON.stringify(value);
}

export function isLabel(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 200 && LABEL_RE.test(value);
}
