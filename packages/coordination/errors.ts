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
        { INVALID: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, INTERNAL: 500 } as Partial<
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
