"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  listAuthorizedRepos,
  listMyRepos,
  getSession,
  updateRepoPrefs as apiUpdateRepoPrefs,
  type AuthorizedRepo,
  type RepoPrefs,
  type RestResponse,
  type SessionInfo
} from "@/lib/access";
import { formatErrorForUser, TongqiApiError } from "@/lib/api";
import type { Project } from "@/lib/protocol";

const MAX_REPO_PAGES = 20;

export interface AuthorizedReposState {
  session: SessionInfo | null;
  repos: AuthorizedRepo[];
  /** Unified project list derived strictly from `repos` so header/sidebar/home never diverge. */
  projects: Project[];
  staleRepoCount: number;
  emptyState: RestResponse<"repos">["emptyState"] | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  accountDisabled: boolean;
  hasManagedRepos: boolean;
  lastSyncedAt: number | null;
  refreshAll: (silent?: boolean) => Promise<void>;
  refreshRepos: (silent?: boolean) => Promise<void>;
  refreshSession: () => Promise<void>;
  findRepoByFullName: (owner: string, repo: string) => AuthorizedRepo | undefined;
  updateRepoPrefs: (projectId: string, patch: Partial<RepoPrefs>) => Promise<RepoPrefs>;
}

function sortRepos(list: AuthorizedRepo[]): AuthorizedRepo[] {
  return [...list].sort((a, b) => {
    const pinDiff = Number(Boolean(b.prefs?.pinned)) - Number(Boolean(a.prefs?.pinned));
    if (pinDiff !== 0) return pinDiff;
    return a.fullName.localeCompare(b.fullName);
  });
}

const AuthorizedReposContext = createContext<AuthorizedReposState | null>(null);

function relationToProjectRole(repo: AuthorizedRepo): Project["role"] {
  const rel = repo.hubAccess.relation;
  if (rel === "owner" || rel === "admin" || rel === "developer" || rel === "observer") {
    return rel;
  }
  return "developer";
}

interface AuthorizedReposProviderProps {
  token: string;
  onAuthExpired: (reason: string) => void;
  children: React.ReactNode;
}

export function AuthorizedReposProvider({
  token,
  onAuthExpired,
  children
}: AuthorizedReposProviderProps) {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [repos, setRepos] = useState<AuthorizedRepo[]>([]);
  const [staleRepoCount, setStaleRepoCount] = useState(0);
  const [emptyState, setEmptyState] = useState<RestResponse<"repos">["emptyState"] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accountDisabled, setAccountDisabled] = useState(false);
  const [hasManagedRepos, setHasManagedRepos] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const activeTokenRef = useRef(token);
  activeTokenRef.current = token;

  const refreshSession = useCallback(async () => {
    try {
      const info = await getSession({ token });
      if (activeTokenRef.current !== token) return;
      setSession(info);
      if (info.user.hubRole === "guest") {
        listMyRepos({ limit: 1 }, { token })
          .then((res) => {
            if (activeTokenRef.current === token) {
              setHasManagedRepos(res.repos.length > 0);
            }
          })
          .catch(() => {
            if (activeTokenRef.current === token) setHasManagedRepos(false);
          });
      } else {
        setHasManagedRepos(true);
      }
    } catch (err) {
      if (activeTokenRef.current !== token) return;
      if (err instanceof TongqiApiError && err.code === "ACCOUNT_DISABLED") {
        setAccountDisabled(true);
        return;
      }
      if (err instanceof TongqiApiError && err.code === "UNAUTHENTICATED") {
        onAuthExpired("登录已过期，请重新登录。");
      }
    }
  }, [token, onAuthExpired]);

  const refreshRepos = useCallback(
    async (silent = false) => {
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const collected: AuthorizedRepo[] = [];
        let cursor: string | undefined;
        let lastEmpty: RestResponse<"repos">["emptyState"] | null = null;
        let lastStaleCount = 0;

        for (let pageIdx = 0; pageIdx < MAX_REPO_PAGES; pageIdx += 1) {
          const res = await listAuthorizedRepos(
            { limit: 100, ...(cursor ? { cursor } : {}) },
            { token }
          );
          if (activeTokenRef.current !== token) return;
          collected.push(...res.repos);
          lastEmpty = res.emptyState;
          if (typeof res.staleRepoCount === "number") {
            lastStaleCount = res.staleRepoCount;
          }
          if (!res.nextCursor) break;
          cursor = res.nextCursor;
        }

        // Deduplicate by projectId and sort pinned first, then alphabetically by fullName
        const deduped = sortRepos(Array.from(new Map(collected.map((r) => [r.projectId, r])).values()));
        setRepos(deduped);
        setStaleRepoCount(lastStaleCount);
        setEmptyState(lastEmpty);
        setLastSyncedAt(Date.now());
      } catch (err) {
        if (activeTokenRef.current !== token) return;
        if (err instanceof TongqiApiError && err.code === "ACCOUNT_DISABLED") {
          setAccountDisabled(true);
          return;
        }
        if (err instanceof TongqiApiError && err.code === "UNAUTHENTICATED") {
          onAuthExpired("登录已过期，请重新登录。");
          return;
        }
        setError(formatErrorForUser(err, [token]));
      } finally {
        if (activeTokenRef.current === token) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [token, onAuthExpired]
  );

  const refreshAll = useCallback(
    async (silent = false) => {
      await Promise.all([refreshSession(), refreshRepos(silent)]);
    },
    [refreshSession, refreshRepos]
  );

  useEffect(() => {
    void refreshAll(false);
    const timer = setInterval(() => void refreshRepos(true), 60_000);
    return () => clearInterval(timer);
  }, [refreshAll, refreshRepos]);

  const projects = useMemo<Project[]>(
    () =>
      repos.map((r) => ({
        projectId: r.projectId,
        name: r.fullName,
        role: relationToProjectRole(r)
      })),
    [repos]
  );

  const findRepoByFullName = useCallback(
    (owner: string, repo: string) => {
      const target = `${decodeURIComponent(owner)}/${decodeURIComponent(repo)}`.toLowerCase();
      return repos.find((r) => r.fullName.toLowerCase() === target);
    },
    [repos]
  );

  const updateRepoPrefs = useCallback(
    async (projectId: string, patch: Partial<RepoPrefs>): Promise<RepoPrefs> => {
      let previous: RepoPrefs | undefined;
      let optimistic: RepoPrefs = { pinned: false, remark: "" };

      setRepos((prev) =>
        sortRepos(
          prev.map((r) => {
            if (r.projectId !== projectId) return r;
            previous = r.prefs ?? { pinned: false, remark: "" };
            optimistic = {
              pinned: patch.pinned ?? previous.pinned,
              remark: patch.remark !== undefined ? patch.remark.trim() : previous.remark
            };
            return { ...r, prefs: optimistic };
          })
        )
      );

      try {
        const res = await apiUpdateRepoPrefs(projectId, patch, { token });
        if (activeTokenRef.current === token) {
          const saved: RepoPrefs = { pinned: res.pinned, remark: res.remark };
          setRepos((prev) =>
            sortRepos(
              prev.map((r) => (r.projectId === projectId ? { ...r, prefs: saved } : r))
            )
          );
          return saved;
        }
        return optimistic;
      } catch (err) {
        if (activeTokenRef.current === token && previous) {
          const rollback = previous;
          setRepos((prev) =>
            sortRepos(
              prev.map((r) => (r.projectId === projectId ? { ...r, prefs: rollback } : r))
            )
          );
        }
        throw err;
      }
    },
    [token]
  );

  const value = useMemo<AuthorizedReposState>(
    () => ({
      session,
      repos,
      projects,
      staleRepoCount,
      emptyState,
      loading,
      refreshing,
      error,
      accountDisabled,
      hasManagedRepos,
      lastSyncedAt,
      refreshAll,
      refreshRepos,
      refreshSession,
      findRepoByFullName,
      updateRepoPrefs
    }),
    [
      session,
      repos,
      projects,
      staleRepoCount,
      emptyState,
      loading,
      refreshing,
      error,
      accountDisabled,
      hasManagedRepos,
      lastSyncedAt,
      refreshAll,
      refreshRepos,
      refreshSession,
      findRepoByFullName,
      updateRepoPrefs
    ]
  );

  return (
    <AuthorizedReposContext.Provider value={value}>{children}</AuthorizedReposContext.Provider>
  );
}

export function useAuthorizedRepos(): AuthorizedReposState {
  const ctx = useContext(AuthorizedReposContext);
  if (!ctx) {
    throw new Error("useAuthorizedRepos must be used within AuthorizedReposProvider");
  }
  return ctx;
}
