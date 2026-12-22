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
test("MCP operations except list_projects take project scope and reject identity overrides", () => {
  for (const op of tools) assert.equal("projectId" in input[op].shape, op !== "list_projects");
  const p = flow[0].input.projectId;
  assert.equal(input.get_context.safeParse({ projectId: p, userId: p }).success, false);
  for (const path of ["/etc", "a/../b", "../b", ".", "a//b", "a\\b"]) {
    assert.equal(input.start_task.safeParse({projectId:p,requestId:p,title:"检查",
      planned:[{repo:"demo/atlas",kind:"file",path}]}).success, false);
  }
});

import { randomUUID } from "node:crypto";
import { restInput, restOutput, routes, accessErrors } from "../packages/protocol/access.ts";
import { failure } from "../packages/protocol/v1.ts";
import { mcpErrors } from "../packages/mcp/http.ts";

test("REST contracts cover every route and reject identity overrides and excess token fields", () => {
  assert.deepEqual(Object.keys(routes).sort(),Object.keys(restInput).sort());
  assert.deepEqual(Object.keys(routes).sort(),Object.keys(restOutput).sort());
  assert.equal(new Set(Object.values(routes)).size,Object.keys(routes).length);
  assert.equal(restInput.users.parse({}).limit,50);
  assert.equal(restInput.repos.safeParse({limit:101}).success,false);
  const requestId = randomUUID();
  const projectId = randomUUID();
  assert.equal(restInput.createToken.safeParse({scope:"repo",label:"test",requestId}).success,false);
  assert.equal(restInput.createToken.safeParse({scope:"user",label:"test",requestId,projectId}).success,false);
  assert.equal(restInput.role.safeParse({role:"owner",requestId}).success,false);
  assert.equal(restInput.bind.safeParse({
    requestId,repo:"demo/test",repositoryId:42,installationId:3,ownerId:4,
  }).success,false);
  const entry = {
    tokenId:randomUUID(),scope:"user",label:"test",projectId:null,createdAt:new Date().toISOString(),
    lastUsedAt:null,expiresAt:null,revoked:false,
  };
  assert.ok(restOutput.tokens.safeParse({tokens:[entry],nextCursor:null}).success);
  for (const key of ["token","digest","userId"]) {
    assert.equal(restOutput.tokens.safeParse({tokens:[{...entry,[key]:randomUUID()}],nextCursor:null}).success,false);
  }
  for(const code of accessErrors) assert.ok(failure.safeParse({error:{code,message:code}}).success);
  assert.deepEqual(Object.values(mcpErrors).map(([code]) => code),
    [-32001,-32002,-32010,-32020,-32030,-32031,-32032,-32040]);
});

test("updateRepoPrefs contract accepts valid partial updates and rejects invalid fields", () => {
  assert.ok(restInput.updateRepoPrefs.safeParse({ pinned: true }).success);
  assert.ok(restInput.updateRepoPrefs.safeParse({ remark: "核心服务" }).success);
  assert.ok(restInput.updateRepoPrefs.safeParse({ pinned: false, remark: "" }).success);
  assert.equal(restInput.updateRepoPrefs.safeParse({}).success, false);
  assert.equal(restInput.updateRepoPrefs.safeParse({ remark: "x".repeat(121) }).success, false);
  assert.equal(restInput.updateRepoPrefs.safeParse({ pinned: true, userId: randomUUID() }).success, false);
  const projectId = randomUUID();
  assert.ok(
    restOutput.updateRepoPrefs.safeParse({
      projectId,
      pinned: true,
      remark: "主力仓库",
      updatedAt: Date.now(),
    }).success
  );
  assert.equal(
    restOutput.updateRepoPrefs.safeParse({
      projectId,
      pinned: true,
      remark: "ok",
      updatedAt: Date.now(),
      extra: 1,
    }).success,
    false
  );
});
