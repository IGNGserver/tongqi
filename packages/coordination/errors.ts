import type { Failure } from "../protocol/v1.ts";

type Code = Failure["error"]["code"];
export class Fault extends Error {
  code: Code;
  status: number;
  constructor(code: Code) {
    super(code.replaceAll("_", " "));
    this.code = code;
    this.status =
      (
        { INVALID: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, INTERNAL: 500,
          ACCOUNT_DISABLED:403, INVALID_MODE:400, OWNER_REQUIRED:403, ONBOARDING_CLOSED:403, INVALID_CURSOR:400,
          REPO_ACCESS_DENIED:403, REPO_NOT_FOUND:404, TOKEN_NOT_FOUND:404, MODE_REPO_ADD_FORBIDDEN:403,
          GITHUB_OWNER_REQUIRED:403, REPO_POLICY_FORBIDDEN:403, INVALID_GITHUB_ID:400, ENTRY_NOT_FOUND:404,
          SITE_ADMIN_REQUIRED:403, OWNER_DEMOTION_FORBIDDEN:400, OWNER_DISABLE_FORBIDDEN:400,
          OWNER_DELETE_FORBIDDEN:400, GITHUB_UNAVAILABLE:502, OAUTH_STATE_INVALID:401, OAUTH_EXPIRED:401,
          MCP_SESSION_REQUIRED:403, MCP_TOKEN_REVOKED:401, MCP_TOKEN_EXPIRED:401, MCP_ACCOUNT_DISABLED:401,
          MCP_REPO_ACCESS_REVOKED:403, MCP_REPO_BLACKLISTED:403, MCP_ROLE_TOO_LOW:403, MCP_REPO_UNAVAILABLE:403,
        } as Partial<
          Record<Code, number>
        >
      )[code] ?? 409;
  }
  body(): Failure {
    return { error: { code: this.code, message: this.message } };
  }
}
export function fail(code: Code): never {
  throw new Fault(code);
}
export function ensure(condition: unknown, code: Code): asserts condition {
  if (!condition) fail(code);
}
