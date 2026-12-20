import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { z } from "zod";
import { ensure } from "../../packages/coordination/errors.ts";
import { transaction, type DB } from "../../packages/database/db.ts";
import { begin, type AppConfig, type Transport } from "../../packages/github/client.ts";
import {
  convert,
  credentials,
  manifest,
  registration,
  verifyOwner,
  type Registration,
} from "../../packages/github/manifest.ts";
import { digest, grantLogin, securityLog } from "./access.ts";
import type { Integration } from "./github.ts";
import { bindGithubUser } from "./identity.ts";
import { expireSetup } from "./lifecycle.ts";

type Row = {
  stage: "empty" | "external" | "pending" | "expired" | "installed";
  sealed: string | null;
  pending_until: number | null;
  origin: string | null;
  operator_tag: string | null;
  binding: string | null;
  expires: number | null;
  nonce: string | null;
  deadline: number | null;
};

const sessionLifetime = 30 * 60_000;
const challengeLifetime = 10 * 60_000;
const pendingLifetime = 24 * 60 * 60_000;
const random = () => randomBytes(32).toString("base64url");
const hex = /^[a-f0-9]{64}$/i;
const id = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const session = z.strictObject({ binding: id });
const challenge = session.extend({ state: id });
const callback = challenge.extend({
  code: z.string().regex(/^[a-zA-Z0-9_-]{1,512}$/),
});

function seal(key: Buffer, app: Registration, origin: string, stage: "pending" | "installed") {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("tongqi.github.v1/" + stage + "/" + origin));
  const data = cipher.update(JSON.stringify(app));
  return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString("base64");
}

function unseal(key: Buffer, row: Row) {
  try {
    const data = Buffer.from(row.sealed!, "base64");
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from("tongqi.github.v1/" + row.stage + "/" + row.origin));
    cipher.setAuthTag(data.subarray(-16));
    const raw = Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
    return registration.parse(JSON.parse(raw.toString()));
  } catch {
    throw Error("Cannot open GitHub App configuration. Check TONGQI_SETUP_KEY and the database backup");
  }
}

function describe(app: Registration, until: number) {
  return {
    slug: app.slug,
    login: app.owner.login,
    githubId: app.owner.id,
    expiresAt: new Date(until).toISOString(),
  };
}

async function read(db: DB, lock = false) {
  const row = await db.one<Row>("SELECT * FROM hub_setup WHERE singleton=1" + (lock ? " FOR UPDATE" : ""));
  ensure(row, "INTERNAL");
  return row;
}

async function existing(db: DB) {
  return db.one(`SELECT 1 WHERE EXISTS (SELECT 1 FROM users)
    OR EXISTS (SELECT 1 FROM projects) OR EXISTS (SELECT 1 FROM github_hub_admin)
    OR EXISTS (SELECT 1 FROM hub_users) OR EXISTS (SELECT 1 FROM hub_repositories)`);
}

// No setup operation is a project operation, a normal login or an MCP tool.
// The only route out of 'pending' with an active integration is verified OAuth.
export async function setup(
  pool: Pool,
  clock: () => number,
  send: Transport,
  env: NodeJS.ProcessEnv,
  external?: AppConfig,
) {
  const token = env.TONGQI_SETUP_TOKEN ?? "";
  const rawKey = env.TONGQI_SETUP_KEY ?? "";
  const key = Buffer.from(hex.test(rawKey) ? rawKey : "", "hex");
  const enabled = key.length === 32 && hex.test(token) && token.toLowerCase() !== rawKey.toLowerCase();
  const tokenDigest = Buffer.from(digest(token), "hex");
  // Persist a keyed tag only while an installation session exists. A restart
  // with a removed or rotated token must revoke it even if that token returns.
  const operatorTag = enabled
    ? createHmac("sha256", key).update("setup/operator/").update(tokenDigest).digest("hex")
    : null;
  const hashBinding = (value: string) => createHmac("sha256", tokenDigest).update(value).digest("hex");
  let integration: Integration | undefined;

  function load(row: Row) {
    if (row.stage === "installed") {
      integration = { config: credentials(unseal(key, row), row.origin!), send };
    }
    return integration;
  }

  async function revoke(db: DB) {
    await db.run(
      "UPDATE hub_setup SET operator_tag=NULL,binding=NULL,expires=NULL,nonce=NULL,deadline=NULL WHERE singleton=1",
    );
  }

  await transaction(pool, async (db) => {
    await expireSetup(db, clock());
    const row = await read(db, true);
    if (external) {
      if (row.stage === "pending" || row.stage === "installed")
        throw Error("Cannot combine TONGQI_GH_CONFIG with a wizard registration");
      // A missing secret mount on a later restart must never reopen setup.
      await revoke(db);
      await db.run("UPDATE hub_setup SET stage='external',origin=NULL WHERE singleton=1");
      integration = { config: external, send };
    } else {
      load(row);
      if (row.stage === "pending") unseal(key, row);
      if (row.binding && (!operatorTag || row.operator_tag !== operatorTag)) await revoke(db);
    }
    const appId = integration?.config.appId ?? 0;
    if (
      await db.one(
        `SELECT 1 FROM github_projects WHERE app_id<>?
       UNION ALL SELECT 1 FROM hub_repositories r JOIN hub_access_settings s ON s.singleton=1
       WHERE r.app_id<>? AND s.schema_phase<>'new_only' LIMIT 1`,
        appId,
        appId,
      )
    )
      throw Error("GitHub App does not match site approvals");
  });

  async function active() {
    // Another server sharing the database may have just completed setup.
    return integration ?? load(await transaction(pool, (db) => read(db)));
  }

  async function request(action: string, raw: unknown, origin: string) {
    const secure = origin.startsWith("https://") && origin.length <= 512 && new URL(origin).origin === origin;
    if (action === "status") {
      ensure(z.strictObject({}).safeParse(raw).success, "INVALID");
      if (integration) return { phase: "configured" };
      const status = await transaction(pool, async (db) => {
        const row = await read(db);
        if (load(row)) return { phase: "configured" };
        if (row.stage === "external" || (await existing(db))) return { phase: "locked", reason: "existing" };
      });
      if (status) return status;
      if (!enabled) return { phase: "locked", reason: "keys" };
      if (!secure) return { phase: "locked", reason: "https" };
      return { phase: "setup" };
    }

    ensure(!integration, "CONFLICT");
    ensure(enabled && secure, "FORBIDDEN");
    if (action === "unlock") {
      const input = z.strictObject({ token: z.string().regex(hex) }).safeParse(raw);
      ensure(
        input.success && timingSafeEqual(Buffer.from(digest(input.data.token), "hex"), tokenDigest),
        "UNAUTHENTICATED",
      );
      const binding = random();
      return transaction(pool, async (db) => {
        const now = clock();
        await expireSetup(db, now);
        const row = await read(db, true);
        ensure(["empty", "expired", "pending"].includes(row.stage), "CONFLICT");
        ensure(!(await existing(db)), "CONFLICT");
        ensure(row.stage !== "pending" || row.origin === origin, "CONFLICT");
        const app = row.stage === "pending" ? describe(unseal(key, row), row.pending_until!) : null;
        await db.run(
          `UPDATE hub_setup SET stage=?,origin=?,operator_tag=?,binding=?,expires=?,nonce=NULL,deadline=NULL
           WHERE singleton=1`,
          app ? "pending" : "empty",
          origin,
          operatorTag,
          hashBinding(binding),
          now + sessionLifetime,
        );
        return { binding, app, ...(row.stage === "expired" ? { expired: true } : {}) };
      });
    }

    const exchange = action === "convert" || action === "finish";
    const proof = exchange ? callback.safeParse(raw) : null;
    const stop = action === "stop" ? challenge.safeParse(raw) : null;
    const input = proof ?? stop ?? session.safeParse(raw);
    ensure(input.success, "INVALID");
    const binding = hashBinding(input.data.binding);
    async function locked(db: DB) {
      const row = await read(db, true);
      ensure(row.stage !== "installed" && row.stage !== "external", "CONFLICT");
      const now = clock();
      ensure(
        row.origin === origin &&
          row.operator_tag === operatorTag &&
          row.binding === binding &&
          row.expires !== null &&
          row.expires > now,
        "UNAUTHENTICATED",
      );
      if (row.stage === "pending") ensure(row.pending_until && row.pending_until > now, "UNAUTHENTICATED");
      return row;
    }

    if (stop?.success) {
      return transaction(pool, async (db) => {
        const row = await locked(db);
        // A delayed cancellation must not invalidate a newer popup.
        if (row.nonce === digest(stop.data.state))
          await db.run("UPDATE hub_setup SET nonce=NULL,deadline=NULL WHERE singleton=1");
        return { ok: true };
      });
    }
    if (action === "cancel") {
      return transaction(pool, async (db) => {
        await locked(db);
        await revoke(db);
        return { ok: true };
      });
    }
    if (action === "reset") {
      return transaction(pool, async (db) => {
        await locked(db);
        await db.run(
          `UPDATE hub_setup SET stage='empty',sealed=NULL,pending_until=NULL,
            nonce=NULL,deadline=NULL WHERE singleton=1`,
        );
        return { ok: true };
      });
    }
    if (action === "manifest" || action === "authorize") {
      return transaction(pool, async (db) => {
        const row = await locked(db);
        ensure(row.stage === (action === "manifest" ? "empty" : "pending"), "CONFLICT");
        const start =
          action === "manifest"
            ? { state: random(), manifest: manifest(origin) }
            : begin(credentials(unseal(key, row), origin));
        const now = clock();
        const deadline = Math.min(now + challengeLifetime, row.expires!, row.pending_until ?? Infinity);
        ensure(deadline > now, "UNAUTHENTICATED");
        await db.run(
          "UPDATE hub_setup SET nonce=?,deadline=? WHERE singleton=1",
          digest(start.state),
          deadline,
        );
        return { ...start, validForMs: deadline - now };
      });
    }

    ensure(proof?.success, "NOT_FOUND");
    const { state, code } = proof.data;
    // Consume the challenge before any network call. A new challenge, reset or
    // unlock also invalidates a response already in flight, across processes.
    const attempt = digest(random());
    const row = await transaction(pool, async (db) => {
      const current = await locked(db);
      ensure(current.stage === (action === "convert" ? "empty" : "pending"), "CONFLICT");
      ensure(current.nonce === digest(state) && current.deadline! > clock(), "CONFLICT");
      await db.run("UPDATE hub_setup SET nonce=? WHERE singleton=1", attempt);
      return current;
    });
    async function checkAttempt(db: DB) {
      const current = await locked(db);
      ensure(
        current.stage === row.stage && current.nonce === attempt && current.deadline! > clock(),
        "CONFLICT",
      );
      ensure(!(await existing(db)), "CONFLICT");
    }

    if (action === "convert") {
      const app = await convert(send, code, origin);
      return transaction(pool, async (db) => {
        await checkAttempt(db);
        const until = clock() + pendingLifetime;
        await db.run(
          `UPDATE hub_setup SET stage='pending',sealed=?,pending_until=?,
           nonce=NULL,deadline=NULL WHERE singleton=1`,
          seal(key, app, origin, "pending"),
          until,
        );
        return { app: describe(app, until) };
      });
    }

    const app = unseal(key, row);
    const { person, config } = await verifyOwner(send, app, origin, state, code);
    const account = await transaction(pool, async (db) => {
      await checkAttempt(db);
      const now = clock();
      const profile = await bindGithubUser(db, person, now, true);
      const { userId } = profile;
      await db.run(
        `UPDATE hub_setup SET stage='installed',sealed=?,pending_until=NULL,operator_tag=NULL,binding=NULL,expires=NULL,
         nonce=NULL,deadline=NULL WHERE singleton=1`,
        seal(key, app, origin, "installed"),
      );
      await securityLog(db, now, "github.login", null, userId, "GitHub");
      return { ...profile, ...(await grantLogin(db, userId, now)), username: person.login };
    });
    integration = { config, send };
    return account;
  }

  return { request, active };
}

export type Setup = Awaited<ReturnType<typeof setup>>;
