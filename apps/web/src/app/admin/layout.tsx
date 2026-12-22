"use client";

import { useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";

import { TransferNotice } from "./TransferNotice";

// The owner-only page unmounts immediately after a successful transfer.
// Keep the result in memory just for the return to access settings.
export default function AdminLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [message, show] = useState("");
  useEffect(() => {
    if (pathname !== "/admin/access") show("");
  }, [pathname]);
  return <TransferNotice.Provider value={{ message, show }}>{children}</TransferNotice.Provider>;
}
