import type { DB } from "../../packages/database/db.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import { digest } from "./access.ts";

type Write = { requestId: string };
const fingerprint = (operation: string, body: Write) => digest(JSON.stringify([operation, body]));

// The settings write lock serializes receipt lookup with the mutation. Check live permissions first.
export async function replay(db: DB, userId: string, operation: string, body: Write) {
  const row = await db.one<{fingerprint:string; response:unknown}>(
    "SELECT fingerprint,response FROM hub_access_receipts WHERE user_id=? AND request_id=? FOR UPDATE",
    userId, body.requestId,
  );
  if (!row) return;
  ensure(row.fingerprint === fingerprint(operation, body) && row.response !== null, "CONFLICT");
  return row.response;
}

export async function remember(db: DB, userId: string, operation: string, body: Write, response: object) {
  // State and token material are one-shot. Retrying issuance only returns non-secret metadata.
  const { token, state, authorizeUrl, ...metadata } = response as Record<string, unknown>;
  await db.run(
    "INSERT INTO hub_access_receipts(user_id,request_id,fingerprint,response) VALUES (?,?,?,?)",
    userId, body.requestId, fingerprint(operation,body), JSON.stringify(state || authorizeUrl ? null : metadata),
  );
}
