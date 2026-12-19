import { createHash, createHmac, createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ensure, fail } from "../coordination/errors.ts";

export type AppConfig = {
  appId: number;
  slug: string;
  clientId: string;
  clientSecret: string;
  callback: string;
  webhookSecret: string;
  key: KeyObject;
  bootstrapId?: number;
};
export function config(): AppConfig | undefined {
  if (!process.env.TONGQI_GH_CONFIG) return;
  try {
    return appConfig(JSON.parse(readFileSync(process.env.TONGQI_GH_CONFIG, "utf8")));
  } catch {
    throw Error("Invalid GitHub App configuration");
  }
}

export function appConfig(raw: unknown): AppConfig {
  try {
    const {
      TONGQI_GH_APP_ID: id,
      TONGQI_GH_SLUG: slug,
      TONGQI_GH_CLIENT_ID: clientId,
      TONGQI_GH_CLIENT_SECRET: clientSecret,
      TONGQI_GH_CALLBACK: callback,
      TONGQI_GH_WEBHOOK_SECRET: webhookSecret,
      TONGQI_GH_PRIVATE_KEY: pem,
      TONGQI_GH_BOOTSTRAP_ID: bootstrap,
    } = z
      .record(z.string(), z.string())
      .parse(raw);
    const appId = Number(id);
    if (
      !Number.isSafeInteger(appId) ||
      appId < 1 ||
      !slug ||
      !/^[a-z0-9-]{1,100}$/.test(slug) ||
      !clientId ||
      !clientSecret ||
      !webhookSecret ||
      webhookSecret.length < 32 ||
      !pem ||
      !callback
    )
      throw Error();
    const u = new URL(callback);
    if (u.protocol !== "https:" || callback !== u.origin + "/github/callback") throw Error();
    const key = createPrivateKey(pem.replaceAll("\\n", "\n"));
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
      throw Error();
    if (bootstrap !== undefined && !/^[1-9][0-9]*$/.test(bootstrap)) throw Error();
    const bootstrapId = bootstrap === undefined ? undefined : z.int().positive().parse(Number(bootstrap));
    return { appId, slug, clientId, clientSecret, callback, webhookSecret, key, bootstrapId };
  } catch {
    throw Error("Invalid GitHub App configuration");
  }
}
const positive = z.int().positive();
export const repoSchema = z.object({
  id: positive,
  full_name: z.string(),
  owner: z.object({ id: positive }),
});
const user = z.object({
  id: positive,
  login: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  type: z.string().optional(),
});
export const required = {
  metadata: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
  actions: "read",
} as const;
export const directoryPermissions = z
  .record(z.string(), z.literal("read"))
  .refine(
    (p) =>
      Object.keys(p).every((k) => Object.hasOwn(required, k) || k === "members") && p.metadata === "read",
  );
const permissions = directoryPermissions.refine((p) => Object.keys(required).every((k) => p[k] === "read"));
export const installation = z.object({
  id: positive,
  app_id: positive,
  account: z.object({ id: positive }),
  suspended_at: z.null(),
  permissions,
});
const token = z.string().min(1).max(1024);
const grant = z.object({ token, expires_at: z.iso.datetime(), permissions });
export type Identity = {
  app_id: number;
  installation_id: number;
  account_id: number;
  repo_id: number;
  github_login: string;
  github_user: number;
  repo: string;
};
export type Link = Identity & {
  id: string;
  project_id: string;
  owner_id: string;
  synced: number | null;
  revision: number;
};
export type Transport = (url: string, options: RequestInit) => Promise<Response>;
const api = "https://api.github.com";
const web = "https://github.com";
const hash = (v: string) => createHash("sha256").update(v).digest("base64url");
const json64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const proof = (c: AppConfig, state: string) =>
  createHmac("sha256", c.clientSecret)
    .update("pkce/" + state)
    .digest("base64url");
export function begin(c: AppConfig) {
  const state = randomBytes(32).toString("base64url");
  const params = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: c.callback,
    state,
    code_challenge: hash(proof(c, state)),
    code_challenge_method: "S256",
  });
  return { state, authorizeUrl: web + "/login/oauth/authorize?" + params };
}
export function verified<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  ensure(parsed.success, "FORBIDDEN");
  return parsed.data;
}
function jwt(c: AppConfig) {
  const now = Math.floor(Date.now() / 1000);
  const data =
    json64({ alg: "RS256", typ: "JWT" }) + "." + json64({ iss: c.clientId, iat: now - 60, exp: now + 480 });
  return data + "." + sign("RSA-SHA256", Buffer.from(data), c.key).toString("base64url");
}

// A transport can only be injected at server construction, never by HTTP or deployment URL.
export function client(c: AppConfig, send: Transport, timeout = 45000) {
  const deadline = AbortSignal.timeout(timeout);
  async function request(path: string, auth?: string, body?: object) {
    const oauth = path === "/login/oauth/access_token";
    if (body) ensure(oauth || /^\/app\/installations\/[0-9]+\/access_tokens$/.test(path), "FORBIDDEN");
    const headers: Record<string, string> = {
      Accept: oauth ? "application/json" : "application/vnd.github+json",
      "User-Agent": "Tongqi",
      "Content-Type": "application/json",
    };
    if (!oauth) headers["X-GitHub-Api-Version"] = "2026-03-10";
    if (auth) headers.Authorization = "Bearer " + auth;
    try {
      const response = await send((oauth ? web : api) + path, {
        method: body ? "POST" : "GET",
        headers,
        redirect: "error",
        signal: AbortSignal.any([deadline, AbortSignal.timeout(8000)]),
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return fail("FORBIDDEN");
      }
      const data: unknown = await response.json();
      // A truncated non-final page must never look like a complete snapshot.
      if (
        path.includes("per_page=100") &&
        /rel="?next"?(?:[,;\s]|$)/i.test(response.headers.get("link") ?? "")
      ) {
        if (Array.isArray(data)) ensure(data.length === 100, "CONFLICT");
        else {
          const page = Number(new URL(api + path).searchParams.get("page"));
          const { repositories, total_count } = verified(
            z.object({ repositories: z.array(z.unknown()), total_count: z.int() }),
            data,
          );
          ensure(repositories.length === 100 && total_count > page * 100, "CONFLICT");
        }
      }
      return data;
    } catch {
      return fail("FORBIDDEN");
    }
  }
  async function locate(repo: string) {
    ensure(
      repo.split("/").every((part) => part !== "." && part !== ".."),
      "INVALID",
    );
    const auth = jwt(c);
    const app = verified(
      z.object({ id: positive, slug: z.string(), permissions }),
      await request("/app", auth),
    );
    ensure(app.id === c.appId && app.slug === c.slug, "FORBIDDEN");
    const i = verified(installation, await request("/repos/" + repo + "/installation", auth));
    ensure(i.app_id === c.appId, "FORBIDDEN");
    return { auth, i };
  }
  async function exchange(code: string, state: string) {
    const { access_token } = verified(
      z.object({ access_token: token }),
      await request("/login/oauth/access_token", undefined, {
        client_id: c.clientId,
        client_secret: c.clientSecret,
        redirect_uri: c.callback,
        code,
        code_verifier: proof(c, state),
      }),
    );
    const person = verified(user, await request("/user", access_token));
    return { person, access_token };
  }
  async function authorize(
    repo: string,
    code: string,
    state: string,
    expected: Pick<Identity, "installation_id" | "repo_id" | "account_id" | "github_user">,
  ): Promise<Identity> {
    const { person, access_token } = await exchange(code, state);
    ensure(person.id === expected.github_user, "FORBIDDEN");
    const located = await locate(repo);
    const { i } = located;
    ensure(i.id === expected.installation_id && i.account.id === expected.account_id, "FORBIDDEN");
    const info = verified(repoSchema, await request("/repos/" + repo, access_token));
    ensure(
      info.id === expected.repo_id && info.full_name.toLowerCase() === repo && info.owner.id === i.account.id,
      "FORBIDDEN",
    );
    // A public repo can be visible via /repos even without a user installation grant.
    let granted = false;
    for (let page = 1; page <= 10; page++) {
      const data = verified(
        z.object({ total_count: z.int().nonnegative(), repositories: z.array(repoSchema).max(100) }),
        await request(
          "/user/installations/" + i.id + "/repositories?per_page=100&page=" + page,
          access_token,
        ),
      );
      granted = data.repositories.some(
        (r) => r.id === info.id && r.owner.id === info.owner.id && r.full_name.toLowerCase() === repo,
      );
      if (granted || page * 100 >= data.total_count) break;
    }
    ensure(granted, "FORBIDDEN");
    const identity = {
      repo,
      app_id: c.appId,
      installation_id: i.id,
      account_id: i.account.id,
      repo_id: info.id,
      github_user: person.id,
      github_login: person.login,
    };
    await access(identity, located);
    return identity;
  }
  async function access(link: Identity, verifiedInstallation?: Awaited<ReturnType<typeof locate>>) {
    const { auth, i } = verifiedInstallation ?? (await locate(link.repo));
    ensure(
      link.app_id === c.appId && i.id === link.installation_id && i.account.id === link.account_id,
      "FORBIDDEN",
    );
    const g = verified(
      grant,
      await request("/app/installations/" + i.id + "/access_tokens", auth, {
        repository_ids: [link.repo_id],
        permissions: required,
      }),
    );
    ensure(Date.parse(g.expires_at) > Date.now(), "FORBIDDEN");
    const listing = verified(
      z.object({ total_count: z.literal(1), repositories: z.tuple([repoSchema]) }),
      await request("/installation/repositories", g.token),
    );
    const repo = listing.repositories[0];
    ensure(
      repo.id === link.repo_id &&
        repo.owner.id === link.account_id &&
        repo.full_name.toLowerCase() === link.repo,
      "FORBIDDEN",
    );
    const read = (suffix: string) => request("/repos/" + link.repo + suffix, g.token);
    const admin = verified(
      z.object({ permission: z.string(), role_name: z.string().optional(), user }),
      await read("/collaborators/" + link.github_login + "/permission"),
    );
    ensure(
      (admin.permission === "admin" || (admin.permission === "write" && admin.role_name === "maintain")) &&
        admin.user.id === link.github_user &&
        admin.user.login.toLowerCase() === link.github_login.toLowerCase(),
      "FORBIDDEN",
    );
    return read;
  }
  return {
    authorize,
    access,
    async login(code: string, state: string) {
      const { person, access_token } = await exchange(code, state);
      return { person, read: (path: string) => request(path, access_token) };
    },
    appRead: (path: string) => request(path, jwt(c)),
    async directoryReader(id: number, repoId?: number) {
      const result = verified(
        z.object({
          token,
          expires_at: z.iso.datetime(),
          permissions: z.strictObject({ metadata: z.literal("read") }),
        }),
        await request("/app/installations/" + id + "/access_tokens", jwt(c), {
          permissions: { metadata: "read" },
          ...(repoId ? { repository_ids: [repoId] } : {}),
        }),
      );
      ensure(Date.parse(result.expires_at) > Date.now(), "FORBIDDEN");
      return (path: string) => request(path, result.token);
    },
  };
}
