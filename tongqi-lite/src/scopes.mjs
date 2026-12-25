import path from "node:path";
import { assert } from "./errors.mjs";
import { SCOPE_KINDS } from "./rules.mjs";

export const MAX_SCOPES = 256;
const CONTROL = /[\x00-\x1f\x7f]/;

/**
 * Validate and normalize one scope. File/dir paths become repo-relative with
 * forward slashes. Absolute file/dir paths inside the current root are
 * converted to relative paths; escaping paths are rejected.
 */
export function normalizeScope(raw, root) {
  assert(
    raw && typeof raw === "object" && !Array.isArray(raw),
    "INVALID_INPUT",
    "每个 scope 必须是对象 {kind, path, symbol?}。",
  );
  const kind = raw.kind;
  assert(
    SCOPE_KINDS.includes(kind),
    "INVALID_INPUT",
    `scope.kind 必须是 ${SCOPE_KINDS.join(" / ")} 之一；收到 ${JSON.stringify(kind)}。`,
  );
  assert(typeof raw.path === "string", "INVALID_INPUT", `scope.path 必须是字符串（kind=${kind}）。`);
  let p = raw.path.trim();
  assert(p.length > 0, "INVALID_INPUT", `scope.path 不能为空（kind=${kind}）。`);
  assert(p.length <= 512, "INVALID_INPUT", `scope.path 最长 512 字符（kind=${kind}）。`);
  assert(!CONTROL.test(p), "INVALID_INPUT", "scope.path 不能含控制字符。");

  if (kind === "file" || kind === "dir") {
    p = p.replace(/\\/g, "/");
    if (root && path.isAbsolute(p)) {
      const rel = path.relative(root, p);
      assert(
        rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel),
        "INVALID_INPUT",
        `scope.path 的绝对路径不在当前工作区 ${root} 内：${raw.path}`,
      );
      p = rel;
      p = p.replace(/\\/g, "/");
    }
    assert(
      !p.startsWith("/") && !/^[A-Za-z]:\//.test(p),
      "INVALID_INPUT",
      `file/dir scope.path 必须是仓库内相对路径（不要以 / 开头）：${raw.path}`,
    );
    if (p.startsWith("./")) p = p.slice(2);
    p = p.replace(/\/{2,}/g, "/");
    if (p.length > 1) p = p.replace(/\/$/, "");
    const segments = p.split("/");
    assert(
      p.length > 0 && p !== "." && !segments.some((s) => s === "" || s === "." || s === ".."),
      "INVALID_INPUT",
      `file/dir scope.path 不能含 .、.. 或空路径段：${JSON.stringify(raw.path)}`,
    );
    assert(p.length <= 512, "INVALID_INPUT", "scope.path 规范化后仍超过 512 字符。");
  } else {
    assert(p.length <= 512, "INVALID_INPUT", "scope.path 最长 512 字符。");
  }

  let symbol;
  if (raw.symbol !== undefined && raw.symbol !== null) {
    assert(typeof raw.symbol === "string", "INVALID_INPUT", "scope.symbol 必须是字符串。");
    symbol = raw.symbol.trim();
    if (symbol.length === 0) symbol = undefined;
    else assert(symbol.length <= 200, "INVALID_INPUT", "scope.symbol 最长 200 字符。");
  }

  const scope = { kind, path: p };
  if (symbol) scope.symbol = symbol;
  return scope;
}

/** Normalize a scope list, de-duplicating identical scopes (same fields as upstream unique). */
export function normalizeScopes(list, root) {
  assert(Array.isArray(list), "INVALID_INPUT", "scopes 必须是数组，元素为 {kind,path,symbol?}。");
  assert(list.length <= MAX_SCOPES, "INVALID_INPUT", `scopes 最多 ${MAX_SCOPES} 项。`);
  const seen = new Set();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    let scope;
    try {
      scope = normalizeScope(raw, root);
    } catch (error) {
      if (error && error.code === "INVALID_INPUT") {
        error.message = `scopes[${i}]: ${error.message}`;
      }
      throw error;
    }
    const key = JSON.stringify(scope);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(scope);
    }
  }
  return out;
}

export function sameScopes(a, b) {
  if (a.length !== b.length) return false;
  return a.every((x, i) => JSON.stringify(x) === JSON.stringify(b[i]));
}
