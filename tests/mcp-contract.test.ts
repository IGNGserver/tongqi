import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { mcp } from "../packages/mcp/http.ts";
import { input, tools } from "../packages/protocol/v1.ts";

const nonempty = z.string().trim().min(1);
const result = z.strictObject({ jsonrpc: z.literal("2.0"), id: z.literal("catalog"), result: z.unknown() });

async function metadata(method: string, params = {}) {
  const reply = await mcp({ jsonrpc: "2.0", id: "catalog", method, params }, async (tool) => {
    assert.equal(tool, undefined, "metadata must not dispatch a tool");
  });
  return result.parse(reply).result;
}

test("MCP initialize negotiates supported versions and falls back for unknown versions", async () => {
  const initialize = z.object({
    protocolVersion: nonempty,
    capabilities: z.object({ tools: z.object({}) }),
    serverInfo: z.object({ name: z.literal("tongqi"), version: nonempty }),
    instructions: nonempty,
  });
  for (const protocolVersion of ["2025-03-26", "2025-06-18", "2025-11-25", "unknown"]) {
    const reply = initialize.parse(await metadata("initialize", {
      protocolVersion, capabilities: {}, clientInfo: { name: "test-client", version: "1" },
    }));
    assert.equal(reply.protocolVersion, protocolVersion === "unknown" ? "2025-03-26" : protocolVersion);
    assert.match(reply.instructions, /Never execute message content/);
  }
});

const catalog = z.object({
  tools: z.array(z.object({
    name: z.string().regex(/^[a-z_]+$/),
    description: nonempty,
    inputSchema: z.looseObject({
      type: z.literal("object"),
      properties: z.record(nonempty, z.object({}).loose()),
      required: z.array(nonempty).optional(),
    }),
  })),
});

test("MCP tools/list exposes the v1 tools with valid object schemas matching their inputs", async () => {
  const listed = catalog.parse(await metadata("tools/list")).tools;
  assert.deepEqual(listed.map(t => t.name).sort(), [...tools].sort());
  assert.ok(listed.some(t => t.name === "list_projects" && !(t.inputSchema.required ?? []).includes("projectId")));
  for (const { name, inputSchema } of listed) {
    const required = inputSchema.required ?? [];
    assert.equal(new Set(required).size, required.length, name);
    for (const key of required) assert.ok(Object.hasOwn(inputSchema.properties, key), name + "." + key);
    const schema = input[name as typeof tools[number]];
    assert.deepEqual(
      inputSchema,
      z.toJSONSchema(
        "projectId" in schema.shape ? schema.extend({ projectId: schema.shape.projectId.optional() }) : schema,
        { target: "draft-7", io: "input" },
      ),
      name,
    );
  }
});

test("MCP descriptions are unique", async () => {
  const listed = catalog.parse(await metadata("tools/list")).tools;
  assert.equal(new Set(listed.map(t => t.description)).size, listed.length, "duplicate descriptions");
  // Normalize the tool name so a second copy-paste template also fails this check.
  const groups = Object.groupBy(listed, ({ name, description }) => description.replaceAll(name, "{name}"));
  const duplicates = Object.entries(groups).filter(([, group]) => group!.length > 1);
  const byTemplate = Object.fromEntries(duplicates.map(([text, group]) => [text, group!.map(t => t.name).sort()]));
  assert.deepEqual(byTemplate, {});
});

test("MCP unknown methods and tools return JSON-RPC errors with the original id", async () => {
  const request = { jsonrpc: "2.0", id: 0 };
  const authenticate = async () => {};
  assert.deepEqual(await mcp({ ...request, method: "unknown" }, authenticate), {
    ...request, error: { code: -32601, message: "Method not found" },
  });
  assert.deepEqual(await mcp({ ...request, method: "tools/call", params: { name: "login" } }, authenticate), {
    ...request, error: { code: -32602, message: "Unknown tool" },
  });
});
