"use client";

import React from "react";
import { useRouter } from "next/navigation";
import { AuthGate, useAuthSession } from "@/components/shell/AuthGate";
import { AppFrame } from "@/components/shell/AppFrame";
import { UsageSettingsPanel } from "@/components/UsageSettingsPanel";
import { useAuthorizedRepos } from "@/lib/repos-context";
import { repoBasePath } from "@/lib/routes";

function SettingsContent() {
  const router = useRouter();
  const { auth } = useAuthSession();
  const { repos } = useAuthorizedRepos();
  return (
    <AppFrame>
      <div className="tq-standalone-page">
        <UsageSettingsPanel
          token={auth.token}
          onSelectProject={(projectId) => {
            const repo = repos.find((r) => r.projectId === projectId);
            if (repo) router.push(repoBasePath(repo.fullName));
          }}
          onNavigate={(section) => {
            if (section === "my-repos") router.push("/my-repos");
            else if (section === "site-admin") router.push("/admin");
            else router.push("/");
          }}
        />
      </div>
    </AppFrame>
  );
}

export default function SettingsPage() {
  return (
    <AuthGate>
      <SettingsContent />
    </AuthGate>
  );
}
