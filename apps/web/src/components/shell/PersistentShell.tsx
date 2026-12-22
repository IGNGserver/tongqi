"use client";

import React, { useMemo } from "react";
import { usePathname } from "next/navigation";
import { AuthGate } from "./AuthGate";
import { AppFrame } from "./AppFrame";
import { RepoSidebar } from "./RepoSidebar";

function parseActiveRepoFromPath(pathname: string): string | undefined {
  if (!pathname.startsWith("/r/")) return undefined;
  const parts = pathname.slice(3).split("/").filter(Boolean);
  if (parts.length < 2) return undefined;
  try {
    return `${decodeURIComponent(parts[0])}/${decodeURIComponent(parts[1])}`;
  } catch {
    return `${parts[0]}/${parts[1]}`;
  }
}

export function PersistentShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "/";
  const isAuthPage = pathname === "/login" || pathname === "/setup";
  const showRepoSidebar = pathname === "/" || pathname.startsWith("/r/");
  const activeFullName = useMemo(() => parseActiveRepoFromPath(pathname), [pathname]);

  if (isAuthPage) {
    return <>{children}</>;
  }

  return (
    <AuthGate>
      <AppFrame leftSidebar={showRepoSidebar ? <RepoSidebar activeFullName={activeFullName} /> : undefined}>
        {children}
      </AppFrame>
    </AuthGate>
  );
}
