import type { Metadata, Viewport } from "next";
import { FluentProviderShell } from "@/components/FluentProviderShell";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import "./globals.css";

export const metadata: Metadata = {
  title: "同契 · Tongqi — 多项目 AI 协作看板",
  description:
    "自托管多项目 AI 协作中枢面板：查看成员、设备/Harness 会话、分支与 PR、计划与实际改动范围、冲突严重度、依赖与交接记录。"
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
