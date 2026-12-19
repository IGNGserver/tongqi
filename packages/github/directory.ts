import { z } from "zod";
import { ensure } from "../coordination/errors.ts";
import {
  client,
  directoryPermissions,
  installation,
  repoSchema,
  verified,
  type AppConfig,
  type Transport,
} from "./client.ts";

export const freshness = 15 * 60_000;

type Read = (path: string) => Promise<unknown>;
const id = z.int().positive();
const repo = repoSchema.extend({
  full_name: z
    .string()
    .max(160)
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .transform((s) => s.toLowerCase())
    .refine((s) => s.split("/").every((p) => p !== "." && p !== "..")),
});
const collaborator = z.object({
  id,
  permissions: z.object({
    admin: z.boolean(),
    maintain: z.boolean(),
    push: z.boolean(),
    triage: z.boolean(),
    pull: z.boolean(),
  }),
});
const install = installation.extend({
  permissions: directoryPermissions,
  suspended_at: z.iso.datetime({ offset: true }).nullable(),
});
export type Repository = z.infer<typeof repo> & { installationId: number };
export type Roles = Map<number, "admin" | "developer">;

async function pages<T extends { id: number }>(read: Read, path: string, schema: z.ZodType<T>) {
  const all = new Map<number, T>();
  for (let page = 1; ; page++) {
    const data = verified(
      z.array(schema).max(100),
      await read(path + (path.includes("?") ? "&" : "?") + "per_page=100&page=" + page),
    );
    for (const item of data) {
      ensure(!all.has(item.id), "CONFLICT");
      all.set(item.id, item);
    }
    if (data.length < 100) return [...all.values()];
  }
}

export async function pendingRequests(c: AppConfig, send: Transport, githubId: number) {
  const requests = await pages(
    client(c, send).appRead,
    "/app/installation-requests",
    z.object({
      id,
      requester: z.object({ id }),
      account: z.object({ login: z.string().min(1).max(100) }),
    }),
  );
  return requests.filter((r) => r.requester.id === githubId).map((r) => r.account.login);
}

async function repositories(read: Read, account: number) {
  const result = new Map<number, z.infer<typeof repo>>();
  let count: number | undefined;
  for (let page = 1; ; page++) {
    const { total_count, repositories } = verified(
      z.object({
        total_count: z.int().nonnegative(),
        repositories: z.array(repo).max(100),
      }),
      await read("/installation/repositories?per_page=100&page=" + page),
    );
    count ??= total_count;
    ensure(count === total_count, "CONFLICT");
    for (const r of repositories) {
      ensure(r.owner.id === account && !result.has(r.id), "CONFLICT");
      result.set(r.id, r);
    }
    if (result.size === count) return result;
    ensure(result.size < count && repositories.length === 100, "CONFLICT");
  }
}

async function collaborators(read: Read, r: Repository) {
  const path = "/repos/" + r.full_name;
  const rows = await pages(read, path + "/collaborators?affiliation=all", collaborator);
  // Recheck the stable IDs after reading by name, including when a name was reused.
  const current = verified(repo, await read(path));
  ensure(
    current.id === r.id && current.owner.id === r.owner.id && current.full_name === r.full_name,
    "CONFLICT",
  );
  const roles: Roles = new Map();
  for (const { id, permissions: p } of rows) {
    if (p.admin || p.maintain) roles.set(id, "admin");
    else if (p.push || p.triage) roles.set(id, "developer");
  }
  return roles;
}

// Missing installations/repositories are authoritative only after complete enumeration.
// A failed collaborator page must never look like an empty membership.
export async function directory(c: AppConfig, send: Transport) {
  const { appRead } = client(c, send);
  const app = verified(
    z.object({ id, slug: z.string(), permissions: directoryPermissions }),
    await appRead("/app"),
  );
  ensure(app.id === c.appId && app.slug === c.slug, "FORBIDDEN");
  const installs = await pages(appRead, "/app/installations", install);
  const selected = new Map<number, Repository>();
  const roles = new Map<number, Roles>();
  const unavailable = new Set<number>();
  for (const i of installs) {
    ensure(i.app_id === c.appId, "FORBIDDEN");
    if (i.suspended_at) continue;
    let read: Read;
    let repos: Awaited<ReturnType<typeof repositories>>;
    try {
      read = await client(c, send, 240000).directoryReader(i.id);
      repos = await repositories(read, i.account.id);
    } catch {
      unavailable.add(i.id);
      continue;
    }
    const work: Repository[] = [];
    for (const r of repos.values()) {
      ensure(!selected.has(r.id), "CONFLICT");
      const item = { ...r, installationId: i.id };
      selected.set(r.id, item);
      work.push(item);
    }
    const reader = read;
    async function worker() {
      for (let item = work.pop(); item; item = work.pop()) {
        try {
          roles.set(item.id, await collaborators(reader, item));
        } catch {
          // Keep the last complete check and its original deadline.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, work.length) }, worker));
  }
  return { selected, roles, unavailable };
}
