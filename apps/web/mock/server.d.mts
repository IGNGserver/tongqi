import type http from "node:http";
import type { WebSocketServer } from "ws";

export interface MockHubOptions {
  seedFixture?: boolean;
  autoJoinFixtureProject?: boolean;
  now?: () => number;
}

export interface MockHub {
  handleOp: (op: string, rawBody: unknown, authHeader?: string) => unknown;
  createHttpServer: () => { server: http.Server; wss: WebSocketServer };
  _testing: {
    seededProjectId: string | null;
    forceExpireSession: (projectId: string, sessionId: string) => void;
    setTaskChecks: (
      projectId: string,
      taskId: string,
      checks: "unknown" | "pending" | "passed" | "failed"
    ) => void;
    dropAllWebSockets: (code?: number) => void;
    revokeTokenForTest: (token: string, closeCode?: number) => void;
  };
}

export function createMockHub(options?: MockHubOptions): MockHub;
