import { approved, removeUser, retireProject } from "./admissions.ts";
import { randomUUID } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { z } from "zod";
import { ensure, fail, Fault } from "../../packages/coordination/errors.ts";
import { transaction, type DB } from "../../packages/database/db.ts";
import { client, verified } from "../../packages/github/client.ts";
import {
  directory,
  discoverInstallations,
  type Admission,
  type Repository,
  type Roles,
} from "../../packages/github/directory.ts";
import type { Context, Task } from "../../packages/protocol/v1.ts";
import type { Integration } from "./github.ts";
import { identify, securityLog, syncMember } from "./access.ts";
import { accessAudit, bumpPolicy, canBind, hubMember, isSiteAdmin, lockHub, lockRepo } from "./hub.ts";
import { replay, remember } from "./receipt.ts";

type Project = {
  repo_id: number;
  project_id: string;
  installation_id: number;
  account_id: number;
  repo: string;
  status: "paused" | "active" | "transfer";
  pending_owner: number | null;
};
type Approval = { repoId: number; ownerId: number; token: string };
type Member = { user_id: string; role: Context["project"]["role"] };

export async function revision(db: DB) {
  await db.run("UPDATE github_directory SET revision=revision+1 WHERE singleton=1");
  return (await db.one<{ revision: number }>(
    "SELECT revision FROM github_directory WHERE singleton=1 FOR UPDATE",
  ))!.revision;
}

async function rename(db: DB, p: Project, repo: string, now: number) {
  const key = p.project_id;
  await db.run("INSERT INTO repos VALUES (?,?)", key, repo);
  await db.run("UPDATE projects SET name=? WHERE id=?", repo, key);
  await db.run("DELETE FROM github_app_states WHERE project_id=?", key);
  for (const table of ["github_app_links", "github_hooks", "github_pulls", "github_checks"])
    await db.run("UPDATE " + table + " SET repo=? WHERE project_id=? AND repo=?", repo, key, p.repo);
  for (const table of ["github_app_pulls", "github_app_checks"])
    await db.run(
      "UPDATE " + table + " SET repo=? WHERE link_id IN (SELECT id FROM github_app_links WHERE project_id=?)",
      repo,
      key,
    );
  for (const { body } of await db.rows<{ body: Task }>(
    "SELECT body FROM tasks WHERE project_id=? FOR UPDATE",
    key,
  )) {
    for (const r of [...body.planned, ...body.actual, ...body.bindings]) if (r.repo === p.repo) r.repo = repo;
    await db.run(
      "UPDATE tasks SET body=? WHERE project_id=? AND id=?",
      JSON.stringify(body),
      key,
      body.taskId,
    );
  }
  await db.run("DELETE FROM repos WHERE project_id=? AND repo=?", key, p.repo);
  await securityLog(db, now, "repository.renamed", key, null, repo);
}

async function pause(db: DB, p: Project, now: number, owner?: number) {
  const key = p.project_id;
  const status = owner || p.status === "transfer" ? "transfer" : "paused";
  if (status === p.status && (!owner || p.pending_owner === owner)) return;
  await db.run(
    "UPDATE github_projects SET status=?,checked_at=0,pending_owner=? WHERE project_id=?",
    status,
    owner ?? p.pending_owner,
    key,
  );
  await securityLog(db, now, "repository." + status, key, null, String(owner ?? p.repo_id));
  if (status === "transfer") await retireProject(db, key, now);
}

type Person = { github_id: number; user_id: string };

function people(db: DB) {
  return db.rows<Person>("SELECT github_id,user_id FROM github_users WHERE active=1");
}

async function applyRoles(db: DB, key: string, roles: Roles, now: number, people: Person[]) {
  const old = await db.rows<Member>("SELECT user_id,role FROM members WHERE project_id=? FOR UPDATE", key);
  const previous = new Map(old.map((m) => [m.user_id, m.role]));

  // Persist all GitHub collaborators (including those who have not logged in yet)
  // so first-time logins immediately inherit repo access and project membership.
  const cached = await db.rows<{ github_id: number; role: "admin" | "developer" }>(
    "SELECT github_id,role FROM github_repo_collaborators WHERE project_id=? FOR UPDATE",
    key,
  );
  const cachedMap = new Map(cached.map((c) => [c.github_id, c.role]));
  for (const [githubId, role] of roles) {
    if (cachedMap.get(githubId) !== role) {
      await db.run(
        "INSERT INTO github_repo_collaborators(project_id,github_id,role) VALUES (?,?,?) ON DUPLICATE KEY UPDATE role=?",
        key,
        githubId,
        role,
        role,
      );
    }
    cachedMap.delete(githubId);
  }
  for (const githubId of cachedMap.keys()) {
    await db.run("DELETE FROM github_repo_collaborators WHERE project_id=? AND github_id=?", key, githubId);
  }

  for (const { github_id, user_id } of people) {
    const role = roles.get(github_id);
    if (!role) continue;
    await syncMember(db, key, user_id, previous.get(user_id) ?? null, role, now);
    previous.delete(user_id);
  }
  for (const [userId, role] of previous) await syncMember(db, key, userId, role, null, now);
}

async function register(db: DB, appId: number, r: Repository, now: number): Promise<Project> {
  const project_id = randomUUID();
  await db.run("INSERT INTO projects VALUES (?,?)", project_id, r.full_name);
  await db.run("INSERT INTO repos VALUES (?,?)", project_id, r.full_name);
  await db.run(
    `INSERT INTO github_projects(repo_id,project_id,app_id,installation_id,account_id,repo,status)
    VALUES (?,?,?,?,?,?,'paused')`,
    r.id,
    project_id,
    appId,
    r.installationId,
    r.owner.id,
    r.full_name,
  );
  await securityLog(db, now, "repository.registered", project_id, null, String(r.id));
  return {
    project_id,
    repo_id: r.id,
    account_id: r.owner.id,
    installation_id: r.installationId,
    repo: r.full_name,
    status: "paused",
    pending_owner: null,
  };
}

export async function hubUser(db: DB, token: string, now: number) {
  await lockHub(db);
  const actor = await identify(db, token, now);
  // Hub administration and REST/App settings require the human login grant,
  // never a project session or agent credential.
  ensure(!actor.agentId && !actor.sessionId, "UNAUTHENTICATED");
  const { user } = actor;
  return { ...user, admin: isSiteAdmin(user.hubRole) };
}

// Discover the account from the App, never from a browser-provided owner ID.
// The complete scoped scan checks repository identity before and after paging.
export async function verifyBinding(
  app: Integration,
  body: { repo: string; installationId: number; repositoryId: number },
  githubId: number,
) {
  const { installationId, repositoryId } = body;
  try {
    const current = verified(
      z.object({ id: z.int().positive(), app_id: z.int().positive(), account: ref, suspended_at: z.null() }),
      await client(app.config, app.send).appRead("/app/installations/" + installationId),
    );
    ensure(current.id === installationId && current.app_id === app.config.appId, "GITHUB_OWNER_REQUIRED");
    const permit = { installationId, ownerId: current.account.id, repoId: repositoryId };
    const scan = await directory(app.config, app.send, [permit], true);
    const repo = scan.selected.get(repositoryId);
    const roles = scan.roles.get(repositoryId);
    ensure(repo && roles && repo.full_name === body.repo.toLowerCase(), "GITHUB_OWNER_REQUIRED");
    ensure(repo.owner.id === githubId || roles.githubAdmins.has(githubId), "GITHUB_OWNER_REQUIRED");
    return { repo, roles };
  } catch (error) {
    // Validation failures identify an ownership mismatch. Transport and
    // malformed upstream responses are temporary GitHub availability errors.
    if (error instanceof Fault && error.code === "GITHUB_OWNER_REQUIRED") throw error;
    fail("GITHUB_UNAVAILABLE");
  }
}

async function ensurePolicy(db: DB, key: string, now: number, minRole = "whitelist_only") {
  if (!(await db.one("SELECT 1 FROM repo_access_policies WHERE project_id=?", key)))
    await db.run(
      "INSERT INTO repo_access_policies(project_id,min_role,created_at,updated_at) VALUES (?,?,?,?)",
      key,
      minRole,
      now,
      now,
    );
}

// Caller rechecks the mode and human identity under the Hub lock after the network round trip.
export async function bindRepository(
  db: DB,
  appId: number,
  verified: Awaited<ReturnType<typeof verifyBinding>>,
  now: number,
) {
  const { repo, roles } = verified;
  const legacy = (await lockHub(db, true)).schemaPhase !== "new_only";
  await revision(db);
  // A retired tombstone (transfer/removal/uninstall) keeps the project UUID, tasks
  // and audit history but has no policy. A verified re-bind reactivates that project
  // instead of producing REPO_ALREADY_BOUND forever in new_only.
  const existing = await db.one<Project>(
    "SELECT * FROM github_projects WHERE repo_id=? FOR UPDATE",
    repo.id,
  );
  if (existing) {
    const policy = await db.one(
      "SELECT 1 FROM repo_access_policies WHERE project_id=?",
      existing.project_id,
    );
    ensure(existing.status !== "active" && !policy, "REPO_ALREADY_BOUND");
  }
  if (legacy) {
    const prior = await db.one<{ account_id: number; installation_id: number }>(
      "SELECT account_id,installation_id FROM hub_repositories WHERE app_id=? AND repo_id=? FOR UPDATE",
      appId,
      repo.id,
    );
    ensure(
      !prior || (prior.account_id === repo.owner.id && prior.installation_id === repo.installationId),
      "CONFLICT",
    );
    if (!prior)
      await db.run(
        "INSERT INTO hub_repositories(app_id,repo_id,installation_id,account_id) VALUES (?,?,?,?)",
        appId,
        repo.id,
        repo.installationId,
        repo.owner.id,
      );
  }
  let projectId: string;
  if (existing) {
    projectId = existing.project_id;
    if (existing.repo !== repo.full_name) await rename(db, existing, repo.full_name, now);
    await db.run(
      `UPDATE github_projects SET app_id=?,installation_id=?,account_id=?,repo=?,
       status='paused',checked_at=0,pending_owner=NULL WHERE project_id=?`,
      appId,
      repo.installationId,
      repo.owner.id,
      repo.full_name,
      projectId,
    );
  } else projectId = (await register(db, appId, repo, now)).project_id;
  await ensurePolicy(db, projectId, now, "user");
  await applyRoles(db, projectId, roles, now, await people(db));
  await db.run("UPDATE github_projects SET status='active',checked_at=? WHERE project_id=?", now, projectId);
  return { projectId, repo: repo.full_name, status: "active", policy: { minRole: "user" } };
}

type DiscoveredBinding = { repo: Repository; roles: Roles };

async function discoverAuthorizedBindings(
  app: Integration,
  githubId: number,
  skipRepoIds: Set<number>,
  installationId?: number,
  onlyRepoIds?: Set<number>,
): Promise<DiscoveredBinding[]> {
  let admissions: Admission[];
  try {
    admissions = await discoverInstallations(app.config, app.send, installationId);
  } catch {
    fail("GITHUB_UNAVAILABLE");
  }
  const candidates = admissions.filter(
    (a) => !skipRepoIds.has(a.repoId) && (!onlyRepoIds || onlyRepoIds.has(a.repoId)),
  );
  if (!candidates.length) return [];
  let scan: Awaited<ReturnType<typeof directory>>;
  try {
    scan = await directory(app.config, app.send, candidates, true);
  } catch {
    fail("GITHUB_UNAVAILABLE");
  }
  const authorized: DiscoveredBinding[] = [];
  for (const [repoId, repo] of scan.selected) {
    const roles = scan.roles.get(repoId);
    if (!roles) continue;
    if (repo.owner.id === githubId || roles.githubAdmins.has(githubId)) {
      authorized.push({ repo, roles });
    }
  }
  return authorized.sort((a, b) => a.repo.full_name.localeCompare(b.repo.full_name));
}

export async function syncInstalledRepositories(
  pool: Pool,
  app: Integration | undefined,
  token: string,
  clock: () => number,
  body: { requestId: string },
) {
  const key = JSON.stringify(["syncRepos", {}]);
  const pre = await transaction(pool, async (db) => {
    const s = await lockHub(db);
    const actor = await identify(db, token, clock(), undefined, true);
    ensure(!actor.agentId && !actor.sessionId, "UNAUTHENTICATED");
    const { user } = actor;
    ensure(canBind(user.hubRole, s.mode), "MODE_REPO_ADD_FORBIDDEN");
    const cached = await replay(db, user.userId, key, body);
    const active = await db.rows<{ repo_id: number }>(
      `SELECT g.repo_id FROM github_projects g
       JOIN repo_access_policies p ON p.project_id=g.project_id
       WHERE g.app_id=? AND g.status='active'`,
      app?.config.appId ?? 0,
    );
    return {
      cached,
      userId: user.userId,
      githubId: user.githubId,
      activeRepoIds: new Set(active.map((r) => r.repo_id)),
    };
  });
  if (pre.cached) return pre.cached;
  ensure(app, "GITHUB_UNAVAILABLE");
  const discovered = await discoverAuthorizedBindings(app, pre.githubId, pre.activeRepoIds);
  return transaction(pool, async (db) => {
    const s = await lockHub(db, true);
    const actor = await identify(db, token, clock(), undefined, true);
    ensure(!actor.agentId && !actor.sessionId, "UNAUTHENTICATED");
    const { user } = actor;
    const now = clock();
    ensure(canBind(user.hubRole, s.mode), "MODE_REPO_ADD_FORBIDDEN");
    const cached = await replay(db, user.userId, key, body);
    if (cached) return cached;
    const bound: {
      projectId: string;
      repo: string;
      status: "active" | "paused";
      policy: { minRole: "user" };
    }[] = [];
    for (const item of discovered) {
      const existing = await db.one<{ project_id: string; status: string }>(
        "SELECT project_id,status FROM github_projects WHERE repo_id=? FOR UPDATE",
        item.repo.id,
      );
      if (existing) {
        const hasPolicy = await db.one(
          "SELECT 1 FROM repo_access_policies WHERE project_id=?",
          existing.project_id,
        );
        if (existing.status === "active" || hasPolicy) continue;
      }
      const created = await bindRepository(db, app.config.appId, item, now);
      await accessAudit(
        db,
        now,
        user.userId,
        "repo.bind",
        { before: null, after: created.policy, source: "github_sync" },
        created.projectId,
      );
      bound.push({ ...created, status: "active", policy: { minRole: "user" } });
    }
    if (bound.length) await bumpPolicy(db);
    const alreadyBoundRow = await db.one<{ cnt: number }>(
      `SELECT COUNT(*) cnt FROM github_projects g
       JOIN repo_access_policies p ON p.project_id=g.project_id
       WHERE g.app_id=? AND g.status='active' AND (
         g.account_id=? OR EXISTS (
           SELECT 1 FROM members m WHERE m.project_id=g.project_id AND m.user_id=? AND m.role IN ('admin','owner')
         )
       )`,
      app.config.appId,
      user.githubId,
      user.userId,
    );
    const alreadyBoundCount = Math.max(0, Number(alreadyBoundRow?.cnt ?? 0) - bound.length);
    const result = { bound, alreadyBoundCount };
    await remember(db, user.userId, key, body, result);
    return result;
  });
}

type AutoBindJob = {
  installationId: number;
  senderGithubId: number;
  senderUserId: string;
  onlyRepoIds?: Set<number>;
};

async function autoBindFromWebhook(
  pool: Pool,
  app: Integration,
  clock: () => number,
  job: AutoBindJob,
) {
  const activeRepoIds = await transaction(pool, async (db) => {
    const rows = await db.rows<{ repo_id: number }>(
      `SELECT g.repo_id FROM github_projects g
       JOIN repo_access_policies p ON p.project_id=g.project_id
       WHERE g.app_id=? AND g.status='active'`,
      app.config.appId,
    );
    return new Set(rows.map((r) => r.repo_id));
  });
  const discovered = await discoverAuthorizedBindings(
    app,
    job.senderGithubId,
    activeRepoIds,
    job.installationId,
    job.onlyRepoIds,
  );
  if (!discovered.length) return;
  await transaction(pool, async (db) => {
    const s = await lockHub(db, true);
    const sender = await hubMember(db, job.senderUserId);
    if (!sender?.enabled || sender.githubId !== job.senderGithubId || !canBind(sender.hubRole, s.mode)) {
      return;
    }
    const now = clock();
    let changed = false;
    for (const item of discovered) {
      const existing = await db.one<{ project_id: string; status: string }>(
        "SELECT project_id,status FROM github_projects WHERE repo_id=? FOR UPDATE",
        item.repo.id,
      );
      if (existing) {
        const hasPolicy = await db.one(
          "SELECT 1 FROM repo_access_policies WHERE project_id=?",
          existing.project_id,
        );
        if (existing.status === "active" || hasPolicy) continue;
      }
      const created = await bindRepository(db, app.config.appId, item, now);
      await accessAudit(
        db,
        now,
        sender.userId,
        "repo.bind",
        { before: null, after: created.policy, source: "github_webhook" },
        created.projectId,
      );
      changed = true;
    }
    if (changed) await bumpPolicy(db);
  });
}

// Continue to scan bound projects after legacy admissions become read-only.
// Per-user refresh is limited to the caller's invitations/relationships.
async function bindings(db: DB, appId: number, legacy: boolean, githubId?: number) {
  const bound = await db.rows<{ installationId: number; ownerId: number; repoId: number }>(
    `SELECT g.installation_id installationId,g.account_id ownerId,g.repo_id repoId
     FROM github_projects g LEFT JOIN repo_access_policies p ON p.project_id=g.project_id
     WHERE g.app_id=? AND (
       (p.project_id IS NOT NULL AND (? IS NULL OR g.account_id=?
         OR EXISTS (SELECT 1 FROM members m JOIN github_users u ON u.user_id=m.user_id
           WHERE m.project_id=g.project_id AND u.github_id=? AND m.role IN ('admin','owner'))
         OR EXISTS (SELECT 1 FROM repo_access_entries e
           WHERE e.project_id=g.project_id AND e.github_id=? AND e.list_kind='whitelist')))
       OR (g.status='transfer' AND ? IS NULL)
     ) ORDER BY g.project_id`,
    appId,
    githubId ?? null,
    githubId ?? null,
    githubId ?? null,
    githubId ?? null,
    githubId ?? null,
  );
  if (!legacy) return bound;
  // A new REST binding does not imply a legacy account-wide invitation. After a
  // rollback to dual_read, policy-backed projects bound in new_only must still join
  // webhook matching and full scans.
  const invitations = await approved(db, appId, githubId);
  return [...new Map([...bound, ...invitations].map((r) => [r.repoId, r])).values()];
}

// After cutover, legacy re-approval writes to hub_repositories are disabled. A
// pending ownership transfer still records the new owner in github_projects, so
// discover that owner's installation directly from the App when confirming.
async function transferPermit(app: Integration, approval: Approval): Promise<Admission | undefined> {
  const row = z.object({
    id: z.int().positive(),
    app_id: z.int().positive(),
    account: z.object({ id: z.int().positive() }),
  });
  for (let page = 1; page <= 10; page++) {
    const rows = verified(
      z.array(row).max(100),
      await client(app.config, app.send).appRead(`/app/installations?per_page=100&page=${page}`),
    );
    const hit = rows.find((r) => r.app_id === app.config.appId && r.account.id === approval.ownerId);
    if (hit) return { installationId: hit.id, ownerId: hit.account.id, repoId: approval.repoId };
    if (rows.length < 100) break;
  }
  return undefined;
}

// A newer scan or a signed change supersedes any REST reads already in flight.
// Network I/O is outside the transaction. Project locks serialize with all tool calls.
type Scope = { githubId: number } | { installationId: number; repos?: number[] };
const scans = new WeakMap<Pool, Promise<{ complete: boolean }>>();
export function synchronize(
  pool: Pool,
  app: Integration,
  clock: () => number,
  approval?: Approval,
  scope?: Scope,
) {
  if (approval || scope) return scan(pool, app, clock, approval, scope);
  const current = scans.get(pool);
  if (current) return current;
  const running = scan(pool, app, clock).finally(() => {
    if (scans.get(pool) === running) scans.delete(pool);
  });
  scans.set(pool, running);
  return running;
}

// Let a small installation finish before the first page load. Slow scans keep
// running after login or webhook acknowledgement, with the same revision guard.
export async function refreshSoon(pool: Pool, app: Integration, clock: () => number, scope: Scope) {
  const running = synchronize(pool, app, clock, undefined, scope).catch(() =>
    console.warn("GitHub directory refresh deferred"),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      running,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function scan(pool: Pool, app: Integration, clock: () => number, approval?: Approval, scope?: Scope) {
  const appId = app.config.appId;
  const { version, permits, legacy } = await transaction(pool, async (db) => {
    const legacy = (await lockHub(db)).schemaPhase !== "new_only";
    const version = await revision(db);
    const all = await bindings(db, appId, legacy, scope && "githubId" in scope ? scope.githubId : undefined);
    const permits = all.filter(
      (a) =>
        (!approval || approval.repoId === a.repoId) &&
        (!scope ||
          !("installationId" in scope) ||
          (a.installationId === scope.installationId && (!scope.repos || scope.repos.includes(a.repoId)))),
    );
    if (legacy)
      for (const a of permits)
        await db.run(
          "UPDATE hub_repositories SET scan_id=? WHERE app_id=? AND repo_id=?",
          version,
          appId,
          a.repoId,
        );
    return { version, permits, legacy };
  });
  const started = clock();
  // In new_only an ownership transfer cannot be re-approved through legacy
  // hub_repositories writes. Discover the new owner's installation instead.
  const discovered =
    approval && !legacy && !permits.some((a) => a.repoId === approval.repoId && a.ownerId === approval.ownerId)
      ? await transferPermit(app, approval)
      : undefined;
  const scanPermits = discovered ? [...permits, discovered] : permits;
  const { selected, roles, unavailable, suspended, mismatched } = await directory(
    app.config,
    app.send,
    scanPermits,
    !!scope || !!approval,
  );
  return transaction(pool, async (db) => {
    ensure(((await lockHub(db, true)).schemaPhase !== "new_only") === legacy, "CONFLICT");
    const latest = await db.one<{ revision: number }>(
      "SELECT revision FROM github_directory WHERE singleton=1 FOR UPDATE",
    );
    ensure(legacy || latest?.revision === version, "CONFLICT");
    const current = legacy
      ? await db.rows<{ repo_id: number; installation_id: number }>(
          `SELECT repo_id,installation_id FROM hub_repositories WHERE app_id=? AND scan_id=?
           UNION ALL
           SELECT g.repo_id,g.installation_id FROM github_projects g
           WHERE g.app_id=? AND EXISTS (SELECT 1 FROM repo_access_policies p WHERE p.project_id=g.project_id)
             AND NOT EXISTS (SELECT 1 FROM hub_repositories h WHERE h.app_id=g.app_id AND h.repo_id=g.repo_id)`,
          appId,
          version,
          appId,
        )
      : scanPermits.map((a) => ({ repo_id: a.repoId, installation_id: a.installationId }));
    const valid = new Map(current.map((r) => [r.repo_id, r.installation_id]));
    ensure(!scanPermits.length || valid.size, "CONFLICT");
    const now = clock();
    const projects = await db.rows<Project>(
      "SELECT * FROM github_projects WHERE app_id=? ORDER BY project_id",
      appId,
    );
    const known = new Set(projects.map((p) => p.repo_id));
    for (const r of selected.values())
      if (valid.has(r.id) && roles.has(r.id) && !known.has(r.id))
        projects.push(await register(db, appId, r, now));
    const identities = await people(db);
    projects.sort((a, b) => a.project_id.localeCompare(b.project_id));
    let confirmed = false;
    for (const p of projects) {
      const installationId = valid.get(p.repo_id);
      if (!installationId) continue;
      const key = p.project_id;
      await lockRepo(db, key);
      const r = selected.get(p.repo_id);
      if (!r) {
        if (mismatched.has(installationId)) await pause(db, p, now);
        if (!unavailable.has(installationId)) {
          await pause(db, p, now);
          if (!suspended.has(installationId)) {
            await retireProject(db, key, now);
            await accessAudit(
              db,
              now,
              null,
              "repo.retire",
              { before: p.status, after: "paused", reason: "repository.missing" },
              key,
            );
            if (legacy) await db.run("DELETE FROM hub_proofs WHERE app_id=? AND repo_id=?", appId, p.repo_id);
          }
        }
        continue;
      }
      const members = roles.get(r.id);
      if (p.account_id !== r.owner.id || p.status === "transfer") {
        if (p.status === "transfer" && p.pending_owner !== p.account_id && r.owner.id === p.account_id)
          continue;
        if (
          approval?.repoId !== r.id ||
          p.status !== "transfer" ||
          !members ||
          p.pending_owner !== r.owner.id ||
          approval.ownerId !== r.owner.id
        ) {
          await pause(db, p, now, r.owner.id);
          continue;
        }
        const actor = await hubUser(db, approval.token, now);
        ensure(actor.admin, "FORBIDDEN");
        await securityLog(db, now, "transfer.confirmed", key, actor.userId, String(r.owner.id));
        await accessAudit(
          db,
          now,
          actor.userId,
          "github.binding.changed",
          { before: p.status, after: "active", reason: "transfer.confirmed", ownerId: r.owner.id },
          key,
        );
        confirmed = true;
      }
      if (!members) {
        if (p.installation_id !== r.installationId) await pause(db, p, now);
        continue;
      }
      if (r.full_name !== p.repo) await rename(db, p, r.full_name, now);
      // Never carry a link or agent across installation identities.
      if (p.installation_id !== r.installationId) {
        await retireProject(db, key, now);
        await accessAudit(
          db,
          now,
          null,
          "repo.retire",
          { before: p.status, after: "paused", reason: "installation.changed" },
          key,
        );
      }
      await ensurePolicy(db, key, now);
      await applyRoles(db, key, members, now, identities);
      await db.run(
        `UPDATE github_projects SET status='active',pending_owner=NULL,repo=?,installation_id=?,
        account_id=?,checked_at=? WHERE project_id=?`,
        r.full_name,
        r.installationId,
        r.owner.id,
        started,
        key,
      );
      if (p.status !== "active") await securityLog(db, now, "repository.active", key, null, String(r.id));
    }
    ensure(!approval || confirmed, "CONFLICT");
    const expected = new Set((legacy ? permits : scanPermits).map((a) => a.repoId)).size;
    return {
      complete: valid.size === expected && unavailable.size === 0 && roles.size === selected.size,
    };
  });
}

const ref = z.object({ id: z.int().positive() });
const payload = z.object({
  action: z.string().optional(),
  installation: ref.extend({ account: ref.optional(), app_id: z.int().positive().optional() }).optional(),
  organization: ref.optional(),
  repositories: ref.array().optional(),
  repositories_added: ref.array().optional(),
  repository: ref.extend({ owner: ref.optional() }).optional(),
  repositories_removed: ref.array().optional(),
  sender: ref.optional(),
});
const changes = new Set([
  "installation",
  "installation_repositories",
  "repository",
  "member",
  "membership",
  "organization",
  "team",
  "team_add",
  "github_app_authorization",
]);

export async function directoryEvent(
  pool: Pool,
  app: Integration,
  clock: () => number,
  event: string,
  delivery: string,
  fingerprint: string,
  raw: unknown,
) {
  if (!changes.has(event)) return false;
  const data = verified(payload, raw);
  const appId = app.config.appId;
  const outcome = await transaction(pool, async (db) => {
    const settings = await lockHub(db, true);
    const legacy = settings.schemaPhase !== "new_only";
    await db.run("SELECT revision FROM github_directory WHERE singleton=1 FOR UPDATE");
    const authorization = event === "github_app_authorization";
    const transfer = event === "repository" && data.action === "transferred";
    const installationId = data.installation?.id;
    const removed = event === "installation_repositories" && data.action === "removed";
    const added = event === "installation_repositories" && data.action === "added";
    const installed = event === "installation" && data.action === "created";
    const affected = removed ? data.repositories_removed : added ? data.repositories_added : undefined;
    if (authorization) {
      if (data.installation || data.repository || data.organization) return;
      ensure(data.action === "revoked" && data.sender, "INVALID");
      if (!(await db.one("SELECT 1 FROM github_users WHERE github_id=?", data.sender.id))) return;
    } else {
      if (!installationId || (data.installation?.app_id && data.installation.app_id !== appId)) return;
      if ((removed || added) && !affected) return;
      if ((event === "repository" || event === "member") && !data.repository) return;
    }
    const matches = authorization
      ? []
      : (await bindings(db, appId, legacy)).filter(
          (a) =>
            a.installationId === installationId &&
            (!data.installation?.account || data.installation.account.id === a.ownerId) &&
            (transfer || !data.organization || data.organization.id === a.ownerId) &&
            (!data.repository ||
              (data.repository.id === a.repoId &&
                (transfer || !data.repository.owner || data.repository.owner.id === a.ownerId))) &&
            (!affected || affected.some((r) => r.id === a.repoId)),
        );
    let autoBind: AutoBindJob | undefined;
    if ((installed || added) && installationId && data.sender) {
      const senderRow = await db.one<{ user_id: string }>(
        "SELECT user_id FROM github_users WHERE github_id=? AND active=1",
        data.sender.id,
      );
      if (senderRow) {
        const sender = await hubMember(db, senderRow.user_id);
        if (sender?.enabled && canBind(sender.hubRole, settings.mode)) {
          autoBind = {
            installationId,
            senderGithubId: data.sender.id,
            senderUserId: sender.userId,
            ...(added && affected ? { onlyRepoIds: new Set(affected.map((r) => r.id)) } : {}),
          };
        }
      }
    }
    if (!authorization && !matches.length && !autoBind) return;

    const seen = await db.one<{ fingerprint: string }>(
      "SELECT fingerprint FROM github_directory_deliveries WHERE app_id=? AND delivery=?",
      appId,
      delivery,
    );
    if (seen) {
      ensure(seen.fingerprint === fingerprint, "CONFLICT");
      return;
    }
    await revision(db);
    await db.run("INSERT INTO github_directory_deliveries VALUES (?,?,?)", appId, delivery, fingerprint);
    const now = clock();
    if (authorization && data.sender) {
      await bumpPolicy(db);
      await removeUser(db, data.sender.id, now);
      await accessAudit(
        db,
        now,
        null,
        "authorization.revoked",
        { active: false },
        null,
        null,
        data.sender.id,
      );
      await securityLog(db, now, "authorization.revoked", null, null, "GitHub");
      return;
    }
    if (!installationId) return;
    const suspended = event === "installation" && data.action === "suspend";
    const deleted = (event === "installation" || event === "repository") && data.action === "deleted";
    if (transfer) ensure(data.repository?.owner, "INVALID");
    if (transfer || deleted || removed || suspended) await bumpPolicy(db);
    const projects = await db.rows<Project>(
      "SELECT * FROM github_projects WHERE app_id=? AND installation_id=? ORDER BY project_id",
      appId,
      installationId,
    );
    const byId = new Map(projects.map((p) => [p.repo_id, p]));
    const key = (repoId: number) => byId.get(repoId)?.project_id ?? "";
    matches.sort((a, b) => key(a.repoId).localeCompare(key(b.repoId)));
    for (const a of matches) {
      const p = byId.get(a.repoId);
      if (p) await lockRepo(db, p.project_id);
      if (legacy)
        await db.run("UPDATE hub_repositories SET scan_id=0 WHERE app_id=? AND repo_id=?", appId, a.repoId);
      if (legacy && (deleted || removed || transfer))
        await db.run("DELETE FROM hub_proofs WHERE app_id=? AND repo_id=?", appId, a.repoId);
      if (!p) continue;
      if (transfer || suspended || deleted || removed)
        await accessAudit(
          db,
          now,
          null,
          "github.binding.changed",
          {
            before: p.status,
            after: transfer ? "transfer" : "paused",
          },
          p.project_id,
        );
      if (transfer && data.repository?.owner && data.repository.owner.id !== p.account_id) {
        await pause(db, p, now, data.repository.owner.id);
      } else if (suspended || deleted || removed) {
        await pause(db, p, now);
        if (!suspended) await retireProject(db, p.project_id, now);
      } else {
        await db.run("UPDATE github_projects SET checked_at=0 WHERE project_id=?", p.project_id);
      }
    }
    const refresh =
      !suspended && !deleted && !removed && matches.length
        ? { installationId, repos: matches.map((a) => a.repoId) }
        : undefined;
    return { refresh, autoBind };
  });
  if (outcome?.autoBind) {
    const running = autoBindFromWebhook(pool, app, clock, outcome.autoBind).catch(() =>
      console.warn("GitHub auto-bind deferred"),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        running,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  if (outcome?.refresh) await refreshSoon(pool, app, clock, outcome.refresh);
  return true;
}
