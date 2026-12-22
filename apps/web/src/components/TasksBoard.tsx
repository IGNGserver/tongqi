"use client";

import React, { useEffect, useRef, useState } from "react";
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
  checksPillClass,
  CONFLICT_META,
  conflictPillClass,
  isTaskLeaseActiveAt,
  MERGE_META,
  mergePillClass,
  PROGRESS_META,
  progressPillClass,
  SCOPE_KIND_LABELS
} from "@/lib/presence";
import { TaskInspector } from "./TaskInspector";
import { TqCombobox, TqDropdown } from "@/components/ui";

interface TasksBoardProps {
  context: Context;
  nowMs: number;
  busy: boolean;
  hasActivePanelSession: boolean;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onOpenSessions?: () => void;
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
  onOpenSessions,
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
  const [mobileView, setMobileView] = useState<"list" | "detail">(
    selectedTaskId ? "detail" : "list"
  );

  const lastRow = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    setMobileView(selectedTaskId ? "detail" : "list");
  }, [selectedTaskId]);

  function backToList() {
    setMobileView("list");
    onSelectTask(null);
    requestAnimationFrame(() => lastRow.current?.focus());
  }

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
      setCreateErr("请填写任务名称");
      return;
    }
    const repoToUse = initScopeRepo || context.repos[0] || "";
    const planned: Scope[] = [];
    if (initScopePath.trim()) {
      if (!repoToUse) {
        setCreateErr("请先在“项目设置”中接入仓库，再填写要改的文件");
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
        setCreateErr("请先接入仓库，再关联分支");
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
      setMobileView("detail");
    }
  }

  return (
    <div className="tq-stack-lg">
      <Card className="tq-card tq-task-controls" data-detail={mobileView === "detail" && filteredTasks.length > 0}
        style={{ padding: 16, display: "flex", flexDirection: "column", gap: 0 }}>
        <div className="tq-section-head">
          <div className="tq-row" style={{ flex: 1, minWidth: 220 }}>
            <Input
              aria-label="搜索任务名、分支或文件"
              contentBefore={<Search20Regular className="tq-muted" />}
              value={search}
              onChange={(_, d) => setSearch(d.value)}
              placeholder="搜索任务名、分支或文件…"
              style={{ flex: 1, minWidth: 180 }}
            />
            <TqDropdown
              ariaLabel="按任务进度筛选"
              value={progressFilter}
              onChange={(v) => setProgressFilter(v as "all" | TaskProgress)}
              options={[
                { value: "all", label: "全部进度" },
                ...ALL_PROGRESS_STATES.map((p) => ({ value: p, label: PROGRESS_META[p].label }))
              ]}
            />
            <TqDropdown
              ariaLabel="按合并状态筛选"
              value={mergeFilter}
              onChange={(v) => setMergeFilter(v as "all" | MergeState)}
              options={[
                { value: "all", label: "全部合并状态" },
                { value: "open", label: "未合并" },
                { value: "waiting", label: "等待前置" },
                { value: "merged", label: "已合并" }
              ]}
            />
          </div>

          <Button
            appearance={showCreateForm ? "secondary" : "primary"}
            data-testid="new-task-btn"
            icon={showCreateForm ? <Dismiss20Regular /> : <Add20Regular />}
            disabled={!hasActivePanelSession || busy}
            aria-expanded={showCreateForm}
            aria-controls="tq-create-task-panel"
            onClick={() => setShowCreateForm((v) => !v)}
          >
            {showCreateForm ? "收起" : "新建任务"}
          </Button>
        </div>

        {!hasActivePanelSession ? (
          <div className="tq-row" style={{ marginTop: 10 }}>
            <Caption1 className="tq-muted">当前为只读模式。</Caption1>
            {onOpenSessions ? (
              <Button size="small" appearance="outline" onClick={onOpenSessions}>
                开启协作
              </Button>
            ) : null}
          </div>
        ) : null}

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
              <form onSubmit={handleCreateSubmit} className="tq-stack-sm" style={{ gap: 12 }}>
                <div className="tq-row">
                  <TaskListSquareLtr20Regular style={{ color: "var(--tq-accent)" }} />
                  <Subtitle2 as="h3">新建任务</Subtitle2>
                </div>
                {createErr ? (
                  <MessageBar intent="error" role="alert">
                    <MessageBarBody>{createErr}</MessageBarBody>
                  </MessageBar>
                ) : null}

                <div className="tq-form-row">
                  <Field label="任务名称" required>
                    <Input
                      data-testid="new-task-title"
                      value={newTitle}
                      onChange={(_, d) => setNewTitle(d.value)}
                      placeholder="例如：优化分页加载体验"
                      disabled={busy}
                    />
                  </Field>
                  <Field label="打算改的文件（可选）">
                    <Input
                      data-testid="new-task-scope-path"
                      value={initScopePath}
                      onChange={(_, d) => setInitScopePath(d.value)}
                      placeholder="例如：src/api/list.ts"
                      disabled={busy}
                    />
                  </Field>
                </div>

                <details className="tq-details" data-testid="new-task-advanced">
                  <summary className="tq-details-summary">
                    高级：关联 Git 分支、PR 与范围类型（可选）
                  </summary>
                  <div className="tq-details-body">
                    <div className="tq-form-row">
                      <Field label="所属仓库">
                        <TqCombobox
                          ariaLabel="所属仓库"
                          value={initScopeRepo || context.repos[0] || ""}
                          onChange={setInitScopeRepo}
                          disabled={busy || context.repos.length === 0}
                          fullWidth
                          placeholder="暂无已接入仓库"
                          searchPlaceholder="搜索仓库…"
                          options={context.repos.map((r) => ({ value: r, label: r }))}
                        />
                      </Field>
                      <Field label="范围类型">
                        <TqDropdown
                          ariaLabel="范围类型"
                          value={initScopeKind}
                          onChange={(v) => setInitScopeKind(v as ScopeKind)}
                          disabled={busy}
                          fullWidth
                          options={SCOPE_KINDS.map((k) => ({ value: k, label: SCOPE_KIND_LABELS[k] }))}
                        />
                      </Field>
                    </div>
                    <div className="tq-form-row">
                      <Field label="开发分支">
                        <Input
                          value={initBranch}
                          onChange={(_, d) => setInitBranch(d.value)}
                          placeholder="feature/pages"
                          disabled={busy}
                        />
                      </Field>
                      <Field label="目标分支">
                        <Input
                          value={initTarget}
                          onChange={(_, d) => setInitTarget(d.value)}
                          placeholder="main"
                          disabled={busy}
                        />
                      </Field>
                      <Field label="起始提交编号">
                        <Input
                          className="tq-tabular"
                          value={initSha}
                          onChange={(_, d) => setInitSha(d.value)}
                          placeholder="abc1234"
                          disabled={busy}
                        />
                      </Field>
                      <Field label="PR 编号">
                        <Input
                          className="tq-tabular"
                          value={initPr}
                          onChange={(_, d) => setInitPr(d.value)}
                          placeholder="42"
                          disabled={busy}
                        />
                      </Field>
                    </div>
                  </div>
                </details>

                <div className="tq-row" style={{ paddingTop: 2 }}>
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
        <Card className="tq-card tq-row" style={{ padding: 28, gap: 12 }}>
          <TaskListSquareLtr20Regular className="tq-muted" style={{ flexShrink: 0 }} />
          <Body1 className="tq-secondary">
            还没有匹配的任务。{hasActivePanelSession ? "点击右上角“新建任务”开始协作。" : "开启协作后就可以新建并认领任务。"}
          </Body1>
        </Card>
      ) : (
        <div className="tq-split-tasks" data-mobile-view={mobileView}>
          <div className="tq-tasks-list-col tq-stack-sm">
            <div className="tq-row-between" style={{ padding: "0 4px" }}>
              <Caption1 className="tq-tabular tq-muted" style={{ fontWeight: 600 }}>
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
            <div className="tq-stack-sm" role="list" aria-label="项目任务列表">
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
                    onClick={(event) => {
                      lastRow.current = event.currentTarget;
                      onSelectTask(task.taskId);
                      setMobileView("detail");
                    }}
                  >
                    <div className="tq-row-between">
                      <Body2>
                        <strong>{task.title}</strong>
                      </Body2>
                      {topConflict ? (
                        <span className={`${conflictPillClass(topConflict.level)} tq-tabular`}>
                          <Warning20Regular style={{ width: 13, height: 13 }} aria-hidden="true" />
                          {CONFLICT_META[topConflict.level].shortLabel} {relatedConflicts.length}
                        </span>
                      ) : null}
                    </div>

                    <div className="tq-row" style={{ gap: 6 }}>
                      <span className={progressPillClass(task.progress)}>
                        {PROGRESS_META[task.progress].label}
                      </span>
                      {task.checks !== "unknown" ? (
                        <span className={checksPillClass(task.checks)}>
                          {CHECKS_META[task.checks].label}
                        </span>
                      ) : null}
                      <span className={mergePillClass(task.merge)}>
                        {MERGE_META[task.merge].label}
                      </span>
                    </div>

                    <div className="tq-row-between">
                      <Caption1 className="tq-secondary" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {holder ? (
                          <>
                            <span className={`tq-dot ${leaseFresh ? "tq-dot-online" : "tq-dot-offline"}`} aria-hidden="true" />
                            <span>
                              {holderMember?.username ?? "成员"} · {leaseFresh ? "处理中" : "已离线"}
                            </span>
                          </>
                        ) : (
                          "未认领"
                        )}
                      </Caption1>
                      <Caption1 className="tq-tabular tq-muted">
                        改 {task.actual.length > 0 ? task.actual.length : task.planned.length} 项
                        {task.blockers.length > 0 ? ` · 等待 ${task.blockers.length}` : ""}
                      </Caption1>
                    </div>

                    {task.bindings.length > 0 ? (
                      <Caption1 className="mono tq-tabular tq-muted" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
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

          <div className="tq-tasks-detail-col">
            {selectedTask ? (
              <TaskInspector
                context={context}
                task={selectedTask}
                nowMs={nowMs}
                busy={busy}
                hasActivePanelSession={hasActivePanelSession}
                onBackMobile={backToList}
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
