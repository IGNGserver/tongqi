"use client";

import React, { useContext } from "react";
import { TransferNotice } from "./TransferNotice";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useNarrow } from "@/components/shell/useNarrow";
import { Button, Popover, PopoverSurface, PopoverTrigger } from "@fluentui/react-components";
import { AuthGate, useAuthSession } from "@/components/shell/AuthGate";
import { AppFrame } from "@/components/shell/AppFrame";
import { SiteAdminPanel } from "@/components/SiteAdminPanel";
import { useAuthorizedRepos } from "@/lib/repos-context";

const ADMIN_NAV = [
  { href: "/admin", id: "overview", label: "站点概览" },
  { href: "/admin/users", id: "users", label: "用户与角色" },
  { href: "/admin/access", id: "mode", label: "访问模式" },
  { href: "/admin/audit", id: "migration", label: "迁移与对账" },
  { href: "/admin/system", id: "owner", label: "站长设置" }
] as const;

function AdminContent() {
  const pathname = usePathname();
  const { auth } = useAuthSession();
  const { session, refreshAll } = useAuthorizedRepos();

  const transfer = useContext(TransferNotice);
  const mobile = useNarrow();
  const tab = ADMIN_NAV.find(item => item.href === pathname)?.id ?? "overview";
  const available = ADMIN_NAV.filter(item => item.id !== "owner" || session?.capabilities.canManageSettings);

  const navigation = (
    <nav className={mobile ? "tq-stack-xs" : "tq-repo-tabs"} aria-label="站点管理导航">
      {available.map((item) => {
        const active = pathname === item.href;
        return (
          <Link
            key={item.href}
            data-testid={`site-tab-${item.id}`}
            href={item.href}
            className={`tq-repo-tab${active ? " is-active" : ""}`}
            aria-current={active ? "page" : undefined}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );

  return (
    <AppFrame>
      <div className="tq-standalone-page tq-stack-md">
        <h1>站点管理</h1>
        {session?.capabilities.canManageSite && (mobile ? (
          <Popover>
            <PopoverTrigger disableButtonEnhancement>
              <Button data-testid="admin-section-trigger">{available.find(item => item.id === tab)?.label ?? "站点概览"} ▾</Button>
            </PopoverTrigger>
            <PopoverSurface>{navigation}</PopoverSurface>
          </Popover>
        ) : navigation)}

        {tab === "mode" && transfer?.message && session?.capabilities.canManageSite && (
          <div className="tq-callout tq-callout-success tq-row-between" role="status">
            {transfer.message}
            <Button appearance="subtle" onClick={() => transfer.show("")}>关闭</Button>
          </div>
        )}
        <SiteAdminPanel tab={tab} key={tab}
          onTransfer={transfer?.show}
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
