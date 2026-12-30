import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeScope, normalizeScopes, sameScopes } from "../src/scopes.mjs";

test("normalizeScope canonicalizes file paths inside the root", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tongqi-scopes-"));
  assert.deepEqual(normalizeScope({ kind: "file", path: "./src//a.js" }, root), { kind: "file", path: "src/a.js" });
  assert.deepEqual(
    normalizeScope({ kind: "file", path: path.join(root, "src", "a.js") }, root),
    { kind: "file", path: "src/a.js" },
  );
  assert.deepEqual(normalizeScope({ kind: "dir", path: "src/" }, root), { kind: "dir", path: "src" });
  assert.deepEqual(normalizeScope({ kind: "file", path: "a//b.js" }, root), { kind: "file", path: "a/b.js" });
  assert.deepEqual(
    normalizeScope({ kind: "file", path: "src/a.js", symbol: " foo " }, root),
    { kind: "file", path: "src/a.js", symbol: "foo" },
  );
  // empty symbol is omitted, not rejected: hosts often send a blank placeholder
  assert.deepEqual(
    normalizeScope({ kind: "file", path: "src/a.js", symbol: "  " }, root),
    { kind: "file", path: "src/a.js" },
  );
});

test("normalizeScope rejects escapes and malformed scopes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tongqi-scopes-"));
  const bad = [
    { kind: "file", path: "../outside.js" },
    { kind: "file", path: "/etc/passwd" },
    { kind: "dir", path: "." },
    { kind: "file", path: "a/../b.js" },
    { kind: "file", path: "" },
    { kind: "file", path: "  " },
    { kind: "unknown", path: "x" },
    { kind: "file", path: "x", symbol: 42 },
  ];
  for (const scope of bad) {
    assert.throws(() => normalizeScope(scope, root), (error) => error.code === "INVALID_INPUT", JSON.stringify(scope));
  }
  assert.throws(
    () => normalizeScope({ kind: "file", path: path.join(path.dirname(root), "other.js") }, root),
    (error) => error.code === "INVALID_INPUT",
  );
});

test("normalizeScopes dedupes and adds the index to errors", () => {
  const scopes = normalizeScopes(
    [
      { kind: "file", path: "a.js" },
      { kind: "file", path: "./a.js" },
      { kind: "api", path: "GET /a" },
    ],
    null,
  );
  assert.equal(scopes.length, 2);
  assert.equal(sameScopes(scopes, normalizeScopes(scopes, null)), true);
  assert.throws(
    () => normalizeScopes([{ kind: "file", path: "ok" }, { kind: "file", path: "../bad" }], null),
    /scopes\[1\]:/,
  );
  assert.throws(() => normalizeScopes("nope", null), /scopes 必须是数组/);
});
