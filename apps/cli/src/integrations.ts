import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CliContext } from "./context.ts";
import { CliError, UsageError } from "./errors.ts";
import { cliEntryPath } from "./hooks.ts";
import { readSessionCredential } from "./state.ts";

export const INTEGRATION_IDS = ["codex", "dsh", "opencode"] as const;
export type IntegrationId = (typeof INTEGRATION_IDS)[number];

interface AdapterModule {
  metadata: {
    id: string;
    harness: string;
    supported: unknown;
    unverified?: string[];
  };
  render(input: {
    cliEntry: string;
    nodePath: string;
    stateDir: string;
    baseUrl: string;
    sessionId?: string;
  }): Record<string, unknown>;
}

function isIntegrationId(value: string): value is IntegrationId {
  return (INTEGRATION_IDS as readonly string[]).includes(value);
}

async function loadAdapter(id: IntegrationId): Promise<AdapterModule> {
  const url = new URL(`../../../integrations/${id}/adapter.mjs`, import.meta.url);
  let loaded: unknown;
  try {
    loaded = await import(url.href);
  } catch (error) {
    throw new CliError(
      "INTEGRATION_MISSING",
      `cannot load ${id} integration adapter: ${error instanceof Error ? error.message : String(error)}`,
      1,
    );
  }
  if (
    typeof loaded !== "object" ||
    loaded === null ||
    typeof (loaded as { render?: unknown }).render !== "function" ||
    typeof (loaded as { metadata?: unknown }).metadata !== "object"
  ) {
    throw new CliError("INTEGRATION_INVALID", `${id} integration adapter has no render/metadata export`, 1);
  }
  return loaded as AdapterModule;
}

function renderInput(ctx: CliContext, explicitSessionId?: string): {
  cliEntry: string;
  nodePath: string;
  stateDir: string;
  baseUrl: string;
  sessionId?: string;
} {
  let sessionId: string | undefined;
  const requested = explicitSessionId ?? ctx.sessionOption ?? ctx.env.TONGQI_SESSION;
  if (requested !== undefined && requested.trim().length > 0) {
    const credential = readSessionCredential(ctx.stateDir, requested.trim());
    if (credential === undefined) {
      throw new CliError(
        "SESSION_NOT_FOUND",
        `local session ${requested.trim()} not found; render a per-session snippet only after opening that session`,
        1,
      );
    }
    sessionId = credential.sessionId;
  }
  // The adapters take a command and a fixed first argument. Use env to resolve
  // tongqi at launch without embedding the install prefix in a shared snippet.
  const installed = process.platform !== "win32" &&
    spawnSync("sh", ["-c", "command -v tongqi"], { env: { PATH: ctx.env.PATH }, stdio: "ignore" }).status === 0;
  const input: {
    cliEntry: string;
    nodePath: string;
    stateDir: string;
    baseUrl: string;
    sessionId?: string;
  } = {
    cliEntry: installed ? "tongqi" : cliEntryPath(),
    nodePath: installed ? "env" : process.execPath,
    stateDir: ctx.stateDir,
    baseUrl: ctx.baseUrl,
  };
  if (sessionId !== undefined) input.sessionId = sessionId;
  return input;
}

export async function renderIntegration(
  ctx: CliContext,
  id: string,
  options: { sessionId?: string } = {},
): Promise<Record<string, unknown>> {
  if (!isIntegrationId(id)) {
    throw new UsageError(`unknown integration "${id}"; expected one of ${INTEGRATION_IDS.join(", ")}`);
  }
  const adapter = await loadAdapter(id);
  const input = renderInput(ctx, options.sessionId);
  return adapter.render(input);
}

export async function listIntegrations(ctx: CliContext): Promise<Record<string, unknown>[]> {
  const results: Record<string, unknown>[] = [];
  for (const id of INTEGRATION_IDS) {
    const adapter = await loadAdapter(id);
    const rendered = adapter.render(renderInput(ctx));
    results.push({
      id,
      harness: adapter.metadata.harness,
      supported: adapter.metadata.supported,
      unverified: adapter.metadata.unverified ?? [],
      format: rendered.format,
      target: rendered.target,
      capabilities: rendered.capabilities,
    });
  }
  return results;
}

export function integrationInstructions(): string {
  const path = fileURLToPath(new URL("../../../integrations/shared/instructions.md", import.meta.url));
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new CliError("INTEGRATION_MISSING", `cannot read shared instructions at ${path}`, 1);
  }
}
