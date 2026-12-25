import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { ToolError } from "./errors.mjs";
import { INSTRUCTIONS, SERVER_NAME, SERVER_VERSION, TOOLS } from "./tools.mjs";

const JSON_RPC = "2.0";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class McpStdioServer {
  constructor(service, output) {
    this.service = service;
    this.output = output;
    this.nextRequestId = 1;
    this.rootsRequestId = null;
    this.rootsRequested = false;
    this.rootsWaiters = [];
    this.clientCapabilities = {};
    this.clientInfo = null;
    this.receivedInitialized = false;
    this.heartbeatTimer = null;
    this.rl = null;
    this.chain = Promise.resolve();
    this.debug = service.debug === true;
  }

  _log(...args) {
    process.stderr.write(`[tongqi-lite] ${args.map(String).join(" ")}\n`);
  }

  _debug(...args) {
    if (this.debug) this._log(...args);
  }

  _send(message) {
    this.output.write(JSON.stringify(message) + "\n");
  }

  _reply(id, result) {
    if (id === undefined) return;
    this._send({ jsonrpc: JSON_RPC, id, result });
  }

  _error(id, code, message) {
    this._send({ jsonrpc: JSON_RPC, id: id ?? null, error: { code, message } });
  }

  attach(input) {
    this.rl = readline.createInterface({ input, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      this.chain = this.chain.then(() => this.handleLine(line)).catch((error) => {
        this._log("line handler failed:", error?.stack ?? error);
      });
    });
    this.rl.on("close", () => {
      this.chain.finally(() => this.stopHeartbeat());
    });
  }

  startHeartbeat(intervalMs = 20_000) {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      try {
        this.service.heartbeat();
      } catch (error) {
        this._log("heartbeat failed:", error?.message ?? error);
      }
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  async handleLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this._error(null, -32700, `Parse error: ${error.message}`);
      return;
    }
    if (Array.isArray(message)) {
      this._error(null, -32600, "Batch requests are not supported by this server.");
      return;
    }
    if (!message || typeof message !== "object") {
      this._error(null, -32600, "Invalid Request");
      return;
    }
    await this.handleMessage(message);
  }

  async handleMessage(message) {
    const id = message.id;
    const method = message.method;
    if (typeof method === "string") {
      if (method.startsWith("notifications/")) {
        await this.handleNotification(method, message.params ?? {});
        return;
      }
      if (id === undefined) return; // unknown notification: no response
      try {
        await this.handleRequest(id, method, message.params ?? {});
      } catch (error) {
        if (error instanceof ToolError) {
          this._error(id, -32603, `[${error.code}] ${error.message}`);
        } else {
          this._log("request failed:", error?.stack ?? error);
          this._error(id, -32603, "Internal error");
        }
      }
      return;
    }
    if (id !== undefined && ("result" in message || "error" in message)) {
      this.handleResponse(message);
    }
  }

  async handleRequest(id, method, params) {
    if (method === "initialize") {
      this._reply(id, this.handleInitialize(params));
      return;
    }
    if (method === "ping") {
      this._reply(id, {});
      return;
    }
    if (method === "tools/list") {
      this._reply(id, { tools: TOOLS });
      return;
    }
    if (method === "tools/call") {
      await this.handleToolsCall(id, params);
      return;
    }
    this._error(id, -32601, `Method not found: ${method}`);
  }

  handleInitialize(params) {
    this.clientCapabilities =
      params && params.capabilities && typeof params.capabilities === "object" ? params.capabilities : {};
    this.clientInfo = params?.clientInfo ?? null;
    if (this.clientInfo) this.service.configureClient(this.clientInfo);
    return {
      protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: INSTRUCTIONS,
    };
  }

  async handleNotification(method, params) {
    if (method === "notifications/initialized") {
      this.receivedInitialized = true;
      if (this.clientCapabilities && Object.prototype.hasOwnProperty.call(this.clientCapabilities, "roots")) {
        this.requestRoots();
      }
      return;
    }
    if (method === "notifications/roots/list_changed") {
      this.requestRoots();
    }
  }

  requestRoots() {
    if (this.rootsRequestId !== null) return;
    const id = `tongqi-roots-${this.nextRequestId++}`;
    this.rootsRequestId = id;
    this.rootsRequested = true;
    this._send({ jsonrpc: JSON_RPC, id, method: "roots/list" });
  }

  handleResponse(message) {
    if (message.id !== this.rootsRequestId) return;
    this.rootsRequestId = null;
    if (message.error) {
      this._debug("roots/list error:", JSON.stringify(message.error));
      this.resolveRootsWaiters();
      return;
    }
    const roots = Array.isArray(message.result?.roots) ? message.result.roots : [];
    const paths = [];
    for (const root of roots) {
      if (!root || typeof root.uri !== "string" || !root.uri.startsWith("file:")) continue;
      try {
        paths.push(fileURLToPath(root.uri));
      } catch {
        // ignore malformed file URI from the client
      }
    }
    this._debug("roots/list:", paths.join(", "));
    this.service.setRoots(paths);
    this.resolveRootsWaiters();
  }

  resolveRootsWaiters() {
    for (const resolve of this.rootsWaiters) resolve();
    this.rootsWaiters = [];
  }

  async waitForRoots(ms) {
    if (this.rootsRequestId === null) return;
    await Promise.race([new Promise((resolve) => this.rootsWaiters.push(resolve)), delay(ms)]);
  }

  async handleToolsCall(id, params) {
    const name = params?.name;
    if (typeof name !== "string") {
      this._error(id, -32602, "tools/call: missing tool name");
      return;
    }
    if (!TOOLS.some((tool) => tool.name === name)) {
      this._error(id, -32602, `Unknown tool: ${name}`);
      return;
    }
    const args = params?.arguments ?? {};
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      this._error(id, -32602, "tools/call: arguments must be an object");
      return;
    }
    if (
      !this.rootsRequested &&
      !this.service.activeRoot &&
      this.clientCapabilities &&
      Object.prototype.hasOwnProperty.call(this.clientCapabilities, "roots")
    ) {
      this.requestRoots();
    }
    if (this.rootsRequestId !== null) await this.waitForRoots(200);

    try {
      const data = await this.service.handleTool(name, args);
      this._reply(id, { content: [{ type: "text", text: JSON.stringify(data) }] });
    } catch (error) {
      if (error instanceof ToolError) {
        this._reply(id, { content: [{ type: "text", text: `[${error.code}] ${error.message}` }], isError: true });
        return;
      }
      this._log("tool failed:", error?.stack ?? error);
      this._reply(id, {
        content: [
          {
            type: "text",
            text: "[INTERNAL] 同契工具内部错误。请查看 MCP 服务 stderr 日志（TONGQI_LITE_DEBUG=1 可开详细日志）。",
          },
        ],
        isError: true,
      });
    }
  }
}

export function startStdioServer({ service, input = process.stdin, output = process.stdout, heartbeatMs = 20_000 }) {
  const server = new McpStdioServer(service, output);
  server.attach(input);
  server.startHeartbeat(heartbeatMs);
  return server;
}
