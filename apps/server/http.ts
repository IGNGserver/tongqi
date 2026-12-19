import { createServer, type IncomingMessage } from "node:http";
import type { Pool } from "mysql2/promise";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { ensure, fail, Fault } from "../../packages/coordination/errors.ts";
import { transaction } from "../../packages/database/db.ts";
import type { Setup } from "./setup.ts";
import type { Integration } from "./github.ts";
import { directoryEvent } from "./directory.ts";
import { appDelivery } from "../../packages/github/delivery.ts";
import { webhook } from "../../packages/github/webhook.ts";
import { mcp } from "../../packages/mcp/http.ts";
import { input, type Response } from "../../packages/protocol/v1.ts";
import { authorize, digest } from "./access.ts";
import { service, type Service } from "./service.ts";

async function bytes(req: IncomingMessage, limit = 1024 * 1024) {
  ensure(req.headers["content-type"]?.split(";")[0].trim() === "application/json", "INVALID");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    ensure(size <= limit, "INVALID");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function read(req: IncomingMessage, limit?: number) {
  const raw = await bytes(req, limit);
  try {
    return JSON.parse(raw.toString());
  } catch {
    fail("INVALID");
  }
}

const subscription = input.get_updates.extend({ token: z.string().min(1).max(256) });
export function subscribe(ws: WebSocket, call: Service) {
  let timer = setTimeout(() => ws.close(4401), 5000);
  ws.on("close", () => clearTimeout(timer));
  ws.on("error", () => ws.terminate());
  ws.once("message", (raw) => {
    clearTimeout(timer);
    let auth: z.infer<typeof subscription>;
    try {
      auth = subscription.parse(JSON.parse(raw.toString()));
    } catch {
      ws.close(4400);
      return;
    }
    ws.on("message", () => ws.close(4400));
    let after = auth.after;
    let first = true;
    async function pump() {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        const page = (await call(
          "get_updates",
          { projectId: auth.projectId, after },
          auth.token,
        )) as Response<"get_updates">;
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 1024 * 1024) return ws.close(1013);
        if (first || page.events.length) ws.send(JSON.stringify(page));
        first = false;
        after = page.cursor;
        timer = setTimeout(pump, page.more ? 0 : 500);
      } catch (e) {
        ws.close(e instanceof Fault && (e.status === 401 || e.status === 403) ? 4000 + e.status : 1011);
      }
    }
    void pump();
  });
}

function sameHost(req: IncomingMessage) {
  if (!req.headers.origin) return true;
  try {
    const origin = new URL(req.headers.origin);
    return ["http:", "https:"].includes(origin.protocol) && origin.host === req.headers.host;
  } catch {
    return false;
  }
}

export function server(pool: Pool, clock: () => number = Date.now, initial?: Integration, wizard?: Setup) {
  const active = async () => initial ?? (await wizard?.active());
  const call: Service = async (...args) => service(pool, clock, await active())(...args);
  const http = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    try {
      if (req.method === "GET" && req.url === "/health") {
        await pool.query("SELECT 1");
        res.end('{"ok":true}');
        return;
      }
      ensure(sameHost(req), "FORBIDDEN");
      ensure(req.method === "POST", "NOT_FOUND");
      const setupPath = /^\/v1\/setup\/([a-z]+)$/.exec(req.url ?? "");
      if (setupPath) {
        const body = await read(req, 4096);
        if (wizard) {
          res.end(JSON.stringify(await wizard.request(setupPath[1], body, req.headers.origin ?? "")));
        } else {
          ensure(setupPath[1] === "status", "NOT_FOUND");
          res.end(JSON.stringify(initial ? { phase: "configured" } : { phase: "locked", reason: "keys" }));
        }
        return;
      }
      if (req.url === "/hooks/github/app") {
        const app = await active();
        ensure(app, "NOT_FOUND");
        res.end(
          JSON.stringify(
            await appDelivery(
              pool,
              app.config,
              app.send,
              req.headers,
              await bytes(req, 8 * 1024 * 1024),
              clock,
              (...args) => directoryEvent(pool, app, clock, ...args),
            ),
          ),
        );
        return;
      }
      const hook = /^\/hooks\/github\/([0-9a-f-]{36})$/.exec(req.url ?? "");
      if (hook) {
        res.end(
          JSON.stringify(await webhook(pool, hook[1], req.headers, await bytes(req, 8 * 1024 * 1024), clock)),
        );
        return;
      }
      const token = /^Bearer ([\w-]+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const match = /^\/v1\/([a-z_]+)$/.exec(req.url ?? "");
      if (match) {
        res.end(JSON.stringify(await call(match[1], await read(req), token)));
        return;
      }
      ensure(req.url === "/mcp", "NOT_FOUND");
      await transaction(pool, async (db) => {
        const row = await db.one<{ p: string }>(
          "SELECT project_id p FROM credentials WHERE digest=? AND session_id IS NOT NULL",
          digest(token),
        );
        ensure(row, "UNAUTHENTICATED");
        // Metadata requires a valid session too. Tool dispatch rechecks under its own project lock.
        ensure((await authorize(db, token, row.p, clock)).sessionId, "FORBIDDEN");
      });
      const result = await mcp(call, await read(req), token);
      if (result === null) res.writeHead(202).end();
      else res.end(JSON.stringify(result));
    } catch (e) {
      const fault = e instanceof Fault ? e : new Fault("INTERNAL");
      res.writeHead(fault.status).end(JSON.stringify(fault.body()));
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  http.on("upgrade", (req, socket, head) => {
    if (req.url !== "/ws" || !sameHost(req)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => subscribe(ws, call));
  });
  return {
    http,
    async close() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
