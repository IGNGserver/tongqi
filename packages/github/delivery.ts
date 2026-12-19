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
  let links = await transaction(pool, (db) =>
    db.rows<Link>("SELECT * FROM github_app_links WHERE app_id=? AND installation_id=?", c.appId, id),
  );
  const { repository: r } = verified(source, raw);
  links = links.filter(
    (l) => l.repo_id === r.id && l.account_id === r.owner.id && l.repo === r.full_name.toLowerCase(),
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
            `SELECT repo_id FROM github_projects WHERE project_id=? AND repo_id=?
          AND account_id=? AND installation_id=? AND repo=? AND status='active' AND checked_at>?`,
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
