"use client";

import { useEffect, useRef, useState } from "react";
import { Body1, Button, Caption1, Title2 } from "@fluentui/react-components";
import {
  BranchFork24Regular,
  Info20Regular,
  LockClosed20Regular,
  Open16Regular
} from "@fluentui/react-icons";
import { callV1, formatErrorForUser } from "@/lib/api";
import type { StoredUserAuth } from "@/lib/storage";
import { ThemeSwitcher } from "./ThemeSwitcher";

interface AuthViewProps {
  notice?: string | null;
  onAuthenticated: (auth: StoredUserAuth) => void;
}

export function AuthView({ notice, onAuthenticated }: AuthViewProps) {
  const [message, setMessage] = useState(notice);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const cancel = useRef(() => {});
  useEffect(() => () => cancel.current(), []);

  async function login() {
    cancel.current();
    setBusy(true);
    setMessage(null);
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    try {
      const { state, binding, authorizeUrl } = await callV1("start_github_login", {});
      const auth = new URL(authorizeUrl);
      if (
        auth.origin !== "https://github.com" ||
        auth.pathname !== "/login/oauth/authorize" ||
        auth.searchParams.get("state") !== state ||
        auth.searchParams.get("redirect_uri") !== location.origin + "/github/callback"
      )
        throw Error();
      const channel = new BroadcastChannel("tongqi.github." + state);
      const timeout = setTimeout(() => {
        cancel.current();
        setMessage("授权已超时，请重新登录。");
      }, 300000);
      cancel.current = () => {
        clearTimeout(timeout);
        channel.close();
        setUrl("");
      };
      channel.onmessage = async ({ data }) => {
        if (data?.state !== state) return;
        cancel.current();
        setBusy(true);
        try {
          if (!data.code) throw Error("未收到 GitHub 授权码，请重新登录。");
          onAuthenticated(await callV1("finish_github_login", { state, binding, code: data.code }));
        } catch (err) {
          setMessage(formatErrorForUser(err) || "登录未完成，请重新发起 GitHub 授权。");
        } finally {
          setBusy(false);
        }
      };
      setUrl(authorizeUrl);
      if (popup) popup.location.replace(authorizeUrl);
    } catch {
      popup?.close();
      setMessage("暂时无法发起登录，请联系站点管理员检查 GitHub 应用设置。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="main-content" className="tq-auth-wrap">
      <div
        className="tq-auth-card"
        style={{
          width: "min(100%, 440px)",
          padding: "clamp(24px, 4vw, 32px)",
          display: "grid",
          gap: 18
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap"
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              color: "var(--tq-text)"
            }}
          >
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: 12,
                background: "var(--tq-accent-soft)",
                color: "var(--tq-accent)",
                display: "grid",
                placeItems: "center",
                flexShrink: 0
              }}
              aria-hidden="true"
            >
              <BranchFork24Regular />
            </div>
            <span style={{ fontSize: 17, fontWeight: 600, letterSpacing: "-0.01em" }}>同契</span>
          </div>
          <ThemeSwitcher compact />
        </div>

        <div style={{ display: "grid", gap: 10 }}>
          <span className="tq-pill tq-pill-brand" style={{ width: "fit-content" }}>
            多项目协作看板
          </span>
          <Title2 as="h1" style={{ margin: 0, color: "var(--tq-text)" }}>
            登录同契
          </Title2>
          <Body1 className="tq-secondary" style={{ lineHeight: 1.65 }}>
            使用 GitHub 账号登录同契，进入你的工作台查看已授权的协作仓库。
          </Body1>
        </div>

        {message && (
          <div
            role="status"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "10px 12px",
              borderRadius: "var(--tq-radius-inner)",
              background: "var(--tq-pill-warning-bg)",
              color: "var(--tq-pill-warning-fg)",
              fontSize: 13.5,
              lineHeight: 1.5
            }}
          >
            <Info20Regular aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{message}</span>
          </div>
        )}

        <div style={{ display: "grid", gap: 10 }}>
          <Button
            appearance="primary"
            size="large"
            data-testid="github-login-btn"
            disabled={busy}
            onClick={() => void login()}
          >
            {busy ? "正在验证…" : url ? "重新开始登录" : "使用 GitHub 登录"}
          </Button>
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                fontSize: 13,
                fontWeight: 500,
                color: "var(--tq-accent-text)",
                textDecoration: "none",
                padding: "4px 0"
              }}
            >
              未打开新窗口？继续在 GitHub 授权
              <Open16Regular aria-hidden="true" />
            </a>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 8,
            paddingTop: 12,
            borderTop: "1px solid var(--tq-border)",
            color: "var(--tq-text-muted)"
          }}
        >
          <LockClosed20Regular
            aria-hidden="true"
            style={{ width: 16, height: 16, flexShrink: 0, marginTop: 2 }}
          />
          <Caption1 style={{ lineHeight: 1.5 }}>
            授权完成后会自动回到这里。关闭标签页后需要重新登录。
          </Caption1>
        </div>
      </div>
    </main>
  );
}
