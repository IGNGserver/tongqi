import { z } from "zod";
import { ensure, fail } from "../coordination/errors.ts";
import { verified, type Identity } from "./client.ts";

const positive = z.int().positive();
const repo = z.object({ id: positive, full_name: z.string() });
const pr = z.object({
  number: positive,
  merged_at: z.iso.datetime({ offset: true }).nullable(),
  merged: z.boolean().optional(),
  updated_at: z.iso.datetime({ offset: true }),
  state: z.enum(["open", "closed"]),
  head: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/), ref: z.string(), repo: repo.nullable() }),
  base: z.object({ ref: z.string(), repo }),
});
const row = z.record(z.string(), z.unknown());
type Read = (suffix: string) => Promise<unknown>;
export type Fact = { type: string; raw: unknown };
function matches(link: Identity, r: z.infer<typeof repo>) {
  return r.id === link.repo_id && r.full_name.toLowerCase() === link.repo;
}
export function localPull(link: Identity, value: unknown) {
  const item = verified(
    z.object({ head: z.object({ repo: repo.nullable() }), base: z.object({ repo }) }),
    value,
  );
  ensure(matches(link, item.base.repo), "FORBIDDEN");
  return !!item.head.repo && matches(link, item.head.repo);
}

async function pages(read: Read, path: string, key?: string) {
  const all: z.infer<typeof row>[] = [];
  for (let page = 1; page <= 10; page++) {
    const data = await read(path + (path.includes("?") ? "&" : "?") + "per_page=100&page=" + page);
    const items = verified(z.array(row).max(100), key ? verified(row, data)[key] : data);
    all.push(...items);
    if (key) {
      const count = verified(z.int().nonnegative(), verified(row, data).total_count);
      if (all.length === count) return all;
      ensure(items.length === 100 && all.length < count, "CONFLICT");
    } else if (items.length < 100) return all;
  }
  // An incomplete snapshot must not turn a missing failure into a pass.
  return fail("CONFLICT");
}

export async function history(read: Read, link: Identity, number?: number) {
  const values = number
    ? [await read("/pulls/" + number)]
    : verified(z.array(row).max(10), await read("/pulls?state=all&sort=updated&direction=desc&per_page=10"));
  const facts: Fact[] = [];
  const repository = { full_name: link.repo };
  const seen = new Set<string>();
  for (const raw of values) {
    const item = verified(pr, raw);
    if (number) ensure(item.number === number, "FORBIDDEN");
    if (!localPull(link, item)) {
      ensure(!number, "FORBIDDEN");
      continue;
    }
    const merged = item.merged_at !== null;
    ensure(
      (item.merged === undefined || item.merged === merged) && (!merged || item.state === "closed"),
      "INVALID",
    );
    facts.push({
      type: "pull_request",
      raw: { repository, number: item.number, pull_request: { ...item, merged } },
    });
    const sha = item.head.sha;
    if (seen.has(sha)) continue;
    seen.add(sha);
    const [statuses, checks, runs] = await Promise.all([
      pages(read, "/commits/" + sha + "/statuses"),
      pages(read, "/commits/" + sha + "/check-runs?filter=latest", "check_runs"),
      pages(read, "/actions/runs?head_sha=" + sha, "workflow_runs"),
    ]);
    for (const status of statuses) facts.push({ type: "status", raw: { ...status, sha, repository } });
    for (const check_run of checks) {
      ensure(check_run.head_sha === sha, "FORBIDDEN");
      facts.push({ type: "check_run", raw: { repository, check_run } });
    }
    for (const workflow_run of runs) {
      ensure(workflow_run.head_sha === sha, "FORBIDDEN");
      facts.push({ type: "workflow_run", raw: { repository, workflow_run } });
    }
  }
  return { facts, heads: seen };
}
