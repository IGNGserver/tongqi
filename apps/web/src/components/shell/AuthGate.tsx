"use client";

import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { completeAccessModeOnboarding, type AccessMode } from "@/lib/access";
import { AccessModePicker } from "../AccessModePicker";
import { ThemeSwitcher } from "../ThemeSwitcher";
import { Button } from "@fluentui/react-components";
import { formatErrorForUser, generateUuid, callV1 } from "@/lib/api";
import { AppInitSkeleton } from "@/components/BentoSkeleton";
import { SetupView } from "@/components/SetupView";
import {
  clearAllCredentials,
  loadUserAuth,
  saveUserAuth,
  type StoredUserAuth
} from "@/lib/storage";
import { AuthorizedReposProvider, useAuthorizedRepos } from "@/lib/repos-context";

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
        <OnboardingGate>{children}</OnboardingGate>
      </AuthorizedReposProvider>
    </AuthContext.Provider>
  );
}

export function AuthGate({ children }: { children: React.ReactNode }) {
  const existing = useContext(AuthContext);
  if (existing) return <>{children}</>;
  return <AuthGateInner>{children}</AuthGateInner>;
}

function OnboardingGate({ children }: { children: React.ReactNode }) {
  const { session, accountDisabled, loading } = useAuthorizedRepos();
  if (!session && loading && !accountDisabled) return <main id="main-content"><AppInitSkeleton /></main>;
  if (!accountDisabled && session?.onboarding.required && session.capabilities.canCompleteOnboarding) {
    return <ChooseMode initial={session.hubAccessMode} />;
  }
  return <>{children}</>;
}

function ChooseMode({ initial }: { initial: AccessMode }) {
  const { auth, signOut } = useAuthSession();
  const { refreshAll } = useAuthorizedRepos();
  const [mode, setMode] = useState(initial);
  const [requestId, setRequestId] = useState(generateUuid);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setBusy(true);
    setError("");
    try {
      await completeAccessModeOnboarding(mode, requestId, { token: auth.token });
      await refreshAll(true);
    } catch (err) {
      setError(formatErrorForUser(err, [auth.token]));
      await refreshAll(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="main-content" className="tq-auth-wrap">
      <section className="tq-auth-card" data-testid="access-mode-onboarding">
        <div className="tq-row-between">
          <img src="/icon.svg" alt="同契" width={36} height={36} />
          <ThemeSwitcher compact />
        </div>
        <h1>选择站点访问模式</h1>
        <span>仅影响新登录账号与绑定资格，已有角色和名单会保留。</span>
        <AccessModePicker value={mode} disabled={busy} onChange={(next) => {
          setMode(next);
          setRequestId(generateUuid());
        }} />
        {error && <span role="alert">{error}</span>}
        <div className="tq-row-between">
          <Button appearance="subtle" disabled={busy} onClick={() => void signOut()}>退出登录</Button>
          <Button appearance="primary" disabled={busy} data-testid="access-mode-onboarding-submit"
            onClick={() => void submit()}>{busy ? "正在保存…" : "确认并进入工作台"}</Button>
        </div>
      </section>
    </main>
  );
}
