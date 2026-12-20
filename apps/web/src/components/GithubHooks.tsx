"use client";
import { useEffect, useState } from "react";
import {
  Badge,
  Body1,
  Button,
  Caption1,
  MessageBar,
  MessageBarBody,
  Subtitle2
} from "@fluentui/react-components";
import { EyeOff20Regular, Key20Regular, Link20Regular } from "@fluentui/react-icons";
import { callV1, generateUuid } from "@/lib/api";
import type { Response } from "@/lib/protocol";

export function GithubHooks({
  token,
  projectId,
  repos,
}: {
  token: string;
  projectId: string;
  repos: string[];
}) {
  const [list, setList] = useState<Response<"list_webhooks">>();
  const [issued, setIssued] = useState<Response<"issue_webhook">>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    callV1("list_webhooks", { projectId }, { token, signal: controller.signal })
      .then(setList)
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [projectId, token]);
  async function change(repo: string, hookId?: string) {
    setBusy(true);
    setError(false);
    setIssued(undefined);
    try {
      if (hookId) await callV1("revoke_webhook", { projectId, hookId, requestId: generateUuid() }, { token });
      else setIssued(await callV1("issue_webhook", { projectId, repo }, { token }));
      setList(await callV1("list_webhooks", { projectId }, { token }));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 12, overflowWrap: "anywhere" }}>
      <div
        className="tq-section-head"
        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <Link20Regular style={{ color: "var(--tq-accent)" }} />
          <Subtitle2 as="h2">GitHub Webhook</Subtitle2>
        </div>
        {list ? (
          <Badge appearance="tint" color={list.enabled ? "success" : "subtle"}>
            {list.enabled ? "已启用签发" : "未配置密钥"}
          </Badge>
        ) : null}
      </div>

      {error ? (
        <MessageBar intent="error" role="alert">
          <MessageBarBody>无法更新 Webhook，请刷新确认状态和管理员权限。</MessageBarBody>
        </MessageBar>
      ) : null}

      {list && !list.enabled ? (
        <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
          服务端未配置 Webhook 签发密钥。
        </Caption1>
      ) : null}

      {list && repos.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {repos.map((repo) => {
            const hook = list.hooks.find((h) => h.repo === repo);
            return (
              <div
                key={repo}
                className="tq-inner-surface"
                style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8, overflowWrap: "anywhere" }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <Body1 className="mono" style={{ fontWeight: 600 }}>
                    {repo}
                  </Body1>
                  <Badge appearance="tint" color={hook ? "success" : "subtle"}>
                    {hook ? "已签发" : "未签发"}
                  </Badge>
                </div>
                {hook ? (
                  <code
                    className="mono tq-tabular"
                    style={{
                      display: "block",
                      padding: "6px 10px",
                      borderRadius: 8,
                      background: "var(--tq-surface, var(--colorNeutralBackground1))",
                      border: "1px solid var(--tq-border, var(--colorNeutralStroke2))"
                    }}
                  >
                    {window.location.origin}/hooks/github/{hook.hookId}
                  </code>
                ) : null}
                <div>
                  <Button
                    size="small"
                    appearance={hook ? "outline" : "primary"}
                    disabled={busy || (!list.enabled && !hook)}
                    onClick={() => void change(repo, hook?.hookId)}
                  >
                    {hook ? "撤销 Webhook" : "签发 Webhook"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {issued ? (
        <div
          className="tq-inner-surface"
          style={{
            padding: 12,
            display: "flex",
            flexDirection: "column",
            gap: 8,
            overflowWrap: "anywhere",
            borderColor: "var(--tq-pill-warning-fg, var(--colorPaletteDarkOrangeBorderActive))"
          }}
        >
          <MessageBar intent="warning">
            <MessageBarBody>
              在 <strong className="mono">{issued.repo}</strong> 的 Webhook 设置中选择 JSON，将下列一次性密钥填入 Secret。
            </MessageBarBody>
          </MessageBar>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
              padding: "8px 10px",
              borderRadius: 8,
              background: "var(--tq-surface, var(--colorNeutralBackground1))",
              border: "1px solid var(--tq-border, var(--colorNeutralStroke2))"
            }}
          >
            <Key20Regular style={{ color: "var(--tq-pill-warning-fg, var(--colorPaletteDarkOrangeForeground1))", flexShrink: 0 }} />
            <code className="mono tq-tabular" data-testid="hook-secret" style={{ flex: 1 }}>
              {issued.secret}
            </code>
          </div>
          <div>
            <Button size="small" appearance="secondary" icon={<EyeOff20Regular />} onClick={() => setIssued(undefined)}>
              隐藏 Webhook 密钥
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
