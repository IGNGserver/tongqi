"use client";

import React, { useState } from "react";
import {
  Body1,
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
  Warning20Regular
} from "@fluentui/react-icons";
import type { ConflictLevel, Context, Member, Session, Task } from "@/lib/protocol";
import { CONFLICT_LEVELS } from "@/lib/protocol";
import {
  CONFLICT_META,
  conflictPillClass,
  isSessionOnlineAt,
  PROGRESS_META,
  progressPillClass,
  SCOPE_KIND_LABELS
} from "@/lib/presence";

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
    if (!s) return "离线成员";
    const u = membersById.get(s.userId);
    const online = isSessionOnlineAt(s, nowMs);
    return `${u?.username ?? "成员"} · ${s.device} / ${s.harness}（${online ? "在线" : "离线"}）`;
  }

  return (
    <div className="tq-stack-lg">
      <Card className="tq-card tq-stack-md" style={{ padding: 18 }}>
        <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
          <div className="tq-stack-xs">
            <div className="tq-row">
              <BranchCompare20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2">改动冲突</Subtitle2>
              <span className={`tq-pill tq-tabular ${context.conflicts.length > 0 ? "tq-pill-warning" : "tq-pill-success"}`}>
                {context.conflicts.length}
              </span>
            </div>
            <Caption1 className="tq-muted">
              提前发现哪些任务改到了同一处。只有“独占锁”会阻止同时修改，其余情况请协调好顺序。
            </Caption1>
          </div>
          {context.repos.length > 1 ? (
            <Select
              aria-label="按仓库筛选"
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
          ) : null}
        </div>

        <div className="tq-inner-surface tq-row" style={{ padding: 10 }}>
          <Button
            size="small"
            appearance={levelFilter === "all" ? "primary" : "outline"}
            className="tq-tabular"
            onClick={() => setLevelFilter("all")}
          >
            全部：{context.conflicts.length}
          </Button>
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
              重置
            </Button>
          ) : null}
        </div>
      </Card>

      {sorted.length === 0 ? (
        <Card className="tq-card tq-row" style={{ padding: 28, gap: 12 }}>
          <CheckmarkCircle20Regular style={{ color: "var(--tq-pill-success-fg)", flexShrink: 0 }} />
          <Body1 className="tq-secondary">
            当前没有改动冲突。你可以在任务详情里点击“先检查有没有冲突”，提前确认打算改的文件。
          </Body1>
        </Card>
      ) : (
        <div className="tq-stack-md" style={{ gap: 12 }}>
          {sorted.map((conflict, idx) => {
            const meta = CONFLICT_META[conflict.level];
            const taskA = tasksById.get(conflict.taskId);
            const taskB = tasksById.get(conflict.otherTaskId);
            const sessionA = taskA?.sessionId ? sessionsById.get(taskA.sessionId) : undefined;
            const sessionB = taskB?.sessionId ? sessionsById.get(taskB.sessionId) : undefined;
            const onlineA = sessionA ? isSessionOnlineAt(sessionA, nowMs) : false;
            const onlineB = sessionB ? isSessionOnlineAt(sessionB, nowMs) : false;
            const sameScope =
              conflict.scope.repo === conflict.otherScope.repo &&
              conflict.scope.path === conflict.otherScope.path &&
              conflict.scope.kind === conflict.otherScope.kind &&
              (conflict.scope.symbol ?? "") === (conflict.otherScope.symbol ?? "");

            return (
              <Card
                key={`${conflict.taskId}-${conflict.otherTaskId}-${conflict.scope.path}-${idx}`}
                className="tq-card tq-stack-sm"
                style={{ padding: 18, gap: 12 }}
              >
                <div className="tq-row">
                  <Warning20Regular style={{ color: "var(--tq-pill-warning-fg)", flexShrink: 0 }} />
                  <span className={conflictPillClass(conflict.level)}>{meta.label}</span>
                  <span className="mono tq-tabular tq-text-main" style={{ fontSize: 13, fontWeight: 600 }}>
                    {conflict.scope.repo} : {conflict.scope.path}
                    {conflict.scope.symbol ? `#${conflict.scope.symbol}` : ""}
                  </span>
                  <Caption1 className="tq-secondary">· {meta.description}</Caption1>
                </div>
                <Divider />
                <div className="tq-two-col">
                  <div className="tq-inner-surface tq-stack-xs" style={{ padding: 12, gap: 8 }}>
                    <div className="tq-row">
                      <span className="tq-text-main" style={{ fontSize: 13.5, fontWeight: 600 }}>
                        {taskA?.title ?? "任务"}
                      </span>
                      {taskA ? (
                        <span className={progressPillClass(taskA.progress)}>
                          {PROGRESS_META[taskA.progress].label}
                        </span>
                      ) : null}
                    </div>
                    <Caption1 className="tq-muted" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      {sessionA ? (
                        <span className={`tq-dot ${onlineA ? "tq-dot-online" : "tq-dot-offline"}`} aria-hidden="true" />
                      ) : null}
                      {renderHolder(taskA)}
                    </Caption1>
                    {!sameScope ? (
                      <Caption1 className="mono tq-tabular tq-secondary">
                        [{SCOPE_KIND_LABELS[conflict.scope.kind]}] {conflict.scope.repo}:{conflict.scope.path}
                        {conflict.scope.symbol ? `#${conflict.scope.symbol}` : ""}
                      </Caption1>
                    ) : null}
                    <Button
                      size="small"
                      appearance="outline"
                      onClick={() => onSelectTask(conflict.taskId)}
                      style={{ alignSelf: "flex-start" }}
                    >
                      查看任务
                    </Button>
                  </div>

                  <div className="tq-inner-surface tq-stack-xs" style={{ padding: 12, gap: 8 }}>
                    <div className="tq-row">
                      <span className="tq-text-main" style={{ fontSize: 13.5, fontWeight: 600 }}>
                        {taskB?.title ?? "任务"}
                      </span>
                      {taskB ? (
                        <span className={progressPillClass(taskB.progress)}>
                          {PROGRESS_META[taskB.progress].label}
                        </span>
                      ) : null}
                    </div>
                    <Caption1 className="tq-muted" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      {sessionB ? (
                        <span className={`tq-dot ${onlineB ? "tq-dot-online" : "tq-dot-offline"}`} aria-hidden="true" />
                      ) : null}
                      {renderHolder(taskB)}
                    </Caption1>
                    {!sameScope ? (
                      <Caption1 className="mono tq-tabular tq-secondary">
                        [{SCOPE_KIND_LABELS[conflict.otherScope.kind]}] {conflict.otherScope.repo}:{conflict.otherScope.path}
                        {conflict.otherScope.symbol ? `#${conflict.otherScope.symbol}` : ""}
                      </Caption1>
                    ) : null}
                    <Button
                      size="small"
                      appearance="outline"
                      onClick={() => onSelectTask(conflict.otherTaskId)}
                      style={{ alignSelf: "flex-start" }}
                    >
                      查看任务
                    </Button>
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
