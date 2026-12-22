"use client";

import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { callV1 } from "@/lib/api";
import { AppInitSkeleton } from "@/components/BentoSkeleton";
import { SetupView } from "@/components/SetupView";
import {
  clearAllCredentials,
  loadUserAuth,
  saveUserAuth,
  type StoredUserAuth
} from "@/lib/storage";
import { AuthorizedReposProvider } from "@/lib/repos-context";

interface AuthContextValue {
  auth: StoredUserAuth;
  signOut: () => Promise<void>;
  onAuthExpired: (reason: string) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuthSession(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuthSession must be used inside AuthGate");
  }
  return ctx;
}

function AuthGateInner({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [hydrated, setHydrated] = useState(false);
  const [auth, setAuth] = useState<StoredUserAuth | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  useEffect(() => {
    setAuth(loadUserAuth());
    setHydrated(true);
  }, []);

  const onAuthExpired = useCallback(
    (reason: string) => {
      clearAllCredentials();
      setAuth(null);
      setAuthNotice(reason);
      router.replace("/login");
    },
    [router]
  );

  const signOut = useCallback(async () => {
    if (!auth) return;
    let notice = "已退出登录。";
    try {
      await callV1("logout", {}, { token: auth.token, signal: AbortSignal.timeout(5000) });
    } catch {
      notice = "已退出当前浏览器（暂未确认服务端状态）。";
    }
    clearAllCredentials();
    setAuth(null);
    setAuthNotice(notice);
    router.replace("/login");
  }, [auth, router]);

  if (!hydrated) {
    return (
      <main id="main-content">
        <AppInitSkeleton />
      </main>
    );
  }

  if (!auth) {
    return (
      <SetupView
        notice={authNotice}
        onAuthenticated={(nextAuth) => {
          saveUserAuth(nextAuth);
          setAuthNotice(null);
          setAuth(nextAuth);
        }}
      />
    );
  }

  return (
    <AuthContext.Provider value={{ auth, signOut, onAuthExpired }}>
      <AuthorizedReposProvider token={auth.token} onAuthExpired={onAuthExpired}>
        {children}
      </AuthorizedReposProvider>
    </AuthContext.Provider>
  );
}

export function AuthGate({ children }: { children: React.ReactNode }) {
  const existing = useContext(AuthContext);
  if (existing) return <>{children}</>;
  return <AuthGateInner>{children}</AuthGateInner>;
}
