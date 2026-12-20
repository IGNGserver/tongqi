import { readFile, readdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import mysql from "mysql2/promise";
import type { PoolConnection, RowDataPacket, Pool, PoolOptions } from "mysql2/promise";

function pemValue(env: NodeJS.ProcessEnv, name: "MYSQL_CA" | "MYSQL_SERVER_PUBLIC_KEY") {
  const inline = env[name]?.trim() || undefined;
  const file = env[`${name}_FILE`]?.trim() || undefined;
  if (inline && file) throw Error(`Set only one of ${name} and ${name}_FILE`);
  let value = inline;
  if (file) {
    try {
      value = readFileSync(file, "utf8");
    } catch {
      throw Error(`Unable to read ${name}_FILE`);
    }
  }
  if (value === undefined) return undefined;
  const normalized = value.replaceAll("\\n", "\n").trim();
  if (!normalized) {
    throw Error(`${file ? `${name}_FILE` : name} is empty`);
  }
  return normalized;
}

export function databaseConfig(url: string, env: NodeJS.ProcessEnv = process.env): PoolOptions {
  let config: URL;
  try {
    config = new URL(url);
  } catch {
    // Do not attach the original error: ERR_INVALID_URL exposes the full input (including credentials).
    throw Error("DATABASE_URL must be a valid mysql:// URL");
  }
  if (config.protocol !== "mysql:") throw Error("DATABASE_URL must use the mysql: protocol");
  if (config.search || config.hash) {
    throw Error("DATABASE_URL must not include query parameters or fragments");
  }
  let database: string;
  let user: string;
  let password: string;
  try {
    database = decodeURIComponent(config.pathname.replace(/^\//, ""));
    user = decodeURIComponent(config.username);
    password = decodeURIComponent(config.password);
  } catch {
    throw Error("DATABASE_URL contains invalid percent-encoding");
  }
  if (
    !database ||
    !config.pathname.startsWith("/") ||
    config.pathname.slice(1).includes("/") ||
    database.includes("/") ||
    database.includes("\0")
  ) {
    throw Error("DATABASE_URL must name a single database");
  }
  if (!user) throw Error("DATABASE_URL must include a username");

  let host = config.hostname;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const socketPath = env.MYSQL_SOCKET?.trim() || undefined;
  if (!socketPath && !host) throw Error("DATABASE_URL must include a host for TCP MySQL");
  if (!socketPath && !password) throw Error("DATABASE_URL must include a password for TCP MySQL");
  const port = config.port ? Number(config.port) : 3306;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error("DATABASE_URL has an invalid port");
  }

  const ca = pemValue(env, "MYSQL_CA");
  const serverPublicKey = pemValue(env, "MYSQL_SERVER_PUBLIC_KEY");
  if (!socketPath && !ca && !serverPublicKey) {
    throw Error(
      "External TCP MySQL requires MYSQL_CA/MYSQL_CA_FILE for verified TLS or " +
        "MYSQL_SERVER_PUBLIC_KEY/MYSQL_SERVER_PUBLIC_KEY_FILE pinned from the server",
    );
  }
  return {
    serverPublicKey,
    socketPath,
    ssl: ca ? { ca, verifyIdentity: true } : undefined,
    host,
    port,
    user,
    password,
    database,
    charset: "utf8mb4",
    connectionLimit: 10,
    queueLimit: 100,
  };
}

export function connect(url: string, env: NodeJS.ProcessEnv = process.env) {
  return mysql.createPool(databaseConfig(url, env));
}

export class DB {
  conn: PoolConnection;
  constructor(conn: PoolConnection) {
    this.conn = conn;
  }
  async rows<T>(sql: string, ...args: (string | number | null)[]) {
    const [rows] = await this.conn.execute<RowDataPacket[]>(sql, args);
    return rows as T[];
  }
  async one<T>(sql: string, ...args: (string | number | null)[]): Promise<T | undefined> {
    return (await this.rows<T>(sql, ...args))[0];
  }
  async run(sql: string, ...args: (string | number | null)[]) {
    await this.conn.execute(sql, args);
  }
}

export async function transaction<T>(pool: Pool, action: (db: DB) => Promise<T>) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await action(new DB(conn));
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

async function migrationStatements(db: DB, sql: string, now: number) {
  for (const statement of sql.split(/;\s*(?:\n|$)/)) {
    if (!statement.trim()) continue;
    const dates = statement.match(/:now\b/g) ?? [];
    await db.run(statement.replace(/:now\b/g, "?"), ...dates.map(() => now));
  }
}

export async function migrate(pool: Pool) {
  const dir = new URL("./migrations/", import.meta.url);
  const conn = await pool.getConnection();
  const db = new DB(conn);
  try {
    const lock = await db.one<{ held: number }>("SELECT GET_LOCK('tongqi:migrate',30) held");
    if (!lock?.held) throw Error("Migration lock unavailable");
    await db.run(
      "CREATE TABLE IF NOT EXISTS migrations (name VARCHAR(128) PRIMARY KEY, checksum CHAR(64) NOT NULL)",
    );
    for (const name of (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort()) {
      const sql = await readFile(new URL(name, dir), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const row = await db.one<{ checksum: string }>("SELECT checksum FROM migrations WHERE name=?", name);
      if (row && row.checksum !== checksum) throw Error("Applied migration changed: " + name);
      if (row) continue;
      // MySQL DDL commits implicitly. Each statement must tolerate interrupted startup.
      const now = Date.now();
      const [schema, backfill] = sql.split(/^-- transactional backfill\s*$/m);
      await migrationStatements(db, schema, now);
      if (backfill === undefined) {
        await db.run("INSERT INTO migrations VALUES (?,?)", name, checksum);
        continue;
      }

      // 008 keeps the dual reader available even when importing legacy rows fails.
      // Only a committed backfill is recorded. Retry it under GET_LOCK on restart.
      await conn.beginTransaction();
      try {
        await db.run("SELECT singleton FROM hub_access_settings WHERE singleton=1 FOR UPDATE");
        await migrationStatements(db, backfill, now);
        await db.run("INSERT INTO migrations VALUES (?,?)", name, checksum);
        await conn.commit();
      } catch {
        await conn.rollback();
        console.error("migration.backfill_failed");
        await db.run(
          "INSERT INTO hub_access_audit(sent_at,operation,detail) VALUES (?,'migration.backfill_failed','{}')",
          now,
        );
        break;
      }
    }
  } finally {
    try {
      await db.run("SELECT RELEASE_LOCK('tongqi:migrate')");
    } finally {
      conn.release();
    }
  }
}
