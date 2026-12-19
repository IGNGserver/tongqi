"use client";

import React from "react";
import {
  Badge,
  Body1,
  Body2,
  Button,
  Caption1,
  Card,
  Divider,
  Subtitle2
} from "@fluentui/react-components";
import {
  ArrowRight16Regular,
  BranchFork20Regular,
  Chat20Regular,
  Laptop20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import type { Context, Event, Member, Session, Task } from "@/lib/protocol";
import {
  CONFLICT_META,
  formatRelativeTime,
  formatUtcTime,
  isSessionOnlineAt,
  isTaskLeaseActiveAt,
  MERGE_META,
  MESSAGE_KIND_META,
  PROGRESS_META
} from "@/lib/presence";

export type NavSection =
  | "overview"
  | "tasks"
  | "conflicts"
  | "dependencies"
  | "sessions"
  | "messages"
  | "admin";

interface OverviewPanelProps {
  context: Context;
  events: Event[];
  nowMs: number;
  onNavigate: (section: NavSection) => void;
  onSelectTask: (taskId: string) => void;
}

export function OverviewPanel({
  context,
  events,
  nowMs,
  onNavigate,
  onSelectTask
}: OverviewPanelProps) {
  const membersById = new Map<string, Member>(context.members.map((m) => [m.userId, m]));
  const sessionsById = new Map<string, Session>(context.sessions.map((s) => [s.sessionId, s]));
  const tasksById = new Map<string, Task>(context.tasks.map((t) => [t.taskId, t]));

  const onlineSessions = context.sessions.filter((s) => isSessionOnlineAt(s, nowMs));
  const activeTasks = context.tasks.filter((t) => t.progress !== "finished");
  const blockedMerges = context.tasks.filter(
    (t) => t.merge === "waiting" || (t.progress === "finished" && t.merge !== "merged")
  );
  const pendingReplies = context.messages.filter((m) => m.needsReply);
  const highConflicts = [...context.conflicts].sort(
    (a, b) => CONFLICT_META[b.level].rank - CONFLICT_META[a.level].rank
  );
  const recentDecisions = context.messages
    .filter((m) => m.kind === "decision")
    .slice(-5)
    .reverse();

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="tq-kpi-grid" aria-label="项目协作指标">
        <Card style={{ padding: 14 }}>
          <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>在线设备 / 会话</Caption1>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 4 }}>
            <Subtitle2 style={{ fontSize: 24 }}>{onlineSessions.length}</Subtitle2>
            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
              / 共 {context.sessions.length} 个会话
            </Caption1>
          </div>
          <Button
            appearance="transparent"
            size="small"
            icon={<ArrowRight16Regular />}
            iconPosition="after"
            onClick={() => onNavigate("sessions")}
            style={{ paddingLeft: 0, justifyContent: "flex-start", marginTop: 4 }}
          >
            查看在线分布
          </Button>
        </Card>

        <Card style={{ padding: 14 }}>
          <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>进行中任务</Caption1>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 4 }}>
            <Subtitle2 style={{ fontSize: 24 }}>{activeTasks.length}</Subtitle2>
            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
              / 共 {context.tasks.length} 个任务
            </Caption1>
          </div>
          <Button
            appearance="transparent"
            size="small"
            icon={<ArrowRight16Regular />}
            iconPosition="after"
            onClick={() => onNavigate("tasks")}
            style={{ paddingLeft: 0, justifyContent: "flex-start", marginTop: 4 }}
          >
            管理任务与范围
          </Button>
        </Card>

        <Card style={{ padding: 14 }}>
          <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>范围冲突预警</Caption1>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 4 }}>
            <Subtitle2 style={{ fontSize: 24 }}>{highConflicts.length}</Subtitle2>
            {highConflicts[0] ? (
              <Badge appearance="filled" color={CONFLICT_META[highConflicts[0].level].badgeColor}>
                最高：{CONFLICT_META[highConflicts[0].level].shortLabel}
              </Badge>
            ) : (
              <Badge appearance="tint" color="success">
                无重叠
              </Badge>
            )}
          </div>
          <Button
            appearance="transparent"
            size="small"
            icon={<ArrowRight16Regular />}
            iconPosition="after"
            onClick={() => onNavigate("conflicts")}
            style={{ paddingLeft: 0, justifyContent: "flex-start", marginTop: 4 }}
          >
            打开冲突雷达
          </Button>
        </Card>

        <Card style={{ padding: 14 }}>
          <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>待合入 / 待前置</Caption1>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 4 }}>
            <Subtitle2 style={{ fontSize: 24 }}>{blockedMerges.length}</Subtitle2>
            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
              共享契约 {context.contracts.length} 项
            </Caption1>
          </div>
          <Button
            appearance="transparent"
            size="small"
            icon={<ArrowRight16Regular />}
            iconPosition="after"
            onClick={() => onNavigate("dependencies")}
            style={{ paddingLeft: 0, justifyContent: "flex-start", marginTop: 4 }}
          >
            查看依赖与契约
          </Button>
        </Card>

        <Card style={{ padding: 14 }}>
          <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>待我回复的提问</Caption1>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 4 }}>
            <Subtitle2 style={{ fontSize: 24 }}>{pendingReplies.length}</Subtitle2>
            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
              决策 {context.messages.filter((m) => m.kind === "decision").length} 条
            </Caption1>
          </div>
          <Button
            appearance="transparent"
            size="small"
            icon={<ArrowRight16Regular />}
            iconPosition="after"
            onClick={() => onNavigate("messages")}
            style={{ paddingLeft: 0, justifyContent: "flex-start", marginTop: 4 }}
          >
            进入沟通与决策
          </Button>
        </Card>
      </div>

      <div className="tq-two-col">
        <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Laptop20Regular />
              <Subtitle2 as="h2">谁在哪里做什么</Subtitle2>
            </div>
            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
              90 秒无心跳自动标离线
            </Caption1>
          </div>
          <Divider style={{ flexGrow: 0 }} />
          {context.sessions.length === 0 ? (
            <Body1 style={{ color: "var(--colorNeutralForeground3)" }}>
              暂无已注册会话。可在“设备与会话”中开启当前 Web 面板会话，或通过 CLI / MCP 接入。
            </Body1>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {context.sessions.map((session) => {
                const online = isSessionOnlineAt(session, nowMs);
                const member = membersById.get(session.userId);
                const held = context.tasks.filter((t) => t.sessionId === session.sessionId);
                return (
                  <div
                    key={session.sessionId}
                    style={{
                      border: "1px solid var(--colorNeutralStroke2)",
                      borderRadius: 8,
                      padding: 10,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Badge appearance="filled" color={online ? "success" : "subtle"}>
                          {online ? "在线" : "离线"}
                        </Badge>
                        <Body2>
                          <strong>{member?.username ?? session.userId.slice(0, 8)}</strong>
                        </Body2>
                        <Badge appearance="outline" color="informative">
                          {session.device} · {session.harness}
                        </Badge>
                        {session.sessionId === context.sessionId ? (
                          <Badge appearance="tint" color="brand">
                            当前面板会话
                          </Badge>
                        ) : null}
                      </div>
                      <Caption1 title={formatUtcTime(session.lastSeen)} style={{ color: "var(--colorNeutralForeground3)" }}>
                        {formatRelativeTime(session.lastSeen, nowMs)}
                      </Caption1>
                    </div>

                    {held.length > 0 ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        {held.map((t) => (
                          <Button
                            key={t.taskId}
                            size="small"
                            appearance="subtle"
                            icon={<BranchFork20Regular />}
                            onClick={() => onSelectTask(t.taskId)}
                          >
                            {t.title}（{PROGRESS_META[t.progress].label}
                            {isTaskLeaseActiveAt(t, sessionsById, nowMs) ? "" : " · 租约已失效"}）
                          </Button>
                        ))}
                      </div>
                    ) : (
                      <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                        当前未持有任务
                      </Caption1>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Warning20Regular />
              <Subtitle2 as="h2">高优先级冲突与合并状态</Subtitle2>
            </div>
            <Button size="small" appearance="subtle" onClick={() => onNavigate("conflicts")}>
              全部冲突
            </Button>
          </div>
          <Divider style={{ flexGrow: 0 }} />
          {highConflicts.length === 0 ? (
            <Body1 style={{ color: "var(--colorNeutralForeground3)" }}>
              当前项目任务之间没有检测到范围重叠。
            </Body1>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {highConflicts.slice(0, 5).map((c, idx) => {
                const taskA = tasksById.get(c.taskId);
                const taskB = tasksById.get(c.otherTaskId);
                const meta = CONFLICT_META[c.level];
                return (
                  <div
                    key={`${c.taskId}-${c.otherTaskId}-${c.scope.path}-${idx}`}
                    style={{
                      border: "1px solid var(--colorNeutralStroke2)",
                      borderRadius: 8,
                      padding: 10,
                      display: "flex",
                      flexDirection: "column",
                      gap: 4
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Badge appearance="filled" color={meta.badgeColor}>
                        {meta.shortLabel}
                      </Badge>
                      <span className="mono">
                        {c.scope.repo}:{c.scope.path}
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <Button size="small" appearance="transparent" onClick={() => onSelectTask(c.taskId)} style={{ padding: 0 }}>
                        {taskA?.title ?? c.taskId.slice(0, 8)}
                      </Button>
                      <Caption1>↔</Caption1>
                      <Button size="small" appearance="transparent" onClick={() => onSelectTask(c.otherTaskId)} style={{ padding: 0 }}>
                        {taskB?.title ?? c.otherTaskId.slice(0, 8)}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {blockedMerges.length > 0 ? (
            <>
              <Divider style={{ flexGrow: 0 }} />
              <Caption1 style={{ fontWeight: 600 }}>等待合入或受前置依赖约束的任务</Caption1>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {blockedMerges.slice(0, 4).map((t) => (
                  <div
                    key={t.taskId}
                    style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
                  >
                    <Button size="small" appearance="transparent" onClick={() => onSelectTask(t.taskId)} style={{ padding: 0 }}>
                      {t.title}
                    </Button>
                    <div style={{ display: "flex", gap: 6 }}>
                      <Badge appearance="tint" color={PROGRESS_META[t.progress].color}>
                        {PROGRESS_META[t.progress].label}
                      </Badge>
                      <Badge appearance="outline" color={MERGE_META[t.merge].color}>
                        {MERGE_META[t.merge].label}
                        {t.blockers.length > 0 ? ` (${t.blockers.length} 前置)` : ""}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : null}
        </Card>
      </div>

      <div className="tq-two-col">
        <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Chat20Regular />
              <Subtitle2 as="h2">近期协作决策</Subtitle2>
            </div>
            <Button size="small" appearance="subtle" onClick={() => onNavigate("messages")}>
              查看沟通记录
            </Button>
          </div>
          <Divider style={{ flexGrow: 0 }} />
          {recentDecisions.length === 0 ? (
            <Body1 style={{ color: "var(--colorNeutralForeground3)" }}>
              尚未记录协作决策。可在“沟通与决策”中发布 decision 类型记录。
            </Body1>
          ) : (
            recentDecisions.map((m) => {
              const s = sessionsById.get(m.sessionId);
              const u = s ? membersById.get(s.userId) : undefined;
              const linkedTask = m.taskId ? tasksById.get(m.taskId) : undefined;
              return (
                <div
                  key={m.messageId}
                  style={{
                    border: "1px solid var(--colorNeutralStroke2)",
                    borderRadius: 8,
                    padding: 10,
                    display: "flex",
                    flexDirection: "column",
                    gap: 4
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Badge appearance="filled" color={MESSAGE_KIND_META[m.kind].color}>
                      {MESSAGE_KIND_META[m.kind].label}
                    </Badge>
                    <Caption1>
                      {u?.username ?? "会话"} ({s?.device ?? "-"} / {s?.harness ?? "-"})
                    </Caption1>
                    {linkedTask ? (
                      <Badge appearance="outline" color="informative">
                        任务：{linkedTask.title}
                      </Badge>
                    ) : null}
                    <Caption1 style={{ marginLeft: "auto", color: "var(--colorNeutralForeground3)" }}>
                      {formatRelativeTime(m.at, nowMs)}
                    </Caption1>
                  </div>
                  <Body1>{m.text}</Body1>
                </div>
              );
            })
          )}
        </Card>

        <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <Subtitle2 as="h2">实时事件流（游标 #{context.cursor}）</Subtitle2>
            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
              心跳不刷屏
            </Caption1>
          </div>
          <Divider style={{ flexGrow: 0 }} />
          {events.length === 0 ? (
            <Body1 style={{ color: "var(--colorNeutralForeground3)" }}>
              尚无新增增量事件；实时订阅已锚定在游标 #{context.cursor}。
            </Body1>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {events
                .slice(-8)
                .reverse()
                .map((ev) => {
                  const actor = membersById.get(ev.userId);
                  return (
                    <div
                      key={ev.cursor}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        borderBottom: "1px solid var(--colorNeutralStroke2)",
                        paddingBottom: 6
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Badge appearance="tint" color="informative">
                          #{ev.cursor}
                        </Badge>
                        <Body2 className="mono">{ev.type}</Body2>
                        <Caption1>{ev.type.startsWith("github.") ? "GitHub" : actor?.username ?? ev.userId.slice(0, 8)}</Caption1>
                        <Caption1 className="mono" style={{ color: "var(--colorNeutralForeground3)" }}>
                          {ev.subject.slice(0, 24)}
                        </Caption1>
                      </div>
                      <Caption1 title={formatUtcTime(ev.at)} style={{ color: "var(--colorNeutralForeground3)", whiteSpace: "nowrap" }}>
                        {formatRelativeTime(ev.at, nowMs)}
                      </Caption1>
                    </div>
                  );
                })}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
