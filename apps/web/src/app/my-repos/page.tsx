"use client";

import React from "react";
import { AuthGate, useAuthSession } from "@/components/shell/AuthGate";
import { AppFrame } from "@/components/shell/AppFrame";
import { MyReposPanel } from "@/components/MyReposPanel";
import { useAuthorizedRepos } from "@/lib/repos-context";

function MyReposContent() {
  const { auth } = useAuthSession();
  const { session, refreshAll } = useAuthorizedRepos();
  return (
    <AppFrame>
      <div className="tq-standalone-page">
        <MyReposPanel
          token={auth.token}
          session={session}
          onReposChanged={() => refreshAll(true)}
        />
      </div>
    </AppFrame>
  );
}

export default function MyReposPage() {
  return (
    <AuthGate>
      <MyReposContent />
    </AuthGate>
  );
}
