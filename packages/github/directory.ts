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
// Maintain maps to project admin for compatibility, but only GitHub admin may bind.
export type Roles = Map<number, "admin" | "developer"> & { githubAdmins: Set<number> };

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
      account: z.object({ id, login: z.string().min(1).max(100) }),
    }),
  );
  return requests.filter((r) => r.requester.id === githubId).map((r) => r.account);
}

async function repositories(read: Read, account: number, path = "/installation/repositories") {
  const result = new Map<number, z.infer<typeof repo>>();
  let count: number | undefined;
  for (let page = 1; ; page++) {
    const { total_count, repositories } = verified(
      z.object({
        total_count: z.int().nonnegative(),
        repositories: z.array(repo).max(100),
      }),
      await read(path + "?per_page=100&page=" + page),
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
  // Names can be reused or transferred between the list and the last page.
  const checkIdentity = async () => {
    const current = verified(repo, await read(path));
    ensure(
      current.id === r.id && current.owner.id === r.owner.id && current.full_name === r.full_name,
      "CONFLICT",
    );
  };
  await checkIdentity();
  const rows = await pages(read, path + "/collaborators?affiliation=all", collaborator);
  await checkIdentity();
  const roles: Roles = Object.assign(new Map<number, "admin" | "developer">(), {
    githubAdmins: new Set<number>(),
  });
  for (const { id, permissions: p } of rows) {
    if (p.admin) roles.githubAdmins.add(id);
    if (p.admin || p.maintain) roles.set(id, "admin");
    else if (p.push || p.triage) roles.set(id, "developer");
  }
  return roles;
}

export type Admission = { installationId: number; ownerId: number; repoId: number };

// User grants and installation permissions are independent. Only compare stable
// IDs. No user token is persisted. An unverified scope never gains a proof.
export async function userRepositories(read: Read, approved: Admission[], appId: number, appRead: Read) {
  const granted = new Set<number>();
  const checked = new Set<number>();
  const groups = new Map(approved.map((a) => [a.installationId, a.ownerId]));
  for (const [installationId, ownerId] of groups) {
    try {
      const current = verified(install, await appRead("/app/installations/" + installationId));
      if (
        current.id !== installationId ||
        current.account.id !== ownerId ||
        current.app_id !== appId ||
        current.suspended_at
      )
        continue;
      const repos = await repositories(
        read,
        ownerId,
        "/user/installations/" + installationId + "/repositories",
      );
      checked.add(installationId);
      for (const a of approved)
        if (a.installationId === installationId && a.ownerId === ownerId && repos.has(a.repoId))
          granted.add(a.repoId);
    } catch {
      // An unavailable installation cannot grant access to it or veto other accounts.
    }
  }
  return { granted, checked };
}

// Missing installations/repositories are authoritative only after complete enumeration.
// A failed collaborator page must never look like an empty membership.
export async function directory(c: AppConfig, send: Transport, approved: Admission[], targeted = false) {
  const selected = new Map<number, Repository>();
  const roles = new Map<number, Roles>();
  const unavailable = new Set<number>();
  const suspended = new Set<number>();
  const mismatched = new Set<number>();
  const result = { selected, roles, unavailable, suspended, mismatched };
  if (!approved.length) return result;
  const { appRead } = client(c, send);
  const app = verified(
    z.object({ id, slug: z.string(), permissions: directoryPermissions }),
    await appRead("/app"),
  );
  ensure(app.id === c.appId && app.slug === c.slug, "FORBIDDEN");
  // Do not validate permissions or obtain a token for unrelated installations.
  const header = z.looseObject({ id });
  const installs = targeted ? [] : await pages(appRead, "/app/installations", header);
  if (targeted) {
    // A failed point lookup is not authoritative evidence of uninstallation.
    for (const key of new Set(approved.map((a) => a.installationId))) {
      try {
        const raw = verified(header, await appRead("/app/installations/" + key));
        ensure(raw.id === key, "CONFLICT");
        installs.push(raw);
      } catch {
        unavailable.add(key);
      }
    }
  }
  for (const raw of installs) {
    const permits = approved.filter((a) => a.installationId === raw.id);
    if (!permits.length) continue;
    const parsed = install.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.app_id !== c.appId ||
      permits.some((a) => a.ownerId !== parsed.data.account.id)
    ) {
      unavailable.add(raw.id);
      if (parsed.success) mismatched.add(raw.id);
      continue;
    }
    const i = parsed.data;
    const allowed = new Set(permits.map((a) => a.repoId));
    if (i.suspended_at) {
      suspended.add(i.id);
      continue;
    }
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
      if (!allowed.has(r.id)) continue;
      ensure(!selected.has(r.id), "CONFLICT");
      const item = { ...r, installationId: i.id };
      selected.set(r.id, item);
      work.push(item);
    }

    async function worker() {
      for (let item = work.pop(); item; item = work.pop()) {
        try {
          const reader = await client(c, send, 240000).directoryReader(i.id, item.id);
          roles.set(item.id, await collaborators(reader, item));
        } catch {
          // Keep the last complete check and its original deadline.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, work.length) }, worker));
  }
  return result;
}

export async function discoverInstallations(
  c: AppConfig,
  send: Transport,
  installationId?: number,
): Promise<Admission[]> {
  const { appRead } = client(c, send);
  const app = verified(
    z.object({ id, slug: z.string(), permissions: directoryPermissions }),
    await appRead("/app"),
  );
  ensure(app.id === c.appId && app.slug === c.slug, "FORBIDDEN");
  const header = z.looseObject({ id });
  const installs = installationId
    ? [verified(header, await appRead("/app/installations/" + installationId))]
    : await pages(appRead, "/app/installations", header);
  const discovered: Admission[] = [];
  for (const raw of installs) {
    const parsed = install.safeParse(raw);
    if (!parsed.success || parsed.data.app_id !== c.appId || parsed.data.suspended_at) continue;
    const i = parsed.data;
    try {
      const read = await client(c, send, 240000).directoryReader(i.id);
      const repos = await repositories(read, i.account.id);
      for (const r of repos.values()) {
        discovered.push({ installationId: i.id, ownerId: i.account.id, repoId: r.id });
      }
    } catch {
      // Skip an unavailable installation rather than failing the whole discovery pass.
    }
  }
  return discovered;
}
