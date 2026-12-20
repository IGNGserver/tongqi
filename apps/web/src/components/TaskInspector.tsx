"use client";

import React, { useEffect, useState } from "react";
import {
  Badge,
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
  Select,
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
import {
  canRecordMerge,
  CHECKS_META,
  computeScopeDiff,
  CONFLICT_META,
  isSessionOnlineAt,
  isTaskLeaseActiveAt,
  MERGE_META,
  PROGRESS_META,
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

  // Sync draft editors only when switching tasks/source or when server data genuinely changes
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
      (!task.sessionId || (!leaseFresh && task.sessionId !== context.sessionId) || (!leaseFresh && task.sessionId === context.sessionId))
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
      setProgressErr("请填写本次进度说明 (note)");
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
      setActionErr("请填写交接说明 (note)");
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
      setActionErr("完成任务须填齐改动总结、验证结果与交接说明");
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
    <Card className="tq-card" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
      <div
        className="tq-section-head"
        style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {onBackMobile ? (
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowLeft20Regular />}
              onClick={onBackMobile}
              style={{ alignSelf: "flex-start", paddingLeft: 0 }}
            >
              返回任务列表
            </Button>
          ) : null}
          <Subtitle2 as="h2">{task.title}</Subtitle2>
          <Caption1 className="mono tq-tabular" style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
            taskId: {task.taskId}
          </Caption1>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {canClaim ? (
            <Button size="small" appearance="primary" disabled={busy} onClick={() => void onClaimTask(task.taskId)}>
              认领任务
            </Button>
          ) : null}
          {canMerge && task.merge !== "merged" ? (
            <Button
              size="small"
              appearance={task.progress === "finished" && task.blockers.length === 0 ? "primary" : "secondary"}
              icon={<CheckmarkCircle20Regular />}
              disabled={busy || task.progress !== "finished" || task.blockers.length > 0}
              title={
                task.progress !== "finished"
                  ? "须先完成开发 (finished) 后才能记录合入"
                  : task.blockers.length > 0
                    ? "仍有未合入前置依赖 (blockers)"
                    : "仅记录合入事实，不执行 Git 操作"
              }
              onClick={() => void onRecordMerge(task.taskId)}
            >
              记录已合入
            </Button>
          ) : null}
        </div>
      </div>

      {/* Independent Status Strip */}
      <div
        className="tq-inner-surface"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))",
          gap: 12,
          padding: 12
        }}
        aria-label="任务独立状态"
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>开发进度</Caption1>
          <div>
            <Badge appearance="tint" color={PROGRESS_META[task.progress].color}>
              {PROGRESS_META[task.progress].label} ({task.progress})
            </Badge>
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>CI / 检查状态</Caption1>
          <div>
            <Badge appearance="tint" color={CHECKS_META[task.checks].color}>
              {CHECKS_META[task.checks].label} ({task.checks})
            </Badge>
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>合并状态</Caption1>
          <div>
            <Badge appearance="tint" color={MERGE_META[task.merge].color}>
              {MERGE_META[task.merge].label} ({task.merge})
            </Badge>
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>租约与持有人</Caption1>
          <div>
            {holderSession ? (
              <Badge appearance="tint" color={leaseFresh ? "success" : "warning"}>
                <span className={`tq-dot ${leaseFresh ? "tq-dot-online" : "tq-dot-offline"}`} aria-hidden="true" style={{ marginRight: 4 }} />
                {holderMember?.username ?? holderSession.userId.slice(0, 8)} · {holderSession.device}/
                {holderSession.harness} ({leaseFresh ? "租约活跃" : "离线/过期"})
              </Badge>
            ) : (
              <Badge appearance="tint" color="subtle">
                未认领 / 已释放
              </Badge>
            )}
          </div>
        </div>
      </div>

      {task.note ? (
        <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
          <strong>最新说明：</strong>
          {task.note}
        </Caption1>
      ) : null}

      {task.result ? (
        <MessageBar intent="success">
          <MessageBarBody>
            <div>
              <strong>交付总结：</strong>
              {task.result.summary}
            </div>
            <div>
              <strong>验证记录：</strong>
              {task.result.tests}
            </div>
            <div>
              <strong>交接备注：</strong>
              {task.result.handoff}
            </div>
          </MessageBarBody>
        </MessageBar>
      ) : null}

      {taskConflicts.length > 0 ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Warning20Regular />
              <strong className="tq-tabular">当前任务存在 {taskConflicts.length} 项范围重叠：</strong>
              {taskConflicts.map((c, i) => {
                const peerId = c.taskId === task.taskId ? c.otherTaskId : c.taskId;
                return (
                  <Badge key={i} appearance="tint" color={CONFLICT_META[c.level].badgeColor} className="tq-tabular">
                    {CONFLICT_META[c.level].shortLabel} · {tasksById.get(peerId)?.title ?? peerId.slice(0, 8)} (
                    {c.scope.path})
                  </Badge>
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
        <Tab value="scopes">
          <span className="tq-tabular">
            计划与实际范围 ({task.planned.length}/{task.actual.length})
          </span>
        </Tab>
        <Tab value="progress">
          <span className="tq-tabular">分支、PR 与进度 ({task.bindings.length})</span>
        </Tab>
        <Tab value="deps">
          <span className="tq-tabular">
            依赖与契约 ({task.dependsOn.length}/{taskContracts.length})
          </span>
        </Tab>
        <Tab value="handoff">交接与完成</Tab>
      </TabList>
      <Divider />

      {innerTab === "scopes" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {/* Planned vs Actual Comparison */}
          <div className="tq-two-col">
            <div className="tq-inner-surface" style={{ padding: 12 }}>
              <Caption1 className="tq-tabular" style={{ fontWeight: 600, color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                计划改动范围 (planned · {task.planned.length})
              </Caption1>
              {task.planned.length === 0 ? (
                <Caption1 style={{ display: "block", marginTop: 8, color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                  未报备计划范围
                </Caption1>
              ) : (
                <ul style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 13, display: "flex", flexDirection: "column", gap: 4 }}>
                  {task.planned.map((s, idx) => (
                    <li key={idx} className="mono tq-tabular">
                      [{s.kind}] {s.repo}:{s.path}
                      {s.symbol ? `#${s.symbol}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="tq-inner-surface" style={{ padding: 12 }}>
              <Caption1 className="tq-tabular" style={{ fontWeight: 600, color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                实际触碰范围 (actual · {task.actual.length})
              </Caption1>
              {task.actual.length === 0 ? (
                <Caption1 style={{ display: "block", marginTop: 8, color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                  尚无实际范围上报
                </Caption1>
              ) : (
                <ul style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 13, display: "flex", flexDirection: "column", gap: 4 }}>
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
                        [{s.kind}] {s.repo}:{s.path}
                        {s.symbol ? `#${s.symbol}` : ""}{" "}
                        {isUnplanned ? (
                          <Badge appearance="tint" color="warning" size="small">
                            超出计划
                          </Badge>
                        ) : (
                          <Badge appearance="tint" color="success" size="small">
                            计划内
                          </Badge>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          <Divider />

          {/* Scope Editor + Conflict Pre-check */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <Body2>
              <strong>编辑与预检范围</strong>（planned 与 actual 分别全量替换）
            </Body2>
            <Select
              aria-label="选择编辑计划范围还是实际范围"
              value={scopeSource}
              onChange={(e) => setScopeSource(e.target.value as "planned" | "actual")}
            >
              <option value="planned">编辑计划范围 (planned)</option>
              <option value="actual">编辑实际范围 (actual)</option>
            </Select>
          </div>

          {scopeErr ? (
            <MessageBar intent="error" role="alert">
              <MessageBarBody>{scopeErr}</MessageBarBody>
            </MessageBar>
          ) : null}

          <div className="tq-form-row">
            <Field label="仓库">
              <Select value={newRepo} onChange={(e) => setNewRepo(e.target.value)} disabled={busy}>
                {context.repos.length === 0 ? (
                  <option value="">请先在项目设置登记仓库</option>
                ) : (
                  context.repos.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))
                )}
              </Select>
            </Field>
            <Field label="类型 (kind)">
              <Select value={newKind} onChange={(e) => setNewKind(e.target.value as ScopeKind)} disabled={busy}>
                {SCOPE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {SCOPE_KIND_LABELS[k]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="相对 POSIX 路径 / 资源名">
              <Input
                value={newPath}
                onChange={(_, d) => setNewPath(d.value)}
                placeholder="例如 lib/list.ts 或 api/pages"
                disabled={busy}
              />
            </Field>
            <Field label="符号名 (可选)">
              <Input
                value={newSymbol}
                onChange={(_, d) => setNewSymbol(d.value)}
                placeholder="例如 fetchPage"
                disabled={busy}
              />
            </Field>
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <Button size="small" appearance="secondary" icon={<Add20Regular />} onClick={handleAddDraftScope} disabled={busy || context.repos.length === 0}>
              加入待提交列表
            </Button>
            <Button size="small" appearance="outline" icon={<Search20Regular />} onClick={() => void handlePrecheck()} disabled={busy}>
              预检冲突（无副作用）
            </Button>
            {isHeldByMe ? (
              <Button size="small" appearance="primary" className="tq-tabular" onClick={() => void handleSaveScopes()} disabled={busy}>
                保存 {scopeSource === "planned" ? "计划范围" : "实际范围"} ({draftScopes.length})
              </Button>
            ) : (
              <Caption1 style={{ alignSelf: "center", color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                仅当前活跃持有会话可保存范围（任何成员均可使用“预检冲突”）。
              </Caption1>
            )}
          </div>

          {draftScopes.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {draftScopes.map((s, idx) => (
                <div
                  key={`${s.repo}-${s.kind}-${s.path}-${idx}`}
                  className="tq-inner-surface"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "8px 12px"
                  }}
                >
                  <span className="mono tq-tabular">
                    [{s.kind}] {s.repo} :: {s.path}
                    {s.symbol ? `#${s.symbol}` : ""}
                  </span>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<Delete20Regular />}
                    aria-label={`移除范围 ${s.path}`}
                    onClick={() => setDraftScopes((prev) => prev.filter((_, i) => i !== idx))}
                  />
                </div>
              ))}
            </div>
          ) : (
            <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>待提交范围列表为空。</Caption1>
          )}

          {precheckResult !== null ? (
            <MessageBar intent={precheckResult.length === 0 ? "success" : "warning"} role="status">
              <MessageBarBody>
                {precheckResult.length === 0 ? (
                  "预检完成：拟提交范围与其他任务无冲突。"
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <strong className="tq-tabular">预检发现 {precheckResult.length} 项潜在冲突：</strong>
                    {precheckResult.map((c, idx) => (
                      <div key={idx}>
                        [{CONFLICT_META[c.level].shortLabel}] 与任务{" "}
                        <strong>{tasksById.get(c.otherTaskId)?.title ?? c.otherTaskId.slice(0, 8)}</strong> 在{" "}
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
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
            分支与 PR 绑定独立于合并状态；绑定 PR 编号并不表示代码已经合入目标分支。
          </Caption1>
          {progressErr ? (
            <MessageBar intent="error" role="alert">
              <MessageBarBody>{progressErr}</MessageBarBody>
            </MessageBar>
          ) : null}

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <Body2 style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Branch20Regular style={{ color: "var(--tq-accent)" }} />
              <strong className="tq-tabular">已绑定分支与 PR（{draftBindings.length}）</strong>
            </Body2>
            {draftBindings.length === 0 ? (
              <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>暂无分支绑定。</Caption1>
            ) : (
              draftBindings.map((b, idx) => (
                <div
                  key={`${b.repo}-${b.branch}-${idx}`}
                  className="tq-inner-surface"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                    padding: "10px 12px"
                  }}
                >
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <Badge appearance="tint" color="informative" className="mono">
                      {b.repo}
                    </Badge>
                    <span className="mono">
                      {b.branch} → {b.target}
                    </span>
                    <Caption1 className="mono tq-tabular" style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                      base: {b.baseSha}
                    </Caption1>
                    {b.pr ? (
                      <Badge appearance="tint" color="brand" className="tq-tabular">
                        PR #{b.pr}（未代表已合入）
                      </Badge>
                    ) : (
                      <Badge appearance="tint" color="subtle">
                        尚未关联 PR
                      </Badge>
                    )}
                  </div>
                  {isHeldByMe ? (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<Delete20Regular />}
                      aria-label={`移除绑定 ${b.branch}`}
                      onClick={() => setDraftBindings((prev) => prev.filter((_, i) => i !== idx))}
                    />
                  ) : null}
                </div>
              ))
            )}
          </div>

          {isHeldByMe ? (
            <form onSubmit={handleSaveProgress} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <Divider />
              <Body2>
                <strong>添加分支 / PR 绑定</strong>
              </Body2>
              <div className="tq-form-row">
                <Field label="仓库">
                  <Select value={bRepo} onChange={(e) => setBRepo(e.target.value)} disabled={busy}>
                    {context.repos.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="开发分支 (branch)">
                  <Input value={bBranch} onChange={(_, d) => setBBranch(d.value)} placeholder="feature/nav" disabled={busy} />
                </Field>
                <Field label="目标分支 (target)">
                  <Input value={bTarget} onChange={(_, d) => setBTarget(d.value)} placeholder="main" disabled={busy} />
                </Field>
                <Field label="基线 SHA (baseSha)">
                  <Input className="tq-tabular" value={bSha} onChange={(_, d) => setBSha(d.value)} placeholder="abc1234" disabled={busy} />
                </Field>
                <Field label="PR 编号 (可选)">
                  <Input className="tq-tabular" value={bPr} onChange={(_, d) => setBPr(d.value)} placeholder="例如 42" disabled={busy} />
                </Field>
              </div>
              <div>
                <Button size="small" appearance="secondary" icon={<Add20Regular />} onClick={handleAddDraftBinding} disabled={busy || context.repos.length === 0}>
                  加入绑定列表
                </Button>
              </div>

              <Divider />
              <div className="tq-form-row">
                <Field label="更新开发进度" required>
                  <Select
                    value={progressVal}
                    onChange={(e) => setProgressVal(e.target.value as EditableProgress)}
                    disabled={busy}
                  >
                    {EDITABLE_PROGRESS_STATES.map((st) => (
                      <option key={st} value={st}>
                        {PROGRESS_META[st].label} ({st})
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="进度说明 (note)" required>
                  <Input
                    value={progressNote}
                    onChange={(_, d) => setProgressNote(d.value)}
                    placeholder="记录当前进展、阻塞原因或待评审要点"
                    disabled={busy}
                  />
                </Field>
              </div>
              <div>
                <Button type="submit" appearance="primary" disabled={busy}>
                  提交进度与分支绑定
                </Button>
              </div>
            </form>
          ) : (
            <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
              仅当前活跃持有会话可更新开发进度与分支绑定。
            </Caption1>
          )}
        </div>
      ) : null}

      {innerTab === "deps" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
            前置依赖（dependsOn）中尚未合入的任务会出现在 blockers，仅挡住 record_merge，不挡开发；中枢会拒绝自依赖与依赖环。
          </Caption1>

          <div className="tq-inner-surface" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <Body2>
              <strong>选择合并前置任务</strong>
            </Body2>
            {context.tasks.filter((t) => t.taskId !== task.taskId).length === 0 ? (
              <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>项目中暂无其他任务可设为前置。</Caption1>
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
                保存前置依赖（全量替换）
              </Button>
            </div>
          ) : null}

          <Divider />
          <Body2>
            <strong className="tq-tabular">本任务维护的共享契约（{taskContracts.length}）</strong>
          </Body2>
          {taskContracts.length === 0 ? (
            <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
              本任务尚未维护共享契约，可前往“依赖与契约”页面登记。
            </Caption1>
          ) : (
            taskContracts.map((c) => (
              <div
                key={c.key}
                className="tq-inner-surface"
                style={{ padding: 12, display: "flex", flexDirection: "column", gap: 4 }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Body2 className="mono">
                    <strong>{c.key}</strong>
                  </Body2>
                  <Badge appearance="tint" color="brand" size="small" className="tq-tabular">
                    v{c.version}
                  </Badge>
                </div>
                <Caption1 style={{ display: "block", color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                  {c.before} → {c.after}（兼容：{c.compatibility}）
                </Caption1>
              </div>
            ))
          )}
        </div>
      ) : null}

      {innerTab === "handoff" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {actionErr ? (
            <MessageBar intent="error" role="alert">
              <MessageBarBody>{actionErr}</MessageBarBody>
            </MessageBar>
          ) : null}

          {!isHeldByMe ? (
            <Body1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
              只有当前活跃持有会话可执行交接（handoff_task）或完成任务（finish_task）。
            </Body1>
          ) : (
            <>
              <form
                onSubmit={handleHandoffSubmit}
                className="tq-inner-surface"
                style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}
              >
                <Body2>
                  <strong>交接或释放任务 (handoff_task)</strong>
                </Body2>
                <Field label="目标在线会话（留空则释放任务供他人认领）">
                  <Select
                    value={handoffTarget}
                    onChange={(e) => setHandoffTarget(e.target.value)}
                    disabled={busy}
                  >
                    <option value="">释放预约（不指定接手会话）</option>
                    {otherOnlineSessions.map((s) => {
                      const m = membersById.get(s.userId);
                      return (
                        <option key={s.sessionId} value={s.sessionId}>
                          {m?.username ?? s.userId.slice(0, 8)} · {s.device}/{s.harness}
                        </option>
                      );
                    })}
                  </Select>
                </Field>
                <Field label="交接说明 (note)" required>
                  <Textarea
                    value={handoffNote}
                    onChange={(_, d) => setHandoffNote(d.value)}
                    rows={2}
                    placeholder="说明当前进度、未完成点与接手注意事项"
                    disabled={busy}
                  />
                </Field>
                <div>
                  <Button type="submit" appearance="secondary" icon={<PeopleSwap20Regular />} disabled={busy}>
                    {handoffTarget ? "交接给目标会话" : "留注并释放任务"}
                  </Button>
                </div>
              </form>

              <form
                onSubmit={handleFinishSubmit}
                className="tq-inner-surface"
                style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}
              >
                <Body2>
                  <strong>标记开发完成 (finish_task)</strong>
                </Body2>
                <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
                  完成后将释放租约并保留依赖关系；后续由所有者/管理员在满足前置依赖后执行 record_merge。
                </Caption1>
                <Field label="改动总结 (summary)" required>
                  <Textarea value={finishSummary} onChange={(_, d) => setFinishSummary(d.value)} rows={2} disabled={busy} />
                </Field>
                <Field label="实际验证结果 (tests)" required>
                  <Input value={finishTests} onChange={(_, d) => setFinishTests(d.value)} placeholder="贴真实命令与结论" disabled={busy} />
                </Field>
                <Field label="交接/合并注意事项 (handoff)" required>
                  <Input value={finishHandoff} onChange={(_, d) => setFinishHandoff(d.value)} placeholder="说明合并顺序、风险或回滚要点" disabled={busy} />
                </Field>
                <div>
                  <Button type="submit" appearance="primary" icon={<CheckmarkCircle20Regular />} disabled={busy}>
                    提交完成结果并释放租约
                  </Button>
                </div>
              </form>
            </>
          )}
        </div>
      ) : null}
    </Card>
  );
}
