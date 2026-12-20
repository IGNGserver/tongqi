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
  Select,
  Subtitle2
} from "@fluentui/react-components";
import {
  Add20Regular,
  Branch20Regular,
  Dismiss20Regular,
  Search20Regular,
  TaskListSquareLtr20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import type {
  Binding,
  Conflict,
  Context,
  EditableProgress,
  Member,
  MergeState,
  Scope,
  ScopeKind,
  Session,
  TaskProgress
} from "@/lib/protocol";
import {
  ALL_PROGRESS_STATES,
  SCOPE_KINDS,
  validateBinding,
  validateScope
} from "@/lib/protocol";
import {
  CHECKS_META,
  CONFLICT_META,
  isTaskLeaseActiveAt,
  MERGE_META,
  PROGRESS_META,
  SCOPE_KIND_LABELS
} from "@/lib/presence";
import { TaskInspector } from "./TaskInspector";

interface TasksBoardProps {
  context: Context;
  nowMs: number;
  busy: boolean;
  hasActivePanelSession: boolean;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onStartTask: (payload: {
    title: string;
    planned?: Scope[];
    bindings?: Binding[];
  }) => Promise<string | null>;
  onClaimTask: (taskId: string) => Promise<void>;
  onHandoffTask: (taskId: string, note: string, toSessionId?: string) => Promise<boolean>;
  onReportProgress: (
    taskId: string,
    progress: EditableProgress,
    note: string,
    bindings?: Binding[]
  ) => Promise<boolean>;
  onUpdateScope: (
    taskId: string,
    source: "planned" | "actual",
    scopes: Scope[]
  ) => Promise<boolean>;
  onCheckConflicts: (taskId: string, scopes?: Scope[]) => Promise<Conflict[] | null>;
  onSetDependencies: (taskId: string, dependsOn: string[]) => Promise<boolean>;
  onFinishTask: (
    taskId: string,
    result: { summary: string; tests: string; handoff: string }
  ) => Promise<boolean>;
  onRecordMerge: (taskId: string) => Promise<void>;
}

export function TasksBoard({
  context,
  nowMs,
  busy,
  hasActivePanelSession,
  selectedTaskId,
  onSelectTask,
  onStartTask,
  onClaimTask,
  onHandoffTask,
  onReportProgress,
  onUpdateScope,
  onCheckConflicts,
  onSetDependencies,
  onFinishTask,
  onRecordMerge
}: TasksBoardProps) {
  const [search, setSearch] = useState("");
  const [progressFilter, setProgressFilter] = useState<"all" | TaskProgress>("all");
  const [mergeFilter, setMergeFilter] = useState<"all" | MergeState>("all");
  const [showCreateForm, setShowCreateForm] = useState(false);

  // Start task form state
  const [newTitle, setNewTitle] = useState("");
  const [initScopeRepo, setInitScopeRepo] = useState(context.repos[0] ?? "");
  const [initScopeKind, setInitScopeKind] = useState<ScopeKind>("file");
  const [initScopePath, setInitScopePath] = useState("");
  const [initBranch, setInitBranch] = useState("");
  const [initTarget, setInitTarget] = useState("main");
  const [initSha, setInitSha] = useState("");
  const [initPr, setInitPr] = useState("");
  const [createErr, setCreateErr] = useState<string | null>(null);

  const sessionsById = new Map<string, Session>(context.sessions.map((s) => [s.sessionId, s]));
  const membersById = new Map<string, Member>(context.members.map((m) => [m.userId, m]));

  const filteredTasks = context.tasks.filter((t) => {
    if (progressFilter !== "all" && t.progress !== progressFilter) return false;
    if (mergeFilter !== "all" && t.merge !== mergeFilter) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const hay = [
        t.title,
        t.note ?? "",
        ...t.planned.map((s) => `${s.repo}/${s.path}`),
        ...t.actual.map((s) => `${s.repo}/${s.path}`),
        ...t.bindings.map((b) => `${b.repo} ${b.branch} ${b.pr ?? ""}`)
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const selectedTask =
    (selectedTaskId ? context.tasks.find((t) => t.taskId === selectedTaskId) : null) ??
    filteredTasks[0] ??
    null;

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setCreateErr(null);
    const title = newTitle.trim();
    if (!title) {
      setCreateErr("任务标题不能为空");
      return;
    }
    const repoToUse = initScopeRepo || context.repos[0] || "";
    const planned: Scope[] = [];
    if (initScopePath.trim()) {
      if (!repoToUse) {
        setCreateErr("请先在“项目与凭据”中登记仓库，再填写计划范围");
        return;
      }
      const s: Scope = { repo: repoToUse, kind: initScopeKind, path: initScopePath.trim() };
      const err = validateScope(s);
      if (err) {
        setCreateErr(err);
        return;
      }
      planned.push(s);
    }

    const bindings: Binding[] = [];
    if (initBranch.trim() || initSha.trim()) {
      if (!repoToUse) {
        setCreateErr("请先登记仓库，再填写分支绑定");
        return;
      }
      const b: Binding = {
        repo: repoToUse,
        branch: initBranch.trim(),
        target: initTarget.trim() || "main",
        baseSha: initSha.trim().toLowerCase(),
        ...(initPr.trim() ? { pr: Number(initPr.trim()) } : {})
      };
      const err = validateBinding(b);
      if (err) {
        setCreateErr(err);
        return;
      }
      bindings.push(b);
    }

    const createdId = await onStartTask({
      title,
      ...(planned.length > 0 ? { planned } : {}),
      ...(bindings.length > 0 ? { bindings } : {})
    });
    if (createdId) {
      setNewTitle("");
      setInitScopePath("");
      setInitBranch("");
      setInitSha("");
      setInitPr("");
      setShowCreateForm(false);
      onSelectTask(createdId);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Card
        className="tq-card"
        style={{ padding: 16, display: "flex", flexDirection: "column", gap: 0 }}
      >
        <div
          className="tq-section-head"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap"
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flex: 1, minWidth: 220 }}>
            <Input
              aria-label="搜索任务标题、分支或文件路径"
              contentBefore={<Search20Regular style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }} />}
              value={search}
              onChange={(_, d) => setSearch(d.value)}
              placeholder="按任务名、分支、PR 或路径筛选…"
              style={{ flex: 1, minWidth: 200 }}
            />
            <Select
              aria-label="按开发进度筛选"
              value={progressFilter}
              onChange={(e) => setProgressFilter(e.target.value as "all" | TaskProgress)}
            >
              <option value="all">全部开发进度</option>
              {ALL_PROGRESS_STATES.map((p) => (
                <option key={p} value={p}>
                  {PROGRESS_META[p].label}
                </option>
              ))}
            </Select>
            <Select
              aria-label="按合并状态筛选"
              value={mergeFilter}
              onChange={(e) => setMergeFilter(e.target.value as "all" | MergeState)}
            >
              <option value="all">全部合并状态</option>
              <option value="open">未合入 (open)</option>
              <option value="waiting">等待前置 (waiting)</option>
              <option value="merged">已合入 (merged)</option>
            </Select>
          </div>
          <Button
            appearance={showCreateForm ? "secondary" : "primary"}
            icon={showCreateForm ? <Dismiss20Regular /> : <Add20Regular />}
            disabled={!hasActivePanelSession || busy}
            aria-expanded={showCreateForm}
            aria-controls="tq-create-task-panel"
            title={hasActivePanelSession ? "创建并由当前面板会话认领新任务" : "请先在“设备与会话”开启面板会话"}
            onClick={() => setShowCreateForm((v) => !v)}
          >
            {showCreateForm ? "收起新建" : "新建并认领任务"}
          </Button>
        </div>

        <div
          id="tq-create-task-panel"
          className="tq-drawer-panel"
          data-open={showCreateForm ? "true" : "false"}
          aria-hidden={!showCreateForm}
          inert={!showCreateForm}
        >
          <div className="tq-drawer-inner">
            <Divider style={{ margin: "14px 0" }} />
            <div className="tq-inner-surface" style={{ padding: 16 }}>
              <form onSubmit={handleCreateSubmit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <TaskListSquareLtr20Regular style={{ color: "var(--tq-accent)" }} />
                  <Subtitle2 as="h3">新建并认领任务 (start_task)</Subtitle2>
                </div>
                {createErr ? (
                  <MessageBar intent="error" role="alert">
                    <MessageBarBody>{createErr}</MessageBarBody>
                  </MessageBar>
                ) : null}
                <Field label="任务标题" required>
                  <Input
                    value={newTitle}
                    onChange={(_, d) => setNewTitle(d.value)}
                    placeholder="例如 分页接口与游标契约"
                    disabled={busy}
                  />
                </Field>
                <div className="tq-form-row">
                  <Field label="初始计划范围仓库（可选）">
                    <Select
                      value={initScopeRepo || context.repos[0] || ""}
                      onChange={(e) => setInitScopeRepo(e.target.value)}
                      disabled={busy || context.repos.length === 0}
                    >
                      {context.repos.length === 0 ? (
                        <option value="">暂无已登记仓库</option>
                      ) : (
                        context.repos.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))
                      )}
                    </Select>
                  </Field>
                  <Field label="初始范围类型">
                    <Select
                      value={initScopeKind}
                      onChange={(e) => setInitScopeKind(e.target.value as ScopeKind)}
                      disabled={busy}
                    >
                      {SCOPE_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {SCOPE_KIND_LABELS[k]}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="初始计划路径 / 资源名（可选）">
                    <Input
                      value={initScopePath}
                      onChange={(_, d) => setInitScopePath(d.value)}
                      placeholder="例如 src/api/list.ts"
                      disabled={busy}
                    />
                  </Field>
                </div>
                <div className="tq-form-row">
                  <Field label="开发分支（可选）">
                    <Input value={initBranch} onChange={(_, d) => setInitBranch(d.value)} placeholder="feature/pages" disabled={busy} />
                  </Field>
                  <Field label="目标分支">
                    <Input value={initTarget} onChange={(_, d) => setInitTarget(d.value)} placeholder="main" disabled={busy} />
                  </Field>
                  <Field label="基线 SHA（与分支同填）">
                    <Input className="tq-tabular" value={initSha} onChange={(_, d) => setInitSha(d.value)} placeholder="abc1234" disabled={busy} />
                  </Field>
                  <Field label="PR 编号（可选）">
                    <Input className="tq-tabular" value={initPr} onChange={(_, d) => setInitPr(d.value)} placeholder="42" disabled={busy} />
                  </Field>
                </div>
                <div style={{ display: "flex", gap: 8, paddingTop: 2 }}>
                  <Button type="submit" appearance="primary" disabled={busy}>
                    创建并认领
                  </Button>
                  <Button type="button" appearance="subtle" disabled={busy} onClick={() => setShowCreateForm(false)}>
                    取消
                  </Button>
                </div>
              </form>
            </div>
          </div>
        </div>
      </Card>

      {filteredTasks.length === 0 ? (
        <Card className="tq-card" style={{ padding: 28, display: "flex", alignItems: "center", gap: 12 }}>
          <TaskListSquareLtr20Regular style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))", flexShrink: 0 }} />
          <Body1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
            没有匹配的任务。{hasActivePanelSession ? "点击右上角“新建并认领任务”开始协作。" : "开启面板会话后即可新建或认领任务。"}
          </Body1>
        </Card>
      ) : (
        <div className="tq-split-tasks">
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 4px" }}>
              <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))", fontWeight: 600 }}>
                任务队列 · {filteredTasks.length} / {context.tasks.length}
              </Caption1>
              {search.trim() || progressFilter !== "all" || mergeFilter !== "all" ? (
                <Button
                  size="small"
                  appearance="transparent"
                  onClick={() => {
                    setSearch("");
                    setProgressFilter("all");
                    setMergeFilter("all");
                  }}
                >
                  清除筛选
                </Button>
              ) : null}
            </div>
            <div
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
              role="list"
              aria-label="项目任务列表"
            >
              {filteredTasks.map((task) => {
                const holder = task.sessionId ? sessionsById.get(task.sessionId) : null;
                const holderMember = holder ? membersById.get(holder.userId) : null;
                const leaseFresh = isTaskLeaseActiveAt(task, sessionsById, nowMs);
                const relatedConflicts = context.conflicts.filter(
                  (c) => c.taskId === task.taskId || c.otherTaskId === task.taskId
                );
                const topConflict = relatedConflicts.sort(
                  (a, b) => CONFLICT_META[b.level].rank - CONFLICT_META[a.level].rank
                )[0];
                const isSelected = selectedTask?.taskId === task.taskId;

                return (
                  <button
                    key={task.taskId}
                    type="button"
                    role="listitem"
                    className="tq-task-row-btn"
                    data-selected={isSelected ? "true" : "false"}
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => onSelectTask(task.taskId)}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <Body2>
                        <strong>{task.title}</strong>
                      </Body2>
                      {topConflict ? (
                        <Badge
                          appearance="tint"
                          color={CONFLICT_META[topConflict.level].badgeColor}
                          className="tq-tabular"
                          icon={<Warning20Regular style={{ fontSize: 13 }} />}
                        >
                          {CONFLICT_META[topConflict.level].shortLabel} ({relatedConflicts.length})
                        </Badge>
                      ) : null}
                    </div>

                    {/* Independent status badges */}
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <Badge appearance="tint" color={PROGRESS_META[task.progress].color}>
                        {PROGRESS_META[task.progress].label}
                      </Badge>
                      <Badge appearance="tint" color={CHECKS_META[task.checks].color}>
                        {CHECKS_META[task.checks].label}
                      </Badge>
                      <Badge appearance="tint" color={MERGE_META[task.merge].color}>
                        {MERGE_META[task.merge].label}
                      </Badge>
                    </div>

                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))", display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {holder ? (
                          <>
                            <span className={`tq-dot ${leaseFresh ? "tq-dot-online" : "tq-dot-offline"}`} aria-hidden="true" />
                            <span>
                              {holderMember?.username ?? holder.userId.slice(0, 8)} · {holder.device}/{holder.harness} ({leaseFresh ? "在线持有" : "租约已过期"})
                            </span>
                          </>
                        ) : (
                          "未认领 / 已释放"
                        )}
                      </Caption1>
                      <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                        计划 {task.planned.length} / 实际 {task.actual.length}
                        {task.blockers.length > 0 ? ` · 阻断 ${task.blockers.length}` : ""}
                      </Caption1>
                    </div>

                    {task.bindings.length > 0 ? (
                      <Caption1
                        className="mono tq-tabular"
                        style={{
                          color: "var(--tq-text-muted, var(--colorNeutralForeground3))",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5
                        }}
                      >
                        <Branch20Regular style={{ fontSize: 13, flexShrink: 0 }} />
                        <span>
                          {task.bindings
                            .map((b) => `${b.repo}@${b.branch}${b.pr ? ` (#${b.pr})` : ""}`)
                            .join(" · ")}
                        </span>
                      </Caption1>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            {selectedTask ? (
              <TaskInspector
                context={context}
                task={selectedTask}
                nowMs={nowMs}
                busy={busy}
                hasActivePanelSession={hasActivePanelSession}
                onClaimTask={onClaimTask}
                onHandoffTask={onHandoffTask}
                onReportProgress={onReportProgress}
                onUpdateScope={onUpdateScope}
                onCheckConflicts={onCheckConflicts}
                onSetDependencies={onSetDependencies}
                onFinishTask={onFinishTask}
                onRecordMerge={onRecordMerge}
              />
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
