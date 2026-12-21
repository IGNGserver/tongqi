import { test } from "node:test";
import { exerciseMcp } from "./access-mcp.ts";
import { memoryDatabase } from "./memory.ts";

test("MCP access changes apply to the next HTTP request, including receipt retries", async t => {
  const pool = memoryDatabase();
  t.after(() => pool.end());
  await exerciseMcp(pool);
});
