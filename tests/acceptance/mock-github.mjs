// Mounted read-only in disposable external-mysql.sh stacks only. The production
// service has no mock URL, fixture route or authentication switch.
import { generateKeyPairSync, randomBytes } from "node:crypto";

if (!/^tq(ext|builtin)-[a-f0-9]{12}$/.test(process.env.TONGQI_TEST_STACK ?? ""))
  throw Error("Expected an isolated acceptance stack");

const secret = () => randomBytes(32).toString("hex");
const owner = { id: 731, login: "fixture-admin", type: "User" };
const app = {
  id: 737,
  slug: "fixture-hub",
  client_id: "fixture-client",
  external_url: "https://hub.example.test",
  owner,
  permissions: {
    metadata: "read",
    members: "read",
    pull_requests: "read",
    checks: "read",
    actions: "read",
    statuses: "read",
  },
};
const account = { id: 732 };
const installation = { id: 733, app_id: app.id, account, permissions: app.permissions, suspended_at: null };
const repo = { id: 734, owner: account, full_name: "accept/atlas" };

globalThis.fetch = async (url, options) => {
  const { origin, pathname } = new URL(url);
  if (origin === "https://github.com" && pathname === "/login/oauth/access_token")
    return Response.json({ access_token: secret() });
  if (origin !== "https://api.github.com") throw Error("Unexpected host");
  if (options.method === "POST" && /^\/app-manifests\/[\w-]+\/conversions$/.test(pathname)) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    return Response.json(
      {
        ...app,
        client_secret: secret(),
        webhook_secret: secret(),
        pem: privateKey.export({ type: "pkcs1", format: "pem" }),
      },
      { status: 201 },
    );
  }
  switch (pathname) {
    case "/app":
      return Response.json(app);
    case "/user":
      return Response.json(owner);
    case "/app/installation-requests":
      return Response.json([]);
    case "/app/installations":
      return Response.json([installation]);
    case "/app/installations/733":
      return Response.json(installation);
    case "/app/installations/733/access_tokens":
      return Response.json({
        token: secret(),
        permissions: { metadata: "read" },
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      });
    case "/user/installations/733/repositories":
    case "/installation/repositories":
      return Response.json({ total_count: 1, repositories: [repo] });
    case "/repos/accept/atlas":
      return Response.json(repo);
    case "/repos/accept/atlas/collaborators":
      return Response.json([
        {
          id: owner.id,
          permissions: { admin: true, maintain: true, push: true, pull: true, triage: true },
        },
      ]);
    default:
      throw Error("Unexpected GitHub operation");
  }
};
