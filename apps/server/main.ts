import { synchronize } from "./directory.ts";
import { config } from "../../packages/github/client.ts";
import { maintain, days } from "./lifecycle.ts";
import { connect, migrate, transaction } from "../../packages/database/db.ts";
import { setup } from "./setup.ts";
import { server } from "./http.ts";

function startupErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown startup error";
  const secrets = [
    process.env.DATABASE_URL,
    process.env.MYSQL_CA,
    process.env.MYSQL_SERVER_PUBLIC_KEY,
    process.env.TONGQI_HOOK_KEY,
    process.env.TONGQI_SETUP_TOKEN,
    process.env.TONGQI_SETUP_KEY,
  ].filter((value): value is string => Boolean(value));
  if (process.env.DATABASE_URL) {
    try {
      const url = new URL(process.env.DATABASE_URL);
      if (url.password) {
        secrets.push(url.password);
        try {
          secrets.push(decodeURIComponent(url.password));
        } catch {
          // Keep the encoded form for redaction.
        }
      }
    } catch {
      // connect() already reports malformed URLs without echoing them.
    }
  }
  let redacted = message;
  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    redacted = redacted.replaceAll(secret, "[redacted]");
  }
  return redacted;
}

async function main() {
  if (!process.env.DATABASE_URL) throw Error("Set DATABASE_URL for an isolated MySQL 8 instance");
  const github = config();
  const pool = connect(process.env.DATABASE_URL);
  await migrate(pool);
  const wizard = await setup(pool, Date.now, fetch, process.env, github);
  const retention = days("TONGQI_ACTIVITY_DAYS", 0);
  if (!days("TONGQI_LOGIN_DAYS", 7)) throw Error("TONGQI_LOGIN_DAYS must be positive");
  const cleanup = () => transaction(pool, (db) => maintain(db, Date.now(), retention));
  await cleanup();
  const timer = setInterval(
    () => void cleanup().catch(() => console.error("Retention maintenance failed")),
    3600000,
  );
  timer.unref();
  const refresh = async () => {
    try {
      const integration = await wizard.active();
      if (!integration) return;
      if (!(await synchronize(pool, integration, Date.now)).complete)
        console.warn("Partial GitHub directory refresh");
    } catch {
      console.warn("GitHub directory refresh deferred");
    }
  };
  void refresh();
  const directoryTimer = setInterval(refresh, 300000);
  directoryTimer.unref();
  const app = server(pool, Date.now, undefined, wizard);
  const port = Number(process.env.PORT ?? 8787);
  app.http.listen(port, process.env.HOST ?? "127.0.0.1", () => console.log("Tongqi listening on port", port));
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, async () => {
      clearInterval(timer);
      clearInterval(directoryTimer);
      await app.close();
      await pool.end();
    });
}

try {
  await main();
} catch (error) {
  console.error("Tongqi startup failed:", startupErrorMessage(error));
  process.exit(1);
}
