import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { connect, migrate } from "../packages/database/db.ts";

export async function temporaryDatabase() {
  const secret = randomBytes(24).toString("hex");
  function docker(...args: string[]) {
    return execFileSync("docker", args, {
      encoding: "utf8",
      env: { ...process.env, MYSQL_PASSWORD: secret, MYSQL_ROOT_PASSWORD: randomBytes(24).toString("hex") },
    }).trim();
  }
  const id = docker(
    "run",
    "--rm",
    "-d",
    "--tmpfs",
    "/var/lib/mysql:rw,size=768m",
    "-p",
    "127.0.0.1::3306",
    "-e",
    "MYSQL_DATABASE=tongqi_test",
    "-e",
    "MYSQL_USER=tongqi",
    "-e",
    "MYSQL_PASSWORD",
    "-e",
    "MYSQL_ROOT_PASSWORD",
    "mysql:8.4.7",
  );
  try {
    const port = docker("port", id, "3306/tcp").split(":").at(-1);
    delete process.env.MYSQL_SOCKET;
    delete process.env.MYSQL_CA;
    for (let i = 0; i < 120; i++) {
      if (
        docker(
          "exec",
          id,
          "sh",
          "-c",
          "mysqladmin -h127.0.0.1 ping --silent 2>/dev/null && echo alive || true",
        ).includes("alive")
      )
        break;
      await delay(500);
      if (i === 119) throw Error("MySQL readiness timeout");
    }
    process.env.MYSQL_SERVER_PUBLIC_KEY = docker(
      "exec",
      id,
      "cat",
      "/var/lib/mysql/public_key.pem",
    ).replaceAll("\0", "");
    const pool = connect(`mysql://tongqi:${secret}@127.0.0.1:${port}/tongqi_test`);
    try {
      await migrate(pool);
      await migrate(pool);
    } catch (e) {
      await pool.end();
      throw e;
    }
    return {
      pool,
      async close() {
        try {
          await pool.end();
        } finally {
          docker("stop", id);
        }
      },
    };
  } catch (e) {
    docker("stop", id);
    throw e;
  }
}
