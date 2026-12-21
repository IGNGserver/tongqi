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
import type { Context, Event, Member, Session, Task } from "@/lib/protocol";
import {
  CONFLICT_META,
  conflictPillClass,
  describeEventType,
  formatRelativeTime,
  formatUtcTime,
  isSessionOnlineAt,
  isTaskLeaseActiveAt,
  MERGE_META,
  mergePillClass,
  MESSAGE_KIND_META,
  messageKindPillClass,
  PROGRESS_META,
  progressPillClass
} from "@/lib/presence";

export type NavSection =
  | "home"
  | "usage"
  | "my-repos"
  | "site-admin"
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
  const blockedCount = activeTasks.filter((t) => t.progress === "blocked").length;
  const reviewCount = activeTasks.filter((t) => t.progress === "review").length;
  const waitingMerges = context.tasks.filter(
    (t) => t.merge === "waiting" || (t.progress === "finished" && t.merge !== "merged")
  );
  const pendingReplies = context.messages.filter((m) => m.needsReply);
  const decisionsCount = context.messages.filter((m) => m.kind === "decision").length;
  const highConflicts = [...context.conflicts].sort(
    (a, b) => CONFLICT_META[b.level].rank - CONFLICT_META[a.level].rank
  );
  const affectedPositionsCount = new Set(
    context.conflicts.map((c) => `${c.scope.repo}:${c.scope.path}`)
  ).size;
  const recentDecisions = context.messages
    .filter((m) => m.kind === "decision")
    .slice(-4)
    .reverse();
  const recentContracts = context.contracts.slice(-4).reverse();
  const recentEvents = events.slice(-8).reverse();

  return (
    <div className="tq-stack-lg">
      {/* Top 4 Equal KPI Bento Cards */}
      <div className="tq-bento-grid" aria-label="项目协作指标">
        <button
          type="button"
          className="tq-card tq-card-interactive tq-col-3 tq-kpi-card"
          data-testid="kpi-tasks"
          onClick={() => onNavigate("tasks")}
        >
          <span className="tq-row-between" style={{ width: "100%" }}>
            <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>进行中任务</Caption1>
            <span className="tq-icon-badge" aria-hidden="true">
              <TaskListLtr20Regular style={{ width: 18, height: 18 }} />
            </span>
          </span>
          <span className="tq-row" style={{ alignItems: "baseline" }}>
            <span className="tq-kpi-value">{activeTasks.length}</span>
            {blockedCount > 0 ? (
              <span className="tq-pill tq-pill-danger tq-tabular">受阻 {blockedCount}</span>
            ) : reviewCount > 0 ? (
              <span className="tq-pill tq-pill-warning tq-tabular">待评审 {reviewCount}</span>
            ) : activeTasks.length > 0 ? (
              <span className="tq-pill tq-pill-brand">推进中</span>
            ) : (
              <span className="tq-pill tq-pill-neutral">空闲</span>
            )}
          </span>
          <span className="tq-kpi-meta" style={{ marginTop: "auto", width: "100%" }}>
            <span>共 {context.tasks.length} 个任务</span>
            <span className="tq-link-inline" style={{ fontSize: 12.5, fontWeight: 600 }}>
              查看任务
              <ArrowRight16Regular aria-hidden="true" />
            </span>
          </span>
        </button>

        <button
          type="button"
          className="tq-card tq-card-interactive tq-col-3 tq-kpi-card"
          data-testid="kpi-conflicts"
          onClick={() => onNavigate("conflicts")}
        >
          <span className="tq-row-between" style={{ width: "100%" }}>
            <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>改动冲突</Caption1>
            <span className="tq-icon-badge" aria-hidden="true">
              <Warning20Regular style={{ width: 18, height: 18 }} />
            </span>
          </span>
          <span className="tq-row" style={{ alignItems: "baseline" }}>
            <span className="tq-kpi-value">{highConflicts.length}</span>
            {highConflicts[0] ? (
              <span className={conflictPillClass(highConflicts[0].level)}>
                {CONFLICT_META[highConflicts[0].level].shortLabel}
              </span>
            ) : (
              <span className="tq-pill tq-pill-success">无重叠</span>
            )}
          </span>
          <span className="tq-kpi-meta" style={{ marginTop: "auto", width: "100%" }}>
            <span>涉及 {affectedPositionsCount} 处位置</span>
            <span className="tq-link-inline" style={{ fontSize: 12.5, fontWeight: 600 }}>
              查看冲突
              <ArrowRight16Regular aria-hidden="true" />
            </span>
          </span>
        </button>

        <button
          type="button"
          className="tq-card tq-card-interactive tq-col-3 tq-kpi-card"
          data-testid="kpi-sessions"
          onClick={() => onNavigate("sessions")}
        >
          <span className="tq-row-between" style={{ width: "100%" }}>
            <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>在线设备</Caption1>
            <span className="tq-icon-badge" aria-hidden="true">
              <Laptop20Regular style={{ width: 18, height: 18 }} />
            </span>
          </span>
          <span className="tq-row" style={{ alignItems: "baseline" }}>
            <span className="tq-kpi-value">{onlineSessions.length}</span>
            <span className={`tq-pill ${onlineSessions.length > 0 ? "tq-pill-success" : "tq-pill-neutral"}`}>
              <span
                className={`tq-dot ${onlineSessions.length > 0 ? "tq-dot-online" : "tq-dot-offline"}`}
                aria-hidden="true"
              />
              {onlineSessions.length > 0 ? "在线" : "暂无在线"}
            </span>
          </span>
          <span className="tq-kpi-meta" style={{ marginTop: "auto", width: "100%" }}>
            <span>共 {context.sessions.length} 台设备</span>
            <span className="tq-link-inline" style={{ fontSize: 12.5, fontWeight: 600 }}>
              查看设备
              <ArrowRight16Regular aria-hidden="true" />
            </span>
          </span>
        </button>

        <button
          type="button"
          className="tq-card tq-card-interactive tq-col-3 tq-kpi-card"
          data-testid="kpi-messages"
          onClick={() => onNavigate("messages")}
        >
          <span className="tq-row-between" style={{ width: "100%" }}>
            <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>待回复消息</Caption1>
            <span className="tq-icon-badge" aria-hidden="true">
              <Chat20Regular style={{ width: 18, height: 18 }} />
            </span>
          </span>
          <span className="tq-row" style={{ alignItems: "baseline" }}>
            <span className="tq-kpi-value">{pendingReplies.length}</span>
            {pendingReplies.length > 0 ? (
              <span className="tq-pill tq-pill-warning">待回复</span>
            ) : (
              <span className="tq-pill tq-pill-success">已清空</span>
            )}
          </span>
          <span className="tq-kpi-meta" style={{ marginTop: "auto", width: "100%" }}>
            <span>结论 {decisionsCount} · 约定 {context.contracts.length}</span>
            <span className="tq-link-inline" style={{ fontSize: 12.5, fontWeight: 600 }}>
              查看消息
              <ArrowRight16Regular aria-hidden="true" />
            </span>
          </span>
        </button>
      </div>

      {/* Lower Balanced 12-Col Bento Grid */}
      <div className="tq-bento-grid">
        {/* Row 1: 7 + 5 */}
        <section className="tq-card tq-col-7 tq-stack-md">
          <div className="tq-row-between">
            <div className="tq-row">
              <Laptop20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" className="tq-text-main">
                团队当前在忙什么
              </Subtitle2>
            </div>
            <Caption1 className="tq-muted">自动检测在线状态</Caption1>
          </div>

          {context.sessions.length === 0 ? (
            <div className="tq-inner-surface">
              <Body1 className="tq-secondary" style={{ fontSize: 13.5 }}>
                暂时没有在线设备。点击右上角“开启协作”即可开始。
              </Body1>
            </div>
          ) : (
            <div className="tq-stack-sm">
              {context.sessions.map((session) => {
                const online = isSessionOnlineAt(session, nowMs);
                const member = membersById.get(session.userId);
                const held = context.tasks.filter((t) => t.sessionId === session.sessionId);
                return (
                  <div key={session.sessionId} className="tq-inner-surface tq-stack-xs" style={{ padding: 12 }}>
                    <div className="tq-row-between">
                      <div className="tq-row">
                        <span className={`tq-pill ${online ? "tq-pill-success" : "tq-pill-neutral"}`}>
                          <span
                            className={`tq-dot ${online ? "tq-dot-online" : "tq-dot-offline"}`}
                            aria-hidden="true"
                          />
                          {online ? "在线" : "离线"}
                        </span>
                        <Body2 className="tq-text-main">
                          <strong>{member?.username ?? "成员"}</strong>
                        </Body2>
                        <span className="tq-pill tq-pill-info">
                          {session.device} · {session.harness}
                        </span>
                        {session.sessionId === context.sessionId ? (
                          <span className="tq-pill tq-pill-brand">本机</span>
                        ) : null}
                      </div>
                      <Caption1 className="tq-tabular tq-muted" title={formatUtcTime(session.lastSeen)}>
                        {formatRelativeTime(session.lastSeen, nowMs)}
                      </Caption1>
                    </div>

                    {held.length > 0 ? (
                      <div className="tq-row" style={{ gap: 6 }}>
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
                            {t.title} · {PROGRESS_META[t.progress].label}
                            {isTaskLeaseActiveAt(t, sessionsById, nowMs) ? "" : "（已离线）"}
                          </Button>
                        ))}
                      </div>
                    ) : (
                      <Caption1 className="tq-muted">暂时空闲</Caption1>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="tq-card tq-col-5 tq-stack-md">
          <div className="tq-row-between">
            <div className="tq-row">
              <Warning20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" className="tq-text-main">
                冲突与待合并
              </Subtitle2>
            </div>
            <Button size="small" appearance="subtle" onClick={() => onNavigate("conflicts")}>
              全部冲突
            </Button>
          </div>

          {highConflicts.length === 0 ? (
            <div className="tq-inner-surface">
              <Body1 className="tq-secondary" style={{ fontSize: 13.5 }}>
                目前各任务之间没有改动重叠。
              </Body1>
            </div>
          ) : (
            <div className="tq-stack-xs" style={{ gap: 8 }}>
              {highConflicts.slice(0, 5).map((c, idx) => {
                const taskA = tasksById.get(c.taskId);
                const taskB = tasksById.get(c.otherTaskId);
                const meta = CONFLICT_META[c.level];
                return (
                  <div
                    key={`${c.taskId}-${c.otherTaskId}-${c.scope.path}-${idx}`}
                    className="tq-inner-surface tq-stack-xs"
                    style={{ padding: 12 }}
                  >
                    <div className="tq-row">
                      <span className={conflictPillClass(c.level)}>{meta.shortLabel}</span>
                      <span className="mono tq-tabular tq-text-main" style={{ fontSize: 12.5 }}>
                        {c.scope.repo}:{c.scope.path}
                      </span>
                    </div>
                    <div className="tq-row" style={{ gap: 6 }}>
                      <Button
                        size="small"
                        appearance="transparent"
                        onClick={() => onSelectTask(c.taskId)}
                        style={{ padding: 0, minWidth: 0, height: "auto" }}
                      >
                        {taskA?.title ?? "任务"}
                      </Button>
                      <Caption1 className="tq-muted">↔</Caption1>
                      <Button
                        size="small"
                        appearance="transparent"
                        onClick={() => onSelectTask(c.otherTaskId)}
                        style={{ padding: 0, minWidth: 0, height: "auto" }}
                      >
                        {taskB?.title ?? "任务"}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {waitingMerges.length > 0 ? (
            <div className="tq-stack-xs" style={{ gap: 8, paddingTop: 10, borderTop: "1px solid var(--tq-border)" }}>
              <div className="tq-row-between">
                <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>
                  待合并任务
                </Caption1>
                <Button
                  size="small"
                  appearance="transparent"
                  onClick={() => onNavigate("dependencies")}
                  style={{ padding: 0, minWidth: 0, height: "auto" }}
                >
                  依赖与约定
                </Button>
              </div>
              <div className="tq-stack-xs">
                {waitingMerges.slice(0, 4).map((t) => (
                  <div
                    key={t.taskId}
                    className="tq-inner-surface tq-row-between"
                    style={{ padding: "8px 12px" }}
                  >
                    <Button
                      size="small"
                      appearance="transparent"
                      onClick={() => onSelectTask(t.taskId)}
                      style={{ padding: 0, minWidth: 0, height: "auto" }}
                    >
                      {t.title}
                    </Button>
                    <div className="tq-row" style={{ gap: 6 }}>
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
        <section className="tq-card tq-col-6 tq-stack-md">
          <div className="tq-row-between">
            <div className="tq-row">
              <DocumentText20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" className="tq-text-main">
                近期结论与约定
              </Subtitle2>
            </div>
            <div className="tq-row" style={{ gap: 4 }}>
              <Button size="small" appearance="subtle" onClick={() => onNavigate("messages")}>
                查看消息
              </Button>
              <Button size="small" appearance="subtle" onClick={() => onNavigate("dependencies")}>
                全部约定
              </Button>
            </div>
          </div>

          <div className="tq-stack-xs" style={{ gap: 8 }}>
            <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>
              近期结论
            </Caption1>
            {recentDecisions.length === 0 ? (
              <div className="tq-inner-surface" style={{ padding: 12 }}>
                <Body1 className="tq-muted" style={{ fontSize: 13 }}>
                  还没有记录过结论。去“消息与结论”记下重要决定。
                </Body1>
              </div>
            ) : (
              recentDecisions.map((m) => {
                const s = sessionsById.get(m.sessionId);
                const u = s ? membersById.get(s.userId) : undefined;
                const linkedTask = m.taskId ? tasksById.get(m.taskId) : undefined;
                return (
                  <div key={m.messageId} className="tq-inner-surface tq-stack-xs" style={{ padding: 12 }}>
                    <div className="tq-row" style={{ gap: 6 }}>
                      <span className={messageKindPillClass(m.kind)}>
                        {MESSAGE_KIND_META[m.kind].label}
                      </span>
                      <Caption1 className="tq-secondary">
                        {u?.username ?? "成员"}
                      </Caption1>
                      {linkedTask ? (
                        <span className="tq-pill tq-pill-neutral">{linkedTask.title}</span>
                      ) : null}
                      <Caption1 className="tq-tabular tq-muted" style={{ marginLeft: "auto" }}>
                        {formatRelativeTime(m.at, nowMs)}
                      </Caption1>
                    </div>
                    <Body1 className="tq-text-main" style={{ fontSize: 13.5, lineHeight: 1.55, overflowWrap: "anywhere" }}>
                      {m.text}
                    </Body1>
                  </div>
                );
              })
            )}
          </div>

          <div className="tq-stack-xs" style={{ gap: 8, paddingTop: 10, borderTop: "1px solid var(--tq-border)" }}>
            <div className="tq-row-between">
              <Caption1 className="tq-secondary" style={{ fontWeight: 600 }}>
                近期接口约定
              </Caption1>
              <span className="tq-pill tq-pill-neutral tq-tabular">{context.contracts.length} 项</span>
            </div>
            {recentContracts.length === 0 ? (
              <Caption1 className="tq-muted">
                尚未登记接口约定。跨任务修改同一接口或数据结构前，建议先记录约定。
              </Caption1>
            ) : (
              recentContracts.map((c) => {
                const ownerTask = tasksById.get(c.taskId);
                return (
                  <div key={c.key} className="tq-inner-surface tq-stack-xs" style={{ padding: "10px 12px", gap: 4 }}>
                    <div className="tq-row">
                      <span className="mono tq-text-main" style={{ fontWeight: 600, fontSize: 12.5 }}>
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
                    <Caption1 className="tq-secondary" style={{ lineHeight: 1.45, overflowWrap: "anywhere" }}>
                      {c.after}
                    </Caption1>
                  </div>
                );
              })
            )}
          </div>
        </section>

        <section className="tq-card tq-col-6 tq-stack-md" data-testid="activity-feed">
          <div className="tq-row-between">
            <div className="tq-row">
              <Pulse20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
              <Subtitle2 as="h2" className="tq-text-main">
                最近动态
              </Subtitle2>
            </div>
          </div>

          {recentEvents.length === 0 ? (
            <div className="tq-inner-surface">
              <Body1 className="tq-secondary" style={{ fontSize: 13.5 }}>
                暂时没有新动态，有变化时会在这里自动出现。
              </Body1>
            </div>
          ) : (
            <div className="tq-stack-xs">
              {recentEvents.map((ev) => {
                const actor = ev.type.startsWith("github.")
                  ? "GitHub"
                  : membersById.get(ev.userId)?.username ?? "成员";
                const matchedTask = tasksById.get(ev.subject);
                const subjectLabel = matchedTask
                  ? `「${matchedTask.title}」`
                  : ev.type === "put_contract"
                    ? `「${ev.subject}」`
                    : "";
                return (
                  <div
                    key={ev.cursor}
                    className="tq-inner-surface tq-row-between"
                    data-testid="activity-item"
                    data-event-type={ev.type}
                    style={{ padding: "9px 12px" }}
                  >
                    <div className="tq-row" style={{ gap: 6, minWidth: 0 }}>
                      <Body2 className="tq-text-main" style={{ fontSize: 13, fontWeight: 600 }}>
                        {actor}
                      </Body2>
                      <Caption1 className="tq-secondary" style={{ fontSize: 13 }}>
                        {describeEventType(ev.type)}
                        {subjectLabel}
                      </Caption1>
                    </div>
                    <Caption1
                      className="tq-tabular tq-muted"
                      title={formatUtcTime(ev.at)}
                      style={{ whiteSpace: "nowrap", flexShrink: 0 }}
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
