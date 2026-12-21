import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";

// The disposable acceptance stack has no GitHub credentials. Seed the same
// post-OAuth fixture as the MySQL tests, without a test endpoint in the Hub.
export function acceptanceIdentity(repo) {
  const name = process.env.COMPOSE_PROJECT_NAME;
  assert.match(name ?? "", /^tqci[a-f0-9]{16}$/);
  assert.match(repo, /^(demo|fixture)\/atlas$/);
  const seed = randomInt(100000, 1000000000);
  const script = `
    import {connect} from "./packages/database/db.ts";
    import {fixtures} from "./tests/fixtures.ts";
    const pool=connect(process.env.DATABASE_URL);
    try {
      const fixture=fixtures(pool,Date.now);
      const admin=await fixture.account(${seed});
      const dev=await fixture.account(${seed + 1});
      const p=await fixture.project(admin.userId,"${repo}",${seed});
      const other=await fixture.project(admin.userId,"zz/other",${seed + 1});
      await fixture.role(p,dev.userId,"developer");
      // MCP evaluates explicit/new ACLs only: mirror the migration-imported grant.
      await fixture.access(p,dev.githubId);
      console.log(JSON.stringify({admin,dev,p,other,repository:{id:${seed},full_name:"${repo}",owner:{id:42}}}));
    } finally {await pool.end();}
  `;
  // Only test source is piped in. The production image never ships fixtures.
  const source = readFileSync(new URL("../fixtures.ts", import.meta.url), "utf8").replaceAll('"../', '"./');
  const child = spawnSync(
    "docker",
    [
      "compose",
      "--env-file",
      "/dev/null",
      "-f",
      "compose.yaml",
      "-p",
      name,
      "exec",
      "-T",
      "server",
      "node",
      "--input-type=module-typescript",
      "-",
    ],
    {
      input: script.replace('import {fixtures} from "./tests/fixtures.ts";', source),
      encoding: "utf8",
    },
  );
  assert.equal(child.status, 0, "Disposable GitHub identity fixture failed");
  return JSON.parse(child.stdout);
}
