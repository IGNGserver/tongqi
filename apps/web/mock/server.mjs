import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { accessProtocol, fixtureFlowPath, protocol } from "./load-protocol.mjs";

const { input, output, failure } = protocol;
const { restInput, restOutput, routes: restRoutes } = accessProtocol;
const SESSION_TTL_MS = 90_000;

const ROLE_RANK = { guest: 0, user: 1, hub_admin: 2, owner: 3 };
const isSiteAdmin = (r) => r === "hub_admin" || r === "owner";
const canBindRepo = (r, m) => r === "owner" || (r !== "guest" && m !== "private");

const restPatterns = Object.keys(restRoutes).map((op) => ({
  op,
  pattern: new RegExp("^" + restRoutes[op].replace(/:(\w+)/g, "(?<$1>[^/]+)") + "$")
}));

const ERROR_STATUS = {
  INVALID: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INTERNAL: 500,
  ACCOUNT_DISABLED: 403,
  INVALID_MODE: 400,
  OWNER_REQUIRED: 403,
  ONBOARDING_CLOSED: 403,
  INVALID_CURSOR: 400,
  REPO_ACCESS_DENIED: 403,
  REPO_NOT_FOUND: 404,
  TOKEN_NOT_FOUND: 404,
  MODE_REPO_ADD_FORBIDDEN: 403,
  GITHUB_OWNER_REQUIRED: 403,
  REPO_POLICY_FORBIDDEN: 403,
  INVALID_GITHUB_ID: 400,
  ENTRY_NOT_FOUND: 404,
  SITE_ADMIN_REQUIRED: 403,
  OWNER_DEMOTION_FORBIDDEN: 400,
  OWNER_DISABLE_FORBIDDEN: 400,
  OWNER_DELETE_FORBIDDEN: 400,
  MIGRATION_NOT_READY: 409,
  MCP_SESSION_REQUIRED: 403
};

function paginate(items, query) {
  const limit = Number(query?.limit ?? 50);
  const encode = (n) => Buffer.from("page/" + n).toString("base64url");
  let offset = 0;
  if (query?.cursor !== undefined) {
    const raw = Buffer.from(String(query.cursor), "base64url").toString();
    offset = Number(raw.slice(5));
    if (!Number.isSafeInteger(offset) || offset <= 0 || encode(offset) !== query.cursor) {
      throw new HubError(400, "INVALID_CURSOR", "Invalid pagination cursor");
    }
  }
  const end = offset + limit;
  return {
    items: items.slice(offset, end),
    nextCursor: end < items.length ? encode(end) : null
  };
}

function randomToken(prefix) {
  return `${prefix}_${crypto.randomBytes(24).toString("hex")}`;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 32).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function parentDir(filePath) {
  const idx = filePath.lastIndexOf("/");
  return idx === -1 ? "" : filePath.slice(0, idx);
}

function dirCovers(dirPath, targetPath) {
  return targetPath === dirPath || targetPath.startsWith(`${dirPath}/`);
}

function detectScopePairLevel(a, b) {
  if (a.repo !== b.repo) return null;

  if (a.kind === "exclusive" && b.kind === "exclusive" && a.path === b.path) {
    return "exclusive";
  }
  if (
    (a.kind === "api" || a.kind === "schema") &&
    a.kind === b.kind &&
    a.path === b.path
  ) {
    return "contract";
  }
  if (a.kind === "module" && b.kind === "module" && a.path === b.path) {
    return "coordinate";
  }
  if (
    a.kind === "file" &&
    b.kind === "file" &&
    a.path === b.path &&
    a.symbol &&
    b.symbol &&
    a.symbol === b.symbol
  ) {
    return "coordinate";
  }
  if (a.kind === "file" && b.kind === "file" && a.path === b.path) {
    return "warn";
  }
  if (a.kind === "dir" && (b.kind === "file" || b.kind === "dir") && dirCovers(a.path, b.path)) {
    return "warn";
  }
  if (b.kind === "dir" && (a.kind === "file" || a.kind === "dir") && dirCovers(b.path, a.path)) {
    return "warn";
  }
  if (
    (a.kind === "file" || a.kind === "dir") &&
    (b.kind === "file" || b.kind === "dir") &&
    parentDir(a.path) === parentDir(b.path)
  ) {
    return "related";
  }
  return null;
}

class HubError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createMockHub(options = {}) {
  const {
    seedFixture = false,
    autoJoinFixtureProject = false,
    syncableRepos = [],
    now = () => Date.now()
  } = options;

  const usersById = new Map();
  const usersByName = new Map();
  const projects = new Map();
  const credentials = new Map(); // token -> { kind: "user"|"agent"|"session", ... }
  const wsClients = new Set(); // { ws, projectId, credential, token }

  // Step 2 access model state
  let nextGithubId = 10000;
  const hubState = {
    mode: "approval",
    onboardingComplete: true,
    updatedAt: now(),
    updatedBy: null,
    schemaPhase: "dual_read",
    legacyFallbackEnabled: true,
    topLevel: {},
    lastRun: null
  };
  const hubMembers = new Map(); // userId -> { userId, githubId, login, hubRole, enabled, lastLoginAt }
  const repoPolicies = new Map(); // projectId -> { minRole, ownerId, installationId, status, fullName, whitelist, blacklist }
  const mcpTokens = new Map(); // tokenId -> { tokenId, userId, scope, projectId, label, createdAt, lastUsedAt, expiresAt, revokedAt }

  function hasAnyOwner() {
    for (const m of hubMembers.values()) {
      if (m.hubRole === "owner") return true;
    }
    return false;
  }

  function ensureHubMember(user, preferredRole) {
    let m = hubMembers.get(user.userId);
    if (!m) {
      const assignedRole =
        preferredRole ?? (!hasAnyOwner() ? "owner" : hubState.mode === "public" ? "user" : "guest");
      nextGithubId += 1;
      m = {
        userId: user.userId,
        githubId: nextGithubId,
        login: user.username,
        hubRole: assignedRole,
        enabled: true,
        lastLoginAt: now()
      };
      hubMembers.set(user.userId, m);
    }
    return m;
  }

  function ensureRepoPolicy(project, ownerIdOverride, installationIdOverride) {
    let rp = repoPolicies.get(project.projectId);
    if (!rp) {
      const firstRepo = Array.from(project.repos)[0] ?? `org/${project.name}`;
      let ownerGithubId = ownerIdOverride ?? 9001;
      if (!ownerIdOverride) {
        for (const mem of project.members.values()) {
          if (mem.role === "owner") {
            const hm = hubMembers.get(mem.userId);
            if (hm) ownerGithubId = hm.githubId;
            break;
          }
        }
      }
      rp = {
        minRole: "whitelist_only",
        ownerId: ownerGithubId,
        installationId: installationIdOverride ?? 5001,
        status: "active",
        fullName: firstRepo,
        whitelist: new Map(),
        blacklist: new Map()
      };
      repoPolicies.set(project.projectId, rp);
    } else if (project.repos.size > 0 && rp.fullName.startsWith("org/")) {
      const firstRepo = Array.from(project.repos)[0];
      if (firstRepo && rp.fullName !== firstRepo) rp.fullName = firstRepo;
    }
    return rp;
  }

  function evaluateRepo(member, project) {
    const rp = ensureRepoPolicy(project);
    const projectMember = project.members.get(member.userId);
    const projectRole = projectMember?.role ?? null;
    if (!member.enabled) {
      return { allowed: false, reason: "ACCOUNT_DISABLED", relation: projectRole ?? "none", isOwner: false, manager: false, rp };
    }
    if (rp.status !== "active") {
      return { allowed: false, reason: "REPO_UNAVAILABLE", relation: projectRole ?? "none", isOwner: false, manager: false, rp };
    }
    const isOwner = member.githubId === rp.ownerId || projectRole === "owner";
    const manager = isOwner || projectRole === "admin";
    const relation = isOwner ? "owner" : projectRole ?? "none";
    if (isOwner || projectRole === "admin") {
      return { allowed: true, reason: "REPO_OWNER_OR_ADMIN", relation, isOwner, manager, rp };
    }
    if (rp.blacklist.has(member.githubId)) {
      return { allowed: false, reason: "REPO_BLACKLISTED", relation, isOwner, manager, rp };
    }
    if (rp.whitelist.has(member.githubId)) {
      return { allowed: true, reason: "REPO_WHITELISTED", relation, isOwner, manager, rp };
    }
    if (rp.minRole === "whitelist_only") {
      return { allowed: false, reason: "REPO_WHITELIST_REQUIRED", relation, isOwner, manager, rp };
    }
    if (ROLE_RANK[member.hubRole] >= ROLE_RANK[rp.minRole]) {
      return { allowed: true, reason: "MIN_ROLE_MET", relation, isOwner, manager, rp };
    }
    return { allowed: false, reason: "HUB_ROLE_TOO_LOW", relation, isOwner, manager, rp };
  }

  function serializeRepo(member, project, details) {
    const dec = evaluateRepo(member, project);
    const fullName = Array.from(project.repos)[0] ?? dec.rp.fullName;
    const base = {
      projectId: project.projectId,
      fullName,
      status: dec.rp.status,
      hubAccess: {
        allowed: dec.allowed,
        reason: dec.reason,
        role: member.hubRole,
        relation: dec.relation
      },
      github: {
        ownerId: dec.rp.ownerId,
        installationId: dec.rp.installationId
      }
    };
    if (!details) return base;
    const canManagePolicy = dec.manager || isSiteAdmin(member.hubRole);
    return {
      ...base,
      policy: { minRole: dec.rp.minRole },
      isOwner: dec.isOwner,
      capabilities: { canManagePolicy, canManageApp: canManagePolicy }
    };
  }

  function serializeTokenInfo(t) {
    return {
      tokenId: t.tokenId,
      scope: t.scope,
      projectId: t.projectId,
      label: t.label,
      createdAt: new Date(t.createdAt).toISOString(),
      lastUsedAt: t.lastUsedAt === null ? null : new Date(t.lastUsedAt).toISOString(),
      expiresAt: t.expiresAt === null ? null : new Date(t.expiresAt).toISOString(),
      revoked: t.revokedAt !== null
    };
  }

  function migrationCounts() {
    let owners = 0;
    let whitelist = 0;
    for (const m of hubMembers.values()) {
      if (m.hubRole === "owner") owners += 1;
    }
    for (const rp of repoPolicies.values()) {
      whitelist += rp.whitelist.size;
    }
    return {
      owners,
      members: hubMembers.size,
      policies: repoPolicies.size,
      whitelist,
      githubUsers: hubMembers.size,
      missingUsers: 0,
      boundProjects: projects.size,
      missingPolicies: Math.max(0, projects.size - repoPolicies.size),
      activeProofs: 0,
      missingWhitelist: 0
    };
  }

  function nowIso() {
    return new Date(now()).toISOString();
  }

  function isSessionOnline(session) {
    if (!session.online) return false;
    const age = now() - Date.parse(session.lastSeen);
    return age < SESSION_TTL_MS;
  }

  function refreshSessionStates(project) {
    for (const session of project.sessions.values()) {
      if (session.online && now() - Date.parse(session.lastSeen) >= SESSION_TTL_MS) {
        session.online = false;
      }
    }
    for (const task of project.tasks.values()) {
      if (task.progress === "finished" || !task.sessionId) {
        task.leaseActive = false;
      } else {
        const s = project.sessions.get(task.sessionId);
        task.leaseActive = Boolean(s && isSessionOnline(s));
      }
    }
  }

  function computeTaskBlockers(project, task) {
    return task.dependsOn.filter((depId) => {
      const dep = project.tasks.get(depId);
      return dep && dep.merge !== "merged";
    });
  }

  function serializeTask(project, task) {
    const blockers = computeTaskBlockers(project, task);
    const merge =
      task.merge === "merged" ? "merged" : blockers.length > 0 ? "waiting" : "open";
    task.blockers = blockers;
    task.merge = merge;
    return {
      taskId: task.taskId,
      title: task.title,
      sessionId: task.sessionId,
      progress: task.progress,
      note: task.note,
      result: task.result,
      planned: task.planned,
      actual: task.actual,
      bindings: task.bindings,
      dependsOn: task.dependsOn,
      blockers,
      merge,
      checks: task.checks,
      leaseActive: task.leaseActive
    };
  }

  function taskAllScopes(task, overrideScopes) {
    if (overrideScopes) return overrideScopes;
    const seen = new Set();
    const out = [];
    for (const s of [...task.planned, ...task.actual]) {
      const key = `${s.repo}|${s.kind}|${s.path}|${s.symbol ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(s);
      }
    }
    return out;
  }

  function computeConflictsForPair(taskA, scopesA, taskB, scopesB) {
    if (taskA.merge === "merged" || taskB.merge === "merged") return [];
    const out = [];
    const seen = new Set();
    for (const sa of scopesA) {
      for (const sb of scopesB) {
        const level = detectScopePairLevel(sa, sb);
        if (!level) continue;
        const dedupe = `${level}|${sa.repo}|${sa.kind}|${sa.path}|${sb.kind}|${sb.path}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        out.push({
          taskId: taskA.taskId,
          otherTaskId: taskB.taskId,
          level,
          scope: sa,
          otherScope: sb
        });
      }
    }
    return out;
  }

  function computeGlobalConflicts(project) {
    const list = Array.from(project.tasks.values());
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        out.push(
          ...computeConflictsForPair(
            list[i],
            taskAllScopes(list[i]),
            list[j],
            taskAllScopes(list[j])
          )
        );
      }
    }
    return out;
  }

  function computeTaskConflicts(project, task, candidateScopes) {
    const mine = taskAllScopes(task, candidateScopes);
    const out = [];
    for (const other of project.tasks.values()) {
      if (other.taskId === task.taskId) continue;
      out.push(...computeConflictsForPair(task, mine, other, taskAllScopes(other)));
    }
    return out;
  }

  function ensureNoExclusiveCollision(project, taskId, scopes) {
    const exclusives = scopes.filter((s) => s.kind === "exclusive");
    if (exclusives.length === 0) return;
    for (const other of project.tasks.values()) {
      if (other.taskId === taskId || !other.leaseActive) continue;
      for (const ex of exclusives) {
        for (const os of taskAllScopes(other)) {
          if (os.kind === "exclusive" && os.repo === ex.repo && os.path === ex.path) {
            throw new HubError(
              409,
              "EXCLUSIVE_BUSY",
              `Exclusive resource ${ex.repo}:${ex.path} is held by an active lease`
            );
          }
        }
      }
    }
  }

  function visibleMessageFor(message, sessionId) {
    const isPrivate = message.toSessionId !== null;
    if (isPrivate) {
      if (!sessionId) return null;
      if (message.sessionId !== sessionId && message.toSessionId !== sessionId) {
        return null;
      }
    }
    const needsReply =
      message.kind === "ask" &&
      !message._answered &&
      sessionId !== null &&
      message.toSessionId === sessionId;
    return {
      messageId: message.messageId,
      sessionId: message.sessionId,
      toSessionId: message.toSessionId,
      taskId: message.taskId,
      kind: message.kind,
      replyTo: message.replyTo,
      text: message.text,
      needsReply,
      at: message.at
    };
  }

  function pushEvent(project, type, userId, sessionId, subject, rawMessage) {
    project.cursor += 1;
    const record = {
      cursor: project.cursor,
      projectId: project.projectId,
      at: nowIso(),
      type,
      userId,
      sessionId: sessionId ?? null,
      subject,
      _rawMessage: rawMessage ?? null
    };
    project.events.push(record);

    for (const client of wsClients) {
      if (client.projectId !== project.projectId) continue;
      if (client.ws.readyState !== 1) continue;
      const ev = formatEventForViewer(record, client.credential.sessionId ?? null);
      if (!ev) continue;
      const page = output.get_updates.parse({
        events: [ev],
        cursor: record.cursor,
        more: false
      });
      client.ws.send(JSON.stringify(page));
    }
    return record;
  }

  function formatEventForViewer(record, viewerSessionId) {
    if (record._rawMessage) {
      const msg = visibleMessageFor(record._rawMessage, viewerSessionId);
      if (!msg) return null;
      return {
        cursor: record.cursor,
        projectId: record.projectId,
        at: record.at,
        type: record.type,
        userId: record.userId,
        sessionId: record.sessionId,
        subject: record.subject,
        message: msg
      };
    }
    return {
      cursor: record.cursor,
      projectId: record.projectId,
      at: record.at,
      type: record.type,
      userId: record.userId,
      sessionId: record.sessionId,
      subject: record.subject
    };
  }

  function authenticate(authHeader) {
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new HubError(401, "UNAUTHENTICATED", "Missing bearer token");
    }
    const token = authHeader.slice(7).trim();
    const cred = credentials.get(token);
    if (!cred) {
      throw new HubError(401, "UNAUTHENTICATED", "Invalid or revoked token");
    }
    if (cred.kind === "agent") {
      const project = projects.get(cred.projectId);
      const agent = project?.agents.get(cred.agentId);
      if (!agent || agent.revoked) {
        throw new HubError(401, "UNAUTHENTICATED", "Agent token revoked");
      }
    }
    if (cred.kind === "session") {
      const project = projects.get(cred.projectId);
      const session = project?.sessions.get(cred.sessionId);
      if (!session) throw new HubError(401, "UNAUTHENTICATED", "Session not found");
      if (session.agentId) {
        const agent = project.agents.get(session.agentId);
        if (!agent || agent.revoked) {
          throw new HubError(401, "UNAUTHENTICATED", "Linked agent revoked");
        }
      }
    }
    return { token, cred };
  }

  function requireProjectAccess(cred, projectId, opts = {}) {
    const project = projects.get(projectId);
    if (!project) throw new HubError(404, "NOT_FOUND", "Project not found");
    if (cred.projectId && cred.projectId !== projectId) {
      throw new HubError(403, "FORBIDDEN", "Token scoped to another project");
    }
    const member = project.members.get(cred.userId);
    if (!member) {
      throw new HubError(403, "FORBIDDEN", "Not a project member");
    }
    if (opts.userOnly && cred.kind !== "user") {
      throw new HubError(403, "FORBIDDEN", "User token required");
    }
    if (opts.sessionOnly && cred.kind !== "session") {
      throw new HubError(403, "FORBIDDEN", "Active session token required");
    }
    if (opts.writable && member.role === "observer") {
      throw new HubError(403, "FORBIDDEN", "Observer role is read-only");
    }
    if (opts.adminOnly && member.role !== "owner" && member.role !== "admin") {
      throw new HubError(403, "FORBIDDEN", "Owner or admin role required");
    }
    refreshSessionStates(project);
    if (opts.requireOnlineSession && cred.kind === "session") {
      const session = project.sessions.get(cred.sessionId);
      if (!session || !isSessionOnline(session)) {
        throw new HubError(
          409,
          "STALE_SESSION",
          "Session expired offline; send heartbeat and refresh context first"
        );
      }
    }
    return { project, member };
  }

  function withIdempotency(project, cred, op, payload, executor) {
    const key = `${cred.id}:${payload.requestId}`;
    const fingerprint = JSON.stringify({ op, payload });
    const existing = project.idempotency.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new HubError(
          409,
          "CONFLICT",
          "Idempotency requestId reused with different operation or parameters"
        );
      }
      return existing.response;
    }
    const response = executor();
    project.idempotency.set(key, { fingerprint, response });
    return response;
  }

  function hasDependencyCycle(project, taskId, nextDependsOn) {
    if (nextDependsOn.includes(taskId)) return true;
    const stack = [...nextDependsOn];
    const visited = new Set();
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === taskId) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      const t = project.tasks.get(current);
      if (t) {
        for (const dep of t.dependsOn) stack.push(dep);
      }
    }
    return false;
  }

  function closeWsFor(predicate, code, reason) {
    for (const client of wsClients) {
      if (predicate(client)) {
        try {
          client.ws.close(code, reason);
        } catch {
          // ignore
        }
      }
    }
  }

  function createProjectRecord({ projectId, name, ownerUser }) {
    const project = {
      projectId,
      name,
      cursor: 0,
      members: new Map([
        [ownerUser.userId, { userId: ownerUser.userId, username: ownerUser.username, role: "owner" }]
      ]),
      agents: new Map(),
      repos: new Set(),
      sessions: new Map(),
      tasks: new Map(),
      contracts: new Map(),
      messages: [],
      events: [],
      idempotency: new Map()
    };
    projects.set(projectId, project);
    return project;
  }

  // Optional seeding from the official frozen fixture (packages/protocol/fixtures/flow.json)
  let seededProjectId = null;
  if (seedFixture) {
    const flow = JSON.parse(fs.readFileSync(fixtureFlowPath, "utf8"));
    const ctx = output.get_context.parse(flow[0].output);
    const updates = output.get_updates.parse(flow[1].output);
    const freshNow = nowIso();

    for (const m of ctx.members) {
      const user = {
        userId: m.userId,
        username: m.username,
        passwordHash: "" // No hardcoded demo passwords
      };
      usersById.set(user.userId, user);
      usersByName.set(user.username, user);
      ensureHubMember(user, m.role === "owner" ? "owner" : m.role === "admin" ? "hub_admin" : "user");
    }

    const ownerMember = ctx.members.find((m) => m.role === "owner") ?? ctx.members[0];
    const project = createProjectRecord({
      projectId: ctx.project.projectId,
      name: ctx.project.name,
      ownerUser: ownerMember
    });
    project.cursor = ctx.cursor;
    for (const m of ctx.members) {
      project.members.set(m.userId, { ...m });
    }
    for (const r of ctx.repos) project.repos.add(r);
    ensureRepoPolicy(project);
    for (const a of ctx.agents) project.agents.set(a.agentId, { ...a });
    for (const s of ctx.sessions) {
      project.sessions.set(s.sessionId, { ...s, lastSeen: freshNow, online: true });
    }
    for (const t of ctx.tasks) {
      project.tasks.set(t.taskId, structuredClone(t));
    }
    for (const c of ctx.contracts) {
      project.contracts.set(c.key, { ...c });
    }
    for (const msg of ctx.messages) {
      project.messages.push({ ...msg, _answered: false });
    }
    for (const ev of updates.events) {
      const linked = ev.message
        ? project.messages.find((m) => m.messageId === ev.message.messageId) ?? {
            ...ev.message,
            _answered: false
          }
        : null;
      project.events.push({
        cursor: ev.cursor,
        projectId: ev.projectId,
        at: ev.at,
        type: ev.type,
        userId: ev.userId,
        sessionId: ev.sessionId,
        subject: ev.subject,
        _rawMessage: linked
      });
    }
    seededProjectId = project.projectId;
  }

  function handleOp(op, rawBody, authHeader) {
    const schema = input[op];
    if (!schema) throw new HubError(404, "NOT_FOUND", `Unknown operation ${op}`);

    const parsed = schema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HubError(400, "INVALID", parsed.error.issues[0]?.message || "Invalid input");
    }
    const body = parsed.data;

    let res;
    switch (op) {
      case "register": {
        if (usersByName.has(body.username)) {
          throw new HubError(409, "CONFLICT", "Username already registered");
        }
        const userId = crypto.randomUUID();
        const user = {
          userId,
          username: body.username,
          passwordHash: hashPassword(body.password)
        };
        usersById.set(userId, user);
        usersByName.set(user.username, user);
        const hm = ensureHubMember(user);
        const token = randomToken("usr");
        credentials.set(token, { id: `u:${userId}`, kind: "user", userId, sessionId: null });

        if (autoJoinFixtureProject && seededProjectId) {
          const seeded = projects.get(seededProjectId);
          if (seeded && !seeded.members.has(userId)) {
            seeded.members.set(userId, { userId, username: user.username, role: "owner" });
            ensureRepoPolicy(seeded, hm.githubId);
          }
        }
        res = { token, userId };
        break;
      }

      case "login": {
        const user = usersByName.get(body.username);
        if (!user || !user.passwordHash || !verifyPassword(body.password, user.passwordHash)) {
          throw new HubError(401, "UNAUTHENTICATED", "Invalid username or password");
        }
        const hm = ensureHubMember(user);
        if (!hm.enabled) throw new HubError(403, "ACCOUNT_DISABLED", "Account disabled");
        hm.lastLoginAt = now();
        const token = randomToken("usr");
        credentials.set(token, { id: `u:${user.userId}`, kind: "user", userId: user.userId, sessionId: null });
        res = { token, userId: user.userId };
        break;
      }

      case "list_projects": {
        const { cred } = authenticate(authHeader);
        if (cred.kind !== "user") {
          throw new HubError(403, "FORBIDDEN", "Only user tokens may list projects");
        }
        const list = [];
        for (const project of projects.values()) {
          const m = project.members.get(cred.userId);
          if (m) {
            list.push({ projectId: project.projectId, name: project.name, role: m.role });
          }
        }
        res = { projects: list };
        break;
      }

      case "create_project": {
        const { cred } = authenticate(authHeader);
        if (cred.kind !== "user") {
          throw new HubError(403, "FORBIDDEN", "Only user tokens may create projects");
        }
        const ownerUser = usersById.get(cred.userId);
        const project = createProjectRecord({
          projectId: crypto.randomUUID(),
          name: body.name,
          ownerUser
        });
        ensureRepoPolicy(project);
        res = { projectId: project.projectId, name: project.name, role: "owner" };
        break;
      }

      case "set_member": {
        const { cred } = authenticate(authHeader);
        const { project, member } = requireProjectAccess(cred, body.projectId, {
          userOnly: true,
          adminOnly: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const targetUser = usersByName.get(body.username);
          if (!targetUser) {
            throw new HubError(404, "NOT_FOUND", `User ${body.username} not found`);
          }
          const existing = project.members.get(targetUser.userId);
          if (existing?.role === "owner") {
            throw new HubError(403, "FORBIDDEN", "Cannot modify project owner");
          }
          if (member.role === "admin") {
            if (body.role === "admin" || existing?.role === "admin") {
              throw new HubError(403, "FORBIDDEN", "Admins can only manage developers and observers");
            }
          }
          if (body.role === null) {
            project.members.delete(targetUser.userId);
            for (const agent of project.agents.values()) {
              if (agent.userId === targetUser.userId) agent.revoked = true;
            }
            for (const session of project.sessions.values()) {
              if (session.userId === targetUser.userId) session.online = false;
            }
            closeWsFor(
              (c) => c.projectId === project.projectId && c.credential.userId === targetUser.userId,
              4403,
              "member_removed"
            );
          } else {
            project.members.set(targetUser.userId, {
              userId: targetUser.userId,
              username: targetUser.username,
              role: body.role
            });
          }
          pushEvent(project, "set_member", cred.userId, null, targetUser.username);
          return { ok: true };
        });
        break;
      }

      case "add_repo": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          userOnly: true,
          adminOnly: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          project.repos.add(body.repo);
          pushEvent(project, "add_repo", cred.userId, null, body.repo);
          return { ok: true };
        });
        break;
      }

      case "issue_agent": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          userOnly: true,
          writable: true
        });
        const agent = {
          agentId: crypto.randomUUID(),
          userId: cred.userId,
          device: body.device,
          harness: body.harness,
          revoked: false
        };
        project.agents.set(agent.agentId, agent);
        const token = randomToken("agt");
        credentials.set(token, {
          id: `a:${agent.agentId}`,
          kind: "agent",
          userId: cred.userId,
          projectId: project.projectId,
          agentId: agent.agentId,
          device: agent.device,
          harness: agent.harness,
          sessionId: null
        });
        pushEvent(project, "issue_agent", cred.userId, null, agent.agentId);
        res = { token, agent };
        break;
      }

      case "revoke_agent": {
        const { cred } = authenticate(authHeader);
        const { project, member } = requireProjectAccess(cred, body.projectId, {
          userOnly: true,
          writable: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const agent = project.agents.get(body.agentId);
          if (!agent) throw new HubError(404, "NOT_FOUND", "Agent not found");
          const isManager = member.role === "owner" || member.role === "admin";
          if (!isManager && agent.userId !== cred.userId) {
            throw new HubError(403, "FORBIDDEN", "Cannot revoke another member's agent");
          }
          agent.revoked = true;
          for (const session of project.sessions.values()) {
            if (session.agentId === agent.agentId) session.online = false;
          }
          closeWsFor(
            (c) =>
              c.projectId === project.projectId &&
              (c.credential.agentId === agent.agentId),
            4401,
            "agent_revoked"
          );
          pushEvent(project, "revoke_agent", cred.userId, null, agent.agentId);
          return { ok: true };
        });
        break;
      }

      case "open_session": {
        const { cred } = authenticate(authHeader);
        if (cred.kind !== "user" && cred.kind !== "agent") {
          throw new HubError(403, "FORBIDDEN", "User or agent token required to open session");
        }
        const { project } = requireProjectAccess(cred, body.projectId, { writable: true });
        if (cred.kind === "agent") {
          if (cred.device !== body.device || cred.harness !== body.harness) {
            throw new HubError(403, "FORBIDDEN", "Agent device/harness mismatch");
          }
        }
        const session = {
          sessionId: crypto.randomUUID(),
          userId: cred.userId,
          agentId: cred.kind === "agent" ? cred.agentId : null,
          device: body.device,
          harness: body.harness,
          lastSeen: nowIso(),
          online: true
        };
        project.sessions.set(session.sessionId, session);
        const token = randomToken("ses");
        credentials.set(token, {
          id: `s:${session.sessionId}`,
          kind: "session",
          userId: cred.userId,
          projectId: project.projectId,
          agentId: session.agentId,
          sessionId: session.sessionId
        });
        pushEvent(project, "open_session", cred.userId, session.sessionId, session.sessionId);
        res = { token, session };
        break;
      }

      case "heartbeat": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, { sessionOnly: true });
        const session = project.sessions.get(cred.sessionId);
        if (!session) throw new HubError(404, "NOT_FOUND", "Session not found");
        session.lastSeen = nowIso();
        session.online = true;
        refreshSessionStates(project);
        res = { ...session };
        break;
      }

      case "get_context": {
        const { cred } = authenticate(authHeader);
        const { project, member } = requireProjectAccess(cred, body.projectId);
        const viewerSessionId = cred.sessionId ?? null;
        const visibleMessages = project.messages
          .map((m) => visibleMessageFor(m, viewerSessionId))
          .filter(Boolean)
          .slice(-100);
        res = {
          project: { projectId: project.projectId, name: project.name, role: member.role },
          userId: cred.userId,
          sessionId: viewerSessionId,
          cursor: project.cursor,
          members: Array.from(project.members.values()),
          agents: Array.from(project.agents.values()),
          repos: Array.from(project.repos.values()),
          sessions: Array.from(project.sessions.values()).map((s) => ({ ...s })),
          tasks: Array.from(project.tasks.values()).map((t) => serializeTask(project, t)),
          contracts: Array.from(project.contracts.values()),
          conflicts: computeGlobalConflicts(project),
          messages: visibleMessages
        };
        break;
      }

      case "get_updates": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId);
        const viewerSessionId = cred.sessionId ?? null;
        const matching = project.events
          .filter((e) => e.cursor > body.after)
          .map((e) => formatEventForViewer(e, viewerSessionId))
          .filter(Boolean);
        const limit = 100;
        const pageEvents = matching.slice(0, limit);
        const more = matching.length > limit;
        const cursor =
          pageEvents.length > 0 ? pageEvents[pageEvents.length - 1].cursor : project.cursor;
        res = { events: pageEvents, cursor, more };
        break;
      }

      case "start_task": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const planned = body.planned ?? [];
          const bindings = body.bindings ?? [];
          for (const s of planned) {
            if (!project.repos.has(s.repo)) {
              throw new HubError(400, "INVALID", `Unregistered repository ${s.repo}`);
            }
          }
          for (const b of bindings) {
            if (!project.repos.has(b.repo)) {
              throw new HubError(400, "INVALID", `Unregistered repository ${b.repo}`);
            }
          }
          ensureNoExclusiveCollision(project, "__new__", planned);

          const task = {
            taskId: crypto.randomUUID(),
            title: body.title,
            sessionId: cred.sessionId,
            progress: "active",
            note: null,
            result: null,
            planned,
            actual: [],
            bindings,
            dependsOn: [],
            blockers: [],
            merge: "open",
            checks: "unknown",
            leaseActive: true
          };
          project.tasks.set(task.taskId, task);
          pushEvent(project, "start_task", cred.userId, cred.sessionId, task.taskId);
          return {
            task: serializeTask(project, task),
            conflicts: computeTaskConflicts(project, task)
          };
        });
        break;
      }

      case "claim_task": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const task = project.tasks.get(body.taskId);
          if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
          if (task.progress === "finished") {
            throw new HubError(409, "CONFLICT", "Finished task cannot be claimed");
          }
          if (task.sessionId && task.sessionId !== cred.sessionId && task.leaseActive) {
            throw new HubError(409, "NOT_OWNER", "Task is currently held by another online session");
          }
          ensureNoExclusiveCollision(project, task.taskId, taskAllScopes(task));
          task.sessionId = cred.sessionId;
          task.leaseActive = true;
          pushEvent(project, "claim_task", cred.userId, cred.sessionId, task.taskId);
          return {
            task: serializeTask(project, task),
            conflicts: computeTaskConflicts(project, task)
          };
        });
        break;
      }

      case "handoff_task": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const task = project.tasks.get(body.taskId);
          if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
          if (task.sessionId !== cred.sessionId || !task.leaseActive) {
            throw new HubError(409, "NOT_OWNER", "Only the active holder may hand off this task");
          }
          if (body.toSessionId) {
            const target = project.sessions.get(body.toSessionId);
            if (!target) throw new HubError(404, "NOT_FOUND", "Target session not found");
            if (!isSessionOnline(target)) {
              throw new HubError(409, "CONFLICT", "Target session is offline");
            }
            task.sessionId = target.sessionId;
            task.leaseActive = true;
          } else {
            task.sessionId = null;
            task.leaseActive = false;
          }
          task.note = body.note;
          pushEvent(project, "handoff_task", cred.userId, cred.sessionId, task.taskId);
          return {
            task: serializeTask(project, task),
            conflicts: computeTaskConflicts(project, task)
          };
        });
        break;
      }

      case "update_scope": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const task = project.tasks.get(body.taskId);
          if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
          if (task.sessionId !== cred.sessionId || !task.leaseActive) {
            throw new HubError(409, "NOT_OWNER", "Only the active holder may update scope");
          }
          for (const s of body.scopes) {
            if (!project.repos.has(s.repo)) {
              throw new HubError(400, "INVALID", `Unregistered repository ${s.repo}`);
            }
          }
          ensureNoExclusiveCollision(project, task.taskId, body.scopes);
          if (body.source === "planned") {
            task.planned = body.scopes;
          } else {
            task.actual = body.scopes;
          }
          pushEvent(project, "update_scope", cred.userId, cred.sessionId, task.taskId);
          return {
            task: serializeTask(project, task),
            conflicts: computeTaskConflicts(project, task)
          };
        });
        break;
      }

      case "report_progress": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const task = project.tasks.get(body.taskId);
          if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
          if (task.sessionId !== cred.sessionId || !task.leaseActive) {
            throw new HubError(409, "NOT_OWNER", "Only the active holder may report progress");
          }
          if (body.bindings) {
            for (const b of body.bindings) {
              if (!project.repos.has(b.repo)) {
                throw new HubError(400, "INVALID", `Unregistered repository ${b.repo}`);
              }
            }
            task.bindings = body.bindings;
          }
          task.progress = body.progress;
          task.note = body.note;
          pushEvent(project, "report_progress", cred.userId, cred.sessionId, task.taskId);
          return {
            task: serializeTask(project, task),
            conflicts: computeTaskConflicts(project, task)
          };
        });
        break;
      }

      case "check_conflicts": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId);
        const task = project.tasks.get(body.taskId);
        if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
        res = { conflicts: computeTaskConflicts(project, task, body.scopes) };
        break;
      }

      case "set_dependencies": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const task = project.tasks.get(body.taskId);
          if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
          if (task.sessionId !== cred.sessionId || !task.leaseActive) {
            throw new HubError(409, "NOT_OWNER", "Only the active holder may set dependencies");
          }
          const deduped = Array.from(new Set(body.dependsOn));
          for (const depId of deduped) {
            if (!project.tasks.has(depId)) {
              throw new HubError(404, "NOT_FOUND", `Dependency task ${depId} not found`);
            }
          }
          if (hasDependencyCycle(project, task.taskId, deduped)) {
            throw new HubError(409, "CYCLE", "Dependency cycle");
          }
          task.dependsOn = deduped;
          pushEvent(project, "set_dependencies", cred.userId, cred.sessionId, task.taskId);
          return {
            task: serializeTask(project, task),
            conflicts: computeTaskConflicts(project, task)
          };
        });
        break;
      }

      case "put_contract": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const task = project.tasks.get(body.taskId);
          if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
          if (task.sessionId !== cred.sessionId || !task.leaseActive) {
            throw new HubError(409, "NOT_OWNER", "Only the active holder may update contract");
          }
          const existing = project.contracts.get(body.key);
          const currentVersion = existing ? existing.version : 0;
          if (currentVersion !== body.expectedVersion) {
            throw new HubError(
              409,
              "CONFLICT",
              `Contract version mismatch: expected ${body.expectedVersion}, actual ${currentVersion}`
            );
          }
          if (existing && existing.taskId !== task.taskId) {
            throw new HubError(409, "NOT_OWNER", "Contract belongs to another upstream task");
          }
          const contract = {
            key: body.key,
            before: body.before,
            after: body.after,
            compatibility: body.compatibility,
            example: body.example,
            evidence: body.evidence,
            taskId: task.taskId,
            sessionId: cred.sessionId,
            version: currentVersion + 1
          };
          project.contracts.set(contract.key, contract);
          pushEvent(project, "put_contract", cred.userId, cred.sessionId, contract.key);
          return contract;
        });
        break;
      }

      case "send_message": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          if (body.taskId && !project.tasks.has(body.taskId)) {
            throw new HubError(404, "NOT_FOUND", "Referenced task not found");
          }
          let toSessionId = body.toSessionId ?? null;
          let replyTo = body.replyTo ?? null;

          if (body.kind === "decision" && (!body.taskId || toSessionId)) {
            throw new HubError(400, "INVALID", "Decision requires a task and public visibility");
          }
          if (body.kind === "ask") {
            if (!toSessionId || toSessionId === cred.sessionId) {
              throw new HubError(400, "INVALID", "ask must target another session");
            }
            if (!project.sessions.has(toSessionId)) {
              throw new HubError(404, "NOT_FOUND", "Target session not found");
            }
          } else if (body.kind === "reply") {
            if (!replyTo) {
              throw new HubError(400, "INVALID", "reply requires replyTo messageId");
            }
            const original = project.messages.find((m) => m.messageId === replyTo);
            if (!original || original.kind !== "ask") {
              throw new HubError(404, "NOT_FOUND", "Original ask message not found");
            }
            if (original.toSessionId !== cred.sessionId) {
              throw new HubError(403, "FORBIDDEN", "Only the ask recipient may reply");
            }
            if (original._answered) {
              throw new HubError(409, "CONFLICT", "Ask message has already been answered");
            }
            original._answered = true;
            toSessionId = original.sessionId;
          } else if (toSessionId && !project.sessions.has(toSessionId)) {
            throw new HubError(404, "NOT_FOUND", "Target session not found");
          }

          const rawMsg = {
            messageId: crypto.randomUUID(),
            sessionId: cred.sessionId,
            toSessionId,
            taskId: body.taskId ?? null,
            kind: body.kind,
            replyTo,
            text: body.text,
            at: nowIso(),
            _answered: false
          };
          project.messages.push(rawMsg);
          pushEvent(project, "send_message", cred.userId, cred.sessionId, rawMsg.messageId, rawMsg);
          return visibleMessageFor(rawMsg, cred.sessionId);
        });
        break;
      }

      case "finish_task": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          sessionOnly: true,
          writable: true,
          requireOnlineSession: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const task = project.tasks.get(body.taskId);
          if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
          if (task.sessionId !== cred.sessionId || !task.leaseActive) {
            throw new HubError(409, "NOT_OWNER", "Only the active holder may finish this task");
          }
          task.progress = "finished";
          task.result = {
            summary: body.summary,
            tests: body.tests,
            handoff: body.handoff
          };
          task.leaseActive = false;
          pushEvent(project, "finish_task", cred.userId, cred.sessionId, task.taskId);
          return {
            task: serializeTask(project, task),
            conflicts: computeTaskConflicts(project, task)
          };
        });
        break;
      }

      case "record_merge": {
        const { cred } = authenticate(authHeader);
        const { project } = requireProjectAccess(cred, body.projectId, {
          userOnly: true,
          adminOnly: true
        });
        res = withIdempotency(project, cred, op, body, () => {
          const task = project.tasks.get(body.taskId);
          if (!task) throw new HubError(404, "NOT_FOUND", "Task not found");
          if (task.progress !== "finished") {
            throw new HubError(409, "CONFLICT", "Task must be finished before recording merge");
          }
          const blockers = computeTaskBlockers(project, task);
          if (blockers.length > 0) {
            throw new HubError(409, "DEPENDENCY_PENDING", "Upstream dependencies are not merged yet");
          }
          task.merge = "merged";
          task.leaseActive = false;
          pushEvent(project, "record_merge", cred.userId, null, task.taskId);
          return {
            task: serializeTask(project, task),
            conflicts: computeTaskConflicts(project, task)
          };
        });
        break;
      }

      default:
        throw new HubError(404, "NOT_FOUND", `Unsupported operation ${op}`);
    }

    return output[op].parse(res);
  }

  function handleRest(op, params, rawInput, authHeader) {
    const parsed = restInput[op].safeParse(rawInput);
    if (!parsed.success) {
      if (op === "onboarding" || op === "setMode") {
        throw new HubError(400, "INVALID_MODE", "Invalid access mode");
      }
      if (op === "add") {
        throw new HubError(400, "INVALID_GITHUB_ID", "Invalid GitHub ID");
      }
      throw new HubError(400, "INVALID", parsed.error.issues[0]?.message ?? "Invalid request");
    }
    const body = parsed.data;
    const { cred } = authenticate(authHeader);
    if (cred.kind !== "user") {
      throw new HubError(401, "UNAUTHENTICATED", "Human login token required");
    }
    const userObj = usersById.get(cred.userId);
    if (!userObj) throw new HubError(401, "UNAUTHENTICATED", "User not found");
    const actor = ensureHubMember(userObj);
    if (!actor.enabled) throw new HubError(403, "ACCOUNT_DISABLED", "Account disabled");

    const ts = now();
    const admin = isSiteAdmin(actor.hubRole);
    const owner = actor.hubRole === "owner";

    let data;
    let status = 200;

    switch (op) {
      case "session": {
        let count = 0;
        for (const p of projects.values()) {
          if (evaluateRepo(actor, p).allowed) count += 1;
        }
        data = {
          user: {
            userId: actor.userId,
            githubId: actor.githubId,
            login: actor.login,
            hubRole: actor.hubRole,
            enabled: actor.enabled
          },
          capabilities: {
            canAddRepo: canBindRepo(actor.hubRole, hubState.mode),
            canManageSite: admin,
            canTransferOwnership: owner,
            canManageSettings: owner,
            canCompleteOnboarding: owner && !hubState.onboardingComplete
          },
          hubAccessMode: hubState.mode,
          onboarding: {
            required: !hubState.onboardingComplete,
            complete: hubState.onboardingComplete,
            stage: hubState.onboardingComplete ? "complete" : "access_mode"
          },
          authorizedRepoCount: count
        };
        break;
      }

      case "onboarding": {
        if (!owner) throw new HubError(403, "OWNER_REQUIRED", "Owner required");
        if (hubState.onboardingComplete) throw new HubError(403, "ONBOARDING_CLOSED", "Onboarding closed");
        hubState.mode = body.mode;
        hubState.onboardingComplete = true;
        hubState.updatedAt = ts;
        hubState.updatedBy = actor.userId;
        data = { mode: hubState.mode, onboarding: { complete: true, completedAt: ts } };
        break;
      }

      case "repos":
      case "mine": {
        const isMine = op === "mine";
        const list = [];
        for (const p of projects.values()) {
          const dec = evaluateRepo(actor, p);
          if (isMine ? admin || dec.manager : dec.allowed) {
            list.push(serializeRepo(actor, p, isMine));
          }
        }
        if (isMine && actor.hubRole === "guest" && list.length === 0) {
          throw new HubError(403, "FORBIDDEN", "Guest has no managed repos");
        }
        const q = body.search?.toLowerCase();
        const filtered = list.filter((r) => !q || r.fullName.toLowerCase().includes(q));
        const pg = paginate(filtered, body);
        if (isMine) {
          data = { repos: pg.items, nextCursor: pg.nextCursor };
        } else {
          const canAdd = canBindRepo(actor.hubRole, hubState.mode);
          data = {
            repos: pg.items,
            nextCursor: pg.nextCursor,
            emptyState: {
              show: list.length === 0,
              code: "NO_AUTHORIZED_REPOS",
              title: "还没有可用仓库",
              body: canAdd
                ? "你已登录。可以添加自己的仓库，或等待站点管理员授权。"
                : "你已登录。请等待仓库管理员授权。",
              primaryAction: canAdd ? "ADD_REPO" : null
            }
          };
        }
        break;
      }

      case "repo": {
        const p = projects.get(params.projectId);
        if (!p) throw new HubError(404, "REPO_NOT_FOUND", "Repo not found");
        if (!evaluateRepo(actor, p).allowed) {
          throw new HubError(403, "REPO_ACCESS_DENIED", "Repo access denied");
        }
        data = serializeRepo(actor, p, true);
        break;
      }

      case "usage":
      case "tokens": {
        const userTokens = Array.from(mcpTokens.values())
          .filter((t) => t.userId === actor.userId)
          .sort((a, b) => b.createdAt - a.createdAt)
          .map(serializeTokenInfo);
        const pg = paginate(userTokens, body);
        if (op === "tokens") {
          data = { tokens: pg.items, nextCursor: pg.nextCursor };
        } else {
          const effectiveRepos = [];
          for (const p of projects.values()) {
            const dec = evaluateRepo(actor, p);
            if (dec.allowed) {
              effectiveRepos.push({
                projectId: p.projectId,
                fullName: Array.from(p.repos)[0] ?? dec.rp.fullName,
                reason: dec.reason
              });
            }
          }
          data = {
            mcpEndpoint: "/mcp",
            tokens: pg.items,
            nextCursor: pg.nextCursor,
            effectiveRepos
          };
        }
        break;
      }

      case "createToken": {
        if (body.scope === "repo") {
          const p = projects.get(body.projectId);
          if (!p || !evaluateRepo(actor, p).allowed) {
            throw new HubError(403, "REPO_ACCESS_DENIED", "Repo access denied");
          }
          const hasSession = Array.from(p.sessions.values()).some(
            (s) => s.userId === actor.userId && isSessionOnline(s)
          );
          if (!hasSession) {
            throw new HubError(403, "MCP_SESSION_REQUIRED", "Active session required");
          }
        }
        const tokenId = crypto.randomUUID();
        const plain = randomToken("mcp");
        const rec = {
          tokenId,
          userId: actor.userId,
          scope: body.scope,
          projectId: body.projectId ?? null,
          label: body.label,
          createdAt: ts,
          lastUsedAt: null,
          expiresAt: body.expiresAt ? Date.parse(body.expiresAt) : null,
          revokedAt: null
        };
        mcpTokens.set(tokenId, rec);
        status = 201;
        data = {
          tokenId,
          scope: rec.scope,
          projectId: rec.projectId,
          token: plain,
          createdAt: new Date(rec.createdAt).toISOString(),
          expiresAt: rec.expiresAt === null ? null : new Date(rec.expiresAt).toISOString()
        };
        break;
      }

      case "rotate": {
        const old = mcpTokens.get(params.tokenId);
        if (!old || old.userId !== actor.userId) {
          throw new HubError(404, "TOKEN_NOT_FOUND", "Token not found");
        }
        if (old.revokedAt !== null) {
          throw new HubError(409, "CONFLICT", "Token already revoked");
        }
        old.revokedAt = ts;
        const freshId = crypto.randomUUID();
        const plain = randomToken("mcp");
        const fresh = {
          tokenId: freshId,
          userId: actor.userId,
          scope: old.scope,
          projectId: old.projectId,
          label: old.label,
          createdAt: ts,
          lastUsedAt: null,
          expiresAt: old.expiresAt,
          revokedAt: null
        };
        mcpTokens.set(freshId, fresh);
        status = 201;
        data = {
          tokenId: freshId,
          scope: fresh.scope,
          projectId: fresh.projectId,
          token: plain,
          createdAt: new Date(fresh.createdAt).toISOString(),
          expiresAt: fresh.expiresAt === null ? null : new Date(fresh.expiresAt).toISOString(),
          revokedAt: new Date(ts).toISOString()
        };
        break;
      }

      case "revoke": {
        const t = mcpTokens.get(params.tokenId);
        if (!t || (t.userId !== actor.userId && !admin)) {
          throw new HubError(404, "TOKEN_NOT_FOUND", "Token not found");
        }
        if (t.revokedAt === null) t.revokedAt = ts;
        data = { ok: true, revokedAt: new Date(t.revokedAt).toISOString() };
        break;
      }

      case "bind": {
        if (!canBindRepo(actor.hubRole, hubState.mode)) {
          throw new HubError(403, "MODE_REPO_ADD_FORBIDDEN", "Cannot bind repo in current mode");
        }
        for (const existing of projects.values()) {
          if (existing.repos.has(body.repo)) {
            throw new HubError(409, "REPO_ALREADY_BOUND", "Repo already bound");
          }
        }
        const project = createProjectRecord({
          projectId: crypto.randomUUID(),
          name: body.repo.split("/")[1] ?? body.repo,
          ownerUser: userObj
        });
        project.repos.add(body.repo);
        // Real REST bind creates the policy with the default `user` threshold.
        const rp = ensureRepoPolicy(project, actor.githubId, body.installationId);
        rp.minRole = "user";
        status = 201;
        data = {
          projectId: project.projectId,
          repo: body.repo,
          status: "active",
          policy: { minRole: "user" }
        };
        break;
      }

      case "syncRepos": {
        if (!canBindRepo(actor.hubRole, hubState.mode)) {
          throw new HubError(403, "MODE_REPO_ADD_FORBIDDEN", "Cannot bind repo in current mode");
        }
        const bound = [];
        let alreadyBoundCount = 0;
        for (const item of syncableRepos) {
          const repoName = String(item.repo).toLowerCase();
          let existing = null;
          for (const p of projects.values()) {
            if (p.repos.has(repoName)) {
              existing = p;
              break;
            }
          }
          if (existing) {
            alreadyBoundCount += 1;
            continue;
          }
          const project = createProjectRecord({
            projectId: crypto.randomUUID(),
            name: repoName.split("/")[1] ?? repoName,
            ownerUser: userObj
          });
          project.repos.add(repoName);
          const rp = ensureRepoPolicy(project, actor.githubId, item.installationId ?? 5001);
          rp.minRole = "user";
          bound.push({
            projectId: project.projectId,
            repo: repoName,
            status: "active",
            policy: { minRole: "user" }
          });
        }
        if (syncableRepos.length === 0) {
          for (const p of projects.values()) {
            if (evaluateRepo(actor, p).manager) alreadyBoundCount += 1;
          }
        }
        data = { bound, alreadyBoundCount };
        break;
      }

      case "policy":
      case "entries":
      case "add":
      case "remove": {
        const p = projects.get(params.projectId);
        if (!p) throw new HubError(404, "REPO_NOT_FOUND", "Repo not found");
        const dec = evaluateRepo(actor, p);
        if (!admin && !dec.manager) {
          throw new HubError(403, "REPO_POLICY_FORBIDDEN", "Policy management forbidden");
        }
        const rp = dec.rp;
        if (op === "policy") {
          rp.minRole = body.minRole;
          data = { projectId: p.projectId, minRole: rp.minRole, updatedAt: ts };
        } else if (op === "entries") {
          const map = body.listKind === "blacklist" ? rp.blacklist : rp.whitelist;
          const items = Array.from(map.values()).sort((a, b) => a.githubId - b.githubId);
          const pg = paginate(items, body);
          data = { entries: pg.items, nextCursor: pg.nextCursor };
        } else if (op === "add") {
          const map = body.listKind === "blacklist" ? rp.blacklist : rp.whitelist;
          if (map.has(body.githubId)) {
            throw new HubError(409, "ENTRY_EXISTS", "Entry already exists");
          }
          const matchedUser = Array.from(hubMembers.values()).find((m) => m.githubId === body.githubId);
          const entry = {
            githubId: body.githubId,
            userId: matchedUser?.userId ?? null,
            login: matchedUser?.login ?? null,
            listKind: body.listKind,
            createdAt: ts
          };
          map.set(body.githubId, entry);
          status = 201;
          data = { entry };
        } else {
          const kind = params.listKind;
          const gid = Number(params.githubId);
          const map = kind === "blacklist" ? rp.blacklist : rp.whitelist;
          if (!map.delete(gid)) {
            throw new HubError(404, "ENTRY_NOT_FOUND", "Entry not found");
          }
          data = { ok: true };
        }
        break;
      }

      case "mode":
      case "setMode": {
        if (!admin) throw new HubError(403, "SITE_ADMIN_REQUIRED", "Site admin required");
        if (op === "setMode") {
          hubState.mode = body.mode;
          hubState.updatedAt = ts;
          hubState.updatedBy = actor.userId;
        }
        data = {
          mode: hubState.mode,
          onboardingComplete: hubState.onboardingComplete,
          updatedAt: hubState.updatedAt,
          updatedBy: hubState.updatedBy
        };
        break;
      }

      case "users": {
        if (!admin) throw new HubError(403, "SITE_ADMIN_REQUIRED", "Site admin required");
        const q = body.q?.toLowerCase();
        const filtered = Array.from(hubMembers.values())
          .filter((m) => {
            if (body.role && m.hubRole !== body.role) return false;
            if (body.enabled !== undefined && m.enabled !== (body.enabled === "true")) return false;
            if (q && !(m.login ?? "").toLowerCase().includes(q)) return false;
            return true;
          })
          .map((m) => {
            let count = 0;
            if (m.enabled) {
              for (const p of projects.values()) {
                if (evaluateRepo(m, p).allowed) count += 1;
              }
            }
            return {
              userId: m.userId,
              githubId: m.githubId,
              login: m.login,
              hubRole: m.hubRole,
              enabled: m.enabled,
              authorizedRepoCount: count,
              lastLoginAt: m.lastLoginAt
            };
          });
        const pg = paginate(filtered, body);
        data = { users: pg.items, nextCursor: pg.nextCursor };
        break;
      }

      case "role": {
        if (!admin) throw new HubError(403, "SITE_ADMIN_REQUIRED", "Site admin required");
        const target = hubMembers.get(params.userId);
        if (!target) throw new HubError(404, "NOT_FOUND", "User not found");
        if (target.hubRole === "owner") {
          throw new HubError(400, "OWNER_DEMOTION_FORBIDDEN", "Owner cannot be demoted");
        }
        target.hubRole = body.role;
        data = { userId: target.userId, hubRole: target.hubRole };
        break;
      }

      case "status": {
        if (!admin) throw new HubError(403, "SITE_ADMIN_REQUIRED", "Site admin required");
        const target = hubMembers.get(params.userId);
        if (!target) throw new HubError(404, "NOT_FOUND", "User not found");
        if (target.hubRole === "owner" && !body.enabled) {
          throw new HubError(400, "OWNER_DISABLE_FORBIDDEN", "Owner cannot be disabled");
        }
        target.enabled = body.enabled;
        if (!body.enabled) {
          for (const t of mcpTokens.values()) {
            if (t.userId === target.userId && t.revokedAt === null) t.revokedAt = ts;
          }
        }
        data = { userId: target.userId, enabled: target.enabled };
        break;
      }

      case "deleteUser": {
        if (!admin) throw new HubError(403, "SITE_ADMIN_REQUIRED", "Site admin required");
        const target = hubMembers.get(params.userId);
        if (!target) throw new HubError(404, "NOT_FOUND", "User not found");
        if (target.hubRole === "owner") {
          throw new HubError(400, "OWNER_DELETE_FORBIDDEN", "Owner cannot be deleted");
        }
        target.enabled = false;
        data = { ok: true };
        break;
      }

      case "transfer": {
        if (!owner) throw new HubError(403, "OWNER_REQUIRED", "Owner required");
        const target = hubMembers.get(body.targetUserId);
        if (!target || !target.enabled || target.userId === actor.userId) {
          throw new HubError(400, "INVALID", "Invalid transfer target");
        }
        actor.hubRole = "hub_admin";
        target.hubRole = "owner";
        data = { ownerUserId: target.userId, targetUserId: target.userId, transferredAt: ts };
        break;
      }

      case "settings":
      case "setSettings": {
        if (!owner) throw new HubError(403, "OWNER_REQUIRED", "Owner required");
        if (op === "setSettings") {
          if (body.settings.siteName) hubState.topLevel.siteName = body.settings.siteName;
          if (body.settings.legacyFallbackEnabled !== undefined) {
            if (hubState.schemaPhase !== "dual_read") {
              throw new HubError(409, "MIGRATION_NOT_READY", "Cannot change fallback outside dual_read");
            }
            hubState.legacyFallbackEnabled = body.settings.legacyFallbackEnabled;
          }
        }
        data = {
          topLevel: hubState.topLevel.siteName ? { siteName: hubState.topLevel.siteName } : {},
          legacy: {
            fallbackEnabled: hubState.legacyFallbackEnabled,
            schemaPhase: hubState.schemaPhase,
            legacyTables: ["hub_users", "hub_repositories", "hub_proofs", "hub_policy"],
            envFlags: { bootstrapConfigured: false, appConfigured: false }
          }
        };
        break;
      }

      case "migration": {
        if (!admin) throw new HubError(403, "SITE_ADMIN_REQUIRED", "Site admin required");
        data = {
          schemaPhase: hubState.schemaPhase,
          legacyFallbackEnabled: hubState.legacyFallbackEnabled,
          counts: migrationCounts(),
          canCutover: hubState.schemaPhase === "dual_read" && Boolean(hubState.lastRun?.equivalent),
          rollbackNotes: "切换后仍保留旧表，如需回退请先切回 dual_read。",
          lastRun: hubState.lastRun
        };
        break;
      }

      case "reconcile": {
        if (!admin) throw new HubError(403, "SITE_ADMIN_REQUIRED", "Site admin required");
        const report = { equivalent: true, counts: migrationCounts(), reportId: crypto.randomUUID() };
        hubState.lastRun = { ...report, sentAt: ts, epoch: 1 };
        status = 202;
        data = report;
        break;
      }

      case "cutover": {
        if (!owner) throw new HubError(403, "OWNER_REQUIRED", "Owner required");
        if (!hubState.lastRun?.equivalent) {
          throw new HubError(409, "MIGRATION_NOT_READY", "Run reconcile first");
        }
        hubState.schemaPhase = "new_only";
        hubState.legacyFallbackEnabled = false;
        data = { schemaPhase: "new_only", cutoverAt: ts };
        break;
      }

      case "rollback": {
        if (!owner) throw new HubError(403, "OWNER_REQUIRED", "Owner required");
        hubState.schemaPhase = "dual_read";
        hubState.legacyFallbackEnabled = true;
        data = { schemaPhase: "dual_read", rolledBackAt: ts };
        break;
      }

      default:
        throw new HubError(404, "NOT_FOUND", `Unsupported REST op ${op}`);
    }

    return { status, data: restOutput[op].parse(data) };
  }

  function matchRest(method, pathname) {
    for (const { op, pattern } of restPatterns) {
      const m = pattern.exec(`${method} ${pathname}`);
      if (m) return { op, params: m.groups ?? {} };
    }
    return null;
  }

  function createHttpServer() {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, mode: "contract-mock" }));
        return;
      }

      const restMatch = url.pathname.startsWith("/v1/") ? matchRest(req.method, url.pathname) : null;
      if (restMatch) {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          try {
            if (req.method !== "GET" && url.search) {
              throw new HubError(400, "INVALID", "Query parameters only allowed on GET");
            }
            const rawStr = Buffer.concat(chunks).toString("utf8");
            const rawInput =
              req.method === "GET"
                ? Object.fromEntries(url.searchParams)
                : rawStr
                  ? JSON.parse(rawStr)
                  : {};
            const { status, data } = handleRest(
              restMatch.op,
              restMatch.params,
              rawInput,
              req.headers.authorization
            );
            res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify(data));
          } catch (err) {
            if (err instanceof HubError) {
              const body = failure.parse({ error: { code: err.code, message: err.message } });
              res.writeHead(err.status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              res.end(JSON.stringify(body));
              return;
            }
            if (err instanceof SyntaxError) {
              const body = failure.parse({
                error: { code: "INVALID", message: "Invalid JSON body" }
              });
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify(body));
              return;
            }
            const body = failure.parse({
              error: { code: "INTERNAL", message: "Mock hub internal error" }
            });
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(body));
          }
        });
        return;
      }

      if (req.method === "POST" && url.pathname.startsWith("/v1/")) {
        const op = url.pathname.slice(4);
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          try {
            const rawStr = Buffer.concat(chunks).toString("utf8");
            const rawBody = rawStr ? JSON.parse(rawStr) : {};
            const data = handleOp(op, rawBody, req.headers.authorization);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(data));
          } catch (err) {
            if (err instanceof HubError) {
              const body = failure.parse({ error: { code: err.code, message: err.message } });
              res.writeHead(err.status, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify(body));
              return;
            }
            if (err instanceof SyntaxError) {
              const body = failure.parse({
                error: { code: "INVALID", message: "Invalid JSON body" }
              });
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify(body));
              return;
            }
            const body = failure.parse({
              error: { code: "INTERNAL", message: "Mock hub internal error" }
            });
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(body));
          }
        });
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(failure.parse({ error: { code: "NOT_FOUND", message: "Route not found" } })));
    });

    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      if (url.pathname !== "/ws") {
        socket.destroy();
        return;
      }
      if (url.searchParams.has("token")) {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        let subscribed = null;
        ws.on("message", (raw) => {
          if (subscribed) return;
          try {
            const frame = JSON.parse(String(raw));
            if (
              !frame ||
              typeof frame.token !== "string" ||
              typeof frame.projectId !== "string" ||
              typeof frame.after !== "number"
            ) {
              ws.close(4401, "invalid_handshake");
              return;
            }
            const cred = credentials.get(frame.token);
            if (!cred) {
              ws.close(4401, "unauthenticated");
              return;
            }
            const project = projects.get(frame.projectId);
            if (
              !project ||
              (cred.projectId && cred.projectId !== frame.projectId) ||
              !project.members.has(cred.userId)
            ) {
              ws.close(4403, "forbidden");
              return;
            }
            if (cred.kind === "agent" && project.agents.get(cred.agentId)?.revoked) {
              ws.close(4401, "agent_revoked");
              return;
            }
            subscribed = { ws, projectId: frame.projectId, credential: cred, token: frame.token };
            wsClients.add(subscribed);
            const initial = handleOp(
              "get_updates",
              { projectId: frame.projectId, after: frame.after },
              `Bearer ${frame.token}`
            );
            ws.send(JSON.stringify(initial));
          } catch {
            ws.close(4401, "handshake_failed");
          }
        });
        ws.on("close", () => {
          if (subscribed) wsClients.delete(subscribed);
        });
      });
    });

    return { server, wss };
  }

  return {
    handleOp,
    createHttpServer,
    // Programmatic hooks for automated tests (never exposed over HTTP)
    _testing: {
      seededProjectId,
      forceExpireSession(projectId, sessionId) {
        const project = projects.get(projectId);
        const session = project?.sessions.get(sessionId);
        if (session) {
          session.lastSeen = new Date(now() - SESSION_TTL_MS - 5000).toISOString();
          session.online = false;
          refreshSessionStates(project);
        }
      },
      setTaskChecks(projectId, taskId, checks) {
        const project = projects.get(projectId);
        const task = project?.tasks.get(taskId);
        if (task) {
          task.checks = checks;
          pushEvent(project, "checks_updated", project.members.keys().next().value, null, taskId);
        }
      },
      dropAllWebSockets(code = 1012) {
        for (const c of wsClients) {
          c.ws.close(code, "simulated_disconnect");
        }
      },
      revokeTokenForTest(token, closeCode = 4401) {
        credentials.delete(token);
        closeWsFor((c) => c.token === token, closeCode, "revoked_for_test");
      },
      setHubMode(mode, onboardingComplete = true) {
        hubState.mode = mode;
        hubState.onboardingComplete = onboardingComplete;
      },
      setHubMemberRole(userId, hubRole, enabled = true) {
        const user = usersById.get(userId);
        if (!user) throw new Error("Unknown userId");
        const m = ensureHubMember(user);
        m.hubRole = hubRole;
        m.enabled = enabled;
        return m;
      },
      getHubMember(userId) {
        return hubMembers.get(userId);
      },
      setRepoPolicy(projectId, minRole) {
        const p = projects.get(projectId);
        if (!p) throw new Error("Unknown projectId");
        const rp = ensureRepoPolicy(p);
        rp.minRole = minRole;
      },
      addRepoListEntry(projectId, listKind, githubId) {
        const p = projects.get(projectId);
        if (!p) throw new Error("Unknown projectId");
        const rp = ensureRepoPolicy(p);
        const map = listKind === "blacklist" ? rp.blacklist : rp.whitelist;
        map.set(githubId, { githubId, userId: null, login: null, listKind, createdAt: now() });
      },
      issueUserToken(username, hubRole, enabled = true) {
        let user = usersByName.get(username);
        if (!user) {
          const userId = crypto.randomUUID();
          user = { userId, username, passwordHash: "" };
          usersById.set(userId, user);
          usersByName.set(username, user);
        }
        // Preserve unique-owner invariant across Hub members.
        if (hubRole === "owner") {
          for (const existing of hubMembers.values()) {
            if (existing.userId !== user.userId && existing.hubRole === "owner") {
              existing.hubRole = "hub_admin";
            }
          }
        }
        const m = ensureHubMember(user, hubRole);
        m.hubRole = hubRole;
        m.enabled = enabled;
        const token = randomToken("usr");
        credentials.set(token, { id: `u:${user.userId}`, kind: "user", userId: user.userId, sessionId: null });
        return { token, userId: user.userId, username: user.username, githubId: m.githubId };
      }
    }
  };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const port = Number.parseInt(process.env.MOCK_PORT || "8787", 10);
  const host = process.env.MOCK_HOST || "127.0.0.1";
  const seedFixture = process.env.MOCK_SEED_FIXTURE !== "0";
  const autoJoinFixtureProject = process.env.MOCK_AUTO_JOIN_FIXTURE === "1";

  const hub = createMockHub({ seedFixture, autoJoinFixtureProject });
  const { server } = hub.createHttpServer();
  server.listen(port, host, () => {
    console.info(
      `[tongqi-mock-hub] Contract-validated mock listening on http://${host}:${port} (fixtureSeed=${seedFixture}, autoJoin=${autoJoinFixtureProject}) — NOT for production use`
    );
  });
}
