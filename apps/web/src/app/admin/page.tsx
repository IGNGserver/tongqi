"use client";

import React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { AuthGate, useAuthSession } from "@/components/shell/AuthGate";
import { AppFrame } from "@/components/shell/AppFrame";
import { SiteAdminPanel } from "@/components/SiteAdminPanel";
import { useAuthorizedRepos } from "@/lib/repos-context";

const ADMIN_NAV = [
  { href: "/admin", label: "站点概览" },
  { href: "/admin/users", label: "用户与角色" },
  { href: "/admin/access", label: "访问模式" },
  { href: "/admin/audit", label: "审计与迁移" },
  { href: "/admin/system", label: "系统设置" }
];

function AdminContent() {
  const pathname = usePathname();
  const { auth } = useAuthSession();
  const { session, refreshAll } = useAuthorizedRepos();

  return (
    <AppFrame>
      <div className="tq-standalone-page tq-stack-md">
        <nav className="tq-repo-tabs" aria-label="站点管理导航">
          {ADMIN_NAV.map((item) => {
            const active = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`tq-repo-tab${active ? " is-active" : ""}`}
                aria-current={active ? "page" : undefined}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>

        <SiteAdminPanel
          token={auth.token}
          session={session}
          onSessionRefresh={() => refreshAll(true)}
        />
      </div>
    </AppFrame>
  );
}

export default function AdminPage() {
  return (
    <AuthGate>
      <AdminContent />
    </AuthGate>
  );
}
