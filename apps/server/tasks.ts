import { randomUUID } from "node:crypto";
import type { DB } from "../../packages/database/db.ts";
import type { Task, Context, Request, Operation } from "../../packages/protocol/v1.ts";
import { conflicts, dependencies, refresh } from "../../packages/coordination/rules.ts";
import { ensure, fail } from "../../packages/coordination/errors.ts";
import { reconcile } from "../../packages/github/sync.ts";
import { management, sessions, type Actor } from "./access.ts";
import { audit, inbox } from "./events.ts";

export type Call = { [K in Operation]: { op: K; body: Request<K> } }[Operation];
type Contract = Context["contracts"][number];

async function board(db: DB, a: Actor) {
  const people = await sessions(db, a);
  const rows = await db.rows<{
    body: Omit<Task, "sessionId" | "leaseActive" | "blockers">;
    sessionId: string | null;
  }>("SELECT session_id sessionId,body FROM tasks WHERE project_id=? ORDER BY id", a.projectId);
  const tasks: Task[] = rows.map((r) => ({
    ...r.body,
    sessionId: r.sessionId,
    leaseActive: false,
    blockers: [],
  }));
  refresh(tasks, people);
  const repos = (
    await db.rows<{ repo: string }>("SELECT repo FROM repos WHERE project_id=?", a.projectId)
  ).map((r) => r.repo);
  return { sessions: people, tasks, repos };
}

export async function context(db: DB, a: Actor, { include, since }: Request<"get_context">): Promise<Context> {
  const { projectId, name, role, userId, sessionId } = a;
  const wants = (section: NonNullable<typeof include>[number]) => !include || include.includes(section);
  const cutoff = since === undefined ? -Infinity : Date.parse(since);
  const data = wants("tasks") || wants("conflicts") || wants("repos")
    ? await board(db, a)
    : { tasks: [], repos: [], sessions: wants("sessions") ? await sessions(db, a) : [] };
  let tasks = wants("tasks") ? data.tasks : [];
  if (since && tasks.length) {
    // Tasks have no updated_at. Use retained task edits only, never private
    // message activity. Compute leases, blockers and conflicts on the full board.
    const edits = await db.rows<{ subject: string }>(
      `SELECT DISTINCT subject FROM events WHERE project_id=? AND sent_at>?
       AND operation IN ('start_task','claim_task','handoff_task','update_scope',
         'report_progress','set_dependencies','finish_task','record_merge')`,
      projectId, cutoff,
    );
    const changed = new Set(edits.map(e => e.subject));
    tasks = tasks.filter(task => changed.has(task.taskId));
  }
  const members = wants("members") ? await db.rows<Context["members"][number]>(
    "SELECT u.user_id userId,u.login username,m.role FROM members m JOIN github_users u ON m.user_id=u.user_id WHERE u.active=1 AND m.project_id=?",
    projectId,
  ) : [];
  const agents = wants("agents") ? await db.rows<Omit<Context["agents"][number], "revoked"> & { revoked: number }>(
    "SELECT id agentId,user_id userId,device,harness,revoked FROM agents WHERE project_id=?",
    projectId,
  ) : [];
  const contracts = wants("contracts") ? await db.rows<{ body: Contract }>(
    "SELECT body FROM contracts WHERE project_id=?",
    projectId,
  ) : [];
  const { cursor, messages } = await inbox(db, a, wants("messages"));
  return {
    project: { projectId, name, role },
    userId,
    sessionId,
    cursor,
    members,
    tasks,
    repos: wants("repos") ? data.repos : [],
    sessions: wants("sessions") ? data.sessions.filter(s => Date.parse(s.lastSeen) > cutoff) : [],
    messages: messages.filter(m => Date.parse(m.at) > cutoff),
    agents: agents.map((r) => ({ ...r, revoked: !!r.revoked })),
    contracts: contracts.map((r) => r.body),
    conflicts: wants("conflicts") ? conflicts(data.tasks) : [],
  };
}

async function agreement(db: DB, a: Actor, b: Request<"put_contract">) {
  const { projectId, requestId, expectedVersion, ...fields } = b;
  const row = await db.one<{ body: Contract }>(
    "SELECT body FROM contracts WHERE project_id=? AND resource=?",
    projectId,
    b.key,
  );
  ensure(!row || row.body.taskId === b.taskId, "NOT_OWNER");
  ensure((row?.body.version ?? 0) === expectedVersion, "CONFLICT");
  const contract: Contract = { ...fields, version: expectedVersion + 1, sessionId: a.sessionId! };
  const json = JSON.stringify(contract);
  await db.run(
    "INSERT INTO contracts VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE body=?",
    projectId,
    b.key,
    b.taskId,
    json,
    json,
  );
  await audit(db, a, "put_contract", contract.key);
  return contract;
}

function create(b: Request<"start_task">, a: Actor): Task {
  return {
    taskId: randomUUID(),
    title: b.title,
    sessionId: a.sessionId,
    progress: "active",
    note: null,
    result: null,
    planned: b.planned ?? [],
    actual: [],
    bindings: b.bindings ?? [],
    dependsOn: [],
    blockers: [],
    merge: "open",
    checks: "unknown",
    leaseActive: true,
  };
}

export async function coordinate(db: DB, a: Actor, c: Call) {
  const { tasks, sessions, repos } = await board(db, a);
  const b = c.body;
  let t: Task;
  if (c.op === "start_task") {
    t = create(c.body, a);
    tasks.push(t);
  } else {
    ensure("taskId" in b, "INVALID");
    t = tasks.find((t) => t.taskId === b.taskId) ?? fail("NOT_FOUND");
  }
  if (c.op === "check_conflicts") {
    const scopes = c.body.scopes ?? [...t.planned, ...t.actual];
    ensure(
      scopes.every((s) => repos.includes(s.repo)),
      "NOT_FOUND",
    );
    return { conflicts: conflicts(tasks, { ...t, planned: scopes, actual: [], leaseActive: true }) };
  }
  if (c.op === "record_merge") {
    ensure(management(a), "FORBIDDEN");
    ensure(!t.blockers.length, "DEPENDENCY_PENDING");
    ensure(t.progress === "finished" && t.merge !== "merged", "CONFLICT");
    t.merge = "merged";
  } else {
    ensure(t.progress !== "finished", "CONFLICT");
    if (c.op === "claim_task") {
      ensure(!t.leaseActive, "CONFLICT");
      t.sessionId = a.sessionId;
    } else ensure(t.sessionId === a.sessionId, "NOT_OWNER");
    switch (c.op) {
      case "handoff_task":
        if (c.body.toSessionId) {
          const target = c.body.toSessionId;
          ensure(target !== a.sessionId, "INVALID");
          ensure(
            sessions.some((s) => s.sessionId === target && s.online),
            "NOT_FOUND",
          );
        }
        t.sessionId = c.body.toSessionId ?? null;
        t.note = c.body.note;
        break;
      case "update_scope":
        t[c.body.source] = c.body.scopes;
        break;
      case "report_progress":
        t.progress = c.body.progress;
        t.note = c.body.note;
        if (c.body.bindings) t.bindings = c.body.bindings;
        break;
      case "set_dependencies":
        dependencies(tasks, t, c.body.dependsOn);
        break;
      case "put_contract":
        return agreement(db, a, c.body);
      case "finish_task": {
        const { summary, tests, handoff } = c.body;
        t.progress = "finished";
        t.result = { summary, tests, handoff };
        break;
      }
      case "start_task":
      case "claim_task":
        break;
      default:
        fail("INVALID");
    }
  }
  ensure(
    [...t.planned, ...t.actual, ...t.bindings].every((s) => repos.includes(s.repo)),
    "NOT_FOUND",
  );
  refresh(tasks, sessions);
  const collisions = conflicts(tasks, t);
  ensure(!collisions.some((x) => x.level === "exclusive"), "EXCLUSIVE_BUSY");
  const { sessionId, leaseActive, blockers, ...stored } = t;
  const json = JSON.stringify(stored);
  await db.run(
    `INSERT INTO tasks VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE session_id=?,body=?`,
    a.projectId,
    t.taskId,
    sessionId,
    json,
    sessionId,
    json,
  );
  if (["start_task", "report_progress", "finish_task", "record_merge"].includes(c.op)) {
    const changes = await reconcile(db, a.projectId);
    if (changes?.size) {
      for (const row of changes) if (row.taskId === t.taskId) Object.assign(t, row);
      refresh(tasks, sessions);
    }
  }
  await audit(db, a, c.op, t.taskId);
  return { task: t, conflicts: collisions };
}
