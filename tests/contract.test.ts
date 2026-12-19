import { test } from "node:test";
import assert from "node:assert/strict";
import { input, output, tools, type Operation } from "../packages/protocol/v1.ts";
import flow from "../packages/protocol/fixtures/flow.json" with { type: "json" };

test("v1 examples round-trip through the wire schemas", () => {
  for (const sample of flow) {
    const op = sample.op as Operation;
    assert.deepEqual(input[op].parse(sample.input), sample.input);
    assert.deepEqual(output[op].parse(sample.output), sample.output);
  }
  assert.deepEqual(Object.keys(input).sort(), Object.keys(output).sort());
});
test("MCP operations always take project scope and reject identity overrides", () => {
  for (const op of tools) assert.ok(input[op].shape.projectId);
  const p = flow[0].input.projectId;
  assert.equal(input.get_context.safeParse({ projectId: p, userId: p }).success, false);
  for (const path of ["/etc", "a/../b", "../b", ".", "a//b", "a\\b"]) {
    assert.equal(input.start_task.safeParse({projectId:p,requestId:p,title:"检查",
      planned:[{repo:"demo/atlas",kind:"file",path}]}).success, false);
  }
});
