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
  Subtitle2,
  Textarea
} from "@fluentui/react-components";
import {
  Add20Regular,
  BranchCompare20Regular,
  CheckmarkCircle20Regular,
  DocumentText20Regular
} from "@fluentui/react-icons";
import type { Context, Contract, Task } from "@/lib/protocol";
import {
  canRecordMerge,
  CHECKS_META,
  isTaskLeaseActiveAt,
  MERGE_META,
  PROGRESS_META
} from "@/lib/presence";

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
      setFormErr("需要由当前面板会话持有活跃任务才能维护共享契约");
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
      setFormErr("契约的 key、变更前、变更后、兼容策略、样例与验证证据均为必填项");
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
    }
  }

  const canMerge = canRecordMerge(context.project.role);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Card
        className="tq-card"
        style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}
      >
        <div
          className="tq-section-head"
          style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}
        >
          <div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <BranchCompare20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2">合并前置依赖与阻断矩阵</Subtitle2>
              <Badge appearance="tint" color="informative" className="tq-tabular">
                {context.tasks.length}
              </Badge>
            </div>
            <Caption1
              style={{
                color: "var(--tq-text-muted, var(--colorNeutralForeground3))",
                display: "block",
                marginTop: 4
              }}
            >
              blockers 为尚未合入的直接前置任务：仅挡住 record_merge（记录合入），不阻断下游并行开发；PR 绑定不等于已合入。
            </Caption1>
          </div>
        </div>
        <Divider />

        {context.tasks.length === 0 ? (
          <Body1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>暂无任务。</Body1>
        ) : (
          <div className="tq-table-wrap">
            <table className="tq-table">
              <thead>
                <tr>
                  <th>任务</th>
                  <th>独立状态（进度 / 检查 / 合并）</th>
                  <th>前置依赖 (dependsOn)</th>
                  <th>未合入阻断 (blockers)</th>
                  <th>操作</th>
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
                      <td>
                        <Button
                          size="small"
                          appearance="transparent"
                          onClick={() => onSelectTask(task.taskId)}
                          style={{ padding: 0, fontWeight: 600 }}
                        >
                          {task.title}
                        </Button>
                      </td>
                      <td>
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
                      </td>
                      <td>
                        {task.dependsOn.length === 0 ? (
                          <Caption1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>无前置</Caption1>
                        ) : (
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {task.dependsOn.map((depId) => {
                              const dep = tasksById.get(depId);
                              return (
                                <Badge
                                  key={depId}
                                  appearance="tint"
                                  color={dep?.merge === "merged" ? "success" : "warning"}
                                >
                                  {dep?.title ?? depId.slice(0, 8)} (
                                  {dep ? MERGE_META[dep.merge].label : "未知"})
                                </Badge>
                              );
                            })}
                          </div>
                        )}
                      </td>
                      <td>
                        {task.blockers.length === 0 ? (
                          <Badge appearance="tint" color="success">
                            无合入阻断
                          </Badge>
                        ) : (
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {task.blockers.map((bId) => (
                              <Badge key={bId} appearance="tint" color="warning">
                                等待：{tasksById.get(bId)?.title ?? bId.slice(0, 8)}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </td>
                      <td>
                        {readyForMerge ? (
                          <Button
                            size="small"
                            appearance="primary"
                            icon={<CheckmarkCircle20Regular />}
                            disabled={busy}
                            onClick={() => void onRecordMerge(task.taskId)}
                          >
                            记录已合入
                          </Button>
                        ) : (
                          <Button
                            size="small"
                            appearance="subtle"
                            onClick={() => onSelectTask(task.taskId)}
                          >
                            调整依赖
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

      <div className="tq-bento-grid">
        <Card
          className="tq-card tq-col-7"
          style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}
        >
          <div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <DocumentText20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2" className="tq-tabular">
                共享契约台账（{context.contracts.length}）
              </Subtitle2>
            </div>
            <Caption1
              style={{
                color: "var(--tq-text-muted, var(--colorNeutralForeground3))",
                display: "block",
                marginTop: 4
              }}
            >
              由上游任务维护，key 在项目内唯一；下游任务通过 dependsOn 引用对应上游任务。
            </Caption1>
          </div>
          <Divider />
          {context.contracts.length === 0 ? (
            <Body1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>
              尚未登记共享契约。跨任务改动共享 API / 数据结构前建议先登记契约。
            </Body1>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {context.contracts.map((c) => {
                const ownerTask = tasksById.get(c.taskId);
                const canEditThis = myHeldTasks.some((t) => t.taskId === c.taskId);
                return (
                  <div
                    key={c.key}
                    className="tq-inner-surface"
                    style={{
                      padding: 14,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Body2 className="mono">
                          <strong>{c.key}</strong>
                        </Body2>
                        <Badge appearance="tint" color="brand" className="tq-tabular">
                          v{c.version}
                        </Badge>
                        {ownerTask ? (
                          <Button
                            size="small"
                            appearance="transparent"
                            onClick={() => onSelectTask(ownerTask.taskId)}
                            style={{ padding: 0 }}
                          >
                            上游任务：{ownerTask.title}
                          </Button>
                        ) : null}
                      </div>
                      {canEditThis ? (
                        <Button size="small" appearance="outline" className="tq-tabular" onClick={() => loadForEdit(c)}>
                          基于 v{c.version} 修订
                        </Button>
                      ) : null}
                    </div>
                    <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                      <strong>变更前：</strong>
                      {c.before}
                    </Caption1>
                    <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                      <strong>变更后：</strong>
                      {c.after}
                    </Caption1>
                    <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                      <strong>兼容策略：</strong>
                      {c.compatibility}
                    </Caption1>
                    <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                      <strong>接口/数据样例：</strong>
                      <span className="mono tq-tabular">{c.example}</span>
                    </Caption1>
                    <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                      <strong>契约验证证据：</strong>
                      {c.evidence}
                    </Caption1>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card
          className="tq-card tq-col-5"
          style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <Add20Regular style={{ color: "var(--tq-accent)" }} />
              <Subtitle2 as="h2" className="tq-tabular">
                {expectedVersion > 0 ? `修订共享契约（期望版本 v${expectedVersion}）` : "登记新共享契约（v0 → v1）"}
              </Subtitle2>
            </div>
            {expectedVersion > 0 ? (
              <Button size="small" appearance="subtle" onClick={resetForm}>
                切换为新建
              </Button>
            ) : null}
          </div>
          <Divider />
          {myHeldTasks.length === 0 ? (
            <MessageBar intent="info">
              <MessageBarBody>
                仅持有活跃任务的会话可登记或更新共享契约。请先开启面板会话并认领/新建上游任务。
              </MessageBarBody>
            </MessageBar>
          ) : (
            <form onSubmit={handleSubmitContract} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {formErr ? (
                <MessageBar intent="error">
                  <MessageBarBody>{formErr}</MessageBarBody>
                </MessageBar>
              ) : null}
              <div className="tq-form-row">
                <Field label="所属上游任务" required>
                  <Select
                    value={effectiveTaskId}
                    onChange={(e) => setSelectedTaskId(e.target.value)}
                    disabled={busy}
                  >
                    {myHeldTasks.map((t) => (
                      <option key={t.taskId} value={t.taskId}>
                        {t.title}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="契约标识 (key)" required>
                  <Input
                    value={key}
                    onChange={(_, d) => setKey(d.value)}
                    placeholder="例如 pages 或 auth-token-v1"
                    disabled={busy || expectedVersion > 0}
                  />
                </Field>
              </div>
              <div className="tq-form-row">
                <Field label="变更前 (before)" required>
                  <Textarea value={before} onChange={(_, d) => setBefore(d.value)} rows={2} disabled={busy} />
                </Field>
                <Field label="变更后 (after)" required>
                  <Textarea value={after} onChange={(_, d) => setAfter(d.value)} rows={2} disabled={busy} />
                </Field>
              </div>
              <Field label="兼容策略 (compatibility)" required>
                <Input value={compatibility} onChange={(_, d) => setCompatibility(d.value)} disabled={busy} />
              </Field>
              <Field label="请求/响应样例 (example)" required>
                <Input value={example} onChange={(_, d) => setExample(d.value)} disabled={busy} />
              </Field>
              <Field label="验证证据 (evidence)" required>
                <Input value={evidence} onChange={(_, d) => setEvidence(d.value)} disabled={busy} />
              </Field>
              <div>
                <Button type="submit" appearance="primary" className="tq-tabular" disabled={busy}>
                  {expectedVersion > 0 ? `提交契约修订（expectedVersion=${expectedVersion}）` : "登记共享契约"}
                </Button>
              </div>
            </form>
          )}
        </Card>
      </div>
    </div>
  );
}
