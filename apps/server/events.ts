import { randomUUID } from "node:crypto";
import type { DB } from "../../packages/database/db.ts";
import type { Context, Event, Request, Operation } from "../../packages/protocol/v1.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import type { Actor } from "./access.ts";

type Message = Context["messages"][number];
const visible = "project_id=? AND (recipient IS NULL OR recipient=? OR session_id=?)";
const audience = (a: Actor) => [a.projectId, a.sessionId, a.sessionId];
export async function audit(db: DB, a: Actor, type: Operation, subject: string, message?: Message) {
  await db.run(
    `INSERT INTO events(project_id,sent_at,operation,user_id,session_id,subject,recipient,message)
    VALUES (?,?,?,?,?,?,?,?)`,
    a.projectId,
    a.now,
    type,
    a.userId,
    a.sessionId,
    subject,
    message?.toSessionId ?? null,
    message ? JSON.stringify(message) : null,
  );
}

export async function updates(db: DB, a: Actor, after: number) {
  const rows = await db.rows<Omit<Event, "at" | "message"> & { sent: number; message: Message | null }>(
    `SELECT seq AS \`cursor\`,project_id projectId,sent_at sent,operation type,user_id userId,
     session_id sessionId,subject,message FROM events WHERE ${visible} AND seq>? ORDER BY seq LIMIT 101`,
    ...audience(a),
    after,
  );
  const events: Event[] = rows.slice(0, 100).map(({ sent, message, ...e }) => ({
    ...e,
    at: new Date(sent).toISOString(),
    ...(message ? { message: forReader(message, a) } : {}),
  }));
  return { events, cursor: events.at(-1)?.cursor ?? after, more: rows.length > 100 };
}

function forReader(message: Message, a: Actor) {
  return { ...message, needsReply: message.kind === "ask" && message.toSessionId === a.sessionId };
}

export async function inbox(db: DB, a: Actor, includeMessages = true) {
  const rows = includeMessages ? await db.rows<{ message: Message }>(
    `SELECT message FROM events WHERE ${visible} AND message IS NOT NULL ORDER BY seq DESC LIMIT 100`,
    ...audience(a),
  ) : [];
  const answered = new Set(rows.map((r) => r.message.replyTo));
  const messages = rows.reverse().map(({ message }) => {
    const m = forReader(message, a);
    if (answered.has(m.messageId)) m.needsReply = false;
    return m;
  });
  const last = await db.one<{ seq: number }>(
    `SELECT seq FROM events WHERE ${visible} ORDER BY seq DESC LIMIT 1`,
    ...audience(a),
  );
  return { cursor: last?.seq ?? 0, messages };
}

export async function send(db: DB, a: Actor, b: Request<"send_message">) {
  const { kind, toSessionId, taskId, replyTo, text } = b;
  ensure(a.sessionId, "FORBIDDEN");
  if (taskId)
    ensure(
      await db.one("SELECT id FROM tasks WHERE project_id=? AND id=?", a.projectId, taskId),
      "NOT_FOUND",
    );
  if (toSessionId) {
    ensure(toSessionId !== a.sessionId, "INVALID");
    ensure(
      await db.one(
        `SELECT c.session_id FROM credentials c LEFT JOIN login_grants g ON g.digest=c.digest
          WHERE c.project_id=? AND c.session_id=? AND (c.agent_id IS NOT NULL OR g.expires>?)`,
        a.projectId,
        toSessionId,
        a.now,
      ),
      "NOT_FOUND",
    );
  }
  if (kind === "ask") ensure(toSessionId, "INVALID");
  if (kind === "decision") ensure(taskId && !toSessionId, "INVALID");
  if (kind === "reply") {
    ensure(replyTo && toSessionId, "INVALID");
    const ask = await db.one<{ message: Message }>(
      `SELECT message FROM events WHERE project_id=? AND subject=?
      AND recipient=? AND session_id=? AND operation='send_message'`,
      a.projectId,
      replyTo,
      a.sessionId,
      toSessionId,
    );
    ensure(ask?.message.kind === "ask", "NOT_FOUND");
    ensure(ask.message.taskId === (taskId ?? null), "INVALID");
    ensure(
      !(await db.one(
        `SELECT seq FROM events WHERE project_id=? AND message->>'$.replyTo'=?`,
        a.projectId,
        replyTo,
      )),
      "CONFLICT",
    );
  } else ensure(!replyTo, "INVALID");
  const m: Message = {
    messageId: randomUUID(),
    sessionId: a.sessionId,
    toSessionId: toSessionId ?? null,
    taskId: taskId ?? null,
    kind,
    replyTo: replyTo ?? null,
    text,
    needsReply: false,
    at: new Date(a.now).toISOString(),
  };
  await audit(db, a, "send_message", m.messageId, m);
  return m;
}
