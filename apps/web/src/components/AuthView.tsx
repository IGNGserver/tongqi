"use client";

import { useEffect, useRef, useState } from "react";
import { Badge, Body1, Button, Caption1, Card, Title2 } from "@fluentui/react-components";
import { callV1 } from "@/lib/api";
import type { StoredUserAuth } from "@/lib/storage";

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
          if (!data.code) throw Error();
          onAuthenticated(await callV1("finish_github_login", { state, binding, code: data.code }));
        } catch {
          setMessage("登录未完成，请核对本站邀请和 GitHub 账号后重新授权。");
        } finally {
          setBusy(false);
        }
      };
      setUrl(authorizeUrl);
      if (popup) popup.location.replace(authorizeUrl);
    } catch {
      popup?.close();
      setMessage("暂时无法开始登录，请联系中枢管理员检查 GitHub App 和回调地址。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main
      id="main-content"
      style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24 }}
    >
      <Card style={{ maxWidth: 440, padding: 28, gap: 16 }}>
        <Badge appearance="tint" color="brand">
          多项目协作看板
        </Badge>
        <Title2 as="h1">登录同契</Title2>
        <Body1>
          本站仅限受邀成员。使用自己的 GitHub 账号登录，访问已获本站批准且你具有分诊或更高权限的仓库。
        </Body1>
        {message && <Body1 role="status">{message}</Body1>}
        <Button appearance="primary" size="large" disabled={busy} onClick={() => void login()}>
          {busy ? "正在验证…" : url ? "重新开始登录" : "使用 GitHub 登录"}
        </Button>
        {url && (
          <a href={url} target="_blank" rel="noopener noreferrer">
            未打开新窗口？继续在 GitHub 授权
          </a>
        )}
        <Caption1>授权后回到这个标签页。登录凭据只保存在本次标签页会话中。</Caption1>
      </Card>
    </main>
  );
}
