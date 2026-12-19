import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const external = readFileSync(new URL("../compose.external.yaml", import.meta.url), "utf8");
const docs = readFileSync(new URL("../docs/external-mysql.md", import.meta.url), "utf8");

test("external Compose contains only server and web and never uses the bundled database", () => {
  const services = [...external.matchAll(/^  ([a-z0-9-]+):\s*$/gm)].map((match) => match[1]).sort();
  assert.deepEqual(services, ["server", "web"]);
  assert.doesNotMatch(external, /^\s{2}db:\s*$/m);
  assert.doesNotMatch(external, /MYSQL_SOCKET/);
  assert.doesNotMatch(external, /TONGQI_ROOT_PASSWORD|TONGQI_DB_PASSWORD/);
  assert.doesNotMatch(external, /\/var\/run\/mysqld|mysqld\.sock/);
  assert.doesNotMatch(external, /^volumes:\s*$/m, "external stack must not declare persistent volumes");
  assert.match(external, /DATABASE_URL: \$\{DATABASE_URL:\?/);
  assert.match(external, /MYSQL_CA: \$\{MYSQL_CA:-\}/);
  assert.match(external, /MYSQL_CA_FILE: \$\{MYSQL_CA_FILE:-\}/);
  assert.match(external, /MYSQL_SERVER_PUBLIC_KEY: \$\{MYSQL_SERVER_PUBLIC_KEY:-\}/);
  assert.match(external, /MYSQL_SERVER_PUBLIC_KEY_FILE: \$\{MYSQL_SERVER_PUBLIC_KEY_FILE:-\}/);
});

test("external Compose keeps the Web route and loopback port contract", () => {
  assert.match(external, /TONGQI_API_ORIGIN: http:\/\/server:8787/);
  assert.match(external, /127\.0\.0\.1:\$\{TONGQI_PORT:-8787\}:8787/);
  assert.match(external, /127\.0\.0\.1:\$\{TONGQI_WEB_PORT:-3000\}:3000/);
  assert.match(external, /depends_on:\n\s+server:\n\s+condition: service_healthy/);
  assert.match(external, /http:\/\/127\.0\.0\.1:8787\/health/);
  assert.match(external, /http:\/\/127\.0\.0\.1:3000\/api\/web-health/);
});

test("external MySQL documentation states the env contract, grants and credential hygiene", () => {
  for (const needle of [
    "compose.external.yaml",
    "DATABASE_URL",
    "MYSQL_SOCKET",
    "MYSQL_CA",
    "MYSQL_CA_FILE",
    "MYSQL_SERVER_PUBLIC_KEY",
    "MYSQL_SERVER_PUBLIC_KEY_FILE",
    "TONGQI_HOOK_KEY",
    "TONGQI_REGISTRATION",
    "SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES",
    "127.0.0.1",
  ]) {
    assert.ok(docs.includes(needle), `docs/external-mysql.md must document ${needle}`);
  }
  assert.match(docs, /不要使用 `root`/);
  assert.match(docs, /chmod 600 \.env/);
  assert.match(docs, /不打印 `DATABASE_URL`/);
});
