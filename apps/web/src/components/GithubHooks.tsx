"use client";
import { useEffect, useState } from "react";
import { Body1, Button, Caption1, Subtitle2 } from "@fluentui/react-components";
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
    <>
      <Subtitle2 as="h2">GitHub Webhook</Subtitle2>
      {error && <Body1 role="alert">无法更新 Webhook，请刷新确认状态和管理员权限。</Body1>}
      {list && !list.enabled && <Caption1>服务端未配置 Webhook 签发密钥。</Caption1>}
      {list &&
        repos.map((repo) => {
          const hook = list.hooks.find((h) => h.repo === repo);
          return (
            <div key={repo} style={{ display: "grid", gap: 6, overflowWrap: "anywhere" }}>
              <Body1>{repo}</Body1>
              {hook && (
                <code>
                  {window.location.origin}/hooks/github/{hook.hookId}
                </code>
              )}
              <Button
                disabled={busy || (!list.enabled && !hook)}
                onClick={() => void change(repo, hook?.hookId)}
              >
                {hook ? "撤销 Webhook" : "签发 Webhook"}
              </Button>
            </div>
          );
        })}
      {issued && (
        <div style={{ overflowWrap: "anywhere" }}>
          <p>在 {issued.repo} 的 Webhook 设置中选择 JSON，将下列一次性密钥填入 Secret。</p>
          <code data-testid="hook-secret">{issued.secret}</code>
          <Button onClick={() => setIssued(undefined)}>隐藏 Webhook 密钥</Button>
        </div>
      )}
    </>
  );
}
