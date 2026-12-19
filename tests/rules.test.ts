import { test } from "node:test";
import assert from "node:assert/strict";
import { overlap } from "../packages/coordination/rules.ts";
import type { Scope, Conflict } from "../packages/protocol/v1.ts";

test("scope severity is symmetric and respects directory boundaries and repository isolation", () => {
  const s: Scope = { repo: "demo/atlas", kind: "file", path: "src/lib/a.ts" };
  const cases: [Partial<Scope>, Partial<Scope>, Conflict["level"] | undefined][] = [
    [{}, { repo: "other/atlas" }, undefined],
    [{}, { path: "src/lib/b.ts" }, "related"],
    [{}, { path: "src/app/b.ts" }, undefined],
    [{}, { kind: "dir", path: "src/lib" }, "warn"],
    [{}, { kind: "dir", path: "src/l" }, undefined],
    [{ symbol: "init" }, { symbol: "close" }, "warn"],
    [{ symbol: "init" }, { symbol: "init" }, "coordinate"],
    [{ kind: "module" }, { kind: "module" }, "coordinate"],
    [{ kind: "api" }, { kind: "api" }, "contract"],
    [{ kind: "schema" }, { kind: "schema" }, "contract"],
    [{ kind: "exclusive" }, { kind: "exclusive" }, "exclusive"],
  ];
  for (const [a, b, level] of cases) {
    assert.equal(overlap({ ...s, ...a }, { ...s, ...b }), level);
    assert.equal(overlap({ ...s, ...b }, { ...s, ...a }), level);
  }
});

test("directory activity is grouped without suppressing actual file warnings", async () => {
  const { conflicts } = await import("../packages/coordination/rules.ts");
  const { output } = await import("../packages/protocol/v1.ts");
  const { default: flow } = await import("../packages/protocol/fixtures/flow.json", {
    with: { type: "json" },
  });
  const { tasks } = output.get_context.parse(flow[0].output);
  for (const t of tasks)
    t.actual = Array.from({ length: 10 }, (_, i) => ({ ...t.planned[0], path: "lib/" + i + ".ts" }));
  const result = conflicts(tasks);
  assert.equal(result.filter((c) => c.level === "warn").length, 11);
  assert.equal(result.filter((c) => c.level === "related").length, 1);
});
