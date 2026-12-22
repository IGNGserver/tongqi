import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CliContext } from "./context.ts";
import { CliError, UsageError } from "./errors.ts";
import { cliEntryPath } from "./hooks.ts";
import { readSessionCredential } from "./state.ts";

export const INTEGRATION_IDS = ["codex", "dsh", "opencode"] as const;
export type IntegrationId = (typeof INTEGRATION_IDS)[number];

type RenderInput =
  | { mode: "http"; endpoint: string }
  | { mode: "stdio"; command: string; args: string[]; stateDir: string; baseUrl: string; sessionId?: string };

interface AdapterModule {
  metadata: {
    id: string;
    harness: string;
    supported: unknown;
    unverified?: string[];
  };
  render(input: RenderInput): Record<string, unknown> & { notes: string[] };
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

function hasTongqiOnPath(env: NodeJS.ProcessEnv): boolean {
  const name = process.platform === "win32" ? "tongqi.exe" : "tongqi";
  return (env.PATH ?? "").split(delimiter).some((dir) => {
    if (!isAbsolute(dir)) return false;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

function renderInput(ctx: CliContext, mode = "stdio", sessionId = ctx.sessionOption): RenderInput {
  if (mode === "http") {
    if (sessionId !== undefined) throw new UsageError("--session is only supported with --mode stdio");
    return { mode, endpoint: `${ctx.baseUrl}/mcp` };
  }
  if (mode !== "stdio") throw new UsageError("--mode must be http or stdio");

  // Only an explicit flag may pin a reusable snippet. The host resolves its env at launch.
  if (sessionId !== undefined) {
    const credential = readSessionCredential(ctx.stateDir, sessionId.trim());
    if (credential === undefined) {
      throw new CliError("SESSION_NOT_FOUND", "open the requested session before rendering a pinned snippet", 1);
    }
    sessionId = credential.sessionId;
  }
  const installed = hasTongqiOnPath(ctx.env);
  return {
    mode,
    command: installed ? "tongqi" : process.execPath,
    args: installed ? ["mcp"] : [cliEntryPath(), "mcp"],
    stateDir: ctx.stateDir,
    baseUrl: ctx.baseUrl,
    sessionId,
  };
}

export async function renderIntegration(
  ctx: CliContext,
  id: string,
  options: { sessionId?: string; mode?: string } = {},
): Promise<Record<string, unknown>> {
  if (!isIntegrationId(id)) {
    throw new UsageError(`unknown integration "${id}"; expected one of ${INTEGRATION_IDS.join(", ")}`);
  }
  const adapter = await loadAdapter(id);
  const input = renderInput(ctx, options.mode, options.sessionId);
  const rendered = adapter.render(input);
  if (input.mode === "stdio" && input.command !== "tongqi") {
    rendered.notes = [
      "Dev checkout fallback: tongqi was not on PATH. Keep Node and this checkout available, or install tongqi and render again.",
      ...rendered.notes,
    ];
  }
  return rendered;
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
