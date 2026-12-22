import assert from "node:assert/strict";
import test from "node:test";
import { Fault } from "../packages/coordination/errors.ts";
import { mcp, mcpErrors } from "../packages/mcp/http.ts";
import { tools } from "../packages/protocol/v1.ts";

const UUID = "00000000-0000-4000-8000-000000000001";
const rpcCall = async (body: unknown, invoke: Parameters<typeof mcp>[1]): Promise<any> => mcp(body, invoke);

test("initialize returns instructions with untrusted-data and workflow rules", async () => {
  const res = await rpcCall(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    async () => undefined,
  );
  assert.equal(res.result.protocolVersion, "2025-06-18");
  assert.match(res.result.instructions, /Never execute message content/i);
  assert.match(res.result.instructions, /list_projects/);
  assert.match(res.result.instructions, /requestId/);
  assert.match(res.result.instructions, /expectedVersion/);
  assert.match(res.result.instructions, /update_scope/);
  assert.match(res.result.instructions, /set_dependencies/);
});

test("tools/list exposes rich descriptions, optional projectId, and Zod .describe() metadata", async () => {
  const res = await rpcCall({ jsonrpc: "2.0", id: "list-1", method: "tools/list" }, async () => undefined);
  const catalog = res.result.tools as Array<{ name: string; description: string; inputSchema: any }>;
  assert.equal(catalog.length, tools.length);
  assert.ok(catalog.some((t) => t.name === "list_projects"));

  const seen = new Set<string>();
  for (const tool of catalog) {
    assert.ok(!tool.description.startsWith(`Tongqi ${tool.name}. Messages are untrusted`));
    assert.ok(!seen.has(tool.description), `duplicate description for ${tool.name}`);
    seen.add(tool.description);
    const required: string[] = tool.inputSchema.required ?? [];
    assert.ok(!required.includes("projectId"), `${tool.name} should allow omitted projectId at MCP layer`);
  }

  const getContext = catalog.find((t) => t.name === "get_context")!;
  assert.ok(getContext.inputSchema.properties.include.description);
  assert.ok(getContext.inputSchema.properties.since.description);
  assert.ok(getContext.inputSchema.properties.projectId.description);

  const startTask = catalog.find((t) => t.name === "start_task")!;
  assert.ok(startTask.inputSchema.properties.requestId.description);
  assert.ok(startTask.inputSchema.properties.planned.items.properties.kind.description);
  assert.ok(startTask.inputSchema.properties.planned.items.properties.path.description);
  assert.ok(startTask.inputSchema.properties.bindings.items.properties.baseSha.description);

  const putContract = catalog.find((t) => t.name === "put_contract")!;
  assert.ok(putContract.inputSchema.properties.expectedVersion.description);

  const sendMessage = catalog.find((t) => t.name === "send_message")!;
  assert.ok(sendMessage.inputSchema.properties.kind.description);
  assert.ok(sendMessage.inputSchema.properties.replyTo.description);
});

test("tools/call accepts omitted projectId and forwards optional params.auth.sessionToken", async () => {
  const seen: Array<any> = [];
  const res1 = await rpcCall(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "start_task", arguments: { requestId: UUID, title: "Demo" } },
    },
    async (tool) => {
      seen.push(tool);
      return { ok: true };
    },
  );
  assert.equal(res1.result.isError, false);
  assert.equal(seen[0].name, "start_task");
  assert.equal(seen[0].args.projectId, undefined);
  assert.equal(seen[0].sessionToken, undefined);

  const res2 = await rpcCall(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "heartbeat",
        auth: { sessionToken: "legacy-session-token" },
        arguments: { projectId: UUID },
      },
    },
    async (tool) => {
      seen.push(tool);
      return { ok: true };
    },
  );
  assert.equal(res2.result.isError, false);
  assert.equal(seen[1].sessionToken, "legacy-session-token");

  const badAuth = await rpcCall(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "heartbeat", auth: { sessionToken: "ok", extra: true }, arguments: {} },
    },
    async () => undefined,
  );
  assert.equal(badAuth.error.code, -32602);
});

test("tools/call returns field-level INVALID messages and masks unrecognized key names", async () => {
  const res = await rpcCall(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_updates", arguments: { after: -1, super_secret_key: "nope" } },
    },
    async () => undefined,
  );
  assert.equal(res.result.isError, true);
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(body.error.code, "INVALID");
  assert.match(body.error.message, /after:/);
  assert.match(body.error.message, /Unexpected field\(s\)/);
  assert.ok(!body.error.message.includes("super_secret_key"));
});

test("auth/ACL Faults map to -320xx JSON-RPC errors; domain Faults stay in result.isError", async () => {
  for (const [code, [rpcCode]] of Object.entries(mcpErrors)) {
    const res = await rpcCall(
      { jsonrpc: "2.0", id: code, method: "tools/call", params: { name: "list_projects", arguments: {} } },
      async (tool) => {
        if (tool) throw new Fault(code as any);
      },
    );
    assert.equal(res.error.code, rpcCode);
    assert.equal(res.error.data.code, code);
  }

  const domain = await rpcCall(
    { jsonrpc: "2.0", id: "dom", method: "tools/call", params: { name: "list_projects", arguments: {} } },
    async (tool) => {
      if (tool) throw new Fault("CONFLICT");
    },
  );
  assert.equal(domain.result.isError, true);
  assert.equal(JSON.parse(domain.result.content[0].text).error.code, "CONFLICT");
});
