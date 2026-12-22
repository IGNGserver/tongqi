"use client";

import Link from "next/link";
import { myReposPath } from "@/lib/routes";

import React, { useState } from "react";
import {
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
  Subtitle2,
  Tab,
  TabList
} from "@fluentui/react-components";
import {
  Copy20Regular,
  Dismiss20Regular,
  Folder20Regular,
  Key20Regular,
  People20Regular,
  ShieldKeyhole20Regular
} from "@fluentui/react-icons";
import { GithubAccount } from "./GithubAccount";
import { GithubApp } from "./GithubApp";
import { GithubHooks } from "./GithubHooks";
import type { Agent, Context, Member } from "@/lib/protocol";
import {
  canManageRepos,
  canRevokeAgent,
  canWriteCollaboration,
  ROLE_META,
  rolePillClass
} from "@/lib/presence";

export interface OneTimeIssuedAgent {
  token: string;
  agent: Agent;
}

interface ProjectAdminViewProps {
  userToken: string;
  context: Context;
  currentUserId: string;
  projectCount: number;
  reloadProjects: () => Promise<void>;
  busy: boolean;
  issuedAgentSecret: OneTimeIssuedAgent | null;
  onDismissIssuedSecret: () => void;
  onIssueAgent: (device: string, harness: string) => Promise<boolean>;
  onRevokeAgent: (agentId: string) => Promise<void>;
}

type AdminTab = "members" | "agents" | "github";

export function ProjectAdminView({
  userToken,
  context,
  currentUserId,
  projectCount,
  reloadProjects,
  busy,
  issuedAgentSecret,
  onDismissIssuedSecret,
  onIssueAgent,
  onRevokeAgent
}: ProjectAdminViewProps) {
  const [adminTab, setAdminTab] = useState<AdminTab>("members");
  const [agentDevice, setAgentDevice] = useState("");
  const [agentHarness, setAgentHarness] = useState("");
  const [agentErr, setAgentErr] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const myRole = context.project.role;
  const canRepo = canManageRepos(myRole);
  const canIssue = canWriteCollaboration(myRole);
  const membersById = new Map<string, Member>(context.members.map((m) => [m.userId, m]));

  const activeAgents = context.agents.filter((a) => !a.revoked);
  const revokedAgents = context.agents.filter((a) => a.revoked);

  async function handleIssueAgent(e: React.FormEvent) {
    e.preventDefault();
    setAgentErr(null);
    const d = agentDevice.trim();
    const h = agentHarness.trim();
    if (!d || !h) {
      setAgentErr("请填写设备名称和 AI 工具名称。");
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
    <div className="tq-stack-lg">
      <TabList
        className="tq-tab-list"
        selectedValue={adminTab}
        onTabSelect={(_, d) => setAdminTab(d.value as AdminTab)}
        aria-label="项目设置分类"
      >
        <Tab value="members" data-testid="admin-tab-members">
          成员与仓库
        </Tab>
        <Tab value="agents" data-testid="admin-tab-agents">
          <span className="tq-tabular">
            AI 工具连接{activeAgents.length > 0 ? ` (${activeAgents.length})` : ""}
          </span>
        </Tab>
        <Tab value="github" data-testid="admin-tab-github">
          GitHub 与权限
        </Tab>
      </TabList>

      {adminTab === "members" ? (
        <div className="tq-bento-grid">
          <Card className="tq-card tq-col-7 tq-stack-md" style={{ padding: 18 }}>
            <div className="tq-row-between">
              <div className="tq-row">
                <People20Regular style={{ color: "var(--tq-accent)" }} />
                <Subtitle2 as="h2" className="tq-tabular">
                  成员（{context.members.length}）
                </Subtitle2>
              </div>
              <span className={rolePillClass(myRole)}>{ROLE_META[myRole].label}</span>
            </div>
            <Caption1 className="tq-muted">
              你当前是<strong>{ROLE_META[myRole].label}</strong>：{ROLE_META[myRole].description}。
            </Caption1>
            <Divider />

            <div className="tq-table-wrap">
              <table className="tq-table">
                <thead>
                  <tr>
                    <th scope="col">成员</th>
                    <th scope="col">角色</th>
                  </tr>
                </thead>
                <tbody>
                  {context.members.map((m) => (
                    <tr key={m.userId}>
                      <td data-label="成员">
                        <strong>{m.username}</strong>
                        {m.userId === currentUserId ? (
                          <span className="tq-pill tq-pill-brand" style={{ marginLeft: 8 }}>
                            我
                          </span>
                        ) : null}
                      </td>
                      <td data-label="角色">
                        <span className={rolePillClass(m.role)}>{ROLE_META[m.role].label}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card className="tq-card tq-col-5 tq-stack-md" style={{ padding: 18, alignSelf: "start" }}>
            <div className="tq-row">
              <Folder20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2" className="tq-tabular">
                已接入的仓库（{context.repos.length}）
              </Subtitle2>
            </div>
            <Caption1 className="tq-muted">
              仓库与协作成员权限由 GitHub 同步，如需增减请前往 GitHub 调整。
            </Caption1>
            <Divider />
            {context.repos.length === 0 ? (
              <Body1 className="tq-muted">暂未接入仓库。</Body1>
            ) : (
              <div className="tq-row">
                {context.repos.map((r) => (
                  canRepo ? <Link key={r} className="tq-link-inline" href={myReposPath(r)}>{r} · 管理访问规则</Link>
                    : <span key={r} className="mono">{r}</span>
                ))}
              </div>
            )}
          </Card>
        </div>
      ) : null}

      {adminTab === "agents" ? (
        <div className="tq-stack-lg">
          {issuedAgentSecret ? (
            <Card
              className="tq-card tq-stack-sm"
              style={{
                padding: 18,
                borderColor: "var(--tq-pill-warning-fg)",
                gap: 12
              }}
            >
              <MessageBar intent="warning" role="alert">
                <MessageBarBody>
                  <MessageBarTitle>一次性连接密钥已生成（仅显示这一次）</MessageBarTitle>
                  适用于项目 <strong>{context.project.name}</strong>、设备{" "}
                  <strong>{issuedAgentSecret.agent.device}</strong>、工具{" "}
                  <strong>{issuedAgentSecret.agent.harness}</strong>。关闭或切换项目后会立即清空，请妥善保存。
                </MessageBarBody>
              </MessageBar>
              <div className="tq-inner-surface tq-row" style={{ padding: "10px 14px", gap: 10 }}>
                <Key20Regular style={{ color: "var(--tq-pill-warning-fg)", flexShrink: 0 }} />
                <code className="mono tq-tabular" data-testid="issued-agent-token" style={{ flex: 1 }}>
                  {issuedAgentSecret.token}
                </code>
                <Button size="small" appearance="outline" icon={<Copy20Regular />} onClick={handleCopyToken}>
                  {copiedSecret ? "已复制" : "复制"}
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  data-testid="dismiss-agent-token-btn"
                  icon={<Dismiss20Regular />}
                  onClick={() => {
                    setCopiedSecret(false);
                    onDismissIssuedSecret();
                  }}
                >
                  我已保存，立即隐藏
                </Button>
              </div>
            </Card>
          ) : null}

          <Card className="tq-card tq-stack-md" style={{ padding: 18 }}>
            <div className="tq-row-between">
              <div className="tq-row">
                <ShieldKeyhole20Regular style={{ color: "var(--tq-accent)" }} />
                <Subtitle2 as="h2" className="tq-tabular">
                  AI 工具连接（{activeAgents.length}）
                </Subtitle2>
              </div>
              <span className="tq-pill tq-pill-success tq-tabular">
                有效 {activeAgents.length}
              </span>
            </div>
            <Caption1 className="tq-muted">
              给本地的 Codex / Claude Code 等 AI 工具生成专属连接密钥。密钥只显示一次，请妥善保存。
            </Caption1>
            <Divider />

            {canIssue ? (
              <form
                onSubmit={handleIssueAgent}
                className="tq-inner-surface tq-stack-sm"
                style={{ padding: 14 }}
              >
                {agentErr ? (
                  <MessageBar intent="error" role="alert">
                    <MessageBarBody>{agentErr}</MessageBarBody>
                  </MessageBar>
                ) : null}
                <div className="tq-form-row">
                  <Field label="设备名称" required>
                    <Input
                      data-testid="agent-device-input"
                      value={agentDevice}
                      onChange={(_, d) => setAgentDevice(d.value)}
                      placeholder="例如：我的电脑"
                      disabled={busy}
                    />
                  </Field>
                  <Field label="AI 工具名称" required>
                    <Input
                      data-testid="agent-harness-input"
                      value={agentHarness}
                      onChange={(_, d) => setAgentHarness(d.value)}
                      placeholder="例如：Codex / ClaudeCode / OpenCode"
                      disabled={busy}
                    />
                  </Field>
                </div>
                <div>
                  <Button
                    type="submit"
                    appearance="primary"
                    data-testid="issue-agent-btn"
                    icon={<Key20Regular />}
                    disabled={busy}
                  >
                    生成连接密钥
                  </Button>
                </div>
              </form>
            ) : (
              <Caption1 className="tq-muted">观察者角色无法生成 AI 工具连接密钥。</Caption1>
            )}

            {activeAgents.length === 0 ? (
              <Body1 className="tq-muted">还没有有效的 AI 工具连接。</Body1>
            ) : (
              <div className="tq-table-wrap">
                <table className="tq-table">
                  <thead>
                    <tr>
                      <th scope="col">状态</th>
                      <th scope="col">成员</th>
                      <th scope="col">设备</th>
                      <th scope="col">AI 工具</th>
                      <th scope="col">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeAgents.map((a) => {
                      const owner = membersById.get(a.userId);
                      const revokable = canRevokeAgent(myRole, currentUserId, a);
                      return (
                        <tr key={a.agentId} title={`ID: ${a.agentId}`}>
                          <td data-label="状态">
                            <span className="tq-pill tq-pill-success">有效</span>
                          </td>
                          <td data-label="成员">
                            <Body2>{owner?.username ?? "成员"}</Body2>
                          </td>
                          <td data-label="设备">{a.device}</td>
                          <td data-label="AI 工具">{a.harness}</td>
                          <td data-label="操作">
                            {revokable ? (
                              <Button
                                size="small"
                                appearance="outline"
                                disabled={busy}
                                onClick={() => {
                                  if (window.confirm(`停用 ${a.device} 的 ${a.harness} 连接？`)) void onRevokeAgent(a.agentId);
                                }}
                              >
                                停用
                              </Button>
                            ) : (
                              <Caption1 className="tq-muted">—</Caption1>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {revokedAgents.length > 0 ? (
              <details className="tq-details">
                <summary className="tq-details-summary">
                  已停用的连接记录（{revokedAgents.length}）
                </summary>
                <div className="tq-details-body">
                  <div className="tq-table-wrap">
                    <table className="tq-table">
                      <thead>
                        <tr>
                          <th scope="col">状态</th>
                          <th scope="col">成员</th>
                          <th scope="col">设备</th>
                          <th scope="col">AI 工具</th>
                        </tr>
                      </thead>
                      <tbody>
                        {revokedAgents.map((a) => {
                          const owner = membersById.get(a.userId);
                          return (
                            <tr key={a.agentId} title={`ID: ${a.agentId}`}>
                              <td data-label="状态">
                                <span className="tq-pill tq-pill-neutral">已停用</span>
                              </td>
                              <td data-label="成员">{owner?.username ?? "成员"}</td>
                              <td data-label="设备">{a.device}</td>
                              <td data-label="AI 工具">{a.harness}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </details>
            ) : null}
          </Card>
        </div>
      ) : null}

      {adminTab === "github" ? (
        <div className="tq-stack-lg">
          <GithubAccount
            token={userToken}
            reload={reloadProjects}
            hasProjects={true}
            projectCount={projectCount}
          />

          {showIntegrations ? (
            <details className="tq-details" data-testid="admin-advanced-integrations">
              <summary className="tq-details-summary">
                高级集成：PR 自动同步与 Webhook
              </summary>
              <div className="tq-details-body">
                <Card className="tq-card tq-stack-lg" style={{ padding: 18 }}>
                  <GithubApp
                    token={userToken}
                    projectId={context.project.projectId}
                    repos={context.repos}
                    cursor={context.cursor}
                  />
                  <GithubHooks
                    token={userToken}
                    projectId={context.project.projectId}
                    repos={context.repos}
                  />
                </Card>
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
