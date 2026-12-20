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
  Select,
  Subtitle2
} from "@fluentui/react-components";
import {
  BranchCompare20Regular,
  CheckmarkCircle20Regular,
  Filter20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import type { ConflictLevel, Context, Member, Session, Task } from "@/lib/protocol";
import { CONFLICT_LEVELS } from "@/lib/protocol";
import { CONFLICT_META, isSessionOnlineAt, PROGRESS_META } from "@/lib/presence";

interface ConflictsViewProps {
  context: Context;
  nowMs: number;
  onSelectTask: (taskId: string) => void;
}

export function ConflictsView({ context, nowMs, onSelectTask }: ConflictsViewProps) {
  const [levelFilter, setLevelFilter] = useState<"all" | ConflictLevel>("all");
  const [repoFilter, setRepoFilter] = useState<string>("all");

  const tasksById = new Map<string, Task>(context.tasks.map((t) => [t.taskId, t]));
  const sessionsById = new Map<string, Session>(context.sessions.map((s) => [s.sessionId, s]));
  const membersById = new Map<string, Member>(context.members.map((m) => [m.userId, m]));

  const sorted = [...context.conflicts]
    .filter((c) => (levelFilter === "all" ? true : c.level === levelFilter))
    .filter((c) => (repoFilter === "all" ? true : c.scope.repo === repoFilter || c.otherScope.repo === repoFilter))
    .sort((a, b) => CONFLICT_META[b.level].rank - CONFLICT_META[a.level].rank);

  const countByLevel = new Map<ConflictLevel, number>();
  for (const level of CONFLICT_LEVELS) countByLevel.set(level, 0);
  for (const c of context.conflicts) {
    countByLevel.set(c.level, (countByLevel.get(c.level) ?? 0) + 1);
  }

  function renderHolder(task: Task | undefined) {
    if (!task) return "未知任务";
    if (!task.sessionId) return "未认领";
    const s = sessionsById.get(task.sessionId);
    if (!s) return `会话 ${task.sessionId.slice(0, 8)}`;
    const u = membersById.get(s.userId);
    const online = isSessionOnlineAt(s, nowMs);
    return `${u?.username ?? s.userId.slice(0, 8)} · ${s.device}/${s.harness} (${online ? "在线" : "离线"})`;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Card
        className="tq-card"
        style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}
      >
        <div
          className="tq-section-head"
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 12
          }}
        >
          <div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <BranchCompare20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2">冲突严重度矩阵</Subtitle2>
              <Badge appearance="tint" color={context.conflicts.length > 0 ? "warning" : "success"} className="tq-tabular">
                {context.conflicts.length}
              </Badge>
            </div>
            <Caption1
              style={{
                color: "var(--tq-text-muted, var(--colorNeutralForeground3))",
                display: "block",
                marginTop: 4
              }}
            >
              全局冲突对仅列一次；仅活跃独占资源（exclusive）会阻止写入，其余级别用于提前发现并决定并行或串行整合顺序。
            </Caption1>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Filter20Regular style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }} />
            <Select
              aria-label="按冲突严重度筛选"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as "all" | ConflictLevel)}
            >
              <option value="all">全部级别 ({context.conflicts.length})</option>
              {CONFLICT_LEVELS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {CONFLICT_META[lvl].label} ({countByLevel.get(lvl) ?? 0})
                </option>
              ))}
            </Select>
            <Select
              aria-label="按仓库筛选冲突"
              value={repoFilter}
              onChange={(e) => setRepoFilter(e.target.value)}
            >
              <option value="all">全部仓库</option>
              {context.repos.map((repo) => (
                <option key={repo} value={repo}>
                  {repo}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <div className="tq-inner-surface" style={{ padding: 10, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {CONFLICT_LEVELS.map((lvl) => {
            const meta = CONFLICT_META[lvl];
            const count = countByLevel.get(lvl) ?? 0;
            const active = levelFilter === lvl;
            return (
              <Button
                key={lvl}
                size="small"
                appearance={active ? "primary" : "outline"}
                className="tq-tabular"
                onClick={() => setLevelFilter((prev) => (prev === lvl ? "all" : lvl))}
              >
                {meta.shortLabel}：{count}
              </Button>
            );
          })}
          {levelFilter !== "all" || repoFilter !== "all" ? (
            <Button
              size="small"
              appearance="subtle"
              style={{ marginLeft: "auto" }}
              onClick={() => {
                setLevelFilter("all");
                setRepoFilter("all");
              }}
            >
              重置筛选
            </Button>
          ) : null}
        </div>
      </Card>

      {sorted.length === 0 ? (
        <Card className="tq-card" style={{ padding: 28, display: "flex", alignItems: "center", gap: 12 }}>
          <CheckmarkCircle20Regular style={{ color: "var(--tq-pill-success-fg, var(--colorStatusSuccessForeground1))", flexShrink: 0 }} />
          <Body1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
            当前筛选条件下没有冲突记录。可在任务详情中使用“预检冲突 (check_conflicts)”提前评估拟改动的范围。
          </Body1>
        </Card>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {sorted.map((conflict, idx) => {
            const meta = CONFLICT_META[conflict.level];
            const taskA = tasksById.get(conflict.taskId);
            const taskB = tasksById.get(conflict.otherTaskId);
            const sessionA = taskA?.sessionId ? sessionsById.get(taskA.sessionId) : undefined;
            const sessionB = taskB?.sessionId ? sessionsById.get(taskB.sessionId) : undefined;
            const onlineA = sessionA ? isSessionOnlineAt(sessionA, nowMs) : false;
            const onlineB = sessionB ? isSessionOnlineAt(sessionB, nowMs) : false;
            return (
              <Card
                key={`${conflict.taskId}-${conflict.otherTaskId}-${conflict.scope.path}-${idx}`}
                className="tq-card"
                style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Warning20Regular style={{ color: "var(--tq-pill-warning-fg, var(--colorPaletteDarkOrangeForeground1))" }} />
                  <Badge appearance="tint" color={meta.badgeColor}>
                    {meta.label}
                  </Badge>
                  <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                    {meta.description}
                  </Caption1>
                </div>
                <Divider />
                <div className="tq-two-col">
                  <div
                    className="tq-inner-surface"
                    style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Button
                        size="small"
                        appearance="secondary"
                        onClick={() => onSelectTask(conflict.taskId)}
                      >
                        任务 A：{taskA?.title ?? conflict.taskId.slice(0, 8)}
                      </Button>
                      {taskA ? (
                        <Badge appearance="tint" color={PROGRESS_META[taskA.progress].color}>
                          {PROGRESS_META[taskA.progress].label}
                        </Badge>
                      ) : null}
                    </div>
                    <Caption1 style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                      {sessionA ? (
                        <span className={`tq-dot ${onlineA ? "tq-dot-online" : "tq-dot-offline"}`} aria-hidden="true" />
                      ) : null}
                      {renderHolder(taskA)}
                    </Caption1>
                    <Body2 className="mono tq-tabular" style={{ color: "var(--tq-text, inherit)" }}>
                      [{conflict.scope.kind}] {conflict.scope.repo} :: {conflict.scope.path}
                      {conflict.scope.symbol ? `#${conflict.scope.symbol}` : ""}
                    </Body2>
                  </div>

                  <div
                    className="tq-inner-surface"
                    style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Button
                        size="small"
                        appearance="secondary"
                        onClick={() => onSelectTask(conflict.otherTaskId)}
                      >
                        任务 B：{taskB?.title ?? conflict.otherTaskId.slice(0, 8)}
                      </Button>
                      {taskB ? (
                        <Badge appearance="tint" color={PROGRESS_META[taskB.progress].color}>
                          {PROGRESS_META[taskB.progress].label}
                        </Badge>
                      ) : null}
                    </div>
                    <Caption1 style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                      {sessionB ? (
                        <span className={`tq-dot ${onlineB ? "tq-dot-online" : "tq-dot-offline"}`} aria-hidden="true" />
                      ) : null}
                      {renderHolder(taskB)}
                    </Caption1>
                    <Body2 className="mono tq-tabular" style={{ color: "var(--tq-text, inherit)" }}>
                      [{conflict.otherScope.kind}] {conflict.otherScope.repo} :: {conflict.otherScope.path}
                      {conflict.otherScope.symbol ? `#${conflict.otherScope.symbol}` : ""}
                    </Body2>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
