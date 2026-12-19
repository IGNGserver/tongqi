import { type DB } from "../../packages/database/db.ts";
import { ensure } from "../../packages/coordination/errors.ts";

export function days(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 0 || value > 36500) throw Error("Invalid " + name);
  return value * 86_400_000;
}

// Refreshing an operator session must not extend the life of an unconfirmed
// App. An installed App is permanent and independent of the operator token.
export async function expireSetup(db: DB, now: number) {
  await db.run(
    `UPDATE hub_setup SET stage='expired',sealed=NULL,pending_until=NULL,origin=NULL,
      operator_tag=NULL,binding=NULL,expires=NULL,nonce=NULL,deadline=NULL
     WHERE singleton=1 AND stage='pending' AND pending_until<=?`,
    now,
  );
  await db.run(
    `UPDATE hub_setup SET operator_tag=NULL,binding=NULL,expires=NULL,nonce=NULL,deadline=NULL
     WHERE singleton=1 AND expires<=?`,
    now,
  );
  await db.run("UPDATE hub_setup SET nonce=NULL,deadline=NULL WHERE singleton=1 AND deadline<=?", now);
}

// Expired and revoked credentials can never replay a receipt. Live credentials keep
// their full idempotency history. Conversation/decision records are never pruned here.
export async function maintain(db: DB, now: number, retention: number) {
  await expireSetup(db, now);
  await db.run(
    `DELETE c FROM credentials c JOIN login_grants g ON g.digest=c.digest
    WHERE g.expires<=?`,
    now,
  );
  await db.run(
    `DELETE r FROM receipts r LEFT JOIN credentials c ON r.digest=c.digest WHERE c.digest IS NULL`,
  );
  await db.run("DELETE FROM github_app_states WHERE expires<=?", now);
  await db.run("DELETE FROM github_login_states WHERE expires<=?", now);
  await db.run("DELETE FROM github_cli_codes WHERE expires<=?", now);
  if (retention) await db.run(`DELETE FROM events WHERE sent_at<? AND message IS NULL`, now - retention);
}

export async function logout(db: DB, key: string) {
  const user = await db.one(
    "SELECT user_id FROM credentials WHERE digest=? AND project_id IS NULL FOR UPDATE",
    key,
  );
  ensure(user, "UNAUTHENTICATED");
  await db.run(
    `DELETE c FROM credentials c JOIN login_grants g ON g.digest=c.digest WHERE g.parent_digest=?`,
    key,
  );
  return { ok: true };
}
