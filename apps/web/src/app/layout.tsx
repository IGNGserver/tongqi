import type { Metadata, Viewport } from "next";
import { FluentProviderShell } from "@/components/FluentProviderShell";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import "./globals.css";
import "./redesign.css";

export const metadata: Metadata = {
  title: "同契 · Tongqi — 多项目 AI 协作看板",
  description:
    "多项目 AI 协作看板：随时查看团队成员、在线设备、任务进展、改动冲突与协作结论。",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "16x16 32x32 48x48" },
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" }
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }]
  }
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0D0F18" }
  ]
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
