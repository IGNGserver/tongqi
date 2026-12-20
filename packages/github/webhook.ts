import { z } from "zod";
import { trustedIdentity } from "../database/admissions.ts";
import { freshness } from "./directory.ts";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { Pool } from "mysql2/promise";
import { ensure, fail } from "../coordination/errors.ts";
import { transaction, type DB } from "../database/db.ts";
import { ingest, reconcile } from "./sync.ts";

// A signed delivery must still be owned by a current repository manager.
// Callers alias github_users as u and github_projects as g.
export const hookManager = `
  LEFT JOIN members m ON m.project_id=g.project_id AND m.user_id=u.user_id
  LEFT JOIN hub_members h ON h.user_id=u.user_id
  JOIN hub_access_settings s ON s.singleton=1
  WHERE (m.role IN ('admin','owner') OR g.account_id=u.github_id)
    AND (h.enabled=1 OR (h.user_id IS NULL AND s.schema_phase='dual_read'
      AND s.legacy_fallback_enabled AND ${trustedIdentity}))`;

export function enabled() {
  return (process.env.TONGQI_HOOK_KEY?.length ?? 0) >= 32;
}
function secret(id: string) {
  ensure(enabled(), "FORBIDDEN");
  return createHmac("sha256", process.env.TONGQI_HOOK_KEY!)
    .update("tongqi/github/v1/" + id)
    .digest("hex");
}
export async function provision(db: DB, project: string, repo: string, userId: string) {
  ensure(await db.one("SELECT repo FROM repos WHERE project_id=? AND repo=?", project, repo), "NOT_FOUND");
  ensure(
    !(await db.one("SELECT id FROM github_app_links WHERE project_id=? AND repo=?", project, repo)),
    "CONFLICT",
  );
  const hookId = randomUUID();
  await db.run("INSERT INTO github_hooks VALUES (?,?,?,?)", hookId, project, repo, userId);
  return { hookId, repo, secret: secret(hookId) };
}

export async function webhook(
  pool: Pool,
  id: string,
  headers: IncomingHttpHeaders,
  body: Buffer,
  clock: () => number,
) {
  const { event, delivery, fingerprint, raw } = verifyDelivery(secret(id), headers, body);
  // Find the lock key outside the transaction so the first consistent read is
  // taken after any in-flight project mutations have committed.
  const route = await transaction(pool, (db) =>
    db.one<{ project_id: string }>("SELECT project_id FROM github_hooks WHERE id=?", id),
  );
  ensure(route, "NOT_FOUND");
  const p = route.project_id;
  return transaction(pool, async (db) => {
    await db.run("SELECT singleton FROM hub_access_settings WHERE singleton=1 FOR SHARE");
    await db.run("SELECT id FROM projects WHERE id=? FOR UPDATE", p);
    const hook = await db.one<{ repo: string; owner_id: string }>(
      "SELECT repo,owner_id FROM github_hooks WHERE project_id=? AND id=? FOR UPDATE",
      p,
      id,
    );
    ensure(hook, "NOT_FOUND");
    const target = await db.one<{ repo_id: number; account_id: number }>(
      `SELECT g.repo_id,g.account_id FROM github_projects g JOIN github_users u ON u.user_id=? AND u.active=1
      ${hookManager} AND g.project_id=? AND g.repo=?
      AND g.status='active' AND g.checked_at>0 AND g.checked_at>?`,
      hook.owner_id,
      p,
      hook.repo,
      clock() - freshness,
    );
    ensure(target, "FORBIDDEN");
    if (event !== "ping") {
      const payload = z
        .object({
          repository: z.object({
            id: z.int().positive(),
            owner: z.object({ id: z.int().positive() }),
          }),
        })
        .safeParse(raw);
      ensure(payload.success, "FORBIDDEN");
      const { id, owner } = payload.data.repository;
      ensure(id === target.repo_id && owner.id === target.account_id, "FORBIDDEN");
    }
    const prior = await db.rows<{ fingerprint: string }>(
      `SELECT fingerprint FROM github_deliveries
      WHERE hook_id=? AND (delivery=? OR fingerprint=?) FOR UPDATE`,
      id,
      delivery,
      fingerprint,
    );
    if (prior.length) {
      ensure(
        prior.every((r) => r.fingerprint === fingerprint),
        "CONFLICT",
      );
      return { ok: true, duplicate: true };
    }
    const applied = await ingest(db, p, hook.repo, event, raw);
    await db.run("INSERT INTO github_deliveries VALUES (?,?,?)", id, delivery, fingerprint);
    if (applied) {
      await reconcile(db, p);
      await db.run(
        `INSERT INTO events(project_id,sent_at,operation,user_id,subject)
        VALUES (?,?,?,?,?)`,
        p,
        clock(),
        "github." + event,
        hook.owner_id,
        hook.repo,
      );
    }
    return { ok: true, applied };
  });
}

export function verifyDelivery(key: string, headers: IncomingHttpHeaders, body: Buffer) {
  const signature = headers["x-hub-signature-256"];
  const event = headers["x-github-event"];
  const delivery = headers["x-github-delivery"];
  ensure(typeof signature === "string" && /^sha256=[a-f0-9]{64}$/.test(signature), "UNAUTHENTICATED");
  const expected = createHmac("sha256", key).update(body).digest();
  ensure(timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex")), "UNAUTHENTICATED");
  ensure(
    typeof event === "string" &&
      /^[a-z_]{1,48}$/.test(event) &&
      typeof delivery === "string" &&
      /^[a-zA-Z0-9_-]{1,80}$/.test(delivery),
    "INVALID",
  );
  const fingerprint = createHash("sha256").update(body).digest("hex");
  let raw: unknown;
  try {
    raw = JSON.parse(body.toString("utf8"));
  } catch {
    fail("INVALID");
  }
  return { event, delivery, fingerprint, raw };
}
