"use client";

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
  Subtitle2
} from "@fluentui/react-components";
import {
  ArrowSync20Regular,
  Desktop20Regular,
  PlugConnected20Regular
} from "@fluentui/react-icons";
import type { Context, Member } from "@/lib/protocol";
import {
  canWriteCollaboration,
  formatRelativeTime,
  formatUtcTime,
  isSessionOnlineAt,
  isTaskLeaseActiveAt,
  PROGRESS_META,
  ROLE_META
} from "@/lib/presence";
import type { StoredPanelSession } from "@/lib/storage";

interface SessionsPanelProps {
  context: Context;
  nowMs: number;
  panelSession: StoredPanelSession | null;
  staleRecoveryNotice: string | null;
  busy: boolean;
  onOpenPanelSession: (device: string, harness: string) => Promise<void>;
  onSendHeartbeat: () => Promise<void>;
  onRecoverSession: () => Promise<void>;
  onCloseLocalPanelSession: () => void;
  onSelectTask: (taskId: string) => void;
}

export function SessionsPanel({
  context,
  nowMs,
  panelSession,
  staleRecoveryNotice,
  busy,
  onOpenPanelSession,
  onSendHeartbeat,
  onRecoverSession,
  onCloseLocalPanelSession,
  onSelectTask
}: SessionsPanelProps) {
  const [device, setDevice] = useState("web-browser");
  const [harness, setHarness] = useState("Tongqi-Web");
  const [formErr, setFormErr] = useState<string | null>(null);

  const membersById = new Map<string, Member>(context.members.map((m) => [m.userId, m]));
  const sessionsById = new Map(context.sessions.map((s) => [s.sessionId, s]));
  const writable = canWriteCollaboration(context.project.role);
  const currentPanelRecord = panelSession
    ? sessionsById.get(panelSession.sessionId) ?? null
    : null;
  const panelOnline = currentPanelRecord
    ? isSessionOnlineAt(currentPanelRecord, nowMs)
    : false;

  async function handleOpen(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(null);
    const d = device.trim();
    const h = harness.trim();
    if (!d || !h) {
      setFormErr("请填写设备名称和使用的工具。");
      return;
    }
    await onOpenPanelSession(d, h);
  }

  return (
    <div className="tq-stack-lg">
      <Card className="tq-card tq-stack-md" style={{ padding: 18 }}>
        <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
          <div className="tq-stack-xs">
            <div className="tq-row">
              <PlugConnected20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2">本机协作</Subtitle2>
            </div>
            <Caption1 className="tq-muted">
              {panelSession ? "协作会话与当前仓库关联。" : "开启后可新建任务、更新进度和发消息。"}
            </Caption1>
          </div>
          {panelSession ? (
            <span
              className={`tq-pill ${panelOnline ? "tq-pill-success" : "tq-pill-warning"}`}
              data-testid="panel-session-status"
            >
              <span
                className={`tq-dot ${panelOnline ? "tq-dot-online" : "tq-dot-offline"}`}
                aria-hidden="true"
              />
              {panelOnline ? "协作中" : "已离线"}
            </span>
          ) : (
            <span className="tq-pill tq-pill-neutral" data-testid="panel-session-status">
              只读模式
            </span>
          )}
        </div>

        {staleRecoveryNotice ? (
          <MessageBar intent="warning" role="alert">
            <MessageBarBody>
              <MessageBarTitle>需要恢复连接</MessageBarTitle>
              {staleRecoveryNotice}
            </MessageBarBody>
          </MessageBar>
        ) : null}

        {!writable ? (
          <MessageBar intent="info">
            <MessageBarBody>
              你当前是观察者，仅可查看项目内容，无法开启协作编辑。
            </MessageBarBody>
          </MessageBar>
        ) : panelSession ? (
          <div className="tq-stack-sm" style={{ gap: 12 }}>
            <div className="tq-inner-surface tq-row" style={{ padding: 12, gap: 14 }}>
              <Body2>
                设备：<strong>{panelSession.device}</strong>
              </Body2>
              <Body2>
                工具：<strong>{panelSession.harness}</strong>
              </Body2>
              {currentPanelRecord ? (
                <Caption1
                  className="tq-tabular tq-muted"
                  title={formatUtcTime(currentPanelRecord.lastSeen)}
                >
                  最近活跃：{formatRelativeTime(currentPanelRecord.lastSeen, nowMs)}
                </Caption1>
              ) : null}
            </div>

            {panelOnline ? (
              <div className="tq-row">
                <Button
                  appearance="subtle"
                  size="small"
                  disabled={busy}
                  onClick={onCloseLocalPanelSession}
                >
                  退出本机协作
                </Button>
              </div>
            ) : (
              <div className="tq-stack-xs">
                <Caption1 className="tq-secondary">
                  你已离线一段时间。恢复连接后，请确认自己负责的任务是否还在名下。
                </Caption1>
                <div className="tq-row">
                  <Button
                    appearance="primary"
                    size="small"
                    data-testid="recover-session-btn"
                    icon={<ArrowSync20Regular />}
                    disabled={busy}
                    onClick={() => void onRecoverSession()}
                  >
                    恢复连接
                  </Button>
                  <Button
                    appearance="subtle"
                    size="small"
                    disabled={busy}
                    onClick={onCloseLocalPanelSession}
                  >
                    退出本机协作
                  </Button>
                </div>
              </div>
            )}

            <details className="tq-details">
              <summary className="tq-details-summary">连接详情与手动刷新</summary>
              <div className="tq-details-body">
                <Caption1 className="mono tq-tabular tq-muted">
                  连接 ID：{panelSession.sessionId}
                </Caption1>
                <Caption1 className="tq-muted">
                  系统会自动保持在线，关闭页面或超过 90 秒无响应会自动下线。
                </Caption1>
                <div className="tq-row">
                  <Button
                    appearance="outline"
                    size="small"
                    disabled={busy}
                    onClick={() => void onSendHeartbeat()}
                  >
                    刷新状态
                  </Button>
                  <Button
                    appearance="outline"
                    size="small"
                    icon={<ArrowSync20Regular />}
                    disabled={busy}
                    onClick={() => void onRecoverSession()}
                  >
                    重新核对任务状态
                  </Button>
                </div>
              </div>
            </details>
          </div>
        ) : (
          <form onSubmit={handleOpen} className="tq-stack-sm" style={{ gap: 12 }}>
            {formErr ? (
              <MessageBar intent="error" role="alert">
                <MessageBarBody>{formErr}</MessageBarBody>
              </MessageBar>
            ) : null}

            <details className="tq-details">
              <summary className="tq-details-summary">自定义设备与工具名称（可选）</summary>
              <div className="tq-details-body">
                <div className="tq-form-row">
                  <Field label="设备名称" required>
                    <Input
                      value={device}
                      onChange={(_, d) => setDevice(d.value)}
                      placeholder="例如：我的笔记本"
                      disabled={busy}
                    />
                  </Field>
                  <Field label="使用的工具" required>
                    <Input
                      value={harness}
                      onChange={(_, d) => setHarness(d.value)}
                      placeholder="例如：Tongqi-Web"
                      disabled={busy}
                    />
                  </Field>
                </div>
              </div>
            </details>

            <div>
              <Button
                type="submit"
                appearance="primary"
                data-testid="open-session-btn"
                icon={<PlugConnected20Regular />}
                disabled={busy}
              >
                开启协作
              </Button>
            </div>
          </form>
        )}
      </Card>

      <Card className="tq-card tq-stack-md" style={{ padding: 18 }}>
        <div className="tq-row-between">
          <div className="tq-row">
            <Desktop20Regular style={{ color: "var(--tq-accent)" }} />
            <Subtitle2 as="h2" className="tq-tabular">
              全部在线与历史设备（{context.sessions.length}）
            </Subtitle2>
          </div>
          <Caption1 className="tq-muted">
            重新连接后，请确认自己负责的任务是否还在名下。
          </Caption1>
        </div>
        <Divider />

        {context.sessions.length === 0 ? (
          <Body1 className="tq-muted">还没有任何设备记录。</Body1>
        ) : (
          <div className="tq-table-wrap">
            <table className="tq-table">
              <thead>
                <tr>
                  <th scope="col">状态</th>
                  <th scope="col">成员</th>
                  <th scope="col">设备与工具</th>
                  <th scope="col">接入方式</th>
                  <th scope="col">最近活跃</th>
                  <th scope="col">正在处理</th>
                </tr>
              </thead>
              <tbody>
                {context.sessions.map((s) => {
                  const online = isSessionOnlineAt(s, nowMs);
                  const member = membersById.get(s.userId);
                  const heldTasks = context.tasks.filter((t) => t.sessionId === s.sessionId);
                  return (
                    <tr key={s.sessionId}>
                      <td data-label="状态">
                        <span className={`tq-pill ${online ? "tq-pill-success" : "tq-pill-neutral"}`}>
                          <span
                            className={`tq-dot ${online ? "tq-dot-online" : "tq-dot-offline"}`}
                            aria-hidden="true"
                          />
                          {online ? "在线" : "离线"}
                        </span>
                      </td>
                      <td data-label="成员">
                        <div>
                          <strong>{member?.username ?? "成员"}</strong>
                        </div>
                        <Caption1 className="tq-muted">
                          {member ? ROLE_META[member.role].label : "已移出成员"}
                        </Caption1>
                      </td>
                      <td data-label="设备与工具" title={`ID: ${s.sessionId}`}>
                        <strong>{s.device}</strong> · {s.harness}
                      </td>
                      <td data-label="接入方式">
                        <span className={`tq-pill ${s.agentId ? "tq-pill-info" : "tq-pill-brand"}`}>
                          {s.agentId ? "AI 工具" : "网页端"}
                        </span>
                      </td>
                      <td data-label="最近活跃" className="tq-tabular">
                        <div title={formatUtcTime(s.lastSeen)}>
                          {formatRelativeTime(s.lastSeen, nowMs)}
                        </div>
                      </td>
                      <td data-label="正在处理">
                        {heldTasks.length === 0 ? (
                          <Caption1 className="tq-muted">空闲</Caption1>
                        ) : (
                          <div className="tq-stack-xs" style={{ gap: 4 }}>
                            {heldTasks.map((t) => (
                              <Button
                                key={t.taskId}
                                size="small"
                                appearance="transparent"
                                onClick={() => onSelectTask(t.taskId)}
                                style={{ padding: 0, justifyContent: "flex-start" }}
                              >
                                {t.title}（{PROGRESS_META[t.progress].label}
                                {isTaskLeaseActiveAt(t, sessionsById, nowMs) ? "" : " · 已离线"}）
                              </Button>
                            ))}
                          </div>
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
