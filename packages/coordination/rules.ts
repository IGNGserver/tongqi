import type { Task, Conflict, Scope, Session } from "../protocol/v1.ts";
import { ensure } from "./errors.ts";

export const ttl = 90_000;
export function refresh(tasks: Task[], sessions: Session[]) {
  const online = new Set(sessions.filter((s) => s.online).map((s) => s.sessionId));
  const merged = new Set(tasks.filter((t) => t.merge === "merged").map((t) => t.taskId));
  for (const t of tasks) {
    t.leaseActive = !!t.sessionId && online.has(t.sessionId) && t.progress !== "finished";
    t.blockers = t.dependsOn.filter((id) => !merged.has(id));
    if (t.merge !== "merged") t.merge = t.blockers.length ? "waiting" : "open";
  }
}

export function dependencies(tasks: Task[], task: Task, ids: string[]) {
  const graph = new Map(tasks.map((t) => [t.taskId, t.dependsOn]));
  const seen = new Set<string>();
  const stack = [...ids];
  while (stack.length) {
    const id = stack.pop()!;
    ensure(id !== task.taskId, "CYCLE");
    if (seen.has(id)) continue;
    const parents = graph.get(id);
    ensure(parents, "NOT_FOUND");
    seen.add(id);
    stack.push(...parents);
  }
  task.dependsOn = [...new Set(ids)];
}

export function overlap(a: Scope, b: Scope): Conflict["level"] | undefined {
  if (a.repo !== b.repo) return;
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
    }
  }
  if (!["file", "dir"].includes(a.kind) || !["file", "dir"].includes(b.kind)) return;
  if (
    (a.kind === "dir" && b.path.startsWith(a.path + "/")) ||
    (b.kind === "dir" && a.path.startsWith(b.path + "/"))
  )
    return "warn";
  if (
    a.kind === "file" &&
    b.kind === "file" &&
    a.path.slice(0, a.path.lastIndexOf("/") + 1) === b.path.slice(0, b.path.lastIndexOf("/") + 1)
  )
    return "related";
}

function unique(task: Task) {
  return [...new Map([...task.planned, ...task.actual].map((s) => [JSON.stringify(s), s])).values()];
}

export function conflicts(tasks: Task[], focus?: Task): Conflict[] {
  const result: Conflict[] = [];
  const active = tasks.filter((t) => t.leaseActive);
  for (const t of focus ? [focus] : active) {
    if (!t.leaseActive) continue;
    for (const other of active) {
      if (focus ? t.taskId === other.taskId : t.taskId >= other.taskId) continue;
      const others = unique(other);
      // One representative pair per shared directory keeps large diffs linear in output size.
      const related = new Set<string>();
      for (const scope of unique(t)) {
        for (const otherScope of others) {
          const level = overlap(scope, otherScope);
          if (level === "related") {
            const directory = scope.repo + "/" + scope.path.slice(0, scope.path.lastIndexOf("/") + 1);
            if (related.has(directory)) continue;
            related.add(directory);
          }
          if (level) result.push({ taskId: t.taskId, otherTaskId: other.taskId, level, scope, otherScope });
        }
      }
    }
  }
  return result;
}
