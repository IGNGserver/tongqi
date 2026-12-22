"use client";

import React, { useState } from "react";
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
  Subtitle2,
  Textarea
} from "@fluentui/react-components";
import {
  Add20Regular,
  BranchCompare20Regular,
  CheckmarkCircle20Regular,
  Dismiss20Regular,
  DocumentText20Regular
} from "@fluentui/react-icons";
import type { Context, Contract, Task } from "@/lib/protocol";
import {
  canRecordMerge,
  CHECKS_META,
  checksPillClass,
  isTaskLeaseActiveAt,
  MERGE_META,
  mergePillClass,
  PROGRESS_META,
  progressPillClass
} from "@/lib/presence";
import { TqCombobox } from "@/components/ui";

interface DependenciesContractsViewProps {
  context: Context;
  nowMs: number;
  busy: boolean;
  onSelectTask: (taskId: string) => void;
  onPutContract: (payload: {
    taskId: string;
    key: string;
    before: string;
    after: string;
    compatibility: string;
    example: string;
    evidence: string;
    expectedVersion: number;
  }) => Promise<boolean>;
  onRecordMerge: (taskId: string) => Promise<void>;
}

export function DependenciesContractsView({
  context,
  nowMs,
  busy,
  onSelectTask,
  onPutContract,
  onRecordMerge
}: DependenciesContractsViewProps) {
  const tasksById = new Map<string, Task>(context.tasks.map((t) => [t.taskId, t]));
  const sessionsById = new Map(context.sessions.map((s) => [s.sessionId, s]));
  const myHeldTasks = context.tasks.filter(
    (t) =>
      context.sessionId &&
      t.sessionId === context.sessionId &&
      isTaskLeaseActiveAt(t, sessionsById, nowMs) &&
      t.progress !== "finished"
  );

  const [formOpen, setFormOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string>(myHeldTasks[0]?.taskId ?? "");
  const [key, setKey] = useState("");
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");
  const [compatibility, setCompatibility] = useState("");
  const [example, setExample] = useState("");
  const [evidence, setEvidence] = useState("");
  const [expectedVersion, setExpectedVersion] = useState<number>(0);
  const [formErr, setFormErr] = useState<string | null>(null);

  const effectiveTaskId =
    myHeldTasks.some((t) => t.taskId === selectedTaskId)
      ? selectedTaskId
      : myHeldTasks[0]?.taskId ?? "";

  function loadForEdit(c: Contract) {
    setSelectedTaskId(c.taskId);
    setKey(c.key);
    setBefore(c.before);
    setAfter(c.after);
    setCompatibility(c.compatibility);
    setExample(c.example);
    setEvidence(c.evidence);
    setExpectedVersion(c.version);
    setFormErr(null);
    setFormOpen(true);
  }

  function resetForm() {
    setKey("");
    setBefore("");
    setAfter("");
    setCompatibility("");
    setExample("");
    setEvidence("");
    setExpectedVersion(0);
    setFormErr(null);
  }

  async function handleSubmitContract(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(null);
    if (!effectiveTaskId) {
      setFormErr("请先开启协作并认领一个任务，再新增或更新约定。");
      return;
    }
    if (
      !key.trim() ||
      !before.trim() ||
      !after.trim() ||
      !compatibility.trim() ||
      !example.trim() ||
      !evidence.trim()
    ) {
      setFormErr("请填齐约定的所有字段。");
      return;
    }
    const ok = await onPutContract({
      taskId: effectiveTaskId,
      key: key.trim(),
      before: before.trim(),
      after: after.trim(),
      compatibility: compatibility.trim(),
      example: example.trim(),
      evidence: evidence.trim(),
      expectedVersion
    });
    if (ok) {
      resetForm();
      setFormOpen(false);
    }
  }

  const canMerge = canRecordMerge(context.project.role);

  return (
    <div className="tq-stack-lg">
      <Card className="tq-card tq-stack-md" style={{ padding: 18 }}>
        <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
          <div className="tq-stack-xs">
            <div className="tq-row">
              <BranchCompare20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2">合并先后顺序</Subtitle2>
              <span className="tq-pill tq-pill-info tq-tabular">{context.tasks.length}</span>
            </div>
            <Caption1 className="tq-muted">
              这里显示哪些任务必须先合并。不会阻止大家同时开发。
            </Caption1>
          </div>
        </div>
        <Divider />

        {context.tasks.length === 0 ? (
          <Body1 className="tq-muted">暂无任务。</Body1>
        ) : (
          <div className="tq-table-wrap">
            <table className="tq-table">
              <thead>
                <tr>
                  <th scope="col">任务</th>
                  <th scope="col">状态</th>
                  <th scope="col">需先合并</th>
                  <th scope="col">当前阻塞</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {context.tasks.map((task) => {
                  const readyForMerge =
                    canMerge &&
                    task.progress === "finished" &&
                    task.merge !== "merged" &&
                    task.blockers.length === 0;
                  return (
                    <tr key={task.taskId}>
                      <td data-label="任务">
                        <Button
                          size="small"
                          appearance="transparent"
                          onClick={() => onSelectTask(task.taskId)}
                          style={{ padding: 0, fontWeight: 600 }}
                        >
                          {task.title}
                        </Button>
                      </td>
                      <td data-label="状态">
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
                      </td>
                      <td data-label="需先合并">
                        {task.dependsOn.length === 0 ? (
                          <Caption1 className="tq-muted">无前置</Caption1>
                        ) : (
                          <div className="tq-row" style={{ gap: 6 }}>
                            {task.dependsOn.map((depId) => {
                              const dep = tasksById.get(depId);
                              return (
                                <span
                                  key={depId}
                                  className={`tq-pill ${dep?.merge === "merged" ? "tq-pill-success" : "tq-pill-warning"}`}
                                >
                                  {dep?.title ?? "任务"}（{dep ? MERGE_META[dep.merge].label : "未知"}）
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </td>
                      <td data-label="当前阻塞">
                        {task.blockers.length === 0 ? (
                          <span className="tq-pill tq-pill-success">可合并</span>
                        ) : (
                          <div className="tq-row" style={{ gap: 6 }}>
                            {task.blockers.map((bId) => (
                              <span key={bId} className="tq-pill tq-pill-warning">
                                等待：{tasksById.get(bId)?.title ?? "任务"}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td data-label="操作">
                        {readyForMerge ? (
                          <Button
                            size="small"
                            appearance="primary"
                            icon={<CheckmarkCircle20Regular />}
                            disabled={busy}
                            onClick={() => void onRecordMerge(task.taskId)}
                          >
                            标记已合并
                          </Button>
                        ) : (
                          <Button
                            size="small"
                            appearance="subtle"
                            onClick={() => onSelectTask(task.taskId)}
                          >
                            设置前置
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="tq-card tq-stack-md" style={{ padding: 18 }}>
        <div className="tq-row-between" style={{ alignItems: "flex-start" }}>
          <div className="tq-stack-xs">
            <div className="tq-row">
              <DocumentText20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2" className="tq-tabular">
                共享接口与数据约定（{context.contracts.length}）
              </Subtitle2>
            </div>
            <Caption1 className="tq-muted">
              改动多人共用的接口或数据结构前，在这里写清楚改前改后，方便大家按约定同时开发。
            </Caption1>
          </div>
          {myHeldTasks.length > 0 ? (
            <Button
              size="small"
              appearance={formOpen ? "outline" : "primary"}
              icon={formOpen ? <Dismiss20Regular /> : <Add20Regular />}
              onClick={() => {
                if (formOpen) {
                  setFormOpen(false);
                } else {
                  resetForm();
                  setFormOpen(true);
                }
              }}
            >
              {formOpen ? "收起表单" : "新增约定"}
            </Button>
          ) : null}
        </div>

        {myHeldTasks.length === 0 ? (
          <Caption1 className="tq-muted">
            开启协作并认领任务后，即可新增或更新约定。
          </Caption1>
        ) : null}

        {formOpen && myHeldTasks.length > 0 ? (
          <div className="tq-inner-surface tq-stack-sm" style={{ padding: 16 }}>
            <div className="tq-row-between">
              <Subtitle2 as="h3" style={{ fontSize: 15, margin: 0 }}>
                {expectedVersion > 0 ? "更新约定" : "新增约定"}
              </Subtitle2>
              {expectedVersion > 0 ? (
                <Button size="small" appearance="subtle" onClick={resetForm}>
                  切换为新增
                </Button>
              ) : null}
            </div>
            <form onSubmit={handleSubmitContract} className="tq-stack-sm">
              {formErr ? (
                <MessageBar intent="error" role="alert">
                  <MessageBarBody>{formErr}</MessageBarBody>
                </MessageBar>
              ) : null}
              <div className="tq-form-row">
                <Field label="所属任务" required>
                  <TqCombobox
                    ariaLabel="所属任务"
                    value={effectiveTaskId}
                    onChange={setSelectedTaskId}
                    disabled={busy}
                    fullWidth
                    searchPlaceholder="搜索任务…"
                    options={myHeldTasks.map((t) => ({
                      value: t.taskId,
                      label: t.title
                    }))}
                  />
                </Field>
                <Field label="约定名称" required>
                  <Input
                    value={key}
                    onChange={(_, d) => setKey(d.value)}
                    placeholder="例如：分页游标规则"
                    disabled={busy || expectedVersion > 0}
                  />
                </Field>
              </div>
              <div className="tq-form-row">
                <Field label="原来怎样" required>
                  <Textarea value={before} onChange={(_, d) => setBefore(d.value)} rows={2} disabled={busy} />
                </Field>
                <Field label="改成怎样" required>
                  <Textarea value={after} onChange={(_, d) => setAfter(d.value)} rows={2} disabled={busy} />
                </Field>
              </div>
              <Field label="旧版本如何兼容" required>
                <Input value={compatibility} onChange={(_, d) => setCompatibility(d.value)} disabled={busy} />
              </Field>
              <div className="tq-form-row">
                <Field label="示例" required>
                  <Input value={example} onChange={(_, d) => setExample(d.value)} disabled={busy} />
                </Field>
                <Field label="测试结果" required>
                  <Input value={evidence} onChange={(_, d) => setEvidence(d.value)} disabled={busy} />
                </Field>
              </div>
              <div className="tq-row">
                <Button type="submit" appearance="primary" disabled={busy}>
                  保存约定
                </Button>
                <Button type="button" appearance="subtle" disabled={busy} onClick={() => setFormOpen(false)}>
                  取消
                </Button>
              </div>
            </form>
          </div>
        ) : null}

        <Divider />

        {context.contracts.length === 0 ? (
          <Body1 className="tq-muted">
            还没有记录任何接口或数据约定。
          </Body1>
        ) : (
          <div className="tq-stack-sm">
            {context.contracts.map((c) => {
              const ownerTask = tasksById.get(c.taskId);
              const canEditThis = myHeldTasks.some((t) => t.taskId === c.taskId);
              return (
                <div key={c.key} className="tq-inner-surface tq-stack-xs" style={{ padding: 14 }}>
                  <div className="tq-row-between">
                    <div className="tq-row">
                      <Body2 className="mono">
                        <strong>{c.key}</strong>
                      </Body2>
                      <span className="tq-pill tq-pill-brand tq-tabular">v{c.version}</span>
                      {ownerTask ? (
                        <Button
                          size="small"
                          appearance="transparent"
                          onClick={() => onSelectTask(ownerTask.taskId)}
                          style={{ padding: 0 }}
                        >
                          {ownerTask.title}
                        </Button>
                      ) : null}
                    </div>
                    {canEditThis ? (
                      <Button size="small" appearance="outline" onClick={() => loadForEdit(c)}>
                        更新约定
                      </Button>
                    ) : null}
                  </div>
                  <details className="tq-details">
                    <summary>查看变更与验证结果</summary>
                    <div className="tq-stack-xs">
                  <Caption1 className="tq-secondary">
                    <strong>原来怎样：</strong>
                    {c.before}
                  </Caption1>
                  <Caption1 className="tq-secondary">
                    <strong>改成怎样：</strong>
                    {c.after}
                  </Caption1>
                  <Caption1 className="tq-secondary">
                    <strong>兼容方式：</strong>
                    {c.compatibility}
                  </Caption1>
                  <Caption1 className="tq-secondary">
                    <strong>示例：</strong>
                    <span className="mono tq-tabular">{c.example}</span>
                  </Caption1>
                  <Caption1 className="tq-secondary">
                    <strong>测试结果：</strong>
                    {c.evidence}
                  </Caption1>
                    </div>
                  </details>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
