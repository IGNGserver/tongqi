import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { temporaryDatabase } from "./mysql.ts";
import { transaction } from "../packages/database/db.ts";
import { bindGithubUser } from "../apps/server/identity.ts";
import { grantLogin } from "../apps/server/access.ts";
import { canBind, evaluateRepoAccess } from "../apps/server/hub.ts";
import { server } from "../apps/server/http.ts";
import { hubRole, minRole, mode, sessionInfo, type HubMember } from "../packages/protocol/access.ts";
import { failure } from "../packages/protocol/v1.ts";
import { fixtures } from "./fixtures.ts";

test("repo precedence across every Hub role, project relationship and threshold", () => {
  for (const [rank,role] of hubRole.options.entries()) {
    const user:HubMember = {userId:randomUUID(),githubId:1,login:"fixture",hubRole:role,enabled:true};
    for (const accessMode of mode.options)
      assert.equal(canBind(role,accessMode),accessMode === "private" ? rank === 3 : rank > 0);
    for (const threshold of minRole.options) {
      for (const projectRole of [null,"observer","developer","admin","owner"] as const) {
        for (const ownerId of [1,2]) {
          const repo = {
            bound:true,status:"active",ownerId,projectRole,blacklisted:false,whitelisted:false,minRole:threshold,
          };
          const manager = ownerId === 1 || projectRole === "admin" || projectRole === "owner";
          const meets = threshold !== "whitelist_only" && rank >= hubRole.options.indexOf(threshold);
          assert.equal(evaluateRepoAccess(user,repo).allowed,manager || meets);
          repo.whitelisted = true;
          assert.equal(evaluateRepoAccess(user,repo).allowed,true);
          repo.blacklisted = true;
          assert.equal(evaluateRepoAccess(user,repo).allowed,manager);
          assert.equal(evaluateRepoAccess({...user,enabled:false},repo).reason,"ACCOUNT_DISABLED");
          assert.equal(evaluateRepoAccess(user,{...repo,status:"paused"}).reason,"REPO_UNAVAILABLE");
          assert.equal(evaluateRepoAccess(user,{...repo,bound:false}).reason,"REPO_UNAVAILABLE");
          assert.equal(evaluateRepoAccess(undefined,repo).allowed,false);
        }
      }
    }
  }
});


test("GitHub repo collaborators gain automatic access unless whitelist_only or blacklisted", () => {
  const guest:HubMember = {userId:randomUUID(),githubId:42,login:"collab",hubRole:"guest",enabled:true};
  const base = {
    bound:true,status:"active",ownerId:99,projectRole:"developer" as const,
    blacklisted:false,whitelisted:false,collaborator:true,minRole:"user" as const,
  };
  assert.deepEqual(evaluateRepoAccess(guest,base),{allowed:true,reason:"REPO_COLLABORATOR"});
  assert.deepEqual(evaluateRepoAccess(guest,{...base,minRole:"owner"}),{allowed:true,reason:"REPO_COLLABORATOR"});
  assert.deepEqual(evaluateRepoAccess(guest,{...base,minRole:"whitelist_only"}),{allowed:false,reason:"REPO_WHITELIST_REQUIRED"});
  assert.deepEqual(evaluateRepoAccess(guest,{...base,minRole:"whitelist_only",whitelisted:true}),{allowed:true,reason:"REPO_WHITELISTED"});
  assert.deepEqual(evaluateRepoAccess(guest,{...base,blacklisted:true}),{allowed:false,reason:"REPO_BLACKLISTED"});
  assert.deepEqual(evaluateRepoAccess({...guest,enabled:false},base),{allowed:false,reason:"ACCOUNT_DISABLED"});
});

test("MySQL REST onboarding, identity, live ACLs, ownership race, cutover and rollback",async t => {
  const {pool,close} = await temporaryDatabase();
  t.after(close);
  const now = Date.now();
  const clock = () => now;
  const login = (id:number,bootstrap=false) => transaction(pool,async db => {
    const profile = await bindGithubUser(db,{id,login:"fixture"+id},now,bootstrap);
    return {...profile,...await grantLogin(db,profile.userId,now)};
  });
  const owner = await login(1,true);
  const guest = await login(2);
  assert.equal(guest.hubRole,"guest");
  const app = server(pool,clock);
  app.http.listen(0,"127.0.0.1");
  await once(app.http,"listening");
  t.after(() => app.close());
  const addr = app.http.address();
  assert.ok(addr && typeof addr === "object");
  const url = "http://127.0.0.1:"+addr.port+"/v1/";
  type User = {token:string};
  async function send(user:User,path:string,method="GET",body?:object) {
    return fetch(url+path,{
      method,headers:{Authorization:"Bearer "+user.token,"Content-Type":"application/json"},
      body:body && JSON.stringify({requestId:randomUUID(),...body}),
    });
  }
  async function call(user:User,path:string,method="GET",body?:object,status=200,code?:string) {
    const r = await send(user,path,method,body);
    const data = await r.json();
    assert.equal(r.status,status,method+" "+path+" "+String(data.error?.code ?? r.status));
    if(code) assert.equal(failure.parse(data).error.code,code);
    return data;
  }
  const session = async(user:User) => sessionInfo.parse(await call(user,"session"));
  const onboard = "onboarding/access-mode";
  const userPath = (u:{userId:string}) => "site/users/"+u.userId;
  const access = "site/access-mode";
  assert.equal((await session(owner)).capabilities.canCompleteOnboarding,true);
  assert.equal((await session(guest)).authorizedRepoCount,0);
  assert.equal((await call(guest,"repos")).emptyState.code,"NO_AUTHORIZED_REPOS");
  await call(guest,access,"GET",undefined,403,"SITE_ADMIN_REQUIRED");
  await call(guest,onboard,"POST",{mode:"public"},403,"OWNER_REQUIRED");
  await call(owner,onboard,"POST",{mode:"unknown"},400,"INVALID_MODE");
  // A fresh site cannot cut over before the mandatory access-mode onboarding.
  assert.equal((await call(owner,"site/migration/reconcile","POST",{},202)).equivalent,true);
  assert.equal((await call(owner,"site/migration")).canCutover,false);
  const choose = {mode:"public",requestId:randomUUID()};
  const chosen = await call(owner,onboard,"POST",choose);
  assert.deepEqual(await call(owner,onboard,"POST",choose),chosen);
  await call(owner,onboard,"POST",{...choose,mode:"private"},409,"CONFLICT");
  await call(owner,onboard,"POST",{mode:"public"},403,"ONBOARDING_CLOSED");
  assert.equal((await session(owner)).onboarding.complete,true);
  const user = await login(3);
  assert.equal(user.hubRole,"user");
  assert.equal((await login(2)).hubRole,"user");
  await call(owner,userPath(guest)+"/role","PATCH",{role:"guest"});
  assert.equal((await login(2)).hubRole,"guest");
  await call(owner,userPath(user)+"/role","PATCH",{role:"hub_admin"});
  await call(user,access,"PATCH",{mode:"private"});
  assert.equal((await session(user)).capabilities.canAddRepo,false);
  assert.equal((await login(4)).hubRole,"guest");
  await call(user,"site/settings","GET",undefined,403,"OWNER_REQUIRED");
  await call(owner,"site/settings","PATCH",{settings:{unrecognized:true}},400,"INVALID");
  await call(owner,"site/settings","PATCH",{settings:{siteName:"fixture"}});
  assert.equal((await call(owner,"site/settings")).topLevel.siteName,"fixture");
  // Compatibility fallback is a dual_read runtime switch in both directions.
  await call(owner,"site/settings","PATCH",{settings:{legacyFallbackEnabled:false}});
  assert.equal((await call(owner,"site/settings")).legacy.fallbackEnabled,false);
  await call(owner,"site/settings","PATCH",{settings:{legacyFallbackEnabled:true}});
  assert.equal((await call(owner,"site/settings")).legacy.fallbackEnabled,true);
  await call(user,userPath(owner)+"/role","PATCH",{role:"user"},400,"OWNER_DEMOTION_FORBIDDEN");
  await call(user,userPath(owner)+"/status","PATCH",{enabled:false},400,"OWNER_DISABLE_FORBIDDEN");
  await call(user,userPath(owner),"DELETE",{},400,"OWNER_DELETE_FORBIDDEN");
  await call(user,userPath(user)+"/role","PATCH",{role:"owner"},400,"INVALID");
  const page = await call(user,"site/users?limit=1&q=fix");
  assert.ok(page.nextCursor);
  const next = await call(user,"site/users?limit=1&cursor="+page.nextCursor);
  assert.notEqual(page.users[0].userId,next.users[0].userId);
  await call(user,"site/users?cursor=bad","GET",undefined,400,"INVALID_CURSOR");
  await call(guest,"my/repos","GET",undefined,403,"FORBIDDEN");

  // A guest who is GitHub repo owner retains the repo_owner management overlay.
  const guestRepoId = randomUUID();
  await transaction(pool, async db => {
    await db.run("INSERT INTO projects VALUES (?,?)", guestRepoId, "guest/owned");
    await db.run("INSERT INTO repos VALUES (?,?)", guestRepoId, "guest/owned");
    await db.run(
      `INSERT INTO github_projects(repo_id,project_id,app_id,installation_id,account_id,repo,status,checked_at)
       VALUES (990001,?,45,198,?,'guest/owned','active',?)`,
      guestRepoId, guest.githubId, now,
    );
  });
  const guestOwned = await call(guest,"my/repos");
  assert.deepEqual(guestOwned.repos.map((r: { projectId: string }) => r.projectId), [guestRepoId]);
  assert.equal((await call(guest,"repos/"+guestRepoId)).hubAccess.relation,"owner");
  await call(guest,"my/repos/"+guestRepoId+"/policy","PATCH",{minRole:"user"});
  // Effective status is reported consistently with the access decision when stale.
  await transaction(pool, db => db.run("UPDATE github_projects SET checked_at=0 WHERE project_id=?", guestRepoId));
  const staleGuest = (await call(guest,"my/repos")).repos.find(
    (r: { projectId: string }) => r.projectId === guestRepoId,
  );
  assert.equal(staleGuest.status,"paused");
  assert.equal(staleGuest.hubAccess.allowed,false);
  await transaction(pool, db => db.run("UPDATE github_projects SET checked_at=? WHERE project_id=?", now, guestRepoId));

  await transaction(pool,db=>db.run("INSERT INTO hub_users VALUES (3,42)"));
  const p = await fixtures(pool,clock).project(user.userId,"lab/access");
  const path = "my/repos/"+p.projectId;
  const list = path+"/allowlist";
  await call(owner,"repos/"+p.projectId,"GET",undefined,403,"REPO_ACCESS_DENIED");
  await call(guest,path+"/policy","PATCH",{minRole:"guest"},403,"REPO_POLICY_FORBIDDEN");
  await call(owner,path+"/policy","PATCH",{minRole:"whitelist_only"});
  await call(user,list,"POST",{listKind:"blacklist",githubId:3},201);
  assert.equal((await call(user,"repos/"+p.projectId)).hubAccess.reason,"REPO_OWNER_OR_ADMIN");
  await call(user,list,"POST",{listKind:"whitelist",githubId:0},400,"INVALID_GITHUB_ID");
  const add = {listKind:"whitelist",githubId:5};
  assert.equal((await call(user,list,"POST",add,201)).entry.userId,null);
  await call(user,list,"POST",add,409,"ENTRY_EXISTS");
  const pending = await login(5);
  const entries = await call(owner,list+"?listKind=whitelist");
  assert.equal(entries.entries[0].userId,pending.userId);
  assert.equal((await session(pending)).authorizedRepoCount,1);
  assert.equal((await call(pending,"repos?search=lab")).repos[0].hubAccess.reason,"REPO_WHITELISTED");
  await call(owner,access,"PATCH",{mode:"approval"});
  assert.equal((await session(pending)).authorizedRepoCount,1);
  await call(user,list+"/whitelist/5","DELETE",{});
  assert.equal((await session(pending)).authorizedRepoCount,0);
  await call(owner,userPath(pending)+"/status","PATCH",{enabled:false});
  await call(pending,"session","GET",undefined,403,"ACCOUNT_DISABLED");
  assert.equal((await call(user,"site/users?enabled=false&q=fixture5")).users[0]?.userId,pending.userId);
  const statusUser = await login(6);
  await call(owner,userPath(statusUser)+"/status","PATCH",{enabled:false});
  await call(statusUser,"session","GET",undefined,403,"ACCOUNT_DISABLED");
  assert.equal((await call(user,"site/users?enabled=false&q=fixture6")).users[0]?.userId,statusUser.userId);
  await call(owner,userPath(statusUser)+"/status","PATCH",{enabled:true});
  // Re-enabling must not resurrect the pre-disable login token; a fresh login works.
  await call(statusUser,"session","GET",undefined,401,"UNAUTHENTICATED");
  const relogged = await login(6);
  assert.equal((await session(relogged)).user.enabled,true);
  const removedUser = await login(7);
  await call(owner,userPath(removedUser),"DELETE",{});
  await call(removedUser,"session","GET",undefined,403,"ACCOUNT_DISABLED");
  assert.equal((await call(user,"site/users?enabled=false&q=fixture7")).users[0]?.userId,removedUser.userId);
  const transfer = "site/ownership/transfer";
  await call(owner,transfer,"POST",{targetUserId:pending.userId},400,"INVALID");
  // Self-transfer and disabled-account targets are rejected without touching the owner row.
  await call(owner,transfer,"POST",{targetUserId:owner.userId.toUpperCase()},400,"INVALID");
  await call(owner,transfer,"POST",{targetUserId:removedUser.userId},400,"INVALID");
  await call(user,transfer,"POST",{targetUserId:user.userId},403,"OWNER_REQUIRED");
  const races = await Promise.all([user,guest].map(u => send(owner,transfer,"POST",{targetUserId:u.userId.toUpperCase()})));
  assert.deepEqual(races.map(r=>r.status).sort(),[200,403]);
  const successor = races[0].status === 200 ? user : guest;
  assert.equal((await session(successor)).user.hubRole,"owner");
  assert.equal((await session(owner)).user.hubRole,"hub_admin");
  // The owner_guard invariant holds at the database level: exactly one owner row
  // pinned to the guard singleton, github_hub_admin mirrors it, old owner demoted.
  await transaction(pool,async db => {
    assert.deepEqual(
      await db.rows("SELECT user_id,owner_guard FROM hub_members WHERE role='owner'"),
      [{user_id:successor.userId,owner_guard:1}],
    );
    assert.deepEqual(await db.rows("SELECT * FROM hub_owner_guard"),[{singleton:1}]);
    assert.equal(
      (await db.one<{github_id:number}>("SELECT github_id FROM github_hub_admin WHERE singleton=1"))?.github_id,
      successor.githubId,
    );
    assert.deepEqual(
      await db.one("SELECT role,explicit_role FROM hub_members WHERE user_id=?",owner.userId),
      {role:"hub_admin",explicit_role:1},
    );
  });
  const migration = "site/migration";
  await call(successor,migration+"/cutover","POST",{},409,"MIGRATION_NOT_READY");
  assert.equal((await call(owner,migration+"/reconcile","POST",{},202)).equivalent,false);
  await call(user,list,"POST",{listKind:"whitelist",githubId:3},201);
  const report = await call(owner,migration+"/reconcile","POST",{},202);
  assert.equal(report.equivalent,true);
  assert.equal((await call(owner,migration)).canCutover,true);
  await call(owner,migration+"/cutover","POST",{},403,"OWNER_REQUIRED");
  await call(successor,migration+"/cutover","POST",{});
  const cut = await call(owner,migration);
  assert.equal(cut.schemaPhase,"new_only");
  assert.equal(cut.legacyFallbackEnabled,false);
  assert.equal(cut.canCutover,false);
  assert.equal((await call(successor,"site/settings")).legacy.fallbackEnabled,false);
  // new_only refuses to re-enable compatibility fallback until an explicit rollback.
  await call(successor,"site/settings","PATCH",{settings:{legacyFallbackEnabled:true}},409,"MIGRATION_NOT_READY");
  assert.equal((await call(successor,"site/settings")).legacy.fallbackEnabled,false);
  await call(successor,migration+"/rollback","POST",{});
  const back = await call(owner,migration);
  assert.equal(back.schemaPhase,"dual_read");
  assert.equal(back.legacyFallbackEnabled,true);
  assert.equal(back.canCutover,false);
  assert.equal((await call(successor,"site/settings")).legacy.fallbackEnabled,true);
  // The restored owner can transfer ownership back; the old owner keeps a login token.
  await call(successor,transfer,"POST",{targetUserId:owner.userId});
  assert.equal((await session(owner)).user.hubRole,"owner");
  assert.equal((await session(successor)).user.hubRole,"hub_admin");
  assert.equal((await call(owner,"site/settings")).legacy.fallbackEnabled,true);
  await transaction(pool,async db => {
    assert.deepEqual(
      await db.rows("SELECT user_id,owner_guard FROM hub_members WHERE role='owner'"),
      [{user_id:owner.userId,owner_guard:1}],
    );
    assert.deepEqual(await db.rows("SELECT * FROM hub_owner_guard"),[{singleton:1}]);
    assert.equal(
      (await db.one<{github_id:number}>("SELECT github_id FROM github_hub_admin WHERE singleton=1"))?.github_id,
      owner.githubId,
    );
    assert.deepEqual(
      await db.one("SELECT role,explicit_role FROM hub_members WHERE user_id=?",successor.userId),
      {role:"hub_admin",explicit_role:1},
    );
  });
  await transaction(pool,async db => {
    const audit = await db.rows<{operation:string;detail:object}>("SELECT operation,detail FROM hub_access_audit");
    assert.equal(audit.filter(a=>a.operation === "site.transfer").length,2);
    assert.equal(audit.filter(a=>a.operation === "site.delete").length,1);
    assert.equal(audit.filter(a=>a.operation === "migration.cutover").length,1);
    assert.equal(audit.filter(a=>a.operation === "migration.rollback").length,1);
    const phases = audit.filter(a=>a.operation.startsWith("migration."))
      .map(a=>[a.operation,a.detail as {before:string;after:string}] as const);
    assert.ok(phases.some(([op,d])=>op === "migration.cutover" && d.before === "dual_read" && d.after === "new_only"));
    assert.ok(phases.some(([op,d])=>op === "migration.rollback" && d.before === "new_only" && d.after === "dual_read"));
    const settingsAudit = audit.filter(a=>a.operation === "site.settings").map(a=>a.detail as {
      before:{fallback:boolean;siteName:string|null};after:{fallback:boolean;siteName:string|null};
    });
    assert.ok(settingsAudit.some(d=>d.before.siteName === null && d.after.siteName === "fixture"));
    assert.ok(settingsAudit.some(d=>d.before.fallback === true && d.after.fallback === false));
    for (const secret of [owner.token,successor.token,pending.token,removedUser.token])
      assert.ok(!JSON.stringify(audit).includes(secret));
    assert.deepEqual((await db.rows<{role:string}>("SELECT role FROM members WHERE project_id=?",p.projectId)).map(r=>r.role),["admin"]);
  });
});
