"use client";

import { useEffect, useState } from "react";
import {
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
  repos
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
    <section className="tq-stack-sm" style={{ gap: 12, overflowWrap: "anywhere" }}>
      <div className="tq-row-between">
        <div className="tq-row">
          <Link20Regular style={{ color: "var(--tq-accent)" }} />
          <Subtitle2 as="h2">GitHub Webhook</Subtitle2>
        </div>
        {list ? (
          <span className={`tq-pill ${list.enabled ? "tq-pill-success" : "tq-pill-neutral"}`}>
            {list.enabled ? "已启用" : "服务端未启用"}
          </span>
        ) : null}
      </div>

      {error ? (
        <MessageBar intent="error" role="alert">
          <MessageBarBody>暂时无法更新 Webhook，请刷新确认状态和管理员权限。</MessageBarBody>
        </MessageBar>
      ) : null}

      {list && !list.enabled ? (
        <Caption1 className="tq-muted">
          当前服务端未启用 Webhook 功能。
        </Caption1>
      ) : null}

      {list && repos.length > 0 ? (
        <div className="tq-stack-sm">
          {repos.map((repo) => {
            const hook = list.hooks.find((h) => h.repo === repo);
            return (
              <div
                key={repo}
                className="tq-inner-surface tq-stack-xs"
                style={{ padding: 12, gap: 8, overflowWrap: "anywhere" }}
              >
                <div className="tq-row-between">
                  <Body1 className="mono" style={{ fontWeight: 600 }}>
                    {repo}
                  </Body1>
                  <span className={`tq-pill ${hook ? "tq-pill-success" : "tq-pill-neutral"}`}>
                    {hook ? "已开启" : "未开启"}
                  </span>
                </div>
                {hook ? (
                  <code className="mono tq-tabular tq-code-box" style={{ padding: "6px 10px" }}>
                    {window.location.origin}/hooks/github/{hook.hookId}
                  </code>
                ) : null}
                <div>
                  <Button
                    size="small"
                    appearance="outline"
                    data-testid="webhook-toggle-btn"
                    disabled={busy || (!list.enabled && !hook)}
                    onClick={() => void change(repo, hook?.hookId)}
                  >
                    {hook ? "停用" : "开启 Webhook"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {issued ? (
        <div
          className="tq-inner-surface tq-stack-xs"
          style={{
            padding: 12,
            gap: 8,
            overflowWrap: "anywhere",
            borderColor: "var(--tq-pill-warning-fg)"
          }}
        >
          <MessageBar intent="warning">
            <MessageBarBody>
              在 <strong className="mono">{issued.repo}</strong> 的 Webhook 设置中选择 JSON，将下列一次性密钥填入 Secret。
            </MessageBarBody>
          </MessageBar>
          <div className="tq-code-box tq-row" style={{ gap: 8, padding: "8px 10px" }}>
            <Key20Regular style={{ color: "var(--tq-pill-warning-fg)", flexShrink: 0 }} />
            <code className="mono tq-tabular" data-testid="hook-secret" style={{ flex: 1 }}>
              {issued.secret}
            </code>
          </div>
          <div>
            <Button
              size="small"
              appearance="outline"
              data-testid="webhook-hide-secret-btn"
              icon={<EyeOff20Regular />}
              onClick={() => setIssued(undefined)}
            >
              隐藏密钥
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
