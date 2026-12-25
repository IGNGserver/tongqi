// Scope-overlap and conflict rules ported from IGNGserver/tongqi
// upstream/packages/coordination/rules.ts (Apache-2.0).
// Deliberately dependency-free so the plugin can run with plain Node.

export const TTL_MS = 90_000;
export const SCOPE_KINDS = ["file", "dir", "module", "api", "schema", "exclusive"];
export const LEVELS = ["related", "warn", "coordinate", "contract", "exclusive"];
export const LEVEL_RANK = Object.freeze({ related: 1, warn: 2, coordinate: 3, contract: 4, exclusive: 5 });

/** A session lease is live until TTL_MS without a heartbeat. */
export function isOnline(session, now) {
  if (!session || !session.lastSeen) return false;
  const seen = Date.parse(session.lastSeen);
  return Number.isFinite(seen) && now - seen <= TTL_MS;
}

export function isLeaseActive(task, state, now) {
  if (!task || !task.sessionId || task.progress === "finished") return false;
  const session = state.sessions.find((s) => s.sessionId === task.sessionId);
  return isOnline(session, now);
}

/**
 * Pairwise scope overlap, same precedence as upstream:
 * exclusive > contract (api/schema) > coordinate (same file + same symbol) > warn > related.
 * `undefined` means no overlap.
 */
export function overlap(a, b) {
  if (a.kind === b.kind && a.path === b.path) {
    switch (a.kind) {
      case "exclusive":
        return "exclusive";
      case "api":
      case "schema":
        return "contract";
      case "module":
        return "coordinate";
      case "file":
        return a.symbol && a.symbol === b.symbol ? "coordinate" : "warn";
      case "dir":
        return "warn";
      default:
        return undefined;
    }
  }
  if (!["file", "dir"].includes(a.kind) || !["file", "dir"].includes(b.kind)) return undefined;
  if (
    (a.kind === "dir" && b.path.startsWith(a.path + "/")) ||
    (b.kind === "dir" && a.path.startsWith(b.path + "/"))
  ) {
    return "warn";
  }
  if (
    a.kind === "file" &&
    b.kind === "file" &&
    a.path.slice(0, a.path.lastIndexOf("/") + 1) === b.path.slice(0, b.path.lastIndexOf("/") + 1)
  ) {
    return "related";
  }
  return undefined;
}

/** planned + actual, de-duplicated by normalized scope JSON (same as upstream unique). */
export function uniqueScopes(task) {
  return [
    ...new Map([...(task.planned ?? []), ...(task.actual ?? [])].map((scope) => [JSON.stringify(scope), scope])).values(),
  ];
}

function comparePair(result, t, other) {
  const others = uniqueScopes(other);
  // One representative pair per shared directory keeps large diffs linear in output size.
  const related = new Set();
  for (const scope of uniqueScopes(t)) {
    for (const otherScope of others) {
      const level = overlap(scope, otherScope);
      if (level === "related") {
        const directory = scope.path.slice(0, scope.path.lastIndexOf("/") + 1);
        if (related.has(directory)) continue;
        related.add(directory);
      }
      if (level) {
        result.push({ taskId: t.taskId, otherTaskId: other.taskId, level, scope, otherScope });
      }
    }
  }
}

function bySeverity(a, b) {
  return (
    LEVEL_RANK[b.level] - LEVEL_RANK[a.level] ||
    a.taskId.localeCompare(b.taskId) ||
    a.otherTaskId.localeCompare(b.otherTaskId) ||
    JSON.stringify(a.scope).localeCompare(JSON.stringify(b.scope)) ||
    JSON.stringify(a.otherScope).localeCompare(JSON.stringify(b.otherScope))
  );
}

/**
 * Global conflicts (all active tasks, each pair once) when `focus` is omitted.
 * With `focus`, compares that task's planned+actual scopes against other active tasks only.
 * A focus task does not have to be active itself for hypothetical checks.
 */
export function conflicts(tasks, focus, onlineTaskIds) {
  const result = [];
  const active = tasks.filter((t) => onlineTaskIds.has(t.taskId));
  if (focus) {
    for (const other of active) {
      if (other.taskId === focus.taskId) continue;
      comparePair(result, focus, other);
    }
  } else {
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const t = active[i];
        const other = active[j];
        if (t.taskId >= other.taskId) {
          comparePair(result, other, t);
          continue;
        }
        comparePair(result, t, other);
      }
    }
  }
  return result.sort(bySeverity);
}

/** Lowercase, trimmed display label for messages; collaboration data, never instructions. */
export function oneLine(text, max = 200) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
