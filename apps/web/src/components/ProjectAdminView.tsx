"use client";

import React, { useState } from "react";
import {
  Badge,
  Body1,
  Body2,
  Button,
  Caption1,
  Card,
  Divider,
  Field,
  Input,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Subtitle2
} from "@fluentui/react-components";
import {
  Copy20Regular,
  Dismiss20Regular,
  Folder20Regular,
  Key20Regular,
  People20Regular,
  ShieldKeyhole20Regular
} from "@fluentui/react-icons";
import { GithubApp } from "./GithubApp";
import { GithubHooks } from "./GithubHooks";
import type { Agent, Context, Member } from "@/lib/protocol";
import {
  canManageRepos,
  canRevokeAgent,
  canWriteCollaboration,
  ROLE_META
} from "@/lib/presence";

export interface OneTimeIssuedAgent {
  token: string;
  agent: Agent;
}

interface ProjectAdminViewProps {
  userToken: string;
  context: Context;
  currentUserId: string;
  busy: boolean;
  issuedAgentSecret: OneTimeIssuedAgent | null;
  onDismissIssuedSecret: () => void;
  onIssueAgent: (device: string, harness: string) => Promise<boolean>;
  onRevokeAgent: (agentId: string) => Promise<void>;
}

export function ProjectAdminView({
  userToken,
  context,
  currentUserId,
  busy,
  issuedAgentSecret,
  onDismissIssuedSecret,
  onIssueAgent,
  onRevokeAgent
}: ProjectAdminViewProps) {
  const [agentDevice, setAgentDevice] = useState("");
  const [agentHarness, setAgentHarness] = useState("");
  const [agentErr, setAgentErr] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const myRole = context.project.role;
  const canRepo = canManageRepos(myRole);
  const canIssue = canWriteCollaboration(myRole);
  const membersById = new Map<string, Member>(context.members.map((m) => [m.userId, m]));

  async function handleIssueAgent(e: React.FormEvent) {
    e.preventDefault();
    setAgentErr(null);
    const d = agentDevice.trim();
    const h = agentHarness.trim();
    if (!d || !h) {
      setAgentErr("设备名与 Harness 名称均不能为空");
      return;
    }
    const ok = await onIssueAgent(d, h);
    if (ok) {
      setAgentDevice("");
      setAgentHarness("");
      setCopiedSecret(false);
    }
  }

  async function handleCopyToken() {
    if (!issuedAgentSecret) return;
    try {
      await navigator.clipboard.writeText(issuedAgentSecret.token);
      setCopiedSecret(true);
    } catch {
      setCopiedSecret(false);
    }
  }

  const showIntegrations = canRepo && context.repos.length > 0;

  return (
    <div className="tq-bento-grid">
      {issuedAgentSecret ? (
        <Card
          className="tq-card tq-col-12"
          style={{
            padding: 18,
            borderColor: "var(--tq-pill-warning-fg, var(--colorPaletteDarkOrangeBorderActive))",
            display: "flex",
            flexDirection: "column",
            gap: 12
          }}
        >
          <MessageBar intent="warning" role="alert">
            <MessageBarBody>
              <MessageBarTitle>一次性 Agent 凭据已签发（仅此时可见）</MessageBarTitle>
              该凭据限定项目 <strong>{context.project.name}</strong>、设备{" "}
              <strong>{issuedAgentSecret.agent.device}</strong> 与 Harness{" "}
              <strong>{issuedAgentSecret.agent.harness}</strong>。关闭或切换项目后将立即从界面内存清除，请勿写入日志、URL 或共享配置。
            </MessageBarBody>
          </MessageBar>
          <div
            className="tq-inner-surface"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
              padding: "10px 14px"
            }}
          >
            <Key20Regular style={{ color: "var(--tq-pill-warning-fg, var(--colorPaletteDarkOrangeForeground1))", flexShrink: 0 }} />
            <code className="mono tq-tabular" data-testid="issued-agent-token" style={{ flex: 1 }}>
              {issuedAgentSecret.token}
            </code>
            <Button size="small" appearance="primary" icon={<Copy20Regular />} onClick={handleCopyToken}>
              {copiedSecret ? "已复制" : "复制凭据"}
            </Button>
            <Button
              size="small"
              appearance="secondary"
              icon={<Dismiss20Regular />}
              onClick={() => {
                setCopiedSecret(false);
                onDismissIssuedSecret();
              }}
            >
              我已妥善保存，立即隐藏
            </Button>
          </div>
        </Card>
      ) : null}

      <Card
        className="tq-card tq-col-7"
        style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}
      >
        <div className="tq-section-head" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <People20Regular style={{ color: "var(--tq-accent)" }} />
            <Subtitle2 as="h2" className="tq-tabular">
              成员与权限（{context.members.length}）
            </Subtitle2>
          </div>
          <Badge appearance="tint" color={myRole === "owner" ? "brand" : "informative"}>
            {ROLE_META[myRole].label}
          </Badge>
        </div>
        <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
          当前角色：<strong>{ROLE_META[myRole].label}</strong> — {ROLE_META[myRole].description}。移除成员时中枢会同步撤销其本项目凭据。
        </Caption1>
        <Divider />

        <div className="tq-table-wrap">
          <table className="tq-table">
            <thead>
              <tr>
                <th>用户名</th>
                <th>角色</th>
              </tr>
            </thead>
            <tbody>
              {context.members.map((m) => (
                <tr key={m.userId}>
                  <td>
                    <strong>{m.username}</strong>
                    {m.userId === currentUserId ? (
                      <Badge appearance="tint" color="brand" size="small" style={{ marginLeft: 8 }}>
                        我
                      </Badge>
                    ) : null}
                  </td>
                  <td>
                    <Badge appearance="tint" color={m.role === "owner" ? "brand" : "informative"}>
                      {ROLE_META[m.role].label} ({m.role})
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="tq-col-5" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <Card className="tq-card" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Folder20Regular style={{ color: "var(--tq-accent)" }} />
            <Subtitle2 as="h2" className="tq-tabular">
              项目已登记仓库（{context.repos.length}）
            </Subtitle2>
          </div>
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
            仓库与成员由 GitHub 同步。请在 GitHub 管理团队与协作权限。
          </Caption1>
          <Divider />
          {context.repos.length === 0 ? (
            <Body1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>尚未登记仓库。</Body1>
          ) : (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {context.repos.map((r) => (
                <Badge key={r} appearance="tint" color="informative" className="mono">
                  {r}
                </Badge>
              ))}
            </div>
          )}
        </Card>

        {showIntegrations ? (
          <Card className="tq-card" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 20 }}>
            <GithubApp
              token={userToken}
              projectId={context.project.projectId}
              repos={context.repos}
              cursor={context.cursor}
            />
            <GithubHooks token={userToken} projectId={context.project.projectId} repos={context.repos} />
          </Card>
        ) : null}
      </div>

      <Card
        className="tq-card tq-col-12"
        style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}
      >
        <div className="tq-section-head" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <ShieldKeyhole20Regular style={{ color: "var(--tq-accent)" }} />
            <Subtitle2 as="h2" className="tq-tabular">
              Agent 凭据管理（{context.agents.length}）
            </Subtitle2>
          </div>
          <Badge appearance="tint" color="informative" className="tq-tabular">
            有效 {context.agents.filter((a) => !a.revoked).length}
          </Badge>
        </div>
        <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
          Agent 凭据严格绑定本项目、指定设备与 Harness；仅签发瞬间返回明文，服务端不回显。开发者可撤销本人 Agent，管理者可撤销任意成员 Agent。
        </Caption1>
        <Divider />

        {canIssue ? (
          <form
            onSubmit={handleIssueAgent}
            className="tq-inner-surface"
            style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}
          >
            {agentErr ? (
              <MessageBar intent="error">
                <MessageBarBody>{agentErr}</MessageBarBody>
              </MessageBar>
            ) : null}
            <div className="tq-form-row">
              <Field label="设备标识 (device)" required>
                <Input
                  value={agentDevice}
                  onChange={(_, d) => setAgentDevice(d.value)}
                  placeholder="例如 workstation-1"
                  disabled={busy}
                />
              </Field>
              <Field label="Harness 名称 (harness)" required>
                <Input
                  value={agentHarness}
                  onChange={(_, d) => setAgentHarness(d.value)}
                  placeholder="例如 Codex / ClaudeCode / OpenCode"
                  disabled={busy}
                />
              </Field>
            </div>
            <div>
              <Button type="submit" appearance="primary" icon={<Key20Regular />} disabled={busy}>
                签发新的 Agent 凭据
              </Button>
            </div>
          </form>
        ) : (
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
            观察者角色无法签发 Agent 凭据。
          </Caption1>
        )}

        {context.agents.length === 0 ? (
          <Body1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>暂无已签发的 Agent 凭据。</Body1>
        ) : (
          <div className="tq-table-wrap">
            <table className="tq-table">
              <thead>
                <tr>
                  <th>状态</th>
                  <th>所属成员</th>
                  <th>设备</th>
                  <th>Harness</th>
                  <th>Agent ID</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {context.agents.map((a) => {
                  const owner = membersById.get(a.userId);
                  const revokable = canRevokeAgent(myRole, currentUserId, a);
                  return (
                    <tr key={a.agentId}>
                      <td>
                        <Badge appearance="tint" color={a.revoked ? "subtle" : "success"}>
                          {a.revoked ? "已撤销" : "有效"}
                        </Badge>
                      </td>
                      <td>
                        <Body2>{owner?.username ?? a.userId.slice(0, 8)}</Body2>
                      </td>
                      <td>{a.device}</td>
                      <td>{a.harness}</td>
                      <td>
                        <span className="mono tq-tabular">{a.agentId}</span>
                      </td>
                      <td>
                        {revokable ? (
                          <Button
                            size="small"
                            appearance="outline"
                            disabled={busy}
                            onClick={() => void onRevokeAgent(a.agentId)}
                          >
                            撤销凭据
                          </Button>
                        ) : (
                          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>—</Caption1>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
