import { callV1, TongqiApiError } from "./api.ts";
import type { Event, Response } from "./protocol.ts";
import { assertUrlHasNoSecrets } from "./redaction.ts";

export type SyncTransportState =
  | "idle"
  | "connecting"
  | "ws_live"
  | "reconnecting"
  | "polling_fallback"
  | "auth_lost"
  | "forbidden";

export interface SyncStatus {
  state: SyncTransportState;
  cursor: number;
  attempt: number;
  lastSyncedAt: string | null;
  detail: string;
}

export interface DedupeResult {
  merged: Event[];
  added: Event[];
  cursor: number;
}

/**
 * Pure cursor-based event deduplication & ordering (tolerates skipped cursors).
 */
export function mergeDedupedEvents(
  existing: readonly Event[],
  incoming: readonly Event[],
  currentCursor: number,
  maxItems = 200
): DedupeResult {
  const byCursor = new Map<number, Event>();
  for (const ev of existing) byCursor.set(ev.cursor, ev);

  const added: Event[] = [];
  let maxCursor = currentCursor;
  for (const ev of incoming) {
    if (ev.cursor > maxCursor) maxCursor = ev.cursor;
    if (!byCursor.has(ev.cursor)) {
      byCursor.set(ev.cursor, ev);
      added.push(ev);
    }
  }

  const merged = Array.from(byCursor.values())
    .sort((a, b) => a.cursor - b.cursor)
    .slice(-maxItems);

  return { merged, added, cursor: maxCursor };
}

export function hasStateChangingEvent(events: readonly Event[]): boolean {
  return events.some((ev) => ev.type !== "heartbeat");
}

export interface RealtimeClientOptions {
  projectId: string;
  token: string;
  initialCursor: number;
  wsUrl?: string;
  apiBaseUrl?: string;
  onStatusChange: (status: SyncStatus) => void;
  onEvents: (events: Event[], cursor: number) => void;
  onSnapshotNeeded: (reason: string) => void;
  onAuthLost: (reason: "UNAUTHENTICATED" | "FORBIDDEN") => void;
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
const FALLBACK_POLL_MS = 5000;

export class ProjectRealtimeClient {
  private readonly opts: RealtimeClientOptions;
  private ws: WebSocket | null = null;
  private stopped = false;
  private cursor: number;
  private seenCursors = new Set<number>();
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private catchUpInFlight = false;
  private lastSyncedAt: string | null = null;

  constructor(opts: RealtimeClientOptions) {
    this.opts = opts;
    this.cursor = opts.initialCursor;
  }

  start(): void {
    this.stopped = false;
    this.connectWebSocket();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close(1000, "client_stop");
        }
      } catch {
        // Ignore close errors
      }
    }
  }

  updateCursor(nextCursor: number): void {
    if (nextCursor > this.cursor) {
      this.cursor = nextCursor;
    }
  }

  async reconnectNow(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();
    this.attempt = 0;
    if (this.ws) {
      try {
        this.ws.close(1000, "manual_reconnect");
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    await this.catchUpViaHttp();
    if (!this.stopped) {
      this.connectWebSocket();
    }
  }

  private resolveWsUrl(): string {
    if (this.opts.wsUrl) {
      assertUrlHasNoSecrets(this.opts.wsUrl);
      return this.opts.wsUrl;
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/ws`;
    assertUrlHasNoSecrets(url);
    return url;
  }

  private emitStatus(state: SyncTransportState, detail: string): void {
    this.opts.onStatusChange({
      state,
      cursor: this.cursor,
      attempt: this.attempt,
      lastSyncedAt: this.lastSyncedAt,
      detail
    });
  }

  private connectWebSocket(): void {
    if (this.stopped) return;
    if (typeof WebSocket === "undefined") {
      this.startPollingFallback("当前环境不支持 WebSocket，已切换 HTTP 增量轮询");
      return;
    }

    const url = this.resolveWsUrl();
    this.emitStatus(
      this.attempt === 0 ? "connecting" : "reconnecting",
      this.attempt === 0 ? "正在连接实时流…" : `正在重连实时流（第 ${this.attempt} 次）…`
    );

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.scheduleReconnect("无法建立 WebSocket 连接");
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      if (this.stopped || this.ws !== socket) {
        socket.close(1000, "stale_socket");
        return;
      }
      // docs/v1.md §5: authenticate in first WS frame, NEVER in URL.
      socket.send(
        JSON.stringify({
          token: this.opts.token,
          projectId: this.opts.projectId,
          after: this.cursor
        })
      );

    };

    socket.onmessage = (event) => {
      if (this.stopped || this.ws !== socket) return;
      try {
        const payload = JSON.parse(String(event.data)) as Partial<Response<"get_updates">>;
        if (!Array.isArray(payload.events) || typeof payload.cursor !== "number") return;
        this.handleUpdatePage({
          events: payload.events,
          cursor: payload.cursor,
          more: Boolean(payload.more)
        });
        // Only a valid first page confirms project access, not the HTTP upgrade.
        this.stopPollingFallback();
        const wasReconnect = this.attempt > 0;
        this.attempt = 0;
        this.emitStatus("ws_live", "WebSocket 实时同步已连接");
        if (wasReconnect) this.opts.onSnapshotNeeded("ws_reconnected");
      } catch {
        // Ignore malformed frame
      }
    };

    socket.onerror = () => {
      // onclose will always follow and coordinate retry/auth handling.
    };

    socket.onclose = (ev) => {
      if (this.ws !== socket || this.stopped) return;
      this.ws = null;

      if (ev.code === 4401) {
        this.stopped = true;
        this.clearTimers();
        this.emitStatus("auth_lost", "凭据已失效（4401），已停止同步");
        this.opts.onAuthLost("UNAUTHENTICATED");
        return;
      }
      if (ev.code === 4403) {
        this.stopped = true;
        this.clearTimers();
        this.emitStatus("forbidden", "已失去该项目访问权限（4403）");
        this.opts.onAuthLost("FORBIDDEN");
        return;
      }

      this.scheduleReconnect(`实时连接断开（code ${ev.code || 1006}）`);
    };
  }

  private handleUpdatePage(page: Response<"get_updates">): void {
    this.lastSyncedAt = new Date().toISOString();
    const fresh: Event[] = [];
    for (const ev of page.events) {
      if (!this.seenCursors.has(ev.cursor)) {
        this.seenCursors.add(ev.cursor);
        fresh.push(ev);
      }
      if (ev.cursor > this.cursor) this.cursor = ev.cursor;
    }
    if (page.cursor > this.cursor) {
      this.cursor = page.cursor;
    }
    // Trim seen set if it grows large
    if (this.seenCursors.size > 2000) {
      const sorted = Array.from(this.seenCursors).sort((a, b) => a - b);
      this.seenCursors = new Set(sorted.slice(-1000));
    }

    if (fresh.length > 0) {
      this.opts.onEvents(fresh, this.cursor);
      if (hasStateChangingEvent(fresh)) {
        this.opts.onSnapshotNeeded("incremental_event");
      }
    }

    if (page.more) {
      void this.catchUpViaHttp();
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    this.attempt += 1;
    const baseDelay = BACKOFF_MS[Math.min(this.attempt - 1, BACKOFF_MS.length - 1)];
    const jitter = Math.floor(Math.random() * 400);

    if (this.attempt >= 2) {
      this.startPollingFallback(`${reason}，已启用 HTTP 增量降级并持续重连`);
    } else {
      this.emitStatus("reconnecting", `${reason}，将在 ${Math.ceil(baseDelay / 1000)} 秒后重连`);
    }

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        this.connectWebSocket();
      }
    }, baseDelay + jitter);
  }

  private startPollingFallback(detail: string): void {
    this.emitStatus("polling_fallback", detail);
    if (this.pollTimer) return;
    void this.catchUpViaHttp();
    this.pollTimer = setInterval(() => {
      if (!this.stopped) {
        void this.catchUpViaHttp();
      }
    }, FALLBACK_POLL_MS);
  }

  private stopPollingFallback(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPollingFallback();
  }

  async catchUpViaHttp(): Promise<void> {
    if (this.stopped || this.catchUpInFlight) return;
    this.catchUpInFlight = true;
    try {
      let guard = 0;
      let more = true;
      while (more && !this.stopped && guard < 20) {
        guard += 1;
        const page = await callV1(
          "get_updates",
          { projectId: this.opts.projectId, after: this.cursor },
          { token: this.opts.token, baseUrl: this.opts.apiBaseUrl }
        );
        const prevCursor = this.cursor;
        this.handleUpdatePage({ ...page, more: false });
        more = page.more && page.cursor > prevCursor;
      }
    } catch (err) {
      if (err instanceof TongqiApiError) {
        if (err.code === "UNAUTHENTICATED") {
          this.stopped = true;
          this.clearTimers();
          this.emitStatus("auth_lost", "凭据已失效（401）");
          this.opts.onAuthLost("UNAUTHENTICATED");
        } else if (err.code === "FORBIDDEN") {
          this.stopped = true;
          this.clearTimers();
          this.emitStatus("forbidden", "无项目访问权限（403）");
          this.opts.onAuthLost("FORBIDDEN");
        }
      }
    } finally {
      this.catchUpInFlight = false;
    }
  }
}
