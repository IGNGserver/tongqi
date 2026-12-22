import type { Pool } from "mysql2/promise";
import { z } from "zod";
import { transaction, type DB } from "../../packages/database/db.ts";
import { ensure, fail } from "../../packages/coordination/errors.ts";
import {
  githubId, listKind, mode, restInput, restOutput, routes, type RestRequest, type HubMember,
} from "../../packages/protocol/access.ts";
import { identify } from "./access.ts";
import { appRequest, type Integration } from "./github.ts";
import { bindRepository, syncInstalledRepositories, verifyBinding } from "./directory.ts";
import { accessAudit, bumpPolicy, canBind, isSiteAdmin, lockHub, lockRepo, repoDecisions } from "./hub.ts";
import { createToken, listTokens, revokeToken, rotateToken } from "./mcp.ts";
import { replay, remember } from "./receipt.ts";
import { page, requireSiteAccess, site } from "./site.ts";

const patterns = (Object.keys(routes) as RestRequest["op"][]).map(op => ({
  op, pattern:new RegExp("^"+routes[op].replace(/:(\w+)/g,"(?<$1>[^/]+)")+"$"),
}));
type Params = Record<string,string>;
type Repo = Awaited<ReturnType<typeof repoDecisions>>[number];

function parse(op:RestRequest["op"], input:unknown) {
  const result = restInput[op].safeParse(input);
  if (!result.success) {
    const b = input as Record<string,unknown> | null;
    if ((op === "onboarding" || op === "setMode") && !mode.safeParse(b?.mode).success) fail("INVALID_MODE");
    if (op === "add" && !githubId.safeParse(b?.githubId).success) fail("INVALID_GITHUB_ID");
    fail("INVALID");
  }
  return {op, body:result.data} as RestRequest;
}

type RepoPref = { pinned: boolean; remark: string };

async function loadUserRepoPrefs(db:DB, userId:string, projectIds:string[]) {
  const map = new Map<string, RepoPref>();
  if (!projectIds.length) return map;
  const placeholders = projectIds.map(() => "?").join(",");
  const rows = await db.rows<{projectId:string;pinned:number;remark:string}>(
    `SELECT project_id projectId, pinned, remark FROM user_repo_prefs WHERE user_id=? AND project_id IN (${placeholders})`,
    userId, ...projectIds,
  );
  for (const r of rows) map.set(r.projectId, { pinned: Boolean(r.pinned), remark: r.remark ?? "" });
  return map;
}

function repoView(row:Repo, user:HubMember, details:boolean, prefs?:RepoPref) {
  const {projectId,fullName,status,isStale,allowed,reason,ownerId,installationId,minRole,isOwner,manager,retired} = row;
  const relation = isOwner ? "owner" : row.projectRole ?? "none";
  const canManagePolicy = !retired && (manager || isSiteAdmin(user.hubRole));
  return {
    projectId,fullName,status,
    ...(isStale ? {stale:true} : {}),
    ...(prefs ? {prefs} : {}),
    hubAccess:{allowed,reason,role:user.hubRole,relation},
    github:{ownerId,installationId},
    ...(details ? {policy:{minRole},isOwner,capabilities:{canManagePolicy,canManageApp:canManagePolicy}} : {}),
  };
}

async function repository(db:DB, user:HubMember, row:Repo, req:RestRequest, params:Params, now:number) {
  const {projectId} = row;
  if (req.op === "repo") {
    ensure(row.allowed,"REPO_ACCESS_DENIED");
    const prefs = (await loadUserRepoPrefs(db,user.userId,[projectId])).get(projectId) ?? {pinned:false,remark:""};
    return repoView(row,user,true,prefs);
  }
  if (req.op === "updateRepoPrefs") {
    ensure(row.allowed,"REPO_ACCESS_DENIED");
    const existing = await db.one<{pinned:number;remark:string}>(
      "SELECT pinned, remark FROM user_repo_prefs WHERE user_id=? AND project_id=?",
      user.userId, projectId,
    );
    const nextPinned = req.body.pinned ?? Boolean(existing?.pinned);
    const nextRemark = req.body.remark ?? (existing?.remark ?? "");
    if (!nextPinned && !nextRemark) {
      await db.run("DELETE FROM user_repo_prefs WHERE user_id=? AND project_id=?", user.userId, projectId);
    } else {
      await db.run(
        `INSERT INTO user_repo_prefs (user_id, project_id, pinned, remark, updated_at)
         VALUES (?,?,?,?,?)
         ON DUPLICATE KEY UPDATE pinned=VALUES(pinned), remark=VALUES(remark), updated_at=VALUES(updated_at)`,
        user.userId, projectId, nextPinned ? 1 : 0, nextRemark, now,
      );
    }
    return {projectId, pinned:nextPinned, remark:nextRemark, updatedAt:now};
  }
  if (req.op === "policy") {
    const {minRole} = req.body;
    await db.run(`INSERT INTO repo_access_policies(project_id,min_role,created_at,updated_at,updated_by)
      VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE min_role=?,updated_at=?,updated_by=?`,
      projectId,minRole,now,now,user.userId,minRole,now,user.userId);
    await bumpPolicy(db);
    await accessAudit(db,now,user.userId,"repo.policy",{before:row.minRole,after:minRole},projectId);
    return {projectId,minRole,updatedAt:now};
  }
  const select = `SELECT e.github_id githubId,e.user_id userId,u.login,e.list_kind listKind,e.created_at createdAt
     FROM repo_access_entries e LEFT JOIN github_users u ON u.user_id=e.user_id
     WHERE e.project_id=? AND e.list_kind=?`;
  if (req.op === "entries") {
    const entries = await db.rows(select+" ORDER BY e.github_id",projectId,req.body.listKind);
    const result = page(entries,req.body);
    return {entries:result.items,nextCursor:result.nextCursor};
  }
  ensure(req.op === "add" || req.op === "remove","INVALID");
  const kind = req.op === "add" ? req.body.listKind : params.listKind;
  const id = req.op === "add" ? req.body.githubId : Number(params.githubId);
  ensure(listKind.safeParse(kind).success,"INVALID");
  ensure(githubId.safeParse(id).success && (req.op === "add" || String(id) === params.githubId),"INVALID_GITHUB_ID");
  const key = [projectId,kind,id];
  const entrySql = select+" AND e.github_id=?";
  const old = await db.one(entrySql,...key);
  const subject = await db.one<{userId:string}>("SELECT user_id userId FROM github_users WHERE github_id=?",id);
  if (req.op === "add") {
    ensure(!old,"ENTRY_EXISTS");
    await db.run(`INSERT INTO repo_access_entries(project_id,list_kind,github_id,user_id,created_at,created_by)
       VALUES (?,?,?,?,?,?)`,...key,subject?.userId ?? null,now,user.userId);
  } else {
    ensure(old,"ENTRY_NOT_FOUND");
    await db.run("DELETE FROM repo_access_entries WHERE project_id=? AND list_kind=? AND github_id=?",...key);
  }
  await bumpPolicy(db);
  await accessAudit(db,now,user.userId,"repo."+kind+"."+req.op,
    {before:!!old,after:!old},projectId,subject?.userId ?? null,id);
  return req.op === "add" ? {entry:await db.one(entrySql,...key)} : {ok:true};
}

async function dashboard(
  db:DB,user:HubMember,s:Awaited<ReturnType<typeof lockHub>>,req:RestRequest,params:Params,now:number,
) {
  const admin = isSiteAdmin(user.hubRole);
  const owner = user.hubRole === "owner";
  const canAddRepo = canBind(user.hubRole,s.mode);
  const id = user.userId;
  switch(req.op) {
    case "session": {
      const complete = s.onboardingComplete;
      return {
        user, hubAccessMode:s.mode,
        capabilities:{canAddRepo,canManageSite:admin,canManageSettings:owner,canTransferOwnership:owner,
          canCompleteOnboarding:owner && !complete},
        onboarding:{required:!complete,complete,stage:complete ? "complete" : "access_mode"},
        authorizedRepoCount:(await repoDecisions(db,user,now)).filter(r => r.allowed).length,
      };
    }
    case "repos":
    case "mine": {
      const mine = req.op === "mine";
      const all = await repoDecisions(db,user,now);
      // Retired tombstones keep their UUID for re-binding; they are not manageable
      // repositories and must not show up as if a policy could be edited.
      const managed = all.filter(r => !r.retired && (admin || r.manager));
      // The repo_owner/repo_admin overlay can manage a repo even as a Hub guest;
      // everyone else below `user` has no "my repos" surface.
      if (mine) ensure(user.hubRole !== "guest" || managed.length > 0,"FORBIDDEN");
      const repos = mine ? managed : all.filter(r => r.allowed);
      const staleRepoCount = all.filter(
        r => !r.retired && r.isStale && (admin || r.manager || r.projectRole !== null || r.whitelisted || r.collaborator),
      ).length;
      const search = req.body.search?.toLowerCase();
      const prefsMap = await loadUserRepoPrefs(db, id, repos.map(r => r.projectId));
      const matched = repos.filter(r => {
        if (!search) return true;
        if (r.fullName.toLowerCase().includes(search)) return true;
        return (prefsMap.get(r.projectId)?.remark ?? "").toLowerCase().includes(search);
      });
      const result = page(matched,req.body);
      const data = {
        repos:result.items.map(r => repoView(r,user,mine,prefsMap.get(r.projectId) ?? {pinned:false,remark:""})),
        nextCursor:result.nextCursor,
      };
      if (mine) return data;
      const hasStaleOnly = !repos.length && staleRepoCount > 0;
      return {...data,staleRepoCount,emptyState:{
        show:!repos.length,code:"NO_AUTHORIZED_REPOS",
        title:hasStaleOnly ? "仓库同步状态已过期" : "还没有可用仓库",
        body:hasStaleOnly
          ? `检测到 ${staleRepoCount} 个关联仓库因超过同步有效期而暂时暂停。请点击刷新或前往「我的仓库」同步 GitHub 安装状态。`
          : (canAddRepo ? "你已登录。可以添加自己的仓库，或等待站点管理员授权。" : "你已登录。请等待仓库管理员授权。"),
        primaryAction:canAddRepo ? "ADD_REPO" : null,
      }};
    }
    case "usage":
    case "tokens": {
      const result = page(await listTokens(db,id),req.body);
      const data = {tokens:result.items,nextCursor:result.nextCursor};
      if (req.op === "tokens") return data;
      const repos = await repoDecisions(db,user,now,undefined,true);
      return {...data,mcpEndpoint:"/mcp",effectiveRepos:repos.filter(r => r.allowed)
        .map(({projectId,fullName,reason}) => ({projectId,fullName,reason}))};
    }
    case "createToken":
    case "rotate": {
      const result = req.op === "rotate" ? await rotateToken(db,id,params.tokenId,now)
        : await createToken(db,id,req.body,now);
      await accessAudit(db,now,id,"mcp."+req.op,{
        before:params.tokenId ?? null,after:result.tokenId,scope:result.scope,
      },result.projectId);
      return result;
    }
    case "revoke": {
      const issued = await db.one<{userId:string;projectId:string|null;revokedAt:number|null}>(
        "SELECT user_id userId,project_id projectId,revoked_at revokedAt FROM hub_mcp_tokens WHERE token_id=?",
        params.tokenId,
      );
      const result = await revokeToken(db,id,params.tokenId,admin,now);
      // Self-revocation targets the caller; an admin may revoke a disabled user's
      // token, so record the actual token owner, project scope and before/after state.
      await accessAudit(db,now,id,"mcp.revoke",{
        tokenId:params.tokenId,
        before:issued ? issued.revokedAt === null ? "active" : "revoked" : null,
        after:"revoked",
      },issued?.projectId ?? null,issued?.userId ?? null);
      return result;
    }
    default: return site(db,user,s,req,params.userId,now);
  }
}

async function execute(
  pool:Pool, clock:()=>number, app:Integration|undefined, token:string, req:RestRequest, params:Params,
) {
  const {op,body} = req;
  const {projectId} = params;
  if (op === "start" || op === "callback")
    return restOutput[op].parse(await appRequest(pool,app,token,clock,{projectId,...req.body}));
  if (op === "syncRepos")
    return restOutput.syncRepos.parse(await syncInstalledRepositories(pool,app,token,clock,req.body));

  const write = "requestId" in body ? {...body,requestId:body.requestId} : undefined;
  const key = JSON.stringify([op,params]);
  const revision = async (db:DB) => (await db.one<{revision:number}>(
    "SELECT revision FROM github_directory WHERE singleton=1 FOR SHARE"))!.revision;
  // Do not hold SQL locks during a GitHub round trip. Repeat all checks after verification.
  const verified = op === "bind" ? await (async () => {
    const pre = await transaction(pool,async db => {
      const s = await lockHub(db);
      const actor = await identify(db,token,clock(),undefined,true);
      ensure(!actor.agentId && !actor.sessionId,"UNAUTHENTICATED");
      const {user} = actor;
      ensure(canBind(user.hubRole,s.mode),"MODE_REPO_ADD_FORBIDDEN");
      const cached = await replay(db,user.userId,key,req.body);
      return {cached,githubId:user.githubId,revision:await revision(db)};
    });
    if (pre.cached) return {...pre,binding:undefined};
    ensure(app,"GITHUB_UNAVAILABLE");
    return {...pre,binding:await verifyBinding(app,req.body,pre.githubId)};
  })() : undefined;
  return transaction(pool,async db => {
    const s = await lockHub(db,!!write);
    if (projectId) await lockRepo(db,projectId);
    const actor = await identify(db,token,clock(),undefined,true);
    ensure(!actor.agentId && !actor.sessionId,"UNAUTHENTICATED");
    const {user} = actor;
    const now = clock();
    const id = user.userId;
    if (routes[op].includes("/site/") || op === "onboarding") requireSiteAccess(op,user);
    const repo = projectId ? (await repoDecisions(db,user,now,projectId))[0] : undefined;
    if (projectId) {
      ensure(repo,"REPO_NOT_FOUND");
      if (op !== "repo" && op !== "updateRepoPrefs") {
        // Policy/list writes need a live binding (or an existing policy row for a
        // suspended repo). A retired/unbound tombstone is only re-bindable through
        // the verified POST /v1/my/repos flow, never through policy resurrection.
        ensure(!repo.retired,"REPO_NOT_FOUND");
        ensure(isSiteAdmin(user.hubRole) || repo.manager,"REPO_POLICY_FORBIDDEN");
      }
    }
    if (write) {
      const cached = await replay(db,id,key,write);
      if (cached) return restOutput[op].parse(cached);
    }
    let result:object;
    if (op === "bind") {
      ensure(canBind(user.hubRole,s.mode),"MODE_REPO_ADD_FORBIDDEN");
      ensure(app && verified?.binding && verified.githubId === user.githubId &&
        verified.revision === await revision(db),"CONFLICT");
      const created = await bindRepository(db,app.config.appId,verified.binding,now);
      await bumpPolicy(db);
      await accessAudit(db,now,id,"repo.bind",{before:null,after:created.policy},created.projectId);
      result = created;
    } else result = repo ? await repository(db,user,repo,req,params,now) : await dashboard(db,user,s,req,params,now);
    result = restOutput[op].parse(result);
    if (write) await remember(db,id,key,write,result);
    return result;
  });
}

export function rest(method:string,url:string) {
  const [path] = url.split("?");
  for (const {op,pattern} of patterns) {
    const match = pattern.exec(method+" "+path);
    if (!match) continue;
    const params:Params = match.groups ?? {};
    for (const name of ["projectId","userId","tokenId"]) if (name in params) {
      ensure(z.uuid().safeParse(params[name]).success,"INVALID");
      params[name] = params[name].toLowerCase();
    }
    return async (pool:Pool,clock:()=>number,app:Integration|undefined,token:string,raw:unknown) => {
      const query = new URLSearchParams(url.slice(path.length));
      ensure(!query.size || method === "GET","INVALID");
      const req = parse(op,method === "GET" ? Object.fromEntries(query) : raw);
      const data = await execute(pool,clock,app,token,req,params);
      const status = ["bind","add","createToken","rotate"].includes(op) ? 201 : op === "reconcile" ? 202 : 200;
      return {status,data};
    };
  }
}
