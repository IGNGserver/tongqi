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
  ArrowSync20Regular,
  Desktop20Regular,
  HeartPulse20Regular,
  PlugConnected20Regular
} from "@fluentui/react-icons";
import type { Context, Member } from "@/lib/protocol";
import {
  canWriteCollaboration,
  formatRelativeTime,
  formatUtcTime,
  isSessionOnlineAt,
  isTaskLeaseActiveAt,
  PROGRESS_META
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
      setFormErr("设备名与 Harness 名称不能为空");
      return;
    }
    await onOpenPanelSession(d, h);
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Card className="tq-card" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
        <div
          className="tq-section-head"
          style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}
        >
          <div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <PlugConnected20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2">当前 Web 面板会话</Subtitle2>
            </div>
            <Caption1
              style={{
                color: "var(--tq-text-muted, var(--colorNeutralForeground3))",
                display: "block",
                marginTop: 4
              }}
            >
              所有协作写入（创建/认领/交接任务、更新范围、发消息）均需独立会话凭据；每 30 秒自动心跳，90 秒无心跳离线并释放租约。
            </Caption1>
          </div>
          {panelSession ? (
            <Badge appearance="tint" color={panelOnline ? "success" : "warning"}>
              <span
                className={`tq-dot ${panelOnline ? "tq-dot-online" : "tq-dot-offline"}`}
                aria-hidden="true"
                style={{ marginRight: 5 }}
              />
              {panelOnline ? "面板会话在线" : "面板会话已离线"}
            </Badge>
          ) : (
            <Badge appearance="tint" color="subtle">
              未开启面板会话（只读查看）
            </Badge>
          )}
        </div>

        {staleRecoveryNotice ? (
          <MessageBar intent="warning" role="alert">
            <MessageBarBody>
              <MessageBarTitle>会话离线恢复指引</MessageBarTitle>
              {staleRecoveryNotice}
            </MessageBarBody>
          </MessageBar>
        ) : null}

        {!writable ? (
          <MessageBar intent="info">
            <MessageBarBody>
              当前角色为观察者（observer），仅支持只读浏览，不能开启写入会话。
            </MessageBarBody>
          </MessageBar>
        ) : panelSession ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div
              className="tq-inner-surface"
              style={{
                padding: 12,
                display: "flex",
                gap: 14,
                flexWrap: "wrap",
                alignItems: "center"
              }}
            >
              <Body2>
                设备：<strong>{panelSession.device}</strong>
              </Body2>
              <Body2>
                Harness：<strong>{panelSession.harness}</strong>
              </Body2>
              <Caption1 className="mono tq-tabular" style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                sessionId: {panelSession.sessionId}
              </Caption1>
              {currentPanelRecord ? (
                <Caption1
                  className="tq-tabular"
                  title={formatUtcTime(currentPanelRecord.lastSeen)}
                  style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}
                >
                  最近心跳：{formatRelativeTime(currentPanelRecord.lastSeen, nowMs)}
                </Caption1>
              ) : null}
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <Button
                appearance="primary"
                size="small"
                icon={<HeartPulse20Regular />}
                disabled={busy}
                onClick={() => void onSendHeartbeat()}
              >
                发送心跳
              </Button>
              <Button
                appearance="secondary"
                size="small"
                icon={<ArrowSync20Regular />}
                disabled={busy}
                onClick={() => void onRecoverSession()}
              >
                离线恢复（先心跳再刷新快照核实归属）
              </Button>
              <Button
                appearance="subtle"
                size="small"
                disabled={busy}
                onClick={onCloseLocalPanelSession}
              >
                清除本标签页会话凭据
              </Button>
            </div>
            <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
              按协议约束：离线后过期预约不会自动夺回；恢复后请在任务列表中核实归属，必要时手动重新认领。
            </Caption1>
          </div>
        ) : (
          <form onSubmit={handleOpen} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {formErr ? (
              <MessageBar intent="error">
                <MessageBarBody>{formErr}</MessageBarBody>
              </MessageBar>
            ) : null}
            <div className="tq-form-row">
              <Field label="设备标识 (device)" required>
                <Input
                  value={device}
                  onChange={(_, d) => setDevice(d.value)}
                  placeholder="例如 laptop-cn"
                  disabled={busy}
                />
              </Field>
              <Field label="Harness 名称 (harness)" required>
                <Input
                  value={harness}
                  onChange={(_, d) => setHarness(d.value)}
                  placeholder="例如 Tongqi-Web"
                  disabled={busy}
                />
              </Field>
            </div>
            <div>
              <Button
                type="submit"
                appearance="primary"
                icon={<PlugConnected20Regular />}
                disabled={busy}
              >
                开启本项目 Web 协作会话
              </Button>
            </div>
          </form>
        )}
      </Card>

      <Card className="tq-card" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
        <div
          className="tq-section-head"
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Desktop20Regular style={{ color: "var(--tq-accent)" }} />
            <Subtitle2 as="h2" className="tq-tabular">
              项目全部设备与 Harness 会话（{context.sessions.length}）
            </Subtitle2>
          </div>
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
            换会话不等于换任务；按本地时钟实时判定 90 秒离线
          </Caption1>
        </div>
        <Divider />

        {context.sessions.length === 0 ? (
          <Body1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>该项目尚无任何会话记录。</Body1>
        ) : (
          <div className="tq-table-wrap">
            <table className="tq-table">
              <thead>
                <tr>
                  <th>状态</th>
                  <th>成员</th>
                  <th>设备 / Harness</th>
                  <th>来源</th>
                  <th>最近心跳</th>
                  <th>持有任务</th>
                </tr>
              </thead>
              <tbody>
                {context.sessions.map((s) => {
                  const online = isSessionOnlineAt(s, nowMs);
                  const member = membersById.get(s.userId);
                  const heldTasks = context.tasks.filter((t) => t.sessionId === s.sessionId);
                  return (
                    <tr key={s.sessionId}>
                      <td>
                        <Badge appearance="tint" color={online ? "success" : "subtle"}>
                          <span
                            className={`tq-dot ${online ? "tq-dot-online" : "tq-dot-offline"}`}
                            aria-hidden="true"
                            style={{ marginRight: 5 }}
                          />
                          {online ? "在线" : "离线"}
                        </Badge>
                      </td>
                      <td>
                        <div>
                          <strong>{member?.username ?? s.userId.slice(0, 8)}</strong>
                        </div>
                        <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                          {member?.role ?? "已移出成员"}
                        </Caption1>
                      </td>
                      <td>
                        <div>
                          <strong>{s.device}</strong> · {s.harness}
                        </div>
                        <Caption1 className="mono tq-tabular" style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                          {s.sessionId}
                        </Caption1>
                      </td>
                      <td>
                        {s.agentId ? (
                          <Badge appearance="tint" color="informative" className="tq-tabular">
                            Agent ({s.agentId.slice(0, 8)})
                          </Badge>
                        ) : (
                          <Badge appearance="tint" color="brand">
                            直接会话
                          </Badge>
                        )}
                      </td>
                      <td className="tq-tabular">
                        <div>{formatRelativeTime(s.lastSeen, nowMs)}</div>
                        <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                          {formatUtcTime(s.lastSeen)}
                        </Caption1>
                      </td>
                      <td>
                        {heldTasks.length === 0 ? (
                          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>无</Caption1>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            {heldTasks.map((t) => (
                              <Button
                                key={t.taskId}
                                size="small"
                                appearance="transparent"
                                onClick={() => onSelectTask(t.taskId)}
                                style={{ padding: 0, justifyContent: "flex-start" }}
                              >
                                {t.title}（{PROGRESS_META[t.progress].label}
                                {isTaskLeaseActiveAt(t, sessionsById, nowMs) ? "" : " · 租约失效"}）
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
