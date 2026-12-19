// Single-connection, in-process test double for environments without a socket.
// The same identity scenario runs against disposable MySQL in service.test.ts.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import type { Pool } from "mysql2/promise";

export function memoryDatabase(seedLegacy?: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../packages/database/migrations/", import.meta.url);
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    if (file === "006_hub_admissions.sql") seedLegacy?.(db);
    const sql = readFileSync(new URL(file, dir), "utf8")
      .replace(/,\s*INDEX \w+ \([^)]*\)/g, "")
      .replaceAll("BIGINT AUTO_INCREMENT PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT")
      .replace(/ENUM\([^)]+\)/g, "TEXT")
      .replaceAll("COLLATE utf8mb4_bin", "COLLATE BINARY")
      .replaceAll("INSERT IGNORE", "INSERT OR IGNORE")
      .replaceAll("UNIX_TIMESTAMP()", "unixepoch()");
    db.exec(sql);
  }
  db.function("JSON_UNQUOTE", (v) => JSON.parse(String(v)));
  const pool = {
    async getConnection() {
      return {
        beginTransaction: () => db.exec("BEGIN"),
        commit: () => db.exec("COMMIT"),
        rollback: () => db.exec("ROLLBACK"),
        release: () => {},
        execute(sql: string, args: string[]) {
          const query = sql
            .replace(/ FOR (UPDATE|SHARE)/g, "")
            .replace("ON DUPLICATE KEY UPDATE", "ON CONFLICT DO UPDATE SET");
          const rows = db.prepare(query).all(...args);
          for (const row of rows)
            for (const col of ["body", "response", "message"])
              if (typeof row[col] === "string") row[col] = JSON.parse(row[col]);
          return [rows];
        },
      };
    },
    end: () => db.close(),
  };
  return pool as unknown as Pool;
}
