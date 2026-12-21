import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import next from "next";
import WebSocket, { WebSocketServer } from "ws";

const dev = process.argv.includes("--dev") || process.env.NODE_ENV === "development";
const hostname = process.env.HOSTNAME || "0.0.0.0";
const port = Number.parseInt(process.env.PORT || "3000", 10);
const apiOriginRaw = process.env.TONGQI_API_ORIGIN || "http://127.0.0.1:8787";
const apiOrigin = new URL(apiOriginRaw);

function isProxiedHttpPath(pathname) {
  return pathname === "/health" || pathname === "/mcp" || pathname.startsWith("/hooks/github/") || pathname.startsWith("/v1/");
}

function toUpstreamWsUrl(origin) {
  const wsUrl = new URL("/ws", origin);
  wsUrl.protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  return wsUrl.toString();
}

function sanitizeHeaders(incomingHeaders) {
  const out = {};
  for (const [key, value] of Object.entries(incomingHeaders)) {
    const lower = key.toLowerCase();
    if (
      lower === "host" ||
      lower === "connection" ||
      lower === "keep-alive" ||
      lower === "transfer-encoding" ||
      lower === "upgrade"
    ) {
      continue;
    }
    if (value !== undefined) {
      out[key] = value;
    }
  }
  // Preserve the browser's Host/Origin pair for the Hub's same-origin check.
  out.host = incomingHeaders.host;
  return out;
}

function proxyHttpRequest(req, res, pathname, search) {
  const targetUrl = new URL(`${pathname}${search}`, apiOrigin);
  const transport = targetUrl.protocol === "https:" ? https : http;

  const upstreamReq = transport.request(
    targetUrl,
    {
      method: req.method,
      headers: sanitizeHeaders(req.headers)
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: {
            code: "INTERNAL",
            message: "Unable to reach upstream Tongqi Hub"
          }
        })
      );
    } else {
      res.end();
    }
  });

  req.pipe(upstreamReq);
}

function attachWsProxy(server, nextUpgradeHandler) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const upstreamWsEndpoint = toUpstreamWsUrl(apiOrigin);

  server.on("upgrade", (req, socket, head) => {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (parsedUrl.pathname !== "/ws") {
      if (nextUpgradeHandler) {
        nextUpgradeHandler(req, socket, head);
      } else {
        socket.destroy();
      }
      return;
    }

    // Refuse tokens in URL query parameters (docs/v1.md §5 requires first-frame auth)
    if (parsedUrl.searchParams.has("token") || parsedUrl.searchParams.has("password")) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const pendingFrames = [];
      const upstreamWs = new WebSocket(upstreamWsEndpoint, {
        headers: { Host: req.headers.host, ...(req.headers.origin ? { Origin: req.headers.origin } : {}) },
        handshakeTimeout: 5000
      });

      const safeClose = (ws, code, reason) => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          const validCode =
            typeof code === "number" &&
            (code === 1000 || code === 1011 || code === 1013 || (code >= 3000 && code <= 4999))
              ? code
              : 1000;
          try {
            ws.close(validCode, reason || "");
          } catch {
            ws.terminate();
          }
        }
      };

      upstreamWs.on("open", () => {
        for (const frame of pendingFrames) {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(frame.data, { binary: frame.isBinary });
          }
        }
        pendingFrames.length = 0;
      });

      clientWs.on("message", (data, isBinary) => {
        if (upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(data, { binary: isBinary });
        } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
          if (pendingFrames.length) return safeClose(clientWs, 4400);
          pendingFrames.push({ data, isBinary });
        }
      });

      upstreamWs.on("message", (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          if (clientWs.bufferedAmount > 1024 * 1024) return safeClose(clientWs, 1013);
          clientWs.send(data, { binary: isBinary });
        }
      });

      upstreamWs.on("close", (code, reasonBuf) => {
        const reason = reasonBuf ? reasonBuf.toString("utf8").slice(0, 120) : "";
        safeClose(clientWs, code, reason);
      });

      clientWs.on("close", (code, reasonBuf) => {
        const reason = reasonBuf ? reasonBuf.toString("utf8").slice(0, 120) : "";
        safeClose(upstreamWs, code, reason);
      });

      upstreamWs.on("error", () => {
        safeClose(clientWs, 1011, "upstream_ws_error");
      });

      clientWs.on("error", () => {
        safeClose(upstreamWs, 1011, "client_ws_error");
      });
    });
  });
}

// Do not pass an OAuth query string through the Next router, telemetry or request logs.
function callback(res, manifest) {
  const nonce = randomBytes(16).toString("base64");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`
  });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>同契</title>
  <p>请返回同契原标签页查看${manifest ? "应用注册" : "登录或连接"}结果。可以关闭此页。</p>
  <script nonce="${nonce}">
  const query = new URLSearchParams(location.search);
  history.replaceState(null, "", location.pathname);
  const state = query.get("state");
  if (query.getAll("state").length === 1 && /^[A-Za-z0-9_-]{43}$/.test(state)) {
    const channel = new BroadcastChannel("tongqi.github." + state);
    const code = !query.has("error") && query.getAll("code").length === 1 ? query.get("code") : null;
    channel.postMessage({ state, code });
    channel.close();
  }
  </script></html>`);
}

function setupCallback(res) {
  const nonce = randomBytes(16).toString("base64");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`
  });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>同契</title>
  <p>GitHub 应用安装已完成，请返回同契原标签页查看自动同步的仓库。若原标签页已关闭，可<a href="/">返回同契首页</a>。</p>
  <script nonce="${nonce}">
  const query = new URLSearchParams(location.search);
  history.replaceState(null, "", location.pathname);
  const rawId = query.get("installation_id");
  const installationId = rawId && /^[1-9]\\d*$/.test(rawId) ? Number(rawId) : null;
  const setupAction = query.get("setup_action") || "install";
  try {
    const channel = new BroadcastChannel("tongqi.github.setup");
    channel.postMessage({ installationId, setupAction });
    channel.close();
  } catch {}
  </script></html>`);
}

async function main() {
  const app = next({ dev, hostname, port });
  const handle = app.getRequestHandler();
  await app.prepare();
  const nextUpgradeHandler = app.getUpgradeHandler();

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (parsedUrl.pathname === "/github/callback" || parsedUrl.pathname === "/github/manifest")
      return callback(res, parsedUrl.pathname === "/github/manifest");
    if (parsedUrl.pathname === "/github/setup")
      return setupCallback(res);
    if (isProxiedHttpPath(parsedUrl.pathname)) {
      proxyHttpRequest(req, res, parsedUrl.pathname, parsedUrl.search);
      return;
    }
    handle(req, res);
  });

  attachWsProxy(server, nextUpgradeHandler);

  server.listen(port, hostname, () => {
    // Log only non-sensitive endpoint configuration.
    console.info(
      `[tongqi-web] listening on port ${server.address().port} (mode: ${dev ? "dev" : "prod"})`
    );
  });
}

main().catch((err) => {
  console.error("[tongqi-web] failed to start");
  process.exit(1);
});
