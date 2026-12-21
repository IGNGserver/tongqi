import { z } from "zod";
import { ensure, fail } from "../coordination/errors.ts";
import { appConfig, client, directoryPermissions, required, verified, type Transport } from "./client.ts";

const permissions = { ...required, members: "read" } as const;

export function manifest(origin: string) {
  return {
    url: origin,
    redirect_url: origin + "/github/manifest",
    setup_url: origin + "/github/setup",
    setup_on_update: true,
    callback_urls: [origin + "/github/callback"],
    hook_attributes: { url: origin + "/hooks/github/app", active: true },
    public: true,
    request_oauth_on_install: false,
    default_permissions: permissions,
    default_events: [
      "repository",
      "member",
      "membership",
      "organization",
      "team",
      "team_add",
      "pull_request",
      "check_run",
      "workflow_run",
      "status",
    ],
  };
}

// GitHub's manifest exchange identifies the owner, not the person acting for
// an organization. Only personal registrations can prove the required link.
const personalApp = z.object({
  id: z.int().positive(),
  slug: z.string().regex(/^[a-z0-9-]{1,100}$/),
  owner: z.object({
    type: z.literal("User"),
    id: z.int().positive(),
    login: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  }),
  client_id: z.string().min(1).max(256),
  external_url: z.string(),
  permissions: directoryPermissions.refine((grants) =>
    Object.keys(permissions).every((key) => grants[key] === "read"),
  ),
});
export const registration = personalApp.extend({
  client_secret: z.string().min(1).max(1024),
  webhook_secret: z.string().min(32).max(1024),
  pem: z.string().max(16384),
});
export type Registration = z.infer<typeof registration>;

export function credentials(app: Registration, origin: string) {
  ensure(app.external_url === origin || app.external_url === origin + "/", "FORBIDDEN");
  return appConfig({
    TONGQI_GH_APP_ID: String(app.id),
    TONGQI_GH_SLUG: app.slug,
    TONGQI_GH_CLIENT_ID: app.client_id,
    TONGQI_GH_CLIENT_SECRET: app.client_secret,
    TONGQI_GH_PRIVATE_KEY: app.pem,
    TONGQI_GH_WEBHOOK_SECRET: app.webhook_secret,
    TONGQI_GH_CALLBACK: origin + "/github/callback",
  });
}

export async function convert(send: Transport, code: string, origin: string) {
  try {
    const response = await send("https://api.github.com/app-manifests/" + code + "/conversions", {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
        "User-Agent": "Tongqi",
      },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 201) {
      await response.body?.cancel();
      return fail("FORBIDDEN");
    }
    const app = verified(registration, await response.json());
    credentials(app, origin);
    return app;
  } catch {
    // Never forward errors containing the exchange URL, response or PEM.
    return fail("FORBIDDEN");
  }
}

export async function verifyOwner(
  send: Transport,
  app: Registration,
  origin: string,
  state: string,
  code: string,
) {
  const config = credentials(app, origin);
  const github = client(config, send);
  const { person } = await github.login(code, state);
  ensure(person.type === "User" && person.id === app.owner.id, "FORBIDDEN");
  // Recheck ownership and the key before activation, including after a restart.
  const current = verified(personalApp, await github.appRead("/app"));
  ensure(
    current.id === app.id &&
      current.owner.id === person.id &&
      current.client_id === app.client_id &&
      current.slug === app.slug &&
      current.external_url === app.external_url,
    "FORBIDDEN",
  );
  return { config, person };
}
