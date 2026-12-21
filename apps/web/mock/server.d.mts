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
    setHubMode: (mode: "public" | "approval" | "private", onboardingComplete?: boolean) => void;
    setHubMemberRole: (
      userId: string,
      hubRole: "guest" | "user" | "hub_admin" | "owner",
      enabled?: boolean
    ) => { userId: string; githubId: number; login: string | null; hubRole: string; enabled: boolean };
    getHubMember: (userId: string) => unknown;
    setRepoPolicy: (
      projectId: string,
      minRole: "whitelist_only" | "guest" | "user" | "hub_admin" | "owner"
    ) => void;
    addRepoListEntry: (
      projectId: string,
      listKind: "whitelist" | "blacklist",
      githubId: number
    ) => void;
    issueUserToken: (
      username: string,
      hubRole: "guest" | "user" | "hub_admin" | "owner",
      enabled?: boolean
    ) => { token: string; userId: string; username: string; githubId: number };
  };
}

export function createMockHub(options?: MockHubOptions): MockHub;
