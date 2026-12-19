export type ProtocolErrorCode =
  | "INVALID"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "CYCLE"
  | "DEPENDENCY_PENDING"
  | "EXCLUSIVE_BUSY"
  | "NOT_OWNER"
  | "STALE_SESSION"
  | "INTERNAL";

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_UNAUTHENTICATED = 3;
export const EXIT_FORBIDDEN = 4;
export const EXIT_NOT_FOUND = 5;
export const EXIT_CONFLICT = 6;
export const EXIT_INVALID = 7;
export const EXIT_SERVER_FAILURE = 8;

/** Exit codes are part of the CLI contract; scripts can branch without parsing text. */
export function exitCodeForProtocol(code: string): number {
  switch (code) {
    case "INVALID":
      return EXIT_INVALID;
    case "UNAUTHENTICATED":
      return EXIT_UNAUTHENTICATED;
    case "FORBIDDEN":
      return EXIT_FORBIDDEN;
    case "NOT_FOUND":
      return EXIT_NOT_FOUND;
    case "CONFLICT":
    case "CYCLE":
    case "DEPENDENCY_PENDING":
    case "EXCLUSIVE_BUSY":
    case "NOT_OWNER":
    case "STALE_SESSION":
      return EXIT_CONFLICT;
    case "INTERNAL":
      return EXIT_SERVER_FAILURE;
    default:
      return EXIT_FAILURE;
  }
}

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly status?: number;

  constructor(code: string, message: string, exitCode: number = EXIT_FAILURE, status?: number) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    this.status = status;
  }
}

export class UsageError extends CliError {
  constructor(message: string) {
    super("USAGE", message, EXIT_USAGE);
    this.name = "UsageError";
  }
}

export class NetworkError extends CliError {
  constructor(message: string) {
    super("NETWORK", message, EXIT_FAILURE);
    this.name = "NetworkError";
  }
}

export class ApiError extends CliError {
  readonly protocolCode: string;

  constructor(status: number, protocolCode: string, message: string) {
    super(protocolCode, message, exitCodeForProtocol(protocolCode), status);
    this.name = "ApiError";
    this.protocolCode = protocolCode;
  }

  get unauthenticated(): boolean {
    return this.status === 401 || this.protocolCode === "UNAUTHENTICATED";
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function codeOf(error: unknown): string {
  if (error instanceof CliError) return error.code;
  return "ERROR";
}

export function exitCodeOf(error: unknown): number {
  if (error instanceof CliError) return error.exitCode;
  return EXIT_FAILURE;
}
