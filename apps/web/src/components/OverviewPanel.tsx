"use client";

import React from "react";
import { Body1, Body2, Button, Caption1, Subtitle2 } from "@fluentui/react-components";
import {
  ArrowRight16Regular,
  BranchFork20Regular,
  Chat20Regular,
  DocumentText20Regular,
  Laptop20Regular,
  Pulse20Regular,
  TaskListLtr20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import type {
  ConflictLevel,
  Context,
  Event,
  Member,
  MergeState,
  Session,
  Task,
  TaskProgress
} from "@/lib/protocol";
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

function conflictPillClass(level: ConflictLevel): string {
  if (level === "exclusive" || level === "contract") return "tq-pill tq-pill-danger";
  if (level === "coordinate" || level === "warn") return "tq-pill tq-pill-warning";
  return "tq-pill tq-pill-info";
}

function progressPillClass(progress: TaskProgress): string {
  switch (progress) {
    case "active":
      return "tq-pill tq-pill-brand";
    case "testing":
      return "tq-pill tq-pill-info";
    case "blocked":
      return "tq-pill tq-pill-danger";
    case "review":
      return "tq-pill tq-pill-warning";
    case "finished":
      return "tq-pill tq-pill-success";
  }
}

function mergePillClass(merge: MergeState): string {
  switch (merge) {
    case "merged":
      return "tq-pill tq-pill-success";
    case "waiting":
      return "tq-pill tq-pill-warning";
    case "open":
      return "tq-pill tq-pill-neutral";
  }
}

const iconBadgeStyle: React.CSSProperties = {
  width: 32,
  height: 32,
  borderRadius: 10,
  background: "var(--tq-surface-subtle)",
  border: "1px solid var(--tq-border)",
  color: "var(--tq-text-secondary)",
  display: "grid",
  placeItems: "center",
  flexShrink: 0
};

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
  const blockedCount = activeTasks.filter((t) => t.progress === "blocked").length;
  const reviewCount = activeTasks.filter((t) => t.progress === "review").length;
  const blockedMerges = context.tasks.filter(
    (t) => t.merge === "waiting" || (t.progress === "finished" && t.merge !== "merged")
  );
  const pendingReplies = context.messages.filter((m) => m.needsReply);
  const decisionsCount = context.messages.filter((m) => m.kind === "decision").length;
  const highConflicts = [...context.conflicts].sort(
    (a, b) => CONFLICT_META[b.level].rank - CONFLICT_META[a.level].rank
  );
  const recentDecisions = context.messages
    .filter((m) => m.kind === "decision")
    .slice(-4)
    .reverse();
  const recentContracts = context.contracts.slice(-4).reverse();
  const recentEvents = events.slice(-8).reverse();

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Top 4 Equal KPI Bento Cards (12-col: 3 + 3 + 3 + 3) */}
      <div className="tq-bento-grid" aria-label="项目协作指标">
        <button
          type="button"
          className="tq-card tq-card-interactive tq-col-3 tq-kpi-card"
          onClick={() => onNavigate("tasks")}
          style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
        >
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              width: "100%"
            }}
          >
            <Caption1 style={{ color: "var(--tq-text-secondary)", fontWeight: 600 }}>活跃任务</Caption1>
            <span style={iconBadgeStyle} aria-hidden="true">
              <TaskListLtr20Regular style={{ width: 18, height: 18 }} />
            </span>
          </span>
          <span style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <span className="tq-kpi-value" style={{ color: "var(--tq-text)" }}>
              {activeTasks.length}
            </span>
            {blockedCount > 0 ? (
              <span className="tq-pill tq-pill-danger tq-tabular">受阻 {blockedCount}</span>
            ) : reviewCount > 0 ? (
              <span className="tq-pill tq-pill-warning tq-tabular">待评审 {reviewCount}</span>
            ) : activeTasks.length > 0 ? (
              <span className="tq-pill tq-pill-brand">推进中</span>
            ) : (
              <span className="tq-pill tq-pill-neutral">暂无活跃</span>
            )}
          </span>
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginTop: "auto",
              flexWrap: "wrap",
              width: "100%"
            }}
          >
            <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted)" }}>
              共 {context.tasks.length} 个任务
            </Caption1>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 12.5,
                fontWeight: 600,
                color: "var(--tq-accent-text)"
              }}
            >
              管理任务
              <ArrowRight16Regular aria-hidden="true" />
            </span>
          </span>
        </button>

        <button
          type="button"
          className="tq-card tq-card-interactive tq-col-3 tq-kpi-card"
          onClick={() => onNavigate("conflicts")}
          style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
        >
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              width: "100%"
            }}
          >
            <Caption1 style={{ color: "var(--tq-text-secondary)", fontWeight: 600 }}>冲突预警</Caption1>
            <span style={iconBadgeStyle} aria-hidden="true">
              <Warning20Regular style={{ width: 18, height: 18 }} />
            </span>
          </span>
          <span style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <span className="tq-kpi-value" style={{ color: "var(--tq-text)" }}>
              {highConflicts.length}
            </span>
            {highConflicts[0] ? (
              <span className={conflictPillClass(highConflicts[0].level)}>
                最高：{CONFLICT_META[highConflicts[0].level].shortLabel}
              </span>
            ) : (
              <span className="tq-pill tq-pill-success">无重叠</span>
            )}
          </span>
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginTop: "auto",
              flexWrap: "wrap",
              width: "100%"
            }}
          >
            <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted)" }}>
              待合入 {blockedMerges.length} 项
            </Caption1>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 12.5,
                fontWeight: 600,
                color: "var(--tq-accent-text)"
              }}
            >
              冲突雷达
              <ArrowRight16Regular aria-hidden="true" />
            </span>
          </span>
        </button>

        <button
          type="button"
          className="tq-card tq-card-interactive tq-col-3 tq-kpi-card"
          onClick={() => onNavigate("sessions")}
          style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
        >
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              width: "100%"
            }}
          >
            <Caption1 style={{ color: "var(--tq-text-secondary)", fontWeight: 600 }}>在线设备</Caption1>
            <span style={iconBadgeStyle} aria-hidden="true">
              <Laptop20Regular style={{ width: 18, height: 18 }} />
            </span>
          </span>
          <span style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <span className="tq-kpi-value" style={{ color: "var(--tq-text)" }}>
              {onlineSessions.length}
            </span>
            <span
              className={`tq-pill ${onlineSessions.length > 0 ? "tq-pill-success" : "tq-pill-neutral"}`}
              style={{ gap: 6 }}
            >
              <span
                className={`tq-dot ${onlineSessions.length > 0 ? "tq-dot-online" : "tq-dot-offline"}`}
                aria-hidden="true"
              />
              {onlineSessions.length > 0 ? "在线" : "暂无在线"}
            </span>
          </span>
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginTop: "auto",
              flexWrap: "wrap",
              width: "100%"
            }}
          >
            <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted)" }}>
              共 {context.sessions.length} 个会话
            </Caption1>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 12.5,
                fontWeight: 600,
                color: "var(--tq-accent-text)"
              }}
            >
              在线分布
              <ArrowRight16Regular aria-hidden="true" />
            </span>
          </span>
        </button>

        <button
          type="button"
          className="tq-card tq-card-interactive tq-col-3 tq-kpi-card"
          onClick={() => onNavigate("messages")}
          style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
        >
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              width: "100%"
            }}
          >
            <Caption1 style={{ color: "var(--tq-text-secondary)", fontWeight: 600 }}>待决策</Caption1>
            <span style={iconBadgeStyle} aria-hidden="true">
              <Chat20Regular style={{ width: 18, height: 18 }} />
            </span>
          </span>
          <span style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <span className="tq-kpi-value" style={{ color: "var(--tq-text)" }}>
              {pendingReplies.length}
            </span>
            {pendingReplies.length > 0 ? (
              <span className="tq-pill tq-pill-warning">待回复</span>
            ) : (
              <span className="tq-pill tq-pill-success">已清空</span>
            )}
          </span>
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginTop: "auto",
              flexWrap: "wrap",
              width: "100%"
            }}
          >
            <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted)" }}>
              决策 {decisionsCount} · 契约 {context.contracts.length}
            </Caption1>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 12.5,
                fontWeight: 600,
                color: "var(--tq-accent-text)"
              }}
            >
              沟通决策
              <ArrowRight16Regular aria-hidden="true" />
            </span>
          </span>
        </button>
      </div>

      {/* Lower Balanced 12-Col Bento Grid */}
      <div className="tq-bento-grid">
        {/* Row 1: 7 + 5 */}
        <section
          className="tq-card tq-col-7"
          style={{ padding: 20, display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap"
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Laptop20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" style={{ color: "var(--tq-text)" }}>
                谁在哪里做什么
              </Subtitle2>
            </div>
            <Caption1 style={{ color: "var(--tq-text-muted)" }}>90 秒无心跳自动标离线</Caption1>
          </div>

          {context.sessions.length === 0 ? (
            <div className="tq-inner-surface" style={{ padding: 14 }}>
              <Body1 style={{ color: "var(--tq-text-secondary)", fontSize: 13.5 }}>
                暂无已注册会话。可在“设备与会话”中开启当前 Web 面板会话，或通过 CLI / MCP 接入。
              </Body1>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {context.sessions.map((session) => {
                const online = isSessionOnlineAt(session, nowMs);
                const member = membersById.get(session.userId);
                const held = context.tasks.filter((t) => t.sessionId === session.sessionId);
                return (
                  <div
                    key={session.sessionId}
                    className="tq-inner-surface"
                    style={{
                      padding: 12,
                      display: "flex",
                      flexDirection: "column",
                      gap: 8
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        flexWrap: "wrap"
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span
                          className={`tq-pill ${online ? "tq-pill-success" : "tq-pill-neutral"}`}
                          style={{ gap: 6 }}
                        >
                          <span
                            className={`tq-dot ${online ? "tq-dot-online" : "tq-dot-offline"}`}
                            aria-hidden="true"
                          />
                          {online ? "在线" : "离线"}
                        </span>
                        <Body2 style={{ color: "var(--tq-text)" }}>
                          <strong>{member?.username ?? session.userId.slice(0, 8)}</strong>
                        </Body2>
                        <span className="tq-pill tq-pill-info">
                          {session.device} · {session.harness}
                        </span>
                        {session.sessionId === context.sessionId ? (
                          <span className="tq-pill tq-pill-brand">当前面板会话</span>
                        ) : null}
                      </div>
                      <Caption1
                        className="tq-tabular"
                        title={formatUtcTime(session.lastSeen)}
                        style={{ color: "var(--tq-text-muted)" }}
                      >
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
                            icon={<BranchFork20Regular style={{ width: 16, height: 16 }} />}
                            onClick={() => onSelectTask(t.taskId)}
                            style={{
                              background: "var(--tq-surface)",
                              border: "1px solid var(--tq-border)"
                            }}
                          >
                            {t.title}（{PROGRESS_META[t.progress].label}
                            {isTaskLeaseActiveAt(t, sessionsById, nowMs) ? "" : " · 租约已失效"}）
                          </Button>
                        ))}
                      </div>
                    ) : (
                      <Caption1 style={{ color: "var(--tq-text-muted)" }}>当前未持有任务</Caption1>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section
          className="tq-card tq-col-5"
          style={{ padding: 20, display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap"
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Warning20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" style={{ color: "var(--tq-text)" }}>
                冲突与待合入摘要
              </Subtitle2>
            </div>
            <Button size="small" appearance="subtle" onClick={() => onNavigate("conflicts")}>
              全部冲突
            </Button>
          </div>

          {highConflicts.length === 0 ? (
            <div className="tq-inner-surface" style={{ padding: 14 }}>
              <Body1 style={{ color: "var(--tq-text-secondary)", fontSize: 13.5 }}>
                当前项目任务之间没有检测到范围重叠。
              </Body1>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {highConflicts.slice(0, 5).map((c, idx) => {
                const taskA = tasksById.get(c.taskId);
                const taskB = tasksById.get(c.otherTaskId);
                const meta = CONFLICT_META[c.level];
                return (
                  <div
                    key={`${c.taskId}-${c.otherTaskId}-${c.scope.path}-${idx}`}
                    className="tq-inner-surface"
                    style={{
                      padding: 12,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span className={conflictPillClass(c.level)}>{meta.shortLabel}</span>
                      <span className="mono tq-tabular" style={{ fontSize: 12.5, color: "var(--tq-text)" }}>
                        {c.scope.repo}:{c.scope.path}
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <Button
                        size="small"
                        appearance="transparent"
                        onClick={() => onSelectTask(c.taskId)}
                        style={{ padding: 0, minWidth: 0, height: "auto" }}
                      >
                        {taskA?.title ?? c.taskId.slice(0, 8)}
                      </Button>
                      <Caption1 style={{ color: "var(--tq-text-muted)" }}>↔</Caption1>
                      <Button
                        size="small"
                        appearance="transparent"
                        onClick={() => onSelectTask(c.otherTaskId)}
                        style={{ padding: 0, minWidth: 0, height: "auto" }}
                      >
                        {taskB?.title ?? c.otherTaskId.slice(0, 8)}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {blockedMerges.length > 0 ? (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 8,
                paddingTop: 10,
                borderTop: "1px solid var(--tq-border)"
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8
                }}
              >
                <Caption1 style={{ fontWeight: 600, color: "var(--tq-text-secondary)" }}>
                  等待合入或受前置依赖约束
                </Caption1>
                <Button
                  size="small"
                  appearance="transparent"
                  onClick={() => onNavigate("dependencies")}
                  style={{ padding: 0, minWidth: 0, height: "auto" }}
                >
                  依赖与契约
                </Button>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {blockedMerges.slice(0, 4).map((t) => (
                  <div
                    key={t.taskId}
                    className="tq-inner-surface"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                      padding: "8px 12px"
                    }}
                  >
                    <Button
                      size="small"
                      appearance="transparent"
                      onClick={() => onSelectTask(t.taskId)}
                      style={{ padding: 0, minWidth: 0, height: "auto" }}
                    >
                      {t.title}
                    </Button>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <span className={progressPillClass(t.progress)}>
                        {PROGRESS_META[t.progress].label}
                      </span>
                      <span className={`${mergePillClass(t.merge)} tq-tabular`}>
                        {MERGE_META[t.merge].label}
                        {t.blockers.length > 0 ? ` (${t.blockers.length})` : ""}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>

        {/* Row 2: 6 + 6 */}
        <section
          className="tq-card tq-col-6"
          style={{ padding: 20, display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap"
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <DocumentText20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" style={{ color: "var(--tq-text)" }}>
                近期决策与共享契约
              </Subtitle2>
            </div>
            <div style={{ display: "flex", gap: 4 }}>
              <Button size="small" appearance="subtle" onClick={() => onNavigate("messages")}>
                沟通记录
              </Button>
              <Button size="small" appearance="subtle" onClick={() => onNavigate("dependencies")}>
                全部契约
              </Button>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <Caption1 style={{ fontWeight: 600, color: "var(--tq-text-secondary)" }}>
              近期协作决策
            </Caption1>
            {recentDecisions.length === 0 ? (
              <div className="tq-inner-surface" style={{ padding: 12 }}>
                <Body1 style={{ color: "var(--tq-text-muted)", fontSize: 13 }}>
                  尚未记录协作决策。可在“沟通与决策”中发布 decision 类型记录。
                </Body1>
              </div>
            ) : (
              recentDecisions.map((m) => {
                const s = sessionsById.get(m.sessionId);
                const u = s ? membersById.get(s.userId) : undefined;
                const linkedTask = m.taskId ? tasksById.get(m.taskId) : undefined;
                return (
                  <div
                    key={m.messageId}
                    className="tq-inner-surface"
                    style={{
                      padding: 12,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span className="tq-pill tq-pill-brand">
                        {MESSAGE_KIND_META[m.kind].label}
                      </span>
                      <Caption1 style={{ color: "var(--tq-text-secondary)" }}>
                        {u?.username ?? "会话"} ({s?.device ?? "-"} / {s?.harness ?? "-"})
                      </Caption1>
                      {linkedTask ? (
                        <span className="tq-pill tq-pill-neutral">{linkedTask.title}</span>
                      ) : null}
                      <Caption1
                        className="tq-tabular"
                        style={{ marginLeft: "auto", color: "var(--tq-text-muted)" }}
                      >
                        {formatRelativeTime(m.at, nowMs)}
                      </Caption1>
                    </div>
                    <Body1
                      style={{
                        fontSize: 13.5,
                        color: "var(--tq-text)",
                        lineHeight: 1.55,
                        overflowWrap: "anywhere"
                      }}
                    >
                      {m.text}
                    </Body1>
                  </div>
                );
              })
            )}
          </div>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              paddingTop: 10,
              borderTop: "1px solid var(--tq-border)"
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Caption1 style={{ fontWeight: 600, color: "var(--tq-text-secondary)" }}>
                近期共享契约
              </Caption1>
              <span className="tq-pill tq-pill-neutral tq-tabular">{context.contracts.length} 项</span>
            </div>
            {recentContracts.length === 0 ? (
              <Caption1 style={{ color: "var(--tq-text-muted)" }}>
                尚未登记共享契约。跨任务改动 API 或数据结构前建议先登记。
              </Caption1>
            ) : (
              recentContracts.map((c) => {
                const ownerTask = tasksById.get(c.taskId);
                return (
                  <div
                    key={c.key}
                    className="tq-inner-surface"
                    style={{
                      padding: "10px 12px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 4
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span className="mono" style={{ fontWeight: 600, fontSize: 12.5, color: "var(--tq-text)" }}>
                        {c.key}
                      </span>
                      <span className="tq-pill tq-pill-brand tq-tabular">v{c.version}</span>
                      {ownerTask ? (
                        <Button
                          size="small"
                          appearance="transparent"
                          onClick={() => onSelectTask(ownerTask.taskId)}
                          style={{ padding: 0, minWidth: 0, height: "auto", marginLeft: "auto" }}
                        >
                          {ownerTask.title}
                        </Button>
                      ) : null}
                    </div>
                    <Caption1
                      style={{
                        color: "var(--tq-text-secondary)",
                        lineHeight: 1.45,
                        overflowWrap: "anywhere"
                      }}
                    >
                      {c.after}
                    </Caption1>
                  </div>
                );
              })
            )}
          </div>
        </section>

        <section
          className="tq-card tq-col-6"
          style={{ padding: 20, display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap"
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Pulse20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" style={{ color: "var(--tq-text)" }}>
                实时事件流
              </Subtitle2>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span className="tq-pill tq-pill-neutral tq-tabular">游标 #{context.cursor}</span>
              <Caption1 style={{ color: "var(--tq-text-muted)" }}>心跳不刷屏</Caption1>
            </div>
          </div>

          {recentEvents.length === 0 ? (
            <div className="tq-inner-surface" style={{ padding: 14 }}>
              <Body1 style={{ color: "var(--tq-text-secondary)", fontSize: 13.5 }}>
                尚无新增增量事件；实时订阅已锚定在游标{" "}
                <span className="tq-tabular mono">#{context.cursor}</span>。
              </Body1>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {recentEvents.map((ev) => {
                const actor = membersById.get(ev.userId);
                return (
                  <div
                    key={ev.cursor}
                    className="tq-inner-surface"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      padding: "9px 12px"
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        flexWrap: "wrap",
                        minWidth: 0
                      }}
                    >
                      <span className="tq-pill tq-pill-info tq-tabular">#{ev.cursor}</span>
                      <Body2 className="mono" style={{ color: "var(--tq-text)", fontSize: 12.5 }}>
                        {ev.type}
                      </Body2>
                      <Caption1 style={{ color: "var(--tq-text-secondary)" }}>
                        {ev.type.startsWith("github.")
                          ? "GitHub"
                          : actor?.username ?? ev.userId.slice(0, 8)}
                      </Caption1>
                      <Caption1
                        className="mono tq-tabular"
                        style={{ color: "var(--tq-text-muted)" }}
                      >
                        {ev.subject.slice(0, 24)}
                      </Caption1>
                    </div>
                    <Caption1
                      className="tq-tabular"
                      title={formatUtcTime(ev.at)}
                      style={{ color: "var(--tq-text-muted)", whiteSpace: "nowrap", flexShrink: 0 }}
                    >
                      {formatRelativeTime(ev.at, nowMs)}
                    </Caption1>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
