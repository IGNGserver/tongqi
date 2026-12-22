"use client";

import React, { useEffect, useState } from "react";
import {
  Body1,
  Body2,
  Button,
  Caption1,
  Card,
  Checkbox,
  Divider,
  Field,
  Input,
  MessageBar,
  MessageBarBody,
  Subtitle2,
  Tab,
  TabList,
  Textarea
} from "@fluentui/react-components";
import {
  Add20Regular,
  ArrowLeft20Regular,
  Branch20Regular,
  CheckmarkCircle20Regular,
  Delete20Regular,
  PeopleSwap20Regular,
  Search20Regular,
  Warning20Regular
} from "@fluentui/react-icons";
import type {
  Binding,
  Conflict,
  Context,
  EditableProgress,
  Member,
  Scope,
  ScopeKind,
  Session,
  Task
} from "@/lib/protocol";
import {
  EDITABLE_PROGRESS_STATES,
  SCOPE_KINDS,
  validateBinding,
  validateScope
} from "@/lib/protocol";
import { TqCombobox, TqDropdown, TqSegmentedControl } from "@/components/ui";
import {
  canRecordMerge,
  CHECKS_META,
  checksPillClass,
  computeScopeDiff,
  CONFLICT_META,
  conflictPillClass,
  isSessionOnlineAt,
  isTaskLeaseActiveAt,
  MERGE_META,
  mergePillClass,
  PROGRESS_META,
  progressPillClass,
  SCOPE_KIND_LABELS
} from "@/lib/presence";

interface TaskInspectorProps {
  context: Context;
  task: Task;
  nowMs: number;
  busy: boolean;
  hasActivePanelSession: boolean;
  onBackMobile?: () => void;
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

export function TaskInspector({
  context,
  task,
  nowMs,
  busy,
  hasActivePanelSession,
  onBackMobile,
  onClaimTask,
  onHandoffTask,
  onReportProgress,
  onUpdateScope,
  onCheckConflicts,
  onSetDependencies,
  onFinishTask,
  onRecordMerge
}: TaskInspectorProps) {
  const [innerTab, setInnerTab] = useState<"scopes" | "progress" | "deps" | "handoff">("scopes");

  // Scope editing state
  const [scopeSource, setScopeSource] = useState<"planned" | "actual">("planned");
  const [draftScopes, setDraftScopes] = useState<Scope[]>(task.planned);
  const [newRepo, setNewRepo] = useState(context.repos[0] ?? "");
  const [newKind, setNewKind] = useState<ScopeKind>("file");
  const [newPath, setNewPath] = useState("");
  const [newSymbol, setNewSymbol] = useState("");
  const [scopeErr, setScopeErr] = useState<string | null>(null);
  const [precheckResult, setPrecheckResult] = useState<Conflict[] | null>(null);

  // Progress & bindings state
  const [progressVal, setProgressVal] = useState<EditableProgress>(
    task.progress === "finished" ? "review" : task.progress
  );
  const [progressNote, setProgressNote] = useState(task.note ?? "");
  const [draftBindings, setDraftBindings] = useState<Binding[]>(task.bindings);
  const [bRepo, setBRepo] = useState(context.repos[0] ?? "");
  const [bBranch, setBBranch] = useState("");
  const [bTarget, setBTarget] = useState("main");
  const [bSha, setBSha] = useState("");
  const [bPr, setBPr] = useState("");
  const [progressErr, setProgressErr] = useState<string | null>(null);

  // Dependencies state
  const [draftDeps, setDraftDeps] = useState<string[]>(task.dependsOn);

  // Handoff & finish state
  const [handoffNote, setHandoffNote] = useState("");
  const [handoffTarget, setHandoffTarget] = useState("");
  const [finishSummary, setFinishSummary] = useState("");
  const [finishTests, setFinishTests] = useState("");
  const [finishHandoff, setFinishHandoff] = useState("");
  const [actionErr, setActionErr] = useState<string | null>(null);

  const plannedSig = JSON.stringify(task.planned);
  const actualSig = JSON.stringify(task.actual);
  const bindingsSig = JSON.stringify(task.bindings);
  const depsSig = JSON.stringify(task.dependsOn);

  useEffect(() => {
    setDraftScopes(scopeSource === "planned" ? task.planned : task.actual);
    setPrecheckResult(null);
    setScopeErr(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.taskId, scopeSource, plannedSig, actualSig]);

  useEffect(() => {
    setProgressVal(task.progress === "finished" ? "review" : task.progress);
    setProgressNote(task.note ?? "");
    setDraftBindings(task.bindings);
    setDraftDeps(task.dependsOn);
    setProgressErr(null);
    setActionErr(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.taskId, task.progress, task.note, bindingsSig, depsSig]);

  useEffect(() => {
    if (context.repos.length > 0) {
      setNewRepo((prev) => (prev && context.repos.includes(prev) ? prev : context.repos[0]));
      setBRepo((prev) => (prev && context.repos.includes(prev) ? prev : context.repos[0]));
    }
  }, [context.repos]);

  const sessionsById = new Map<string, Session>(context.sessions.map((s) => [s.sessionId, s]));
  const membersById = new Map<string, Member>(context.members.map((m) => [m.userId, m]));
  const tasksById = new Map<string, Task>(context.tasks.map((t) => [t.taskId, t]));

  const holderSession = task.sessionId ? sessionsById.get(task.sessionId) ?? null : null;
  const holderMember = holderSession ? membersById.get(holderSession.userId) ?? null : null;
  const leaseFresh = isTaskLeaseActiveAt(task, sessionsById, nowMs);
  const isHeldByMe = Boolean(
    hasActivePanelSession && context.sessionId && task.sessionId === context.sessionId && leaseFresh
  );
  const canClaim = Boolean(
    hasActivePanelSession &&
      task.progress !== "finished" &&
      (!task.sessionId || !leaseFresh)
  );
  const canMerge = canRecordMerge(context.project.role);
  const otherOnlineSessions = context.sessions.filter(
    (s) => s.sessionId !== context.sessionId && isSessionOnlineAt(s, nowMs)
  );

  const scopeDiff = computeScopeDiff(task.planned, task.actual);
  const taskConflicts = context.conflicts.filter(
    (c) => c.taskId === task.taskId || c.otherTaskId === task.taskId
  );
  const taskContracts = context.contracts.filter((c) => c.taskId === task.taskId);

  function handleAddDraftScope() {
    setScopeErr(null);
    const candidate: Scope = {
      repo: newRepo.trim(),
      kind: newKind,
      path: newPath.trim(),
      ...(newSymbol.trim() ? { symbol: newSymbol.trim() } : {})
    };
    const err = validateScope(candidate);
    if (err) {
      setScopeErr(err);
      return;
    }
    setDraftScopes((prev) => [...prev, candidate]);
    setNewPath("");
    setNewSymbol("");
    setPrecheckResult(null);
  }

  async function handlePrecheck() {
    setScopeErr(null);
    const res = await onCheckConflicts(task.taskId, draftScopes);
    if (res !== null) setPrecheckResult(res);
  }

  async function handleSaveScopes() {
    setScopeErr(null);
    for (const s of draftScopes) {
      const err = validateScope(s);
      if (err) {
        setScopeErr(err);
        return;
      }
    }
    const ok = await onUpdateScope(task.taskId, scopeSource, draftScopes);
    if (ok) setPrecheckResult(null);
  }

  function handleAddDraftBinding() {
    setProgressErr(null);
    const prTrimmed = bPr.trim();
    const parsedPr = prTrimmed ? Number(prTrimmed) : undefined;
    const candidate: Binding = {
      repo: bRepo.trim(),
      branch: bBranch.trim(),
      target: bTarget.trim(),
      baseSha: bSha.trim().toLowerCase(),
      ...(parsedPr !== undefined ? { pr: parsedPr } : {})
    };
    const err = validateBinding(candidate);
    if (err) {
      setProgressErr(err);
      return;
    }
    setDraftBindings((prev) => [...prev, candidate]);
    setBBranch("");
    setBSha("");
    setBPr("");
  }

  async function handleSaveProgress(e: React.FormEvent) {
    e.preventDefault();
    setProgressErr(null);
    const note = progressNote.trim();
    if (!note) {
      setProgressErr("请填写进展说明");
      return;
    }
    await onReportProgress(task.taskId, progressVal, note, draftBindings);
  }

  async function handleSaveDeps() {
    await onSetDependencies(task.taskId, draftDeps);
  }

  async function handleHandoffSubmit(e: React.FormEvent) {
    e.preventDefault();
    setActionErr(null);
    if (!handoffNote.trim()) {
      setActionErr("请填写交接说明");
      return;
    }
    const ok = await onHandoffTask(
      task.taskId,
      handoffNote.trim(),
      handoffTarget || undefined
    );
    if (ok) {
      setHandoffNote("");
      setHandoffTarget("");
    }
  }

  async function handleFinishSubmit(e: React.FormEvent) {
    e.preventDefault();
    setActionErr(null);
    if (!finishSummary.trim() || !finishTests.trim() || !finishHandoff.trim()) {
      setActionErr("请填齐改动总结、验证结果与注意事项");
      return;
    }
    const ok = await onFinishTask(task.taskId, {
      summary: finishSummary.trim(),
      tests: finishTests.trim(),
      handoff: finishHandoff.trim()
    });
    if (ok) {
      setFinishSummary("");
      setFinishTests("");
      setFinishHandoff("");
    }
  }

  return (
    <Card className="tq-card tq-stack-lg" style={{ padding: "0 0 16px" }}>
      <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
        <div className="tq-stack-xs">
          {onBackMobile ? (
            <Button
              size="small"
              appearance="subtle"
              className="tq-mobile-only"
              data-testid="mobile-back-to-tasks"
              icon={<ArrowLeft20Regular />}
              onClick={onBackMobile}
              style={{ alignSelf: "flex-start", paddingLeft: 0 }}
            >
              返回任务列表
            </Button>
          ) : null}
          <Subtitle2 as="h2">{task.title}</Subtitle2>
        </div>

        <div className="tq-row">
          {canClaim ? (
            <Button size="small" appearance="primary" disabled={busy} onClick={() => void onClaimTask(task.taskId)}>
              认领任务
            </Button>
          ) : null}
          {canMerge && task.merge !== "merged" ? (
            <Button
              size="small"
              appearance={task.progress === "finished" && task.blockers.length === 0 ? "primary" : "outline"}
              data-testid="record-merge-btn"
              icon={<CheckmarkCircle20Regular />}
              disabled={busy || task.progress !== "finished" || task.blockers.length > 0}
              title={
                task.progress !== "finished"
                  ? "请先标记开发完成，再标记已合并"
                  : task.blockers.length > 0
                    ? "还有需要先合并的任务未完成"
                    : "仅记录已合并状态，不操作 Git"
              }
              onClick={() => void onRecordMerge(task.taskId)}
            >
              标记已合并
            </Button>
          ) : null}
        </div>
      </div>

      {/* Independent Status Strip */}
      <div
        className="tq-inner-surface"
        data-testid="task-status-strip"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
          gap: 12,
          padding: 12
        }}
        aria-label="任务状态"
      >
        <div className="tq-stack-xs" style={{ gap: 5 }}>
          <Caption1 className="tq-muted">进度</Caption1>
          <div>
            <span className={progressPillClass(task.progress)} data-testid="task-status-progress">
              {PROGRESS_META[task.progress].label}
            </span>
          </div>
        </div>
        <div className="tq-stack-xs" style={{ gap: 5 }}>
          <Caption1 className="tq-muted">检查状态</Caption1>
          <div>
            <span className={checksPillClass(task.checks)} data-testid="task-status-checks">
              {CHECKS_META[task.checks].label}
            </span>
          </div>
        </div>
        <div className="tq-stack-xs" style={{ gap: 5 }}>
          <Caption1 className="tq-muted">合并状态</Caption1>
          <div>
            <span className={mergePillClass(task.merge)} data-testid="task-status-merge">
              {MERGE_META[task.merge].label}
            </span>
          </div>
        </div>
        <div className="tq-stack-xs" style={{ gap: 5 }}>
          <Caption1 className="tq-muted">当前负责人</Caption1>
          <div>
            {holderSession ? (
              <span className={`tq-pill ${leaseFresh ? "tq-pill-success" : "tq-pill-warning"}`}>
                <span className={`tq-dot ${leaseFresh ? "tq-dot-online" : "tq-dot-offline"}`} aria-hidden="true" />
                {holderMember?.username ?? "成员"} · {leaseFresh ? "在线" : "已离线"}
              </span>
            ) : (
              <span className="tq-pill tq-pill-neutral">未认领</span>
            )}
          </div>
        </div>
      </div>

      {task.note ? (
        <Caption1 className="tq-secondary">
          <strong>最新说明：</strong>
          {task.note}
        </Caption1>
      ) : null}

      {task.result ? (
        <MessageBar intent="success">
          <MessageBarBody>
            <div>
              <strong>改动总结：</strong>
              {task.result.summary}
            </div>
            <div>
              <strong>验证结果：</strong>
              {task.result.tests}
            </div>
            <div>
              <strong>注意事项：</strong>
              {task.result.handoff}
            </div>
          </MessageBarBody>
        </MessageBar>
      ) : null}

      {taskConflicts.length > 0 ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            <div className="tq-row" style={{ gap: 6 }}>
              <Warning20Regular />
              <strong className="tq-tabular">发现 {taskConflicts.length} 处改动重叠：</strong>
              {taskConflicts.map((c, i) => {
                const peerId = c.taskId === task.taskId ? c.otherTaskId : c.taskId;
                return (
                  <span key={i} className={`${conflictPillClass(c.level)} tq-tabular`}>
                    {CONFLICT_META[c.level].shortLabel} · {tasksById.get(peerId)?.title ?? "任务"} ({c.scope.path})
                  </span>
                );
              })}
            </div>
          </MessageBarBody>
        </MessageBar>
      ) : null}

      <TabList
        className="tq-tab-list"
        selectedValue={innerTab}
        onTabSelect={(_, d) => setInnerTab(d.value as typeof innerTab)}
        aria-label="任务详情分区"
      >
        <Tab value="scopes" data-testid="task-tab-scopes">
          <span className="tq-tabular">
            改动范围 ({task.planned.length}/{task.actual.length})
          </span>
        </Tab>
        <Tab value="progress" data-testid="task-tab-progress">
          <span className="tq-tabular">进度与代码</span>
        </Tab>
        <Tab value="deps" data-testid="task-tab-deps">
          <span className="tq-tabular">
            依赖与约定 ({task.dependsOn.length}/{taskContracts.length})
          </span>
        </Tab>
        <Tab value="handoff" data-testid="task-tab-handoff">
          交接与完成
        </Tab>
      </TabList>
      <Divider />

      {innerTab === "scopes" ? (
        <div className="tq-stack-md">
          <div className="tq-two-col">
            <div className="tq-inner-surface" style={{ padding: 12 }}>
              <Caption1 className="tq-tabular tq-secondary" style={{ fontWeight: 600 }}>
                计划改动 ({task.planned.length})
              </Caption1>
              {task.planned.length === 0 ? (
                <Caption1 className="tq-muted" style={{ display: "block", marginTop: 8 }}>
                  暂未填写计划改动
                </Caption1>
              ) : (
                <ul className="tq-stack-xs" style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 13 }}>
                  {task.planned.map((s, idx) => (
                    <li key={idx} className="mono tq-tabular">
                      [{SCOPE_KIND_LABELS[s.kind]}] {s.repo}:{s.path}
                      {s.symbol ? `#${s.symbol}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="tq-inner-surface" style={{ padding: 12 }}>
              <Caption1 className="tq-tabular tq-secondary" style={{ fontWeight: 600 }}>
                实际改动 ({task.actual.length})
              </Caption1>
              {task.actual.length === 0 ? (
                <Caption1 className="tq-muted" style={{ display: "block", marginTop: 8 }}>
                  暂未记录实际改动
                </Caption1>
              ) : (
                <ul className="tq-stack-xs" style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 13 }}>
                  {task.actual.map((s, idx) => {
                    const isUnplanned = scopeDiff.unplannedActual.some(
                      (u) =>
                        u.repo === s.repo &&
                        u.kind === s.kind &&
                        u.path === s.path &&
                        (u.symbol ?? "") === (s.symbol ?? "")
                    );
                    return (
                      <li key={idx} className="mono tq-tabular">
                        [{SCOPE_KIND_LABELS[s.kind]}] {s.repo}:{s.path}
                        {s.symbol ? `#${s.symbol}` : ""}{" "}
                        <span className={`tq-pill ${isUnplanned ? "tq-pill-warning" : "tq-pill-success"}`}>
                          {isUnplanned ? "超出计划" : "计划内"}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          <Divider />

          <div className="tq-row-between">
            <Body2>
              <strong>更新改动范围</strong>
            </Body2>
            <TqSegmentedControl
              ariaLabel="选择更新计划改动还是实际改动"
              testId="scope-source-select"
              size="small"
              value={scopeSource}
              onChange={setScopeSource}
              options={[
                { value: "planned", label: "计划改动" },
                { value: "actual", label: "实际改动" }
              ]}
            />
          </div>

          {scopeErr ? (
            <MessageBar intent="error" role="alert">
              <MessageBarBody>{scopeErr}</MessageBarBody>
            </MessageBar>
          ) : null}

          <div className="tq-form-row">
            <Field label="仓库">
              <TqCombobox
                ariaLabel="仓库"
                value={newRepo}
                onChange={setNewRepo}
                disabled={busy || context.repos.length === 0}
                fullWidth
                placeholder="请先在项目设置接入仓库"
                searchPlaceholder="搜索仓库…"
                options={context.repos.map((r) => ({ value: r, label: r }))}
              />
            </Field>
            <Field label="类型">
              <TqDropdown
                ariaLabel="范围类型"
                value={newKind}
                onChange={(v) => setNewKind(v as ScopeKind)}
                disabled={busy}
                fullWidth
                options={SCOPE_KINDS.map((k) => ({ value: k, label: SCOPE_KIND_LABELS[k] }))}
              />
            </Field>
            <Field label="文件或模块位置">
              <Input
                data-testid="scope-path-input"
                value={newPath}
                onChange={(_, d) => setNewPath(d.value)}
                placeholder="例如：lib/list.ts"
                disabled={busy}
              />
            </Field>
            <Field label="模块或函数名（可选）">
              <Input
                value={newSymbol}
                onChange={(_, d) => setNewSymbol(d.value)}
                placeholder="例如：fetchPage"
                disabled={busy}
              />
            </Field>
          </div>

          <div className="tq-row">
            <Button
              size="small"
              appearance="secondary"
              data-testid="add-scope-btn"
              icon={<Add20Regular />}
              onClick={handleAddDraftScope}
              disabled={busy || context.repos.length === 0}
            >
              加入列表
            </Button>
            <Button
              size="small"
              appearance="outline"
              data-testid="precheck-conflicts-btn"
              icon={<Search20Regular />}
              onClick={() => void handlePrecheck()}
              disabled={busy}
            >
              先检查有没有冲突
            </Button>
            {isHeldByMe ? (
              <Button
                size="small"
                appearance="primary"
                data-testid="save-scopes-btn"
                className="tq-tabular"
                onClick={() => void handleSaveScopes()}
                disabled={busy}
              >
                保存{scopeSource === "planned" ? "计划改动" : "实际改动"} ({draftScopes.length})
              </Button>
            ) : (
              <Caption1 className="tq-muted">只有当前负责人可以保存改动（所有人都能先检查冲突）。</Caption1>
            )}
          </div>

          {draftScopes.length > 0 ? (
            <div className="tq-stack-xs">
              {draftScopes.map((s, idx) => (
                <div key={`${s.repo}-${s.kind}-${s.path}-${idx}`} className="tq-list-item-card">
                  <span className="mono tq-tabular">
                    [{SCOPE_KIND_LABELS[s.kind]}] {s.repo} · {s.path}
                    {s.symbol ? `#${s.symbol}` : ""}
                  </span>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<Delete20Regular />}
                    aria-label={`移除 ${s.path}`}
                    onClick={() => setDraftScopes((prev) => prev.filter((_, i) => i !== idx))}
                  />
                </div>
              ))}
            </div>
          ) : (
            <Caption1 className="tq-muted">列表为空。</Caption1>
          )}

          {precheckResult !== null ? (
            <MessageBar intent={precheckResult.length === 0 ? "success" : "warning"} role="status">
              <MessageBarBody>
                {precheckResult.length === 0 ? (
                  "检查完成：这些改动目前与其他任务没有冲突。"
                ) : (
                  <div className="tq-stack-xs" style={{ gap: 4 }}>
                    <strong className="tq-tabular">发现 {precheckResult.length} 处可能冲突：</strong>
                    {precheckResult.map((c, idx) => (
                      <div key={idx}>
                        [{CONFLICT_META[c.level].shortLabel}] 与任务{" "}
                        <strong>{tasksById.get(c.otherTaskId)?.title ?? "任务"}</strong> 在{" "}
                        <span className="mono tq-tabular">
                          {c.scope.repo}:{c.scope.path}
                        </span>{" "}
                        重叠
                      </div>
                    ))}
                  </div>
                )}
              </MessageBarBody>
            </MessageBar>
          ) : null}
        </div>
      ) : null}

      {innerTab === "progress" ? (
        <div className="tq-stack-md">
          {progressErr ? (
            <MessageBar intent="error" role="alert">
              <MessageBarBody>{progressErr}</MessageBarBody>
            </MessageBar>
          ) : null}

          {isHeldByMe ? (
            <form onSubmit={handleSaveProgress} className="tq-stack-md">
              <div className="tq-form-row">
                <Field label="当前进度" required>
                  <TqDropdown
                    ariaLabel="当前进度"
                    value={progressVal}
                    onChange={(v) => setProgressVal(v as EditableProgress)}
                    disabled={busy}
                    fullWidth
                    options={EDITABLE_PROGRESS_STATES.map((st) => ({
                      value: st,
                      label: PROGRESS_META[st].label
                    }))}
                  />
                </Field>
                <Field label="进展说明" required>
                  <Input
                    value={progressNote}
                    onChange={(_, d) => setProgressNote(d.value)}
                    placeholder="记录当前进展、卡点或需要大家配合的地方"
                    disabled={busy}
                  />
                </Field>
              </div>
              <div>
                <Button type="submit" appearance="primary" disabled={busy}>
                  保存进度
                </Button>
              </div>
            </form>
          ) : (
            <Caption1 className="tq-muted">只有当前负责人可以更新进度和代码关联。</Caption1>
          )}

          <details className="tq-details" open={draftBindings.length > 0}>
            <summary className="tq-details-summary">
              关联 Git 分支与 PR（{draftBindings.length}）
            </summary>
            <div className="tq-details-body">
              <Caption1 className="tq-muted">
                关联 PR 编号只方便大家查看代码，不代表已经合并。
              </Caption1>
              {draftBindings.length === 0 ? (
                <Caption1 className="tq-muted">暂未关联分支。</Caption1>
              ) : (
                <div className="tq-stack-xs">
                  {draftBindings.map((b, idx) => (
                    <div key={`${b.repo}-${b.branch}-${idx}`} className="tq-list-item-card">
                      <div className="tq-row">
                        <span className="tq-pill tq-pill-info mono">{b.repo}</span>
                        <span className="mono">
                          <Branch20Regular style={{ width: 13, height: 13, verticalAlign: "-2px", marginRight: 4 }} aria-hidden="true" />
                          {b.branch} → {b.target}
                        </span>
                        <Caption1 className="mono tq-tabular tq-muted">起始 {b.baseSha}</Caption1>
                        {b.pr ? (
                          <span className="tq-pill tq-pill-brand tq-tabular">PR #{b.pr}</span>
                        ) : null}
                      </div>
                      {isHeldByMe ? (
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<Delete20Regular />}
                          aria-label={`移除关联 ${b.branch}`}
                          onClick={() => setDraftBindings((prev) => prev.filter((_, i) => i !== idx))}
                        />
                      ) : null}
                    </div>
                  ))}
                </div>
              )}

              {isHeldByMe ? (
                <div className="tq-stack-sm" style={{ paddingTop: 6 }}>
                  <div className="tq-form-row">
                    <Field label="仓库">
                      <TqCombobox
                        ariaLabel="仓库"
                        value={bRepo}
                        onChange={setBRepo}
                        disabled={busy}
                        fullWidth
                        searchPlaceholder="搜索仓库…"
                        options={context.repos.map((r) => ({ value: r, label: r }))}
                      />
                    </Field>
                    <Field label="开发分支">
                      <Input value={bBranch} onChange={(_, d) => setBBranch(d.value)} placeholder="feature/nav" disabled={busy} />
                    </Field>
                    <Field label="目标分支">
                      <Input value={bTarget} onChange={(_, d) => setBTarget(d.value)} placeholder="main" disabled={busy} />
                    </Field>
                    <Field label="起始提交编号">
                      <Input className="tq-tabular" value={bSha} onChange={(_, d) => setBSha(d.value)} placeholder="abc1234" disabled={busy} />
                    </Field>
                    <Field label="PR 编号（可选）">
                      <Input className="tq-tabular" value={bPr} onChange={(_, d) => setBPr(d.value)} placeholder="42" disabled={busy} />
                    </Field>
                  </div>
                  <Caption1 className="tq-muted">加入后点击上方“保存进度”一并保存。</Caption1>
                  <div>
                    <Button
                      size="small"
                      appearance="outline"
                      icon={<Add20Regular />}
                      onClick={handleAddDraftBinding}
                      disabled={busy || context.repos.length === 0}
                    >
                      加入分支列表
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </details>
        </div>
      ) : null}

      {innerTab === "deps" ? (
        <div className="tq-stack-md">
          <Caption1 className="tq-secondary">
            勾选需要先合并的任务。这只影响合并先后顺序，不影响大家同时开发。
          </Caption1>

          <div className="tq-inner-surface tq-stack-xs" style={{ padding: 12, gap: 8 }}>
            <Body2>
              <strong>需要先合并的任务</strong>
            </Body2>
            {context.tasks.filter((t) => t.taskId !== task.taskId).length === 0 ? (
              <Caption1 className="tq-muted">项目中暂无其他任务。</Caption1>
            ) : (
              context.tasks
                .filter((t) => t.taskId !== task.taskId)
                .map((other) => {
                  const checked = draftDeps.includes(other.taskId);
                  return (
                    <Checkbox
                      key={other.taskId}
                      checked={checked}
                      disabled={!isHeldByMe || busy}
                      label={`${other.title}（${PROGRESS_META[other.progress].label} · ${MERGE_META[other.merge].label}）`}
                      onChange={(_, data) => {
                        setDraftDeps((prev) =>
                          data.checked
                            ? Array.from(new Set([...prev, other.taskId]))
                            : prev.filter((id) => id !== other.taskId)
                        );
                      }}
                    />
                  );
                })
            )}
          </div>

          {isHeldByMe ? (
            <div>
              <Button size="small" appearance="primary" disabled={busy} onClick={() => void handleSaveDeps()}>
                保存合并前置
              </Button>
            </div>
          ) : null}

          <Divider />
          <Body2>
            <strong className="tq-tabular">本任务维护的接口约定（{taskContracts.length}）</strong>
          </Body2>
          {taskContracts.length === 0 ? (
            <Caption1 className="tq-muted">
              本任务还没有登记约定，可前往“依赖与约定”页面新增。
            </Caption1>
          ) : (
            taskContracts.map((c) => (
              <div key={c.key} className="tq-inner-surface tq-stack-xs" style={{ padding: 12, gap: 4 }}>
                <div className="tq-row">
                  <Body2 className="mono">
                    <strong>{c.key}</strong>
                  </Body2>
                  <span className="tq-pill tq-pill-brand tq-tabular">v{c.version}</span>
                </div>
                <Caption1 className="tq-secondary">
                  {c.before} → {c.after}（兼容：{c.compatibility}）
                </Caption1>
              </div>
            ))
          )}
        </div>
      ) : null}

      {innerTab === "handoff" ? (
        <div className="tq-stack-lg">
          {actionErr ? (
            <MessageBar intent="error" role="alert">
              <MessageBarBody>{actionErr}</MessageBarBody>
            </MessageBar>
          ) : null}

          {!isHeldByMe ? (
            <Body1 className="tq-muted">
              只有当前负责人可以交接或标记开发完成。
            </Body1>
          ) : (
            <>
              <form onSubmit={handleHandoffSubmit} className="tq-inner-surface tq-stack-sm" style={{ padding: 14 }}>
                <Body2>
                  <strong>交接给别人</strong>
                </Body2>
                <Field label="接手人（留空则释放任务，让其他人认领）">
                  <TqDropdown
                    ariaLabel="接手人"
                    value={handoffTarget}
                    onChange={setHandoffTarget}
                    disabled={busy}
                    fullWidth
                    options={[
                      { value: "", label: "不指定，先释放任务" },
                      ...otherOnlineSessions.map((s) => {
                        const m = membersById.get(s.userId);
                        return {
                          value: s.sessionId,
                          label: `${m?.username ?? "成员"} · ${s.device} / ${s.harness}`
                        };
                      })
                    ]}
                  />
                </Field>
                <Field label="交接说明" required>
                  <Textarea
                    value={handoffNote}
                    onChange={(_, d) => setHandoffNote(d.value)}
                    rows={2}
                    placeholder="说明当前进度、还没做完的地方和注意事项"
                    disabled={busy}
                  />
                </Field>
                <div>
                  <Button type="submit" appearance="outline" icon={<PeopleSwap20Regular />} disabled={busy}>
                    {handoffTarget ? "交接给对方" : "留下说明并释放"}
                  </Button>
                </div>
              </form>

              <form onSubmit={handleFinishSubmit} className="tq-inner-surface tq-stack-sm" style={{ padding: 14 }}>
                <Body2>
                  <strong>标记开发完成</strong>
                </Body2>
                <Caption1 className="tq-muted">
                  完成后会释放任务；等前置任务都合并后，管理者即可标记为已合并。
                </Caption1>
                <Field label="改动总结" required>
                  <Textarea
                    value={finishSummary}
                    onChange={(_, d) => setFinishSummary(d.value)}
                    rows={2}
                    disabled={busy}
                  />
                </Field>
                <Field label="验证结果" required>
                  <Input
                    value={finishTests}
                    onChange={(_, d) => setFinishTests(d.value)}
                    placeholder="例如：测试已通过"
                    disabled={busy}
                  />
                </Field>
                <Field label="合并注意事项" required>
                  <Input
                    value={finishHandoff}
                    onChange={(_, d) => setFinishHandoff(d.value)}
                    placeholder="例如：无前置依赖，可直接合并"
                    disabled={busy}
                  />
                </Field>
                <div>
                  <Button
                    type="submit"
                    appearance="primary"
                    data-testid="finish-task-btn"
                    icon={<CheckmarkCircle20Regular />}
                    disabled={busy}
                  >
                    确认完成
                  </Button>
                </div>
              </form>
            </>
          )}
        </div>
      ) : null}

      <details className="tq-details">
        <summary className="tq-details-summary">技术详情</summary>
        <div className="tq-details-body">
          <Caption1 className="mono tq-tabular tq-muted">任务 ID：{task.taskId}</Caption1>
          <Caption1 className="mono tq-muted">
            原始状态：{task.progress} / {task.checks} / {task.merge}
          </Caption1>
          {holderSession ? (
            <Caption1 className="mono tq-tabular tq-muted">
              当前设备：{holderSession.device} / {holderSession.harness}（{holderSession.sessionId}）
            </Caption1>
          ) : null}
        </div>
      </details>
    </Card>
  );
}
