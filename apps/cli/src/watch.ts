import type { Event } from "../../../packages/protocol/v1.ts";
import { callRead, outJson, outLine, type CliContext, type ReadAuth } from "./context.ts";
import { ApiError, CliError, UsageError } from "./errors.ts";
import {
  deleteSessionCredential,
  deleteUserCredential,
} from "./state.ts";
import { updateStoredSession } from "./context.ts";

export interface WatchOptions {
  after?: number;
  once: boolean;
  ws: boolean;
  pollMs: number;
  maxPages?: number;
  maxEvents?: number;
}

export function sanitizeForTerminal(text: string): string {
  let result = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x1b) result += "\\x1b";
    else if (code < 0x20 && code !== 0x09) result += code === 0x0a || code === 0x0d ? " " : `\\x${code.toString(16).padStart(2, "0")}`;
    else if (code === 0x7f) result += "\\x7f";
    else result += ch;
  }
  return result;
}

export function formatEventForHuman(event: Event): string {
  const message = event.message === undefined ? "" : `: ${sanitizeForTerminal(event.message.text.slice(0, 300))}`;
  return `#${event.cursor} ${sanitizeForTerminal(event.type)} ${sanitizeForTerminal(event.subject)} session=${event.sessionId ?? "-"}${message}`;
}

function printEvent(ctx: CliContext, event: Event): void {
  if (ctx.json) outJson(ctx, event);
  else outLine(ctx, formatEventForHuman(event));
}

function updateCursor(ctx: CliContext, auth: ReadAuth, cursor: number): void {
  if (auth.kind === "session" && auth.session !== undefined) {
    updateStoredSession(ctx, auth.session.sessionId, { cursor, lastContextAt: new Date().toISOString() });
  }
}

async function initialCursor(
  ctx: CliContext,
  auth: ReadAuth,
  explicitAfter: number | undefined,
): Promise<number> {
  if (explicitAfter !== undefined) {
    updateCursor(ctx, auth, explicitAfter);
    return explicitAfter;
  }
  if (auth.session?.cursor !== undefined) return auth.session.cursor;
  const context = await callRead(ctx, auth, "get_context", { projectId: auth.projectId });
  updateCursor(ctx, auth, context.cursor);
  return context.cursor;
}

function parseNonNegativeInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new UsageError(`--${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new UsageError(`--${name} is too large`);
  return parsed;
}

function delayUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function watchPolling(
  ctx: CliContext,
  auth: ReadAuth,
  cursorStart: number,
  options: WatchOptions,
  signal: AbortSignal,
): Promise<void> {
  let cursor = cursorStart;
  let pages = 0;
  let eventsShown = 0;
  while (!signal.aborted) {
    const page = await callRead(ctx, auth, "get_updates", { projectId: auth.projectId, after: cursor });
    pages += 1;
    for (const event of page.events) {
      if (event.projectId !== auth.projectId || event.cursor <= cursor) continue;
      printEvent(ctx, event);
      cursor = event.cursor;
      updateCursor(ctx, auth, cursor);
      eventsShown += 1;
      if (options.maxEvents !== undefined && eventsShown >= options.maxEvents) return;
      if (signal.aborted) return;
    }
    if (options.once) return;
    if (options.maxPages !== undefined && pages >= options.maxPages) return;
    // `more` just means keep draining immediately; otherwise wait for the poll interval.
    if (page.more && page.events.length > 0) continue;
    await delayUnlessAborted(options.pollMs, signal);
  }
}

function websocketUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/ws`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function closeAuthError(ctx: CliContext, auth: ReadAuth, code: number): ApiError {
  if (code === 4401) {
    if (auth.kind === "session" && auth.session !== undefined) {
      deleteSessionCredential(ctx.stateDir, auth.session.sessionId);
      return new ApiError(401, "UNAUTHENTICATED", `WebSocket closed 4401; local session credential discarded`);
    }
    deleteUserCredential(ctx.stateDir);
    return new ApiError(401, "UNAUTHENTICATED", `WebSocket closed 4401; local user credential discarded`);
  }
  return new ApiError(403, "FORBIDDEN", `WebSocket closed 4403`);
}

async function watchWebSocket(
  ctx: CliContext,
  auth: ReadAuth,
  cursorStart: number,
  options: WatchOptions,
  signal: AbortSignal,
): Promise<void> {
  const WebSocketImpl = globalThis.WebSocket;
  if (typeof WebSocketImpl !== "function") {
    throw new CliError("WS_UNSUPPORTED", "this Node runtime does not expose global WebSocket; use polling watch without --ws", 1);
  }
  let cursor = cursorStart;
  let pages = 0;
  let eventsShown = 0;
  const url = websocketUrl(ctx.baseUrl);

  while (!signal.aborted) {
    const result = await new Promise<{ fatal?: ApiError; reconnect?: boolean }>((resolve) => {
      let settled = false;
      const finish = (value: { fatal?: ApiError; reconnect?: boolean }): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        try {
          socket.close();
        } catch {
          // Socket may already be closing.
        }
        resolve(value);
      };
      const socket = new WebSocketImpl(url);
      const onAbort = (): void => finish({});
      signal.addEventListener("abort", onAbort, { once: true });
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ token: auth.token, projectId: auth.projectId, after: cursor }));
      });
      socket.addEventListener("message", (event) => {
        if (settled) return;
        const data = event.data;
        const text = typeof data === "string" ? data : typeof data === "object" && data !== null && "toString" in data ? String(data) : "";
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          ctx.io.stderr("tongqi watch: ignoring malformed WebSocket frame\n");
          return;
        }
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          !Array.isArray((parsed as { events?: unknown }).events) ||
          typeof (parsed as { cursor?: unknown }).cursor !== "number"
        ) {
          ctx.io.stderr("tongqi watch: ignoring unexpected WebSocket payload\n");
          return;
        }
        const page = parsed as { events: Event[]; cursor: number; more?: boolean };
        if (page.cursor < cursor) return;
        pages += 1;
        for (const event of page.events) {
          if (event.projectId !== auth.projectId || event.cursor <= cursor) continue;
          printEvent(ctx, event);
          cursor = event.cursor;
          updateCursor(ctx, auth, cursor);
          eventsShown += 1;
          if (options.maxEvents !== undefined && eventsShown >= options.maxEvents) {
            finish({});
            return;
          }
          if (signal.aborted) {
            finish({});
            return;
          }
        }
        if (options.once) {
          finish({});
          return;
        }
        if (options.maxPages !== undefined && pages >= options.maxPages) {
          finish({});
          return;
        }
      });
      socket.addEventListener("error", () => {
        // A close event follows in most implementations; reconnect there.
      });
      socket.addEventListener("close", (event) => {
        if (settled) return;
        const code = event.code;
        if (code === 4401 || code === 4403) {
          finish({ fatal: closeAuthError(ctx, auth, code) });
          return;
        }
        if (signal.aborted) {
          finish({});
          return;
        }
        if (options.once && pages === 0) {
          finish({ fatal: new ApiError(503, "NETWORK", "WebSocket closed before initial snapshot") });
          return;
        }
        if (options.once || (options.maxPages !== undefined && pages >= options.maxPages)) {
          finish({});
          return;
        }
        if (options.maxEvents !== undefined && eventsShown >= options.maxEvents) {
          finish({});
          return;
        }
        ctx.io.stderr(`tongqi watch: WebSocket closed (code ${code}); reconnecting from cursor ${cursor}\n`);
        finish({ reconnect: true });
      });
    });
    if (result.fatal !== undefined) throw result.fatal;
    if (signal.aborted) break;
    if (options.once) break;
    if (options.maxPages !== undefined && pages >= options.maxPages) break;
    if (options.maxEvents !== undefined && eventsShown >= options.maxEvents) break;
    await delayUnlessAborted(options.pollMs, signal);
  }
}

export async function runWatch(
  ctx: CliContext,
  auth: ReadAuth,
  rawOptions: Record<string, string | boolean | Array<string | boolean> | undefined>,
): Promise<number> {
  const parseBoolean = (key: string): boolean => {
    const value = rawOptions[key];
    if (value === undefined) return false;
    if (typeof value === "boolean") return value;
    if (Array.isArray(value)) return value.some((item) => item === true);
    throw new UsageError(`--${key} is a flag`);
  };
  const parseString = (key: string): string | undefined => {
    const value = rawOptions[key];
    if (value === undefined) return undefined;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      const strings = value.filter((item): item is string => typeof item === "string");
      if (strings.length === 1) return strings[0];
      throw new UsageError(`--${key} may be supplied only once`);
    }
    throw new UsageError(`--${key} requires a value`);
  };
  const after = parseNonNegativeInt(parseString("after"), "after");
  const pollRaw = parseString("poll");
  let pollMs = 1000;
  if (pollRaw !== undefined) {
    const parsed = parseNonNegativeInt(pollRaw, "poll");
    if (parsed === undefined || parsed < 10) throw new UsageError("--poll must be at least 10 milliseconds");
    pollMs = parsed;
  }
  const maxPages = parseNonNegativeInt(parseString("max-pages"), "max-pages");
  const maxEvents = parseNonNegativeInt(parseString("max-events"), "max-events");
  const options: WatchOptions = {
    once: parseBoolean("once"),
    ws: parseBoolean("ws"),
    pollMs,
  };
  if (after !== undefined) options.after = after;
  if (maxPages !== undefined) options.maxPages = maxPages;
  if (maxEvents !== undefined) options.maxEvents = maxEvents;

  const controller = new AbortController();
  const onSig = (): void => controller.abort();
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);
  try {
    const cursor = await initialCursor(ctx, auth, options.after);
    if (options.ws) await watchWebSocket(ctx, auth, cursor, options, controller.signal);
    else await watchPolling(ctx, auth, cursor, options, controller.signal);
    if (controller.signal.aborted) {
      ctx.io.stderr("tongqi watch: stopped; cursor was saved for resume\n");
    }
    return 0;
  } finally {
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
  }
}

export { outJson, outLine };
