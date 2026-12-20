"use client";

import React, { useEffect, useState } from "react";
import { callV1 } from "@/lib/api";
import { AppInitSkeleton } from "@/components/BentoSkeleton";
import { SetupView } from "@/components/SetupView";
import { WorkspaceShell } from "@/components/WorkspaceShell";
import {
  clearAllCredentials,
  loadUserAuth,
  saveUserAuth,
  type StoredUserAuth
} from "@/lib/storage";

export default function HomePage() {
  const [hydrated, setHydrated] = useState(false);
  const [auth, setAuth] = useState<StoredUserAuth | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  useEffect(() => {
    setAuth(loadUserAuth());
    setHydrated(true);
  }, []);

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
    <WorkspaceShell
      auth={auth}
      onAuthExpired={(reason) => {
        clearAllCredentials();
        setAuth(null);
        setAuthNotice(reason);
      }}
      onSignOut={async () => {
        let notice = "已退出登录。";
        try {
          await callV1("logout", {}, { token: auth.token, signal: AbortSignal.timeout(5000) });
        } catch {
          notice = "已退出当前浏览器（暂未确认服务端状态）。";
        }
        clearAllCredentials();
        setAuth(null);
        setAuthNotice(notice);
      }}
    />
  );
}
