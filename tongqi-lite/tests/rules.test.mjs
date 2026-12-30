import test from "node:test";
import assert from "node:assert/strict";
import { conflicts, overlap, uniqueScopes } from "../src/rules.mjs";

const task = (taskId, planned = [], actual = []) => ({ taskId, planned, actual });
const allIds = (tasks) => new Set(tasks.map((t) => t.taskId));

test("overlap precedence for the same resource", () => {
  assert.equal(overlap({ kind: "exclusive", path: "db/migrate" }, { kind: "exclusive", path: "db/migrate" }), "exclusive");
  assert.equal(overlap({ kind: "api", path: "GET /v1/users" }, { kind: "api", path: "GET /v1/users" }), "contract");
  assert.equal(overlap({ kind: "schema", path: "users" }, { kind: "schema", path: "users" }), "contract");
  assert.equal(overlap({ kind: "module", path: "billing" }, { kind: "module", path: "billing" }), "coordinate");
  assert.equal(overlap({ kind: "file", path: "src/a.js" }, { kind: "file", path: "src/a.js" }), "warn");
  assert.equal(
    overlap(
      { kind: "file", path: "src/a.js", symbol: "foo" },
      { kind: "file", path: "src/a.js", symbol: "foo" },
    ),
    "coordinate",
  );
  assert.equal(
    overlap(
      { kind: "file", path: "src/a.js", symbol: "foo" },
      { kind: "file", path: "src/a.js", symbol: "bar" },
    ),
    "warn",
  );
  assert.equal(overlap({ kind: "dir", path: "src" }, { kind: "dir", path: "src" }), "warn");
  assert.equal(overlap({ kind: "file", path: "src/a.js" }, { kind: "file", path: "src/b.js" }), "related");
  assert.equal(overlap({ kind: "file", path: "src/a.js" }, { kind: "dir", path: "src" }), "warn");
  assert.equal(overlap({ kind: "dir", path: "src/a" }, { kind: "dir", path: "src" }), "warn");
  assert.equal(overlap({ kind: "file", path: "src/a.js" }, { kind: "file", path: "test/a.js" }), undefined);
  assert.equal(overlap({ kind: "api", path: "GET /a" }, { kind: "api", path: "GET /b" }), undefined);
});

test("conflicts only compare active tasks and dedupe actual/planned", () => {
  const a = task(
    "t-a",
    [{ kind: "file", path: "src/a.js" }],
    [{ kind: "file", path: "src/a.js" }],
  );
  const b = task("t-b", [{ kind: "file", path: "src/a.js" }]);
  const c = task("t-c", [{ kind: "file", path: "test/c.js" }]);
  const found = conflicts([a, b, c], undefined, allIds([a, b, c]));
  assert.equal(found.length, 1);
  assert.equal(found[0].level, "warn");
  assert.deepEqual(new Set([found[0].taskId, found[0].otherTaskId]), new Set(["t-a", "t-b"]));

  const closes = conflicts([a, b, c], undefined, new Set(["t-a"]));
  assert.equal(closes.length, 0, "b is not active in this snapshot");
});

test("focus compares against every active task only once and dedupes related per directory", () => {
  const focus = task("t0", [{ kind: "file", path: "src/a.js" }]);
  const other = task("t1", [
    { kind: "file", path: "src/b.js" },
    { kind: "file", path: "src/c.js" },
  ]);
  const found = conflicts([focus, other], focus, new Set(["t0", "t1"]));
  assert.equal(found.length, 1, "two files in the same directory should report one related conflict");
  assert.equal(found[0].level, "related");
});

test("uniqueScopes merges planned and actual without duplicates", () => {
  const s = { kind: "file", path: "a" };
  const merged = uniqueScopes(task("t", [s], [{ ...s }, { kind: "dir", path: "b" }]));
  assert.equal(merged.length, 2);
});
