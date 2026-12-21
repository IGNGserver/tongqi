import type { DB } from "../../packages/database/db.ts";
import { migrationStatus, cutover, rollback, reconcile } from "../../packages/database/migration.ts";
import { ensure } from "../../packages/coordination/errors.ts";
import type { HubMember, RestRequest } from "../../packages/protocol/access.ts";
import { accessAudit, bumpPolicy, hubMember, isSiteAdmin, lockHub, repoDecisions } from "./hub.ts";
import { revokeUserTokens } from "./mcp.ts";

export function page<T>(items: T[], query: {cursor?:string;limit:number}) {
  const encode = (n: number) => Buffer.from("page/" + n).toString("base64url");
  let offset = 0;
  if (query.cursor !== undefined) {
    offset = Number(Buffer.from(query.cursor,"base64url").toString().slice(5));
    ensure(Number.isSafeInteger(offset) && offset > 0 && encode(offset) === query.cursor, "INVALID_CURSOR");
  }
  const end = offset + query.limit;
  return { items:items.slice(offset,end), nextCursor:end < items.length ? encode(end) : null };
}

type Settings = Awaited<ReturnType<typeof lockHub>>;
const modeInfo = (s: Settings) => ({
  mode:s.mode, onboardingComplete:s.onboardingComplete, updatedAt:s.updatedAt, updatedBy:s.updatedBy,
});

async function settingsInfo(db:DB, s:Settings) {
  const row = await db.one<{top_level:{siteName?:string} | null}>(
    "SELECT top_level FROM hub_access_settings WHERE singleton=1",
  );
  return {
    topLevel:row?.top_level?.siteName ? {siteName:row.top_level.siteName} : {},
    legacy:{
      fallbackEnabled:s.legacyFallbackEnabled, schemaPhase:s.schemaPhase,
      legacyTables:["hub_users","hub_repositories","hub_proofs","hub_policy"],
      envFlags:{ bootstrapConfigured:!!process.env.TONGQI_GH_BOOTSTRAP_ID, appConfigured:!!process.env.TONGQI_GH_CONFIG },
    },
  };
}

async function transfer(db:DB, actor:HubMember, target:string, now:number) {
  const normalized = target.toLowerCase();
  ensure(actor.userId.toLowerCase() !== normalized,"INVALID");
  const owner = await db.one<{user_id:string}>("SELECT user_id FROM hub_members WHERE owner_guard=1 FOR UPDATE");
  ensure(owner?.user_id.toLowerCase() === actor.userId.toLowerCase(), "OWNER_REQUIRED");
  const to = await hubMember(db, normalized);
  ensure(to?.enabled, "INVALID");
  type Row = {user_id:string;created_at:number;last_login_at:number|null};
  const rows = await db.rows<Row>(
    "SELECT user_id,created_at,last_login_at FROM hub_members WHERE user_id IN (?,?) ORDER BY user_id FOR UPDATE",
    actor.userId,normalized,
  );
  const first = rows.find(r => r.user_id.toLowerCase() === actor.userId.toLowerCase());
  const next = rows.find(r => r.user_id.toLowerCase() === normalized);
  ensure(first && next,"CONFLICT");
  // Move the single guarded row. The unique value stays present even between statements.
  await db.run("DELETE FROM hub_members WHERE user_id=? AND role<>'owner'",normalized);
  await db.run(`UPDATE hub_members SET user_id=?,explicit_role=1,created_at=?,updated_at=?,last_login_at=?
    WHERE user_id=? AND role='owner'`,normalized,next.created_at,now,next.last_login_at,actor.userId);
  await db.run(`INSERT INTO hub_members(user_id,role,created_at,updated_at,last_login_at)
    VALUES (?,'hub_admin',?,?,?)`,actor.userId,first.created_at,now,first.last_login_at);
  await db.run(`INSERT INTO github_hub_admin(singleton,github_id) VALUES (1,?)
    ON DUPLICATE KEY UPDATE github_id=?`,to.githubId,to.githubId);
  await bumpPolicy(db);
  await accessAudit(db,now,actor.userId,"site.transfer",{
    before:{actor:"owner",target:to.hubRole},after:{actor:"hub_admin",target:"owner"},
  },null,normalized);
  return {ownerUserId:normalized,targetUserId:normalized,transferredAt:now};
}

export function requireSiteAccess(op:RestRequest["op"], user:HubMember) {
  if (["onboarding","transfer","settings","setSettings","cutover","rollback"].includes(op))
    ensure(user.hubRole === "owner","OWNER_REQUIRED");
  else ensure(isSiteAdmin(user.hubRole),"SITE_ADMIN_REQUIRED");
}

export async function site(
  db:DB, user:HubMember, s:Settings, request:RestRequest, target:string, now:number,
) {
  const actor = user.userId;
  requireSiteAccess(request.op,user);
  switch(request.op) {
    case "mode": return modeInfo(s);
    case "setMode":
    case "onboarding": {
      if (request.op === "onboarding") ensure(!s.onboardingComplete,"ONBOARDING_CLOSED");
      const {mode} = request.body;
      const complete = request.op === "onboarding" || s.onboardingComplete;
      await db.run(`UPDATE hub_access_settings SET hub_access_mode=?,onboarding_complete=?,updated_at=?,updated_by=?
        WHERE singleton=1`,mode,Number(complete),now,actor);
      await bumpPolicy(db);
      await accessAudit(db,now,actor,"site."+request.op,{before:s.mode,after:mode,complete});
      return request.op === "onboarding"
        ? {mode,onboarding:{complete:true,completedAt:now}}
        : modeInfo(await lockHub(db));
    }
    case "users": {
      const {q,role,enabled} = request.body;
      const users = await db.rows<HubMember & {lastLoginAt:number|null}>(
        `SELECT h.user_id userId,u.github_id githubId,u.login,h.role hubRole,
           (u.active AND h.enabled) enabled,h.last_login_at lastLoginAt
         FROM hub_members h JOIN github_users u ON u.user_id=h.user_id
         WHERE (? IS NULL OR h.role=?) AND (? IS NULL OR (u.active AND h.enabled)=?)
         ORDER BY h.user_id FOR SHARE`,
         role ?? null,role ?? null,enabled ?? null,Number(enabled === "true"),
      );
      const result = page(users.filter(u => !q || u.login?.toLowerCase().includes(q.toLowerCase())),request.body);
      const list = [];
      for (const row of result.items) {
        const member: HubMember = {
          userId:row.userId, githubId:row.githubId, login:row.login, hubRole:row.hubRole, enabled:!!row.enabled,
        };
        const count = member.enabled ? (await repoDecisions(db,member,now)).filter(r => r.allowed).length : 0;
        list.push({...row,enabled:member.enabled,authorizedRepoCount:count});
      }
      return {users:list,nextCursor:result.nextCursor};
    }
    case "role":
    case "status":
    case "deleteUser": {
      const old = await db.one<{role:string;enabled:number}>(
        `SELECT h.role,(COALESCE(u.active,0) AND h.enabled) enabled
         FROM hub_members h LEFT JOIN github_users u ON u.user_id=h.user_id
         WHERE h.user_id=? FOR UPDATE`,
        target,
      );
      ensure(old,"NOT_FOUND");
      if (request.op === "role") {
        ensure(old.role !== "owner","OWNER_DEMOTION_FORBIDDEN");
        const role = request.body.role;
        await db.run("UPDATE hub_members SET role=?,explicit_role=1,updated_at=? WHERE user_id=?",role,now,target);
        await bumpPolicy(db);
        await accessAudit(db,now,actor,"site.role",{before:old.role,after:role},null,target);
        return {userId:target,hubRole:role};
      }
      // Deletion is a soft disable so legacy fallback cannot resurrect a removed identity.
      const requested = request.op === "status" && request.body.enabled;
      ensure(old.role !== "owner" || requested,request.op === "status" ? "OWNER_DISABLE_FORBIDDEN" : "OWNER_DELETE_FORBIDDEN");
      await db.run("UPDATE hub_members SET enabled=?,updated_at=? WHERE user_id=?",Number(requested),now,target);
      if (!requested) {
        await revokeUserTokens(db,target,now);
        await db.run("UPDATE agents SET revoked=1 WHERE user_id=?",target);
        await db.run("UPDATE sessions SET revoked=1 WHERE user_id=?",target);
        // Account disable invalidates MCP tokens, project sessions and the browser
        // login grant (so re-enabling cannot resurrect a pre-disable token). The
        // login credential row stays long enough for identify() to report
        // ACCOUNT_DISABLED until the admin re-enables the account.
        await db.run(
          "DELETE FROM login_grants WHERE parent_digest IN (SELECT digest FROM credentials WHERE user_id=? AND project_id IS NULL)",
          target,
        );
        await db.run("DELETE FROM credentials WHERE user_id=? AND project_id IS NOT NULL",target);
      }
      const effective = requested
        ? !!(await db.one<{active:number}>("SELECT active FROM github_users WHERE user_id=?",target))?.active
        : false;
      const operation = request.op === "deleteUser" ? "site.delete" : "site.status";
      await bumpPolicy(db);
      await accessAudit(db,now,actor,operation,{before:!!old.enabled,after:effective},null,target);
      return request.op === "status" ? {userId:target,enabled:effective} : {ok:true};
    }
    case "transfer": return transfer(db,user,request.body.targetUserId,now);
    case "settings": return settingsInfo(db,s);
    case "setSettings": {
      const before = await settingsInfo(db,s);
      const {siteName,legacyFallbackEnabled} = request.body.settings;
      const fallback = legacyFallbackEnabled ?? s.legacyFallbackEnabled;
      // Both directions are allowed in dual_read; new_only keeps compatibility
      // fallback off until an explicit rollback to dual_read.
      ensure(fallback === s.legacyFallbackEnabled || s.schemaPhase === "dual_read","MIGRATION_NOT_READY");
      const top = siteName ? {siteName} : before.topLevel;
      await db.run(`UPDATE hub_access_settings SET top_level=?,legacy_fallback_enabled=?,updated_at=?,updated_by=?
        WHERE singleton=1`,JSON.stringify(top),Number(fallback),now,actor);
      await bumpPolicy(db);
      await accessAudit(db,now,actor,"site.settings",{
        before:{fallback:s.legacyFallbackEnabled,siteName:before.topLevel.siteName ?? null},
        after:{fallback,siteName:top.siteName ?? null},
      });
      return settingsInfo(db,await lockHub(db));
    }
    case "migration": return migrationStatus(db,now);
    case "reconcile": return reconcile(db,actor,now);
    case "cutover":
    case "rollback": {
      const change = request.op === "cutover" ? cutover : rollback;
      const result = await change(db,actor,now);
      await accessAudit(db,now,actor,"migration."+request.op,{before:s.schemaPhase,after:result.schemaPhase});
      return result;
    }
    default: throw Error("Unknown site operation");
  }
}
