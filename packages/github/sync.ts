import { createHash } from "node:crypto";
import { z } from "zod";
import type { DB } from "../database/db.ts";
import type { Task } from "../protocol/v1.ts";
import { ensure } from "../coordination/errors.ts";

export type Pull = {
  repo: string;
  pr: number;
  branch: string;
  target: string;
  sha: string;
  state: "open" | "closed" | "merged";
  updated: number;
};
export type Check = {
  repo: string;
  sha: string;
  status: Task["checks"];
  updated: number;
  run_id: number;
  source: string;
};
const timestamp = z.iso.datetime({ offset: true }).transform((t) => Date.parse(t));
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const name = z.string().min(1).max(200);
const number = z.int().positive();
const repository = z.object({ full_name: name.transform((r) => r.toLowerCase()) });
const pull = z.object({
  number,
  pull_request: z.object({
    updated_at: timestamp,
    merged: z.boolean(),
    state: z.enum(["open", "closed"]),
    head: z.object({ ref: name, sha, repo: repository.nullable() }),
    base: z.object({ ref: name }),
  }),
});
const status = z.object({
  id: number,
  sha,
  updated_at: timestamp,
  context: name,
  state: z.enum(["success", "pending", "error", "failure"]),
});
const run = z.object({
  id: number,
  head_sha: sha,
  status: name,
  conclusion: name.nullable(),
  updated_at: timestamp.optional(),
  started_at: timestamp.nullish(),
  completed_at: timestamp.nullish(),
});
const checkRun = run.extend({ name, app: z.object({ id: number }) });
const workflowRun = run.extend({ workflow_id: number });
const format = z.object({ repository });
const supported = ["ping", "pull_request", "status", "check_run", "workflow_run"];

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  ensure(result.success, "INVALID");
  return result.data;
}

function readCheck(type: string, raw: unknown, app: boolean): Check {
  const {
    repository: { full_name: repo },
  } = parse(format, raw);
  let key: string, state: Task["checks"], head: string, updated: number, run_id: number;
  if (type === "status") {
    const s = parse(status, raw);
    key = "status:" + s.context;
    state = s.state === "success" ? "passed" : s.state === "pending" ? "pending" : "failed";
    head = s.sha;
    updated = s.updated_at;
    run_id = s.id;
  } else {
    const r =
      type === "workflow_run"
        ? parse(z.object({ workflow_run: workflowRun }), raw).workflow_run
        : parse(z.object({ check_run: checkRun }), raw).check_run;
    key = "workflow_id" in r ? "workflow:" + r.workflow_id : "check:" + r.app.id + ":" + r.name;
    head = r.head_sha;
    state =
      r.status !== "completed"
        ? "pending"
        : ["success", "skipped", "neutral"].includes(r.conclusion ?? "")
          ? "passed"
          : "failed";
    if (app && r.status === "completed" && [null, "skipped", "neutral"].includes(r.conclusion))
      state = "unknown";
    updated = r.completed_at ?? r.updated_at ?? r.started_at ?? 0;
    run_id = r.id;
  }
  return {
    repo,
    sha: head,
    run_id,
    updated,
    status: state,
    source: createHash("sha256").update(key).digest("hex"),
  };
}

export async function ingest(db: DB, p: string, repo: string, type: string, raw: unknown, app = false) {
  const pulls = app ? "github_app_pulls" : "github_pulls";
  const checks = app ? "github_app_checks" : "github_checks";
  const scope = app ? "link_id" : "project_id";
  ensure(parse(format, raw).repository.full_name === repo, "FORBIDDEN");
  if (type === "ping" || !supported.includes(type)) return false;
  if (type === "pull_request") {
    const { number: pr, pull_request: r } = parse(pull, raw);
    // v1 bindings have no fork owner. Do not equate fork branches with local ones.
    if (r.head.repo?.full_name !== repo) return false;
    const prev = await db.one<Pull>(
      `SELECT * FROM ${pulls} WHERE ${scope}=? AND repo=? AND pr=?`,
      p,
      repo,
      pr,
    );
    if (prev && (prev.state === "merged" || prev.updated > r.updated_at)) return false;
    const data = [r.head.ref, r.base.ref, r.head.sha, r.merged ? "merged" : r.state, r.updated_at];
    await db.run(
      `INSERT INTO ${pulls} VALUES (?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE branch=?,target=?,sha=?,state=?,updated=?`,
      p,
      repo,
      pr,
      ...data,
      ...data,
    );
  } else {
    const c = readCheck(type, raw, app);
    const key = [p, repo, c.sha, c.source];
    const prev = await db.one<Check>(
      `SELECT * FROM ${checks} WHERE ${scope}=? AND repo=? AND sha=? AND source=?`,
      ...key,
    );
    if (
      prev &&
      (prev.run_id > c.run_id ||
        (prev.run_id === c.run_id &&
          (prev.updated > c.updated ||
            (prev.updated === c.updated && prev.status !== "pending" && c.status === "pending"))))
    )
      return false;
    const values = [c.status, c.updated, c.run_id];
    await db.run(
      `INSERT INTO ${checks} VALUES (?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE status=?,updated=?,run_id=?`,
      ...key,
      ...values,
      ...values,
    );
  }
  return true;
}

export function checkState(checks: Check[], pull: Pull): Task["checks"] {
  const items = checks.filter((c) => c.repo === pull.repo && c.sha === pull.sha).map((c) => c.status);
  return items.includes("failed")
    ? "failed"
    : items.includes("pending")
      ? "pending"
      : items.includes("passed")
        ? "passed"
        : "unknown";
}

export async function published(db: DB, p: string) {
  // While opted in, only the verified App connection feeds this repository.
  const pulls = await db.rows<Pull>(
    `SELECT r.repo,r.pr,r.branch,r.target,r.sha,r.state,r.updated
    FROM github_pulls r LEFT JOIN github_app_links l ON l.project_id=r.project_id AND l.repo=r.repo
    WHERE r.project_id=? AND l.id IS NULL UNION ALL
    SELECT r.repo,r.pr,r.branch,r.target,r.sha,r.state,r.updated FROM github_app_pulls r
    JOIN github_app_links l ON l.id=r.link_id WHERE l.project_id=? ORDER BY pr DESC`,
    p,
    p,
  );
  const checks = await db.rows<Check>(
    `SELECT DISTINCT c.repo,c.sha,c.status FROM github_checks c
    JOIN github_pulls r ON c.project_id=r.project_id AND c.repo=r.repo AND c.sha=r.sha
    LEFT JOIN github_app_links l ON l.project_id=c.project_id AND l.repo=c.repo
    WHERE c.project_id=? AND l.id IS NULL UNION ALL
    SELECT DISTINCT c.repo,c.sha,c.status FROM github_app_checks c
    JOIN github_app_links l ON c.link_id=l.id
    JOIN github_app_pulls r ON r.link_id=l.id AND c.sha=r.sha WHERE l.project_id=?`,
    p,
    p,
  );
  return { pulls, checks };
}

type Stored = Omit<Task, "leaseActive" | "sessionId" | "blockers">;

// Called under the same project lock as task changes or webhook delivery. External facts
// do not create tasks, execute merges, bypass dependency order or finish development.
export async function reconcile(db: DB, p: string) {
  const { pulls, checks } = await published(db, p);
  const rows = await db.rows<{ body: Stored }>("SELECT body FROM tasks WHERE project_id=?", p);
  const merged = new Set(rows.filter((r) => r.body.merge === "merged").map((r) => r.body.taskId));
  const pending: Stored[] = [];
  const changed = new Set<Stored>();
  for (const { body: t } of rows) {
    if (!t.bindings.length) {
      if (t.checks !== "unknown") {
        t.checks = "unknown";
        changed.add(t);
      }
      continue;
    }
    const matches = t.bindings.map((b) => {
      const match = pulls.find(
        (r) =>
          r.repo === b.repo &&
          r.branch === b.branch &&
          r.target === b.target &&
          (b.pr !== undefined ? b.pr === r.pr : !merged.has(t.taskId) && r.state === "open"),
      );
      if (match && !b.pr) {
        b.pr = match.pr;
        changed.add(t);
      }
      return match;
    });
    const states = matches.map((r) => (r ? checkState(checks, r) : "unknown"));
    const next = states.includes("failed")
      ? "failed"
      : states.includes("pending")
        ? "pending"
        : states.includes("unknown")
          ? "unknown"
          : "passed";
    if (t.checks !== next) {
      t.checks = next;
      changed.add(t);
    }
    if (t.progress === "finished" && matches.every((r) => r?.state === "merged")) pending.push(t);
  }
  let advanced = true;
  while (advanced) {
    advanced = false;
    for (const t of pending)
      if (!merged.has(t.taskId) && t.dependsOn.every((id) => merged.has(id))) {
        merged.add(t.taskId);
        t.merge = "merged";
        changed.add(t);
        advanced = true;
      }
  }
  for (const t of changed)
    await db.run("UPDATE tasks SET body=? WHERE project_id=? AND id=?", JSON.stringify(t), p, t.taskId);
  return changed;
}
