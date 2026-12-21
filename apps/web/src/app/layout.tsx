import type { Metadata, Viewport } from "next";
import { FluentProviderShell } from "@/components/FluentProviderShell";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import "./globals.css";
import "./redesign.css";

export const metadata: Metadata = {
  title: "同契 · Tongqi — 多项目 AI 协作看板",
  description:
    "多项目 AI 协作看板：随时查看团队成员、在线设备、任务进展、改动冲突与协作结论。"
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <FluentProviderShell>{children}</FluentProviderShell>
      </body>
    </html>
  );
}
