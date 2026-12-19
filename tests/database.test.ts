import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { databaseConfig } from "../packages/database/db.ts";

test("external TCP configuration decodes DATABASE_URL and verifies TLS identity", () => {
  const options = databaseConfig("mysql://tongqi:p%40ss@db.example.test:3307/tongqi", {
    MYSQL_CA: "-----BEGIN CERTIFICATE-----\\nTEST_CA\\n-----END CERTIFICATE-----",
  });
  assert.equal(options.host, "db.example.test");
  assert.equal(options.port, 3307);
  assert.equal(options.user, "tongqi");
  assert.equal(options.password, "p@ss");
  assert.equal(options.database, "tongqi");
  assert.equal(options.socketPath, undefined);
  assert.equal(options.serverPublicKey, undefined);
  assert.deepEqual(options.ssl, {
    ca: "-----BEGIN CERTIFICATE-----\nTEST_CA\n-----END CERTIFICATE-----",
    verifyIdentity: true,
  });
});

test("pinned server public key and file variants support external TCP", () => {
  const inline = databaseConfig("mysql://u:secret@127.0.0.1:3306/tongqi", {
    MYSQL_SERVER_PUBLIC_KEY: "-----BEGIN PUBLIC KEY-----\\nKEY\\n-----END PUBLIC KEY-----\\n",
  });
  assert.equal(inline.serverPublicKey, "-----BEGIN PUBLIC KEY-----\nKEY\n-----END PUBLIC KEY-----");
  assert.equal(inline.ssl, undefined);

  const fromFile = databaseConfig("mysql://u:secret@127.0.0.1:3306/tongqi", {
    MYSQL_CA_FILE: "LICENSE",
    MYSQL_SERVER_PUBLIC_KEY_FILE: "LICENSE",
  });
  assert.ok(typeof fromFile.ssl === "object" && fromFile.ssl !== null);
  assert.equal(fromFile.ssl.ca, readFileSync("LICENSE", "utf8").trim());
  assert.equal(fromFile.serverPublicKey, readFileSync("LICENSE", "utf8").trim());

  assert.throws(
    () =>
      databaseConfig("mysql://u:secret@127.0.0.1:3306/tongqi", {
        MYSQL_SERVER_PUBLIC_KEY: "inline",
        MYSQL_SERVER_PUBLIC_KEY_FILE: "LICENSE",
      }),
    /Set only one of MYSQL_SERVER_PUBLIC_KEY and MYSQL_SERVER_PUBLIC_KEY_FILE/,
  );
  assert.throws(
    () =>
      databaseConfig("mysql://u:secret@127.0.0.1:3306/tongqi", {
        MYSQL_SERVER_PUBLIC_KEY_FILE: "does-not-exist.pem",
      }),
    /Unable to read MYSQL_SERVER_PUBLIC_KEY_FILE/,
  );
  assert.throws(
    () =>
      databaseConfig("mysql://u:secret@127.0.0.1:3306/tongqi", {
        MYSQL_CA_FILE: "/dev/null",
        MYSQL_SERVER_PUBLIC_KEY: "key",
      }),
    /MYSQL_CA_FILE is empty/,
  );
  // Compose passes unset optional variables as empty strings; those mean "not configured".
  const emptyInline = databaseConfig("mysql://u:secret@127.0.0.1:3306/tongqi", {
    MYSQL_CA: "",
    MYSQL_CA_FILE: " ",
    MYSQL_SERVER_PUBLIC_KEY: "key",
  });
  assert.equal(emptyInline.ssl, undefined);
  assert.equal(emptyInline.serverPublicKey, "key");
});

test("built-in socket configuration remains supported without TCP TLS settings", () => {
  const options = databaseConfig("mysql://tongqi:secret@localhost/tongqi", {
    MYSQL_SOCKET: "/var/run/mysqld/mysqld.sock",
  });
  assert.equal(options.socketPath, "/var/run/mysqld/mysqld.sock");
  assert.equal(options.host, "localhost");
  assert.equal(options.port, 3306);
  assert.equal(options.ssl, undefined);
  assert.equal(options.serverPublicKey, undefined);
  assert.equal(options.database, "tongqi");
});

test("external TCP requires TLS CA or pinned key and never echoes credentials", () => {
  const secret = "super-secret-password-xyz";
  assert.throws(
    () => databaseConfig(`mysql://tongqi:${secret}@db.example/tongqi`, {}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /MYSQL_CA/);
      assert.match(error.message, /MYSQL_SERVER_PUBLIC_KEY/);
      assert.doesNotMatch(error.message, new RegExp(secret));
      assert.equal(JSON.stringify(error).includes(secret), false);
      return true;
    },
  );
  // Node's URL parser attaches the raw input (with the password) to ERR_INVALID_URL.
  // databaseConfig must replace that error with a generic one.
  assert.throws(
    () => databaseConfig(`mysql://tongqi:${secret}@/tongqi`, {}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "DATABASE_URL must be a valid mysql:// URL");
      assert.equal("input" in error, false);
      assert.doesNotMatch(error.message, new RegExp(secret));
      return true;
    },
  );
});

test("malformed database URLs are rejected without echoing credentials", () => {
  const env: NodeJS.ProcessEnv = { MYSQL_CA: "ca" };
  const secret = "never-print-this-password";
  const cases: [string, RegExp][] = [
    [`http://u:${secret}@db/tongqi`, /mysql: protocol/],
    [`mysql://u:${secret}@db/tongqi?ssl=true`, /query parameters/],
    [`mysql://u:${secret}@db/tongqi#fragment`, /query parameters/],
    [`mysql://u:${secret}@db/tongqi/extra`, /single database/],
    [`mysql://u:${secret}@db`, /single database/],
    [`mysql://u:${secret}@db:0/tongqi`, /port/],
    [`mysql://:${secret}@db/tongqi`, /username/],
    [`mysql://u@db/tongqi`, /password/],
    [`mysql://u:${secret}@/tongqi`, /valid mysql:\/\/ URL/],
  ];
  for (const [url, pattern] of cases) {
    assert.throws(
      () => databaseConfig(url, env),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, pattern);
        assert.doesNotMatch(error.message, new RegExp(secret));
        return true;
      },
    );
  }
});
