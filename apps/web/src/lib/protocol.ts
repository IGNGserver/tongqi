import type {
  Conflict,
  Context,
  Event,
  Failure,
  Operation,
  Request,
  Response,
  Scope,
  Session,
  Task
} from "@tongqi/protocol/v1";

export type {
  Conflict,
  Context,
  Event,
  Failure,
  Operation,
  Request,
  Response,
  Scope,
  Session,
  Task
};

export type Project = Context["project"];
export type Role = Project["role"];
export type AssignableRole = Exclude<Role, "owner">;
export type Member = Context["members"][number];
export type Agent = Context["agents"][number];
export type Binding = Task["bindings"][number];
export type Contract = Context["contracts"][number];
export type Message = Context["messages"][number];
export type MessageKind = Message["kind"];
export type TaskProgress = Task["progress"];
export type EditableProgress = Exclude<TaskProgress, "finished">;
export type MergeState = Task["merge"];
export type CheckState = Task["checks"];
export type ConflictLevel = Conflict["level"];
export type ScopeKind = Scope["kind"];
export type ErrorCode = Failure["error"]["code"];

export const USERNAME_RE = /^[a-z][a-z0-9_-]{2,39}$/;
export const REPO_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
export const SCOPE_PATH_RE =
  /^(?!\/)(?!.*\/\/)(?!.*\/$)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\\\x00-\x1f]+$/;
export const BASE_SHA_RE = /^[a-f0-9]{7,64}$/;

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

export const SCOPE_KINDS: readonly ScopeKind[] = [
  "file",
  "dir",
  "module",
  "api",
  "schema",
  "exclusive"
];

export const EDITABLE_PROGRESS_STATES: readonly EditableProgress[] = [
  "active",
  "testing",
  "blocked",
  "review"
];

export const ALL_PROGRESS_STATES: readonly TaskProgress[] = [
  "active",
  "testing",
  "blocked",
  "review",
  "finished"
];

export const CONFLICT_LEVELS: readonly ConflictLevel[] = [
  "exclusive",
  "contract",
  "coordinate",
  "warn",
  "related"
];

export const MESSAGE_KINDS: readonly MessageKind[] = [
  "fyi",
  "ask",
  "reply",
  "decision"
];

export function validateUsername(value: string): string | null {
  if (!USERNAME_RE.test(value)) {
    return "用户名须为 3-40 位，以小写字母开头，仅含小写字母、数字、_ 或 -";
  }
  return null;
}

export function validatePassword(value: string): string | null {
  if (value.length < PASSWORD_MIN || value.length > PASSWORD_MAX) {
    return `密码长度须在 ${PASSWORD_MIN}-${PASSWORD_MAX} 位之间`;
  }
  return null;
}

export function validateRepo(value: string): string | null {
  if (value.length > 160 || !REPO_RE.test(value)) {
    return "仓库名须为小写 owner/repo 格式（仅允许 a-z、0-9、_、.、-）";
  }
  return null;
}

export function validateScopePath(value: string): string | null {
  if (value.length < 1 || value.length > 512) {
    return "路径或资源名长度须在 1-512 字符之间";
  }
  if (!SCOPE_PATH_RE.test(value)) {
    return "请填写项目内的相对路径，例如 src/api/list.ts（不要以 / 开头或结尾，也不能包含 .. 或反斜杠）";
  }
  return null;
}

export function validateBaseSha(value: string): string | null {
  if (!BASE_SHA_RE.test(value)) {
    return "请填写 7–64 位的小写 Git 提交编号（如 abc1234）";
  }
  return null;
}

export function validateScope(scope: Scope): string | null {
  const repoErr = validateRepo(scope.repo);
  if (repoErr) return repoErr;
  if (!SCOPE_KINDS.includes(scope.kind)) return "无效的范围类型";
  const pathErr = validateScopePath(scope.path);
  if (pathErr) return pathErr;
  if (scope.symbol !== undefined && (scope.symbol.trim().length < 1 || scope.symbol.trim().length > 200)) {
    return "模块或函数名长度须在 1–200 字符之间";
  }
  return null;
}

export function validateBinding(binding: Binding): string | null {
  const repoErr = validateRepo(binding.repo);
  if (repoErr) return repoErr;
  if (binding.branch.trim().length < 1 || binding.branch.trim().length > 200) {
    return "分支名不能为空且不超过 200 字符";
  }
  if (binding.target.trim().length < 1 || binding.target.trim().length > 200) {
    return "目标分支不能为空且不超过 200 字符";
  }
  const shaErr = validateBaseSha(binding.baseSha);
  if (shaErr) return shaErr;
  if (binding.pr !== undefined && (!Number.isInteger(binding.pr) || binding.pr <= 0)) {
    return "PR 编号须为正整数";
  }
  return null;
}
