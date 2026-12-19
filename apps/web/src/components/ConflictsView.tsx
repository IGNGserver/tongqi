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
import { Warning20Regular } from "@fluentui/react-icons";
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
      <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
          <div>
            <Subtitle2 as="h2">冲突严重度矩阵</Subtitle2>
            <Caption1 style={{ color: "var(--colorNeutralForeground3)", display: "block" }}>
              全局冲突对仅列一次；仅活跃独占资源（exclusive）会阻止写入，其余级别用于提前发现并决定并行或串行整合顺序。
            </Caption1>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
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

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {CONFLICT_LEVELS.map((lvl) => {
            const meta = CONFLICT_META[lvl];
            const count = countByLevel.get(lvl) ?? 0;
            return (
              <Button
                key={lvl}
                size="small"
                appearance={levelFilter === lvl ? "primary" : "outline"}
                onClick={() => setLevelFilter((prev) => (prev === lvl ? "all" : lvl))}
              >
                {meta.shortLabel}：{count}
              </Button>
            );
          })}
        </div>
      </Card>

      {sorted.length === 0 ? (
        <Card style={{ padding: 20 }}>
          <Body1 style={{ color: "var(--colorNeutralForeground3)" }}>
            当前筛选条件下没有冲突记录。可在任务详情中使用“预检冲突 (check_conflicts)”提前评估拟改动的范围。
          </Body1>
        </Card>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {sorted.map((conflict, idx) => {
            const meta = CONFLICT_META[conflict.level];
            const taskA = tasksById.get(conflict.taskId);
            const taskB = tasksById.get(conflict.otherTaskId);
            return (
              <Card
                key={`${conflict.taskId}-${conflict.otherTaskId}-${conflict.scope.path}-${idx}`}
                style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Warning20Regular />
                  <Badge appearance="filled" color={meta.badgeColor}>
                    {meta.label}
                  </Badge>
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                    {meta.description}
                  </Caption1>
                </div>
                <Divider />
                <div className="tq-two-col">
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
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
                    <Caption1>{renderHolder(taskA)}</Caption1>
                    <Body2 className="mono">
                      [{conflict.scope.kind}] {conflict.scope.repo} :: {conflict.scope.path}
                      {conflict.scope.symbol ? `#${conflict.scope.symbol}` : ""}
                    </Body2>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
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
                    <Caption1>{renderHolder(taskB)}</Caption1>
                    <Body2 className="mono">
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
