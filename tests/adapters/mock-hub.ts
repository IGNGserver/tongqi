import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import {
  failure,
  input as inputSchemas,
  output as outputSchemas,
  tools as mcpTools,
  type Conflict,
  type Context,
  type Event,
  type Operation,
  type Request,
  type Response,
  type Scope,
  type Session,
  type Task,
} from "../../packages/protocol/v1.ts";

type Contract = Context["contracts"][number];
type Message = Context["messages"][number];

const offlineDefaultMs = 90_000;

type Role = "owner" | "admin" | "developer" | "observer";

interface UserState {
  userId: string;
  username: string;
  token: string;
}

interface AgentState {
  agentId: string;
  userId: string;
  projectId: string;
  device: string;
  harness: string;
  token: string;
  revoked: boolean;
}

interface SessionState {
  sessionId: string;
  userId: string;
  agentId: string | null;
  projectId: string;
  device: string;
  harness: string;
  token: string;
  lastSeen: number;
  online: boolean;
}

interface ProjectState {
  projectId: string;
  name: string;
  members: Map<string, Role>;
  repos: Set<string>;
  tasks: Map<string, Task>;
  contracts: Map<string, Contract>;
  messages: Map<string, Message>;
  events: Event[];
  cursor: number;
}

interface IdempotencyEntry {
  op: Operation;
  inputKey: string;
  response: unknown;
}

interface AuthContext {
  kind: "user" | "agent" | "session";
  key: string;
  userId: string;
  projectId?: string;
  sessionId: string | null;
  user?: UserState;
  agent?: AgentState;
  session?: SessionState;
}

interface MockFailure {
  status: number;
  code: string;
  message: string;
}

class HubError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface MockRequestRecord {
  op: string;
  status: number;
  authKind?: string;
  authId?: string;
  body?: unknown;
}

export interface MockOptions {
  offlineAfterMs?: number;
  failOnceBefore?: Record<string, number>;
  failOnceAfterApply?: Record<string, number>;
}

function newToken(): string {
  return randomBytes(32).toString("hex");
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isOnline(session: SessionState, offlineAfterMs: number): boolean {
  return session.online && Date.now() - session.lastSeen < offlineAfterMs;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

function scopeOverlaps(a: Scope, b: Scope): boolean {
  if (a.repo !== b.repo) return false;
  if (a.symbol !== undefined || b.symbol !== undefined) {
    if (a.symbol !== undefined && b.symbol !== undefined && a.symbol === b.symbol) return true;
  }
  if (a.path === b.path) return true;
  if (a.kind === "dir" && (b.path === a.path || b.path.startsWith(`${a.path}/`))) return true;
  if (b.kind === "dir" && (a.path === b.path || a.path.startsWith(`${b.path}/`))) return true;
  return false;
}

function conflictLevel(a: Scope, b: Scope): Conflict["level"] {
  if (a.kind === "exclusive" || b.kind === "exclusive") return "exclusive";
  if (a.symbol !== undefined && b.symbol !== undefined && a.symbol === b.symbol) return "coordinate";
  if (a.kind === "api" || b.kind === "api" || a.kind === "schema" || b.kind === "schema") return "contract";
  return "warn";
}

function allTaskScopes(task: Task): Scope[] {
  const seen = new Map<string, Scope>();
  for (const scope of [...task.planned, ...task.actual]) {
    seen.set(`${scope.kind}|${scope.repo}|${scope.path}|${scope.symbol ?? ""}`, scope);
  }
  return [...seen.values()];
}

export class MockHub {
  readonly url: string;
  readonly port: number;
  readonly options: Required<Pick<MockOptions, "offlineAfterMs">> & MockOptions;
  readonly requests: MockRequestRecord[] = [];
  private codes = new Map<string,string>();
  loginCode(username:string) {
    const code = randomBytes(32).toString("base64url");
    this.codes.set(code,username);
    return code;
  }
  readonly users = new Map<string, UserState>();
  readonly agents = new Map<string, AgentState>();
  readonly sessions = new Map<string, SessionState>();
  readonly projects = new Map<string, ProjectState>();
  readonly idempotency = new Map<string, IdempotencyEntry>();
  private server: ReturnType<typeof createServer>;
  private closed = false;
  private requestCounter = 0;
  private wsSockets = new Set<Duplex>();

  constructor(server: ReturnType<typeof createServer>, port: number, options: MockOptions) {
    this.server = server;
    this.port = port;
    this.options = { offlineAfterMs: options.offlineAfterMs ?? offlineDefaultMs, ...options };
    this.url = `http://127.0.0.1:${port}`;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.wsSockets) socket.destroy();
    this.wsSockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  invalidateUserToken(userId: string): void {
    const user = [...this.users.values()].find((item) => item.userId === userId);
    if (user !== undefined) user.token = newToken();
  }

  invalidateAgentToken(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (agent !== undefined) agent.token = newToken();
  }

  invalidateSessionToken(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session !== undefined) session.token = newToken();
  }

  simulateOffline(sessionId: string, options: { loseLease?: boolean } = {}): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new Error(`unknown mock session ${sessionId}`);
    session.online = false;
    if (options.loseLease === true) {
      session.lastSeen = Date.now() - this.options.offlineAfterMs - 1000;
      const project = this.projects.get(session.projectId);
      if (project !== undefined) {
        for (const task of project.tasks.values()) {
          if (task.sessionId === sessionId) task.leaseActive = false;
        }
      }
    } else {
      session.lastSeen = Date.now();
    }
  }

  findSessionByHarness(harness: string): SessionState | undefined {
    return [...this.sessions.values()].find((session) => session.harness === harness);
  }

  failOnce(kind: "failOnceBefore" | "failOnceAfterApply", op: string, count = 1): void {
    const map = (this.options[kind] ??= {});
    map[op] = (map[op] ?? 0) + count;
  }

  private takeFail(kind: "failOnceBefore" | "failOnceAfterApply", op: string): boolean {
    const map = this.options[kind];
    if (map === undefined) return false;
    const count = map[op] ?? 0;
    if (count <= 0) return false;
    map[op] = count - 1;
    return true;
  }

  private addEvent(
    project: ProjectState,
    op: string,
    auth: AuthContext,
    subject: string,
    message?: Message,
  ): void {
    const event: Event = {
      cursor: ++project.cursor,
      projectId: project.projectId,
      at: new Date().toISOString(),
      type: op,
      userId: auth.userId,
      sessionId: auth.sessionId,
      subject: subject.slice(0, 200),
    };
    if (message !== undefined) event.message = clone(message);
    project.events.push(event);
  }

  private authFromRequest(req: IncomingMessage): AuthContext | undefined {
    const header = req.headers.authorization;
    if (header === undefined || !header.startsWith("Bearer ")) return undefined;
    const token = header.slice("Bearer ".length);
    if (token.length === 0) return undefined;
    return this.authFromToken(token);
  }

  private authFromToken(token: string): AuthContext | undefined {
    if (token.length === 0) return undefined;
    for (const user of this.users.values()) {
      if (user.token === token) {
        return {
          kind: "user",
          key: `user:${user.userId}`,
          userId: user.userId,
          sessionId: null,
          user,
        };
      }
    }
    for (const agent of this.agents.values()) {
      if (!agent.revoked && agent.token === token) {
        return {
          kind: "agent",
          key: `agent:${agent.agentId}`,
          userId: agent.userId,
          projectId: agent.projectId,
          sessionId: null,
          agent,
        };
      }
    }
    for (const session of this.sessions.values()) {
      if (session.token === token) {
        return {
          kind: "session",
          key: `session:${session.sessionId}`,
          userId: session.userId,
          projectId: session.projectId,
          sessionId: session.sessionId,
          session,
        };
      }
    }
    return undefined;
  }

  private requireSession(auth: AuthContext): SessionState {
    if (auth.kind !== "session" || auth.session === undefined) {
      throw new HubError(403, "FORBIDDEN", "session credential required");
    }
    return auth.session;
  }

  private requireUser(auth: AuthContext): UserState {
    if (auth.kind !== "user" || auth.user === undefined) {
      throw new HubError(403, "FORBIDDEN", "user credential required");
    }
    return auth.user;
  }

  private projectFor(auth: AuthContext, projectId: string): ProjectState {
    const project = this.projects.get(projectId);
    if (project === undefined) throw new HubError(404, "NOT_FOUND", "project not found");
    if (auth.kind === "user") {
      if (!project.members.has(auth.userId)) throw new HubError(403, "FORBIDDEN", "not a project member");
      return project;
    }
    if (auth.kind === "agent") {
      if (auth.agent === undefined || auth.agent.projectId !== projectId || auth.agent.revoked) {
        throw new HubError(403, "FORBIDDEN", "agent is not scoped to this project");
      }
      return project;
    }
    if (auth.session === undefined || auth.session.projectId !== projectId) {
      throw new HubError(403, "FORBIDDEN", "session is not scoped to this project");
    }
    return project;
  }

  private roleOf(project: ProjectState, userId: string): Role | undefined {
    return project.members.get(userId);
  }

  private sessionView(session: SessionState): Session {
    return {
      sessionId: session.sessionId,
      userId: session.userId,
      agentId: session.agentId,
      device: session.device,
      harness: session.harness,
      lastSeen: iso(session.lastSeen),
      online: isOnline(session, this.options.offlineAfterMs),
    };
  }

  private agentView(agent: AgentState) {
    return {
      agentId: agent.agentId,
      userId: agent.userId,
      device: agent.device,
      harness: agent.harness,
      revoked: agent.revoked,
    };
  }

  private taskView(project: ProjectState, task: Task): Task {
    this.refreshLeases(project);
    const latest = project.tasks.get(task.taskId) ?? task;
    const copy = clone(latest);
    copy.leaseActive = latest.leaseActive && latest.sessionId !== null && this.sessionIsOnline(latest.sessionId);
    copy.blockers = latest.dependsOn.filter((depId) => {
      const dep = project.tasks.get(depId);
      return dep === undefined || dep.merge !== "merged";
    });
    return copy;
  }

  private sessionIsOnline(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session !== undefined && isOnline(session, this.options.offlineAfterMs);
  }

  private refreshLeases(project: ProjectState): void {
    for (const task of project.tasks.values()) {
      if (!task.leaseActive || task.sessionId === null) continue;
      if (!this.sessionIsOnline(task.sessionId)) task.leaseActive = false;
    }
  }

  private computeConflicts(
    project: ProjectState,
    taskId: string,
    scopes: Scope[],
  ): Conflict[] {
    const conflicts: Conflict[] = [];
    for (const other of project.tasks.values()) {
      if (other.taskId === taskId) continue;
      if (other.progress === "finished" || other.merge === "merged") continue;
      const otherScopes = allTaskScopes(other);
      for (const scope of scopes) {
        for (const otherScope of otherScopes) {
          if (scopeOverlaps(scope, otherScope)) {
            conflicts.push({
              taskId,
              otherTaskId: other.taskId,
              level: conflictLevel(scope, otherScope),
              scope: clone(scope),
              otherScope: clone(otherScope),
            });
          }
        }
      }
    }
    return conflicts;
  }

  private globalConflicts(project: ProjectState): Conflict[] {
    const result: Conflict[] = [];
    const tasks = [...project.tasks.values()].filter((task) => task.progress !== "finished" && task.merge !== "merged");
    const seen = new Set<string>();
    for (let i = 0; i < tasks.length; i++) {
      const a = tasks[i];
      const scopesA = allTaskScopes(a);
      for (let j = i + 1; j < tasks.length; j++) {
        const b = tasks[j];
        const scopesB = allTaskScopes(b);
        for (const sa of scopesA) {
          for (const sb of scopesB) {
            if (!scopeOverlaps(sa, sb)) continue;
            const [leftTask, rightTask] = a.taskId < b.taskId ? [a, b] : [b, a];
            const [leftScope, rightScope] = a.taskId < b.taskId ? [sa, sb] : [sb, sa];
            const key = `${leftTask.taskId}|${rightTask.taskId}|${leftScope.path}|${rightScope.path}|${leftScope.symbol ?? ""}|${rightScope.symbol ?? ""}`;
            if (seen.has(key)) continue;
            seen.add(key);
            result.push({
              taskId: leftTask.taskId,
              otherTaskId: rightTask.taskId,
              level: conflictLevel(leftScope, rightScope),
              scope: clone(leftScope),
              otherScope: clone(rightScope),
            });
          }
        }
      }
    }
    return result;
  }

  private buildContext(auth: AuthContext, project: ProjectState): Context {
    this.refreshLeases(project);
    const members = [...project.members.entries()].map(([userId, role]) => {
      const user = [...this.users.values()].find((item) => item.userId === userId);
      return { userId, username: user?.username ?? "unknown", role };
    });
    const agents = [...this.agents.values()]
      .filter((agent) => agent.projectId === project.projectId)
      .map((agent) => this.agentView(agent));
    const sessions = [...this.sessions.values()]
      .filter((session) => session.projectId === project.projectId)
      .map((session) => this.sessionView(session));
    const tasks = [...project.tasks.values()].map((task) => this.taskView(project, task));
    const contracts = [...project.contracts.values()].map((contract) => clone(contract));
    const conflicts = this.globalConflicts(project);
    const messages = [...project.messages.values()]
      .filter((message) => message.toSessionId === null || message.toSessionId === auth.sessionId || message.sessionId === auth.sessionId || auth.kind === "user" && project.members.get(auth.userId) === "owner")
      .slice(-100)
      .map((message) => clone(message));
    return {
      project: {
        projectId: project.projectId,
        name: project.name,
        role: this.roleOf(project, auth.userId) ?? "observer",
      },
      userId: auth.userId,
      sessionId: auth.sessionId,
      cursor: project.cursor,
      members,
      agents,
      repos: [...project.repos].sort(),
      sessions,
      tasks,
      contracts,
      conflicts,
      messages,
    };
  }

  private checkOwner(project: ProjectState, auth: AuthContext, taskId: string): Task {
    const session = this.requireSession(auth);
    const task = project.tasks.get(taskId);
    if (task === undefined) throw new HubError(404, "NOT_FOUND", "task not found");
    this.refreshLeases(project);
    if (task.progress === "finished") throw new HubError(409, "CONFLICT", "task is finished");
    if (task.sessionId !== session.sessionId) throw new HubError(403, "NOT_OWNER", "task is not owned by this session");
    if (!task.leaseActive) throw new HubError(409, "STALE_SESSION", "task lease is not active");
    return task;
  }

  private createEventForMessage(project: ProjectState, auth: AuthContext, op: string, message: Message): void {
    this.addEvent(project, op, auth, message.messageId, message);
  }

  private stableInputKey(value: unknown): string {
    return JSON.stringify(value);
  }


  private async handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let rawText = "";
    try {
      rawText = await readBody(req);
    } catch {
      this.sendFailure(res, 400, "INVALID", "cannot read request body");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const message = parsed as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      this.send(res, 400, { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const auth = this.authFromRequest(req);
    if (auth === undefined) {
      this.sendFailure(res, 401, "UNAUTHENTICATED", "session credential required");
      return;
    }
    if (auth.kind !== "session" || auth.session === undefined) {
      this.sendFailure(res, 403, "FORBIDDEN", "session credential required");
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    if (!hasId) {
      // JSON-RPC notification (for example notifications/initialized).
      res.statusCode = 202;
      res.end();
      return;
    }
    const id = message.id;
    const method = message.method;
    if (method === "initialize") {
      const params = (message.params ?? {}) as { protocolVersion?: unknown };
      this.send(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "tongqi-mock", version: "1.0.0" },
        },
      });
      return;
    }
    if (method === "tools/list") {
      this.send(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: mcpTools.map((name) => ({
            name,
            description: `Tongqi ${name} (synthetic mock)`,
            inputSchema: { type: "object" },
          })),
        },
      });
      return;
    }
    if (method === "ping") {
      this.send(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/call") {
      const params = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params.name !== "string" || !(mcpTools as readonly string[]).includes(params.name)) {
        this.send(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Unknown tool" },
        });
        return;
      }
      const toolName = params.name as Operation;
      const args = params.arguments ?? {};
      const parsedInput = inputSchemas[toolName].safeParse(args);
      if (!parsedInput.success) {
        const failureBody = { error: { code: "INVALID", message: "Invalid tool arguments" } };
        this.send(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(failureBody) }],
            isError: true,
          },
        });
        return;
      }
      this.record(`mcp/${toolName}`, 200, auth.kind, auth.key, args);
      try {
        const result = await this.dispatch(
          toolName,
          parsedInput.data as Record<string, unknown>,
          auth,
        );
        const parsedOutput = outputSchemas[toolName].safeParse(result);
        if (!parsedOutput.success) {
          this.send(res, 200, {
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: "mock tool output validation failed" },
          });
          return;
        }
        this.send(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(parsedOutput.data) }],
          },
        });
      } catch (error) {
        if (error instanceof HubError) {
          const failureBody = { error: { code: error.code, message: error.message } };
          this.send(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(failureBody) }],
              isError: true,
            },
          });
          return;
        }
        this.send(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "mock internal error" },
        });
      }
      return;
    }
    this.send(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Method not found" },
    });
  }


  handleUpgrade(req: IncomingMessage, socket: Duplex): void {
    if (req.url !== "/ws") {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || req.headers.upgrade?.toLowerCase() !== "websocket") {
      socket.destroy();
      return;
    }
    this.wsSockets.add(socket);
    socket.on("close", () => this.wsSockets.delete(socket));
    socket.on("error", () => this.wsSockets.delete(socket));
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    let buffer = Buffer.alloc(0);
    let subscribed = false;
    const sendFrame = (opcode: number, payload: Buffer): void => {
      if (socket.destroyed) return;
      const header: number[] = [0x80 | opcode];
      if (payload.length < 126) header.push(payload.length);
      else if (payload.length < 65536) header.push(126, (payload.length >> 8) & 0xff, payload.length & 0xff);
      else {
        header.push(127);
        for (let shift = 56; shift >= 0; shift -= 8) header.push(0, 0, 0, 0, 0, 0, 0, 0);
        let value = payload.length;
        for (let i = 7; i >= 0; i--) {
          header[2 + i] = value & 0xff;
          value = Math.floor(value / 256);
        }
      }
      socket.write(Buffer.concat([Buffer.from(header), payload]));
    };
    const sendJson = (value: unknown): void => {
      sendFrame(1, Buffer.from(JSON.stringify(value), "utf8"));
    };
    const closeWith = (code: number, reason: string): void => {
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
      payload.writeUInt16BE(code, 0);
      payload.write(reason, 2, "utf8");
      sendFrame(8, payload);
      socket.end();
      this.wsSockets.delete(socket);
    };
    const handleFrame = (opcode: number, payload: Buffer): void => {
      if (opcode === 8) {
        sendFrame(8, Buffer.alloc(0));
        socket.end();
        this.wsSockets.delete(socket);
        return;
      }
      if (opcode === 9) {
        sendFrame(10, payload);
        return;
      }
      if (opcode !== 1) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload.toString("utf8"));
      } catch {
        closeWith(1008, "invalid subscription");
        return;
      }
      if (!subscribed) {
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          closeWith(1008, "invalid subscription");
          return;
        }
        const sub = parsed as { token?: unknown; projectId?: unknown; after?: unknown };
        const after = sub.after;
        if (typeof sub.token !== "string" || typeof sub.projectId !== "string" || typeof after !== "number") {
          closeWith(1008, "invalid subscription");
          return;
        }
        const auth = this.authFromToken(sub.token);
        if (auth === undefined) {
          closeWith(4401, "unauthenticated");
          return;
        }
        let project: ProjectState;
        try {
          project = this.projectFor(auth, sub.projectId);
        } catch (error) {
          if (error instanceof HubError && error.status === 403) {
            closeWith(4403, "forbidden");
          } else {
            closeWith(1008, "invalid project");
          }
          return;
        }
        if (!Number.isInteger(after) || after < 0) {
          closeWith(1008, "invalid cursor");
          return;
        }
        subscribed = true;
        const events = project.events.filter((event) => event.cursor > after).map((event) => clone(event));
        this.record("ws/subscribe", 101, auth.kind, auth.key, { projectId: sub.projectId, after });
        sendJson({ events, cursor: project.cursor, more: false });
      }
    };
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const first = buffer[0];
        const second = buffer[1];
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          const high = buffer.readUInt32BE(2);
          const low = buffer.readUInt32BE(6);
          if (high !== 0 || low > 1024 * 1024) {
            closeWith(1009, "frame too large");
            return;
          }
          length = low;
          offset = 10;
        }
        let mask: Buffer | undefined;
        if (masked) {
          if (buffer.length < offset + 4) return;
          mask = buffer.subarray(offset, offset + 4);
          offset += 4;
        }
        if (buffer.length < offset + length) return;
        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        if (mask !== undefined) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        }
        buffer = buffer.subarray(offset + length);
        handleFrame(opcode, payload);
        if (socket.destroyed) return;
      }
    });
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET" && req.url === "/health") {
      this.send(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && req.url === "/mcp") {
      await this.handleMcp(req, res);
      return;
    }
    if (req.method !== "POST" || req.url === undefined || !req.url.startsWith("/v1/")) {
      this.sendFailure(res, 404, "NOT_FOUND", "route not found");
      return;
    }
    const op = req.url.slice("/v1/".length) as Operation;
    if (!(op in inputSchemas)) {
      this.sendFailure(res, 404, "NOT_FOUND", "operation not found");
      return;
    }
    let rawText = "";
    try {
      rawText = await readBody(req);
    } catch {
      this.sendFailure(res, 400, "INVALID", "cannot read request body");
      return;
    }
    let raw: unknown;
    try {
      raw = rawText.length === 0 ? {} : JSON.parse(rawText);
    } catch {
      this.sendFailure(res, 400, "INVALID", "invalid JSON body");
      return;
    }
    const parsedInput = inputSchemas[op].safeParse(raw);
    if (!parsedInput.success) {
      this.record(op, 400, undefined, undefined, raw);
      this.sendFailure(res, 400, "INVALID", "Invalid input");
      return;
    }
    const input = parsedInput.data as Record<string, unknown>;
    if (this.takeFail("failOnceBefore", op)) {
      this.record(op, 500, undefined, undefined, input);
      this.sendFailure(res, 500, "INTERNAL", "injected failure before apply");
      return;
    }
    const needsAuth = op !== "redeem_cli_code";
    const auth = this.authFromRequest(req);
    if (needsAuth && auth === undefined) {
      this.record(op, 401, undefined, undefined, input);
      this.sendFailure(res, 401, "UNAUTHENTICATED", "missing or invalid credential");
      return;
    }
    let idempotencyKey: string | undefined;
    if (auth !== undefined && typeof input.requestId === "string") {
      const projectId = typeof input.projectId === "string" ? input.projectId : "";
      idempotencyKey = `${auth.key}|${projectId}|${op}|${input.requestId}`;
      const existing = this.idempotency.get(idempotencyKey);
      if (existing !== undefined) {
        const inputKey = this.stableInputKey(input);
        if (existing.op !== op || existing.inputKey !== inputKey) {
          this.record(op, 409, auth.kind, auth.key, input);
          this.sendFailure(res, 409, "CONFLICT", "requestId reused with different operation or input");
          return;
        }
        const cached = outputSchemas[op].safeParse(existing.response);
        if (!cached.success) {
          this.sendFailure(res, 500, "INTERNAL", "mock cached response invalid");
          return;
        }
        this.record(op, 200, auth.kind, auth.key, input);
        this.send(res, 200, cached.data);
        return;
      }
    }

    try {
      const result = await this.dispatch(op, input, auth);
      const parsedOutput = outputSchemas[op].safeParse(result);
      if (!parsedOutput.success) {
        throw new HubError(500, "INTERNAL", `mock output validation failed for ${op}`);
      }
      if (idempotencyKey !== undefined) {
        this.idempotency.set(idempotencyKey, {
          op,
          inputKey: this.stableInputKey(input),
          response: clone(parsedOutput.data),
        });
      }
      if (this.takeFail("failOnceAfterApply", op)) {
        this.record(op, 500, auth?.kind, auth?.key, input);
        this.sendFailure(res, 500, "INTERNAL", "injected failure after apply");
        return;
      }
      this.record(op, 200, auth?.kind, auth?.key, input);
      this.send(res, 200, parsedOutput.data);
    } catch (error) {
      if (error instanceof HubError) {
        const code = failure.safeParse({ error: { code: error.code, message: error.message } });
        if (!code.success) {
          this.sendFailure(res, error.status, "INTERNAL", "mock failure message invalid");
          return;
        }
        this.record(op, error.status, auth?.kind, auth?.key, input);
        this.send(res, error.status, code.data);
        return;
      }
      this.record(op, 500, auth?.kind, auth?.key, input);
      this.sendFailure(res, 500, "INTERNAL", "mock internal error");
    }
  }

  private async dispatch(
    op: Operation,
    input: Record<string, unknown>,
    auth: AuthContext | undefined,
  ): Promise<unknown> {
    switch (op) {
      case "redeem_cli_code": {
        const code = String(input.code);
        const username = this.codes.get(code);
        this.codes.delete(code);
        if (!username) throw new HubError(401,"UNAUTHENTICATED","invalid code");
        const user = [...this.users.values()].find(u=>u.username===username) ??
          {userId:randomUUID(),username,token:newToken()};
        this.users.set(user.userId,user);
        return user;
      }
      case "logout": {
        const user = this.requireUser(auth!);
        user.token = newToken();
        return { ok: true };
      }
      case "list_projects": {
        const user = this.requireUser(auth!);
        const projects = [...this.projects.values()]
          .filter((project) => project.members.has(user.userId))
          .map((project) => ({
            projectId: project.projectId,
            name: project.name,
            role: project.members.get(user.userId)!,
          }));
        return { projects };
      }
      case "create_project": {
        const user = this.requireUser(auth!);
        const projectId = randomUUID();
        const project: ProjectState = {
          projectId,
          name: input.name as string,
          members: new Map([[user.userId, "owner"]]),
          repos: new Set(),
          tasks: new Map(),
          contracts: new Map(),
          messages: new Map(),
          events: [],
          cursor: 0,
        };
        this.projects.set(projectId, project);
        return { projectId, name: project.name, role: "owner" };
      }
      case "set_member": {
        const user = this.requireUser(auth!);
        const project = this.projectFor(auth!, input.projectId as string);
        const actorRole = project.members.get(user.userId);
        if (actorRole !== "owner" && actorRole !== "admin") throw new HubError(403, "FORBIDDEN", "owner/admin required");
        const target = [...this.users.values()].find((item) => item.username === input.username);
        if (target === undefined) throw new HubError(404, "NOT_FOUND", "username not registered");
        const role = input.role as Role | null;
        if (actorRole === "admin" && (role === "owner" || role === "admin")) {
          throw new HubError(403, "FORBIDDEN", "admin cannot manage owner/admin roles");
        }
        if (role === null) project.members.delete(target.userId);
        else project.members.set(target.userId, role);
        return { ok: true };
      }
      case "add_repo": {
        const user = this.requireUser(auth!);
        const project = this.projectFor(auth!, input.projectId as string);
        const actorRole = project.members.get(user.userId);
        if (actorRole !== "owner" && actorRole !== "admin") throw new HubError(403, "FORBIDDEN", "owner/admin required");
        project.repos.add(input.repo as string);
        this.addEvent(project, op, auth!, input.repo as string);
        return { ok: true };
      }
      case "issue_agent": {
        const user = this.requireUser(auth!);
        const project = this.projectFor(auth!, input.projectId as string);
        const agent: AgentState = {
          agentId: randomUUID(),
          userId: user.userId,
          projectId: project.projectId,
          device: input.device as string,
          harness: input.harness as string,
          token: newToken(),
          revoked: false,
        };
        this.agents.set(agent.agentId, agent);
        return { token: agent.token, agent: this.agentView(agent) };
      }
      case "revoke_agent": {
        const user = this.requireUser(auth!);
        const project = this.projectFor(auth!, input.projectId as string);
        const agent = this.agents.get(input.agentId as string);
        if (agent === undefined || agent.projectId !== project.projectId) {
          throw new HubError(404, "NOT_FOUND", "agent not found");
        }
        const actorRole = project.members.get(user.userId);
        if (agent.userId !== user.userId && actorRole !== "owner" && actorRole !== "admin") {
          throw new HubError(403, "FORBIDDEN", "cannot revoke another user's agent");
        }
        agent.revoked = true;
        return { ok: true };
      }
      case "open_session": {
        if (auth === undefined) throw new HubError(401, "UNAUTHENTICATED", "authentication required");
        const project = this.projectFor(auth, input.projectId as string);
        const device = input.device as string;
        const harness = input.harness as string;
        if (auth.kind === "agent") {
          if (auth.agent === undefined || auth.agent.device !== device || auth.agent.harness !== harness) {
            throw new HubError(403, "FORBIDDEN", "agent device/harness must match");
          }
        }
        const session: SessionState = {
          sessionId: randomUUID(),
          userId: auth.userId,
          agentId: auth.kind === "agent" && auth.agent !== undefined ? auth.agent.agentId : null,
          projectId: project.projectId,
          device,
          harness,
          token: newToken(),
          lastSeen: Date.now(),
          online: true,
        };
        this.sessions.set(session.sessionId, session);
        this.addEvent(project, op, { ...auth, sessionId: session.sessionId }, session.sessionId);
        return { token: session.token, session: this.sessionView(session) };
      }
      case "heartbeat": {
        if (auth === undefined || auth.kind !== "session" || auth.session === undefined) {
          throw new HubError(403, "FORBIDDEN", "session credential required");
        }
        const session = auth.session;
        const project = this.projectFor(auth, input.projectId as string);
        if (Date.now() - session.lastSeen >= this.options.offlineAfterMs) {
          for (const task of project.tasks.values()) {
            if (task.sessionId === session.sessionId) task.leaseActive = false;
          }
        }
        session.online = true;
        session.lastSeen = Date.now();
        return this.sessionView(session);
      }
      case "get_context": {
        if (auth === undefined) throw new HubError(401, "UNAUTHENTICATED", "authentication required");
        const project = this.projectFor(auth, input.projectId as string);
        return this.buildContext(auth, project);
      }
      case "get_updates": {
        if (auth === undefined) throw new HubError(401, "UNAUTHENTICATED", "authentication required");
        const project = this.projectFor(auth, input.projectId as string);
        const after = input.after as number;
        const events = project.events.filter((event) => event.cursor > after).map((event) => clone(event));
        return {
          events,
          cursor: project.cursor,
          more: false,
        };
      }
      case "start_task": {
        const session = this.requireSession(auth!);
        const project = this.projectFor(auth!, input.projectId as string);
        const taskId = randomUUID();
        const task: Task = {
          taskId,
          title: input.title as string,
          sessionId: session.sessionId,
          progress: "active",
          note: null,
          result: null,
          planned: (input.planned as Scope[] | undefined) ?? [],
          actual: [],
          bindings: (input.bindings as Task["bindings"] | undefined) ?? [],
          dependsOn: [],
          blockers: [],
          merge: "open",
          checks: "unknown",
          leaseActive: true,
        };
        project.tasks.set(taskId, task);
        this.addEvent(project, op, auth!, taskId);
        return { task: this.taskView(project, task), conflicts: this.computeConflicts(project, taskId, allTaskScopes(task)) };
      }
      case "claim_task": {
        const session = this.requireSession(auth!);
        const project = this.projectFor(auth!, input.projectId as string);
        const task = project.tasks.get(input.taskId as string);
        if (task === undefined) throw new HubError(404, "NOT_FOUND", "task not found");
        if (task.progress === "finished") throw new HubError(409, "CONFLICT", "task is finished");
        this.refreshLeases(project);
        if (task.sessionId !== session.sessionId && task.leaseActive) {
          throw new HubError(409, "CONFLICT", "task is still held by an active session");
        }
        task.sessionId = session.sessionId;
        task.leaseActive = true;
        this.addEvent(project, op, auth!, task.taskId);
        return { task: this.taskView(project, task), conflicts: this.computeConflicts(project, task.taskId, allTaskScopes(task)) };
      }
      case "handoff_task": {
        const session = this.requireSession(auth!);
        const project = this.projectFor(auth!, input.projectId as string);
        const task = this.checkOwner(project, auth!, input.taskId as string);
        const toSessionId = input.toSessionId as string | undefined;
        if (toSessionId !== undefined) {
          const target = this.sessions.get(toSessionId);
          if (target === undefined || target.projectId !== project.projectId) {
            throw new HubError(404, "NOT_FOUND", "target session not found");
          }
          if (!isOnline(target, this.options.offlineAfterMs)) {
            throw new HubError(409, "CONFLICT", "target session is offline");
          }
          if (target.sessionId === session.sessionId) throw new HubError(400, "INVALID", "cannot hand off to self");
          task.sessionId = target.sessionId;
          task.leaseActive = true;
        } else {
          task.sessionId = null;
          task.leaseActive = false;
        }
        task.note = input.note as string;
        this.addEvent(project, op, auth!, task.taskId);
        return { task: this.taskView(project, task), conflicts: this.computeConflicts(project, task.taskId, allTaskScopes(task)) };
      }
      case "update_scope": {
        const project = this.projectFor(auth!, input.projectId as string);
        const task = this.checkOwner(project, auth!, input.taskId as string);
        const source = input.source as "planned" | "actual";
        task[source] = clone(input.scopes as Scope[]);
        if (source === "planned") task.leaseActive = task.leaseActive;
        this.addEvent(project, op, auth!, task.taskId);
        return { task: this.taskView(project, task), conflicts: this.computeConflicts(project, task.taskId, allTaskScopes(task)) };
      }
      case "report_progress": {
        const project = this.projectFor(auth!, input.projectId as string);
        const task = this.checkOwner(project, auth!, input.taskId as string);
        task.progress = input.progress as Task["progress"];
        task.note = input.note as string;
        if (input.bindings !== undefined) task.bindings = clone(input.bindings as Task["bindings"]);
        this.addEvent(project, op, auth!, task.taskId);
        return { task: this.taskView(project, task), conflicts: this.computeConflicts(project, task.taskId, allTaskScopes(task)) };
      }
      case "check_conflicts": {
        if (auth === undefined) throw new HubError(401, "UNAUTHENTICATED", "authentication required");
        const project = this.projectFor(auth, input.projectId as string);
        const taskId = input.taskId as string;
        const task = project.tasks.get(taskId);
        if (task === undefined) throw new HubError(404, "NOT_FOUND", "task not found");
        const scopes = (input.scopes as Scope[] | undefined) ?? allTaskScopes(task);
        return { conflicts: this.computeConflicts(project, taskId, scopes) };
      }
      case "set_dependencies": {
        const project = this.projectFor(auth!, input.projectId as string);
        const task = this.checkOwner(project, auth!, input.taskId as string);
        const dependsOn = input.dependsOn as string[];
        for (const depId of dependsOn) {
          if (depId === task.taskId) throw new HubError(409, "CYCLE", "self dependency");
          if (!project.tasks.has(depId)) throw new HubError(404, "NOT_FOUND", "dependency task not found");
        }
        const state = new Map<string, string[]>();
        for (const item of project.tasks.values()) {
          state.set(item.taskId, item.taskId === task.taskId ? [...dependsOn] : [...item.dependsOn]);
        }
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const visit = (id: string): void => {
          if (visiting.has(id)) throw new HubError(409, "CYCLE", "Dependency cycle");
          if (visited.has(id)) return;
          visiting.add(id);
          for (const dep of state.get(id) ?? []) visit(dep);
          visiting.delete(id);
          visited.add(id);
        };
        visit(task.taskId);
        task.dependsOn = [...dependsOn];
        this.addEvent(project, op, auth!, task.taskId);
        return { task: this.taskView(project, task), conflicts: this.computeConflicts(project, task.taskId, allTaskScopes(task)) };
      }
      case "put_contract": {
        const project = this.projectFor(auth!, input.projectId as string);
        const task = this.checkOwner(project, auth!, input.taskId as string);
        const key = input.key as string;
        const existing = project.contracts.get(key);
        const expectedVersion = input.expectedVersion as number;
        if (existing === undefined) {
          if (expectedVersion !== 0) throw new HubError(409, "CONFLICT", "expectedVersion must be 0 for a new contract");
          const contract: Contract = {
            key,
            before: input.before as string,
            after: input.after as string,
            compatibility: input.compatibility as string,
            example: input.example as string,
            evidence: input.evidence as string,
            taskId: task.taskId,
            sessionId: task.sessionId ?? auth!.sessionId ?? "",
            version: 1,
          };
          project.contracts.set(key, contract);
          this.addEvent(project, op, auth!, key);
          return clone(contract);
        }
        if (existing.version !== expectedVersion) {
          throw new HubError(409, "CONFLICT", "contract version conflict");
        }
        existing.before = input.before as string;
        existing.after = input.after as string;
        existing.compatibility = input.compatibility as string;
        existing.example = input.example as string;
        existing.evidence = input.evidence as string;
        existing.taskId = task.taskId;
        existing.sessionId = task.sessionId ?? auth!.sessionId ?? "";
        existing.version += 1;
        this.addEvent(project, op, auth!, key);
        return clone(existing);
      }
      case "send_message": {
        const session = this.requireSession(auth!);
        const project = this.projectFor(auth!, input.projectId as string);
        const kind = input.kind as Message["kind"];
        let toSessionId = (input.toSessionId as string | undefined) ?? null;
        const replyTo = (input.replyTo as string | undefined) ?? null;
        if (kind === "ask" && (toSessionId === null || toSessionId === session.sessionId)) {
          throw new HubError(400, "INVALID", "ask requires another target session");
        }
        if (kind === "reply") {
          if (replyTo === null) throw new HubError(400, "INVALID", "reply requires replyTo");
          const original = project.messages.get(replyTo);
          if (original === undefined) throw new HubError(404, "NOT_FOUND", "reply target not found");
          if (original.toSessionId !== session.sessionId) throw new HubError(403, "FORBIDDEN", "only recipient can reply");
          original.needsReply = false;
          if (toSessionId === null) toSessionId = original.sessionId;
        }
        if (toSessionId !== null && !this.sessions.has(toSessionId)) {
          throw new HubError(404, "NOT_FOUND", "target session not found");
        }
        const taskId = (input.taskId as string | undefined) ?? null;
        if (taskId !== null && !project.tasks.has(taskId)) throw new HubError(404, "NOT_FOUND", "task not found");
        const message: Message = {
          messageId: randomUUID(),
          sessionId: session.sessionId,
          toSessionId,
          taskId,
          kind,
          replyTo,
          text: input.text as string,
          needsReply: kind === "ask",
          at: new Date().toISOString(),
        };
        project.messages.set(message.messageId, message);
        this.createEventForMessage(project, auth!, op, message);
        return clone(message);
      }
      case "finish_task": {
        const project = this.projectFor(auth!, input.projectId as string);
        const task = this.checkOwner(project, auth!, input.taskId as string);
        task.progress = "finished";
        task.result = {
          summary: input.summary as string,
          tests: input.tests as string,
          handoff: input.handoff as string,
        };
        task.leaseActive = false;
        this.addEvent(project, op, auth!, task.taskId);
        return { task: this.taskView(project, task), conflicts: this.computeConflicts(project, task.taskId, allTaskScopes(task)) };
      }
      case "record_merge": {
        if (auth === undefined) throw new HubError(401, "UNAUTHENTICATED", "authentication required");
        const project = this.projectFor(auth, input.projectId as string);
        const role = this.roleOf(project, auth.userId);
        if (role !== "owner" && role !== "admin") {
          throw new HubError(403, "FORBIDDEN", "owner/admin required to record merge");
        }
        this.requireUser(auth);
        const task = project.tasks.get(input.taskId as string);
        if (task === undefined) throw new HubError(404, "NOT_FOUND", "task not found");
        if (task.progress !== "finished") throw new HubError(409, "DEPENDENCY_PENDING", "task must be finished before recording merge");
        this.refreshLeases(project);
        if (task.blockers.length > 0 || task.dependsOn.some((depId) => {
          const dep = project.tasks.get(depId);
          return dep !== undefined && dep.merge !== "merged";
        })) {
          throw new HubError(409, "DEPENDENCY_PENDING", "dependencies must be merged first");
        }
        task.merge = "merged";
        this.addEvent(project, op, auth, task.taskId);
        for (const item of project.tasks.values()) {
          item.blockers = item.dependsOn.filter((depId) => {
            const dep = project.tasks.get(depId);
            return dep === undefined || dep.merge !== "merged";
          });
        }
        return { task: this.taskView(project, task), conflicts: this.computeConflicts(project, task.taskId, allTaskScopes(task)) };
      }
      default:
        throw new HubError(404, "NOT_FOUND", "operation not implemented");
    }
  }

  private record(
    op: string,
    status: number,
    authKind?: string,
    authId?: string,
    body?: unknown,
  ): void {
    const entry: MockRequestRecord = { op, status };
    if (authKind !== undefined) entry.authKind = authKind;
    if (authId !== undefined) entry.authId = authId;
    if (body !== undefined) entry.body = clone(body);
    this.requests.push(entry);
    this.requestCounter += 1;
  }

  private send(res: ServerResponse, status: number, payload: unknown): void {
    const text = JSON.stringify(payload);
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("content-length", Buffer.byteLength(text));
    res.end(text);
  }

  private sendFailure(res: ServerResponse, status: number, code: string, message: string): void {
    const parsed = failure.safeParse({ error: { code, message } });
    if (parsed.success) {
      this.send(res, status, parsed.data);
    } else {
      // Fallback for non-protocol statuses (for example injected 500s use INTERNAL).
      const fallback = failure.safeParse({
        error: { code: code === "INTERNAL" ? "INTERNAL" : "INVALID", message: "request failed" },
      });
      this.send(res, status, fallback.success ? fallback.data : { error: { code: "INTERNAL", message: "request failed" } });
    }
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > 2 * 1024 * 1024) throw new Error("body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startMockHub(options: MockOptions = {}): Promise<MockHub> {
  let hub: MockHub;
  const server = createServer((req, res) => {
    hub
      .handle(req, res)
      .catch(() => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { code: "INTERNAL", message: "mock failure" } }));
        }
      });
  });
  server.on("upgrade", (req, socket) => {
    hub.handleUpgrade(req, socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("mock server did not bind a TCP port");
  }
  hub = new MockHub(server, address.port, options);
  return hub;
}

export type { Request, Response, Task };
