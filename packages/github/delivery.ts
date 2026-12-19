import { approvedMember } from "../database/admissions.ts";
import { freshness } from "./directory.ts";
import type { Pool } from "mysql2/promise";
import type { IncomingHttpHeaders } from "node:http";
import { z } from "zod";
import { transaction, type DB } from "../database/db.ts";
import { ensure } from "../coordination/errors.ts";
import { client, verified, type AppConfig, type Link, type Transport } from "./client.ts";
import { localPull } from "./history.ts";
import { ingest, reconcile } from "./sync.ts";
import { verifyDelivery } from "./webhook.ts";

const positive = z.int().positive();
const ref = z.object({ id: positive });
const installation = z.object({ installation: ref });
const source = z.object({ repository: ref.extend({ full_name: z.string(), owner: ref }) });

async function changed(db: DB, l: Link, type: string, now: number) {
  await reconcile(db, l.project_id);
  await db.run(
    `INSERT INTO events(project_id,sent_at,operation,user_id,subject)
    VALUES (?,?,?,?,?)`,
    l.project_id,
    now,
    "github_app." + type,
    l.owner_id,
    l.repo,
  );
}

export async function appDelivery(
  pool: Pool,
  c: AppConfig,
  send: Transport,
  headers: IncomingHttpHeaders,
  body: Buffer,
  clock: () => number,
  onDirectoryEvent: (event: string, delivery: string, fingerprint: string, raw: unknown) => Promise<boolean>,
) {
  const { event, delivery, fingerprint, raw } = verifyDelivery(c.webhookSecret, headers, body);
  if (event === "ping") return { ok: true };
  if (await onDirectoryEvent(event, delivery, fingerprint, raw)) return { ok: true };
  if (!["pull_request", "check_run", "status", "workflow_run"].includes(event)) return { ok: true };
  const {
    installation: { id },
  } = verified(installation, raw);
  const { repository: r } = verified(source, raw);
  const links = await transaction(pool, (db) =>
    db.rows<Link>(
      `SELECT l.* FROM github_app_links l JOIN github_projects g ON g.project_id=l.project_id
      JOIN github_users u ON u.user_id=l.owner_id AND u.active=1
      JOIN members m ON m.user_id=u.user_id AND m.project_id=g.project_id
      ${approvedMember}
      WHERE g.app_id=? AND g.installation_id=? AND g.repo_id=? AND g.account_id=? AND g.repo=?
      AND l.app_id=g.app_id AND l.installation_id=g.installation_id AND l.repo_id=g.repo_id
      AND l.account_id=g.account_id AND l.repo=g.repo AND l.github_user=u.github_id
      AND m.role IN ('admin','owner') AND hp.expires>? AND g.status='active' AND g.checked_at>0 AND g.checked_at>?`,
      c.appId,
      id,
      r.id,
      r.owner.id,
      r.full_name.toLowerCase(),
      clock(),
      clock() - freshness,
    ),
  );
  if (!links.length) return { ok: true };
  if (event === "pull_request") {
    const pr = verified(z.object({ pull_request: z.unknown() }), raw);
    if (!localPull(links[0], pr.pull_request)) return { ok: true };
  }
  // The installation may be shared. Only explicitly verified links receive a copy.
  let failed = false;
  for (const link of links) {
    try {
      await client(c, send).access(link);
      await transaction(pool, async (db) => {
        await db.run("SELECT id FROM projects WHERE id=? FOR UPDATE", link.project_id);
        if (
          !(await db.one(
            "SELECT id FROM github_app_links WHERE project_id=? AND id=?",
            link.project_id,
            link.id,
          ))
        )
          return;
        if (
          !(await db.one(
            `SELECT g.repo_id FROM github_projects g JOIN github_users u ON u.user_id=? AND u.active=1
          ${approvedMember} WHERE hp.expires>? AND g.project_id=? AND g.repo_id=?
          AND g.account_id=? AND g.installation_id=? AND g.repo=? AND g.status='active' AND g.checked_at>0 AND g.checked_at>?`,
            link.owner_id,
            clock(),
            link.project_id,
            link.repo_id,
            link.account_id,
            link.installation_id,
            link.repo,
            clock() - freshness,
          ))
        )
          return;
        const prior = await db.rows<{ fingerprint: string }>(
          `SELECT fingerprint FROM github_app_deliveries
          WHERE link_id=? AND (delivery=? OR fingerprint=?)`,
          link.id,
          delivery,
          fingerprint,
        );
        if (prior.length) {
          ensure(
            prior.every((r) => r.fingerprint === fingerprint),
            "CONFLICT",
          );
          return;
        }
        await db.run("INSERT INTO github_app_deliveries VALUES (?,?,?)", link.id, delivery, fingerprint);
        if (await ingest(db, link.id, link.repo, event, raw, true)) {
          await db.run("UPDATE github_app_links SET revision=revision+1 WHERE id=?", link.id);
          await changed(db, link, event, clock());
        }
      });
    } catch {
      failed = true;
    }
  }
  ensure(!failed, "FORBIDDEN");
  return { ok: true };
}
