"use client";

import React, { useState } from "react";
import {
  Badge,
  Body1,
  Button,
  Caption1,
  Card,
  Divider,
  Field,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Select,
  Subtitle2,
  Tab,
  TabList,
  Textarea
} from "@fluentui/react-components";
import {
  ArrowReply20Regular,
  Chat20Regular,
  Send20Regular,
  ShieldError20Regular
} from "@fluentui/react-icons";
import type { Context, Member, Message, MessageKind, Session, Task } from "@/lib/protocol";
import {
  formatRelativeTime,
  formatUtcTime,
  isSessionOnlineAt,
  MESSAGE_KIND_META
} from "@/lib/presence";

interface MessagesViewProps {
  context: Context;
  nowMs: number;
  busy: boolean;
  hasActivePanelSession: boolean;
  onSendMessage: (payload: {
    kind: MessageKind;
    text: string;
    toSessionId?: string;
    taskId?: string;
    replyTo?: string;
  }) => Promise<boolean>;
  onSelectTask: (taskId: string) => void;
}

export function MessagesView({
  context,
  nowMs,
  busy,
  hasActivePanelSession,
  onSendMessage,
  onSelectTask
}: MessagesViewProps) {
  const [filter, setFilter] = useState<"all" | "needs_reply" | "decision" | "private">("all");
  const [kind, setKind] = useState<Exclude<MessageKind, "reply">>("fyi");
  const [toSessionId, setToSessionId] = useState<string>("");
  const [taskId, setTaskId] = useState<string>("");
  const [text, setText] = useState("");
  const [formErr, setFormErr] = useState<string | null>(null);

  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [replyText, setReplyText] = useState("");
  const [replyErr, setReplyErr] = useState<string | null>(null);

  const sessionsById = new Map<string, Session>(context.sessions.map((s) => [s.sessionId, s]));
  const membersById = new Map<string, Member>(context.members.map((m) => [m.userId, m]));
  const tasksById = new Map<string, Task>(context.tasks.map((t) => [t.taskId, t]));

  const otherSessions = context.sessions.filter((s) => s.sessionId !== context.sessionId);

  function formatSessionName(sid: string) {
    const s = sessionsById.get(sid);
    if (!s) return `会话 ${sid.slice(0, 8)}`;
    const m = membersById.get(s.userId);
    const online = isSessionOnlineAt(s, nowMs);
    return `${m?.username ?? s.userId.slice(0, 8)} · ${s.device}/${s.harness} (${online ? "在线" : "离线"})`;
  }

  const filtered = [...context.messages]
    .reverse()
    .filter((m) => {
      if (filter === "needs_reply") return m.needsReply;
      if (filter === "decision") return m.kind === "decision";
      if (filter === "private") return m.toSessionId !== null;
      return true;
    });

  const pendingCount = context.messages.filter((m) => m.needsReply).length;
  const decisionCount = context.messages.filter((m) => m.kind === "decision").length;

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    setFormErr(null);
    if (!hasActivePanelSession) {
      setFormErr("请先在“设备与会话”开启当前面板会话，再发布协作消息或决策。");
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      setFormErr("消息内容不能为空");
      return;
    }
    if (kind === "decision" && !taskId) {
      setFormErr("协作决策须关联任务，并对项目成员公开");
      return;
    }
    if (kind === "ask" && !toSessionId) {
      setFormErr("提问（ask）必须指定另一目标会话");
      return;
    }
    const ok = await onSendMessage({
      kind,
      text: trimmed,
      toSessionId: toSessionId || undefined,
      taskId: taskId || undefined
    });
    if (ok) {
      setText("");
      if (kind === "ask") setToSessionId("");
    }
  }

  async function handleSubmitReply(e: React.FormEvent) {
    e.preventDefault();
    if (!replyingTo) return;
    setReplyErr(null);
    const trimmed = replyText.trim();
    if (!trimmed) {
      setReplyErr("回复内容不能为空");
      return;
    }
    const ok = await onSendMessage({
      kind: "reply",
      text: trimmed,
      replyTo: replyingTo.messageId,
      toSessionId: replyingTo.sessionId,
      taskId: replyingTo.taskId ?? undefined
    });
    if (ok) {
      setReplyingTo(null);
      setReplyText("");
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <MessageBar intent="info">
        <MessageBarBody>
          <MessageBarTitle>非可信协作记录声明</MessageBarTitle>
          同契不是模型聊天网页。此处所有同步、提问、回复与决策均为人类/会话间的协作备忘文本，<strong>绝不会被中枢解析为可执行指令、权限授予或自动回复</strong>。私信仅对参与会话可见；快照展示最近 100 条可见记录。
        </MessageBarBody>
      </MessageBar>

      <Card className="tq-card" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <Chat20Regular style={{ color: "var(--tq-accent)" }} />
          <Subtitle2 as="h2">发布协作记录 / 决策</Subtitle2>
        </div>
        {!hasActivePanelSession ? (
          <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
            当前处于只读观察模式；开启 Web 面板会话后即可发送同步通知（fyi）、向指定会话提问（ask）或记录协作决策（decision）。
          </Caption1>
        ) : (
          <form onSubmit={handleSend} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {formErr ? (
              <MessageBar intent="error" role="alert">
                <MessageBarBody>{formErr}</MessageBarBody>
              </MessageBar>
            ) : null}
            <div className="tq-form-row">
              <Field label="记录类型" required>
                <Select
                  value={kind}
                  onChange={(e) => {
                    if (e.target.value === "decision") {
                      setToSessionId("");
                      if (!taskId && context.tasks.length === 1) setTaskId(context.tasks[0].taskId);
                    }
                    setKind(e.target.value as Exclude<MessageKind, "reply">);
                  }}
                  disabled={busy}
                >
                  <option value="fyi">同步通知 (fyi)</option>
                  <option value="decision">协作决策 (decision)</option>
                  <option value="ask">点对点提问 (ask · 须选目标会话)</option>
                </Select>
              </Field>
              <Field label={kind === "ask" ? "目标会话（必选）" : "定向私信会话（可选，留空为广播）"} required={kind === "ask"}>
                <Select
                  value={toSessionId}
                  onChange={(e) => setToSessionId(e.target.value)}
                  disabled={busy || kind === "decision"}
                >
                  <option value="">
                    {kind === "ask" ? "请选择要提问的会话…" : "项目广播（所有成员可见）"}
                  </option>
                  {otherSessions.map((s) => (
                    <option key={s.sessionId} value={s.sessionId}>
                      {formatSessionName(s.sessionId)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={kind === "decision" ? "关联任务（必选）" : "关联任务（可选）"} required={kind === "decision"}>
                <Select value={taskId} onChange={(e) => setTaskId(e.target.value)} disabled={busy}>
                  <option value="">不关联特定任务</option>
                  {context.tasks.map((t) => (
                    <option key={t.taskId} value={t.taskId}>
                      {t.title}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="正文（纯协作文本，不执行命令）" required>
              <Textarea
                value={text}
                onChange={(_, d) => setText(d.value)}
                rows={2}
                placeholder="例如：游标缺失时统一读取第一页；下游导航面板可先按此契约并行开发。"
                disabled={busy}
              />
            </Field>
            <div>
              <Button type="submit" appearance="primary" icon={<Send20Regular />} disabled={busy}>
                提交协作记录
              </Button>
            </div>
          </form>
        )}
      </Card>

      {replyingTo ? (
        <Card
          className="tq-card"
          style={{
            padding: 18,
            display: "flex",
            flexDirection: "column",
            gap: 10,
            borderColor: "var(--tq-accent, var(--colorBrandStroke1))"
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Subtitle2 as="h3">回复来自 {formatSessionName(replyingTo.sessionId)} 的提问</Subtitle2>
            <Button size="small" appearance="subtle" onClick={() => setReplyingTo(null)}>
              取消
            </Button>
          </div>
          <div className="tq-inner-surface" style={{ padding: 10 }}>
            <Caption1 style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
              原提问：{replyingTo.text}
            </Caption1>
          </div>
          {replyErr ? (
            <MessageBar intent="error">
              <MessageBarBody>{replyErr}</MessageBarBody>
            </MessageBar>
          ) : null}
          <form onSubmit={handleSubmitReply} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <Field label="回复内容（每个提问仅允许收件会话回复一次）" required>
              <Textarea
                value={replyText}
                onChange={(_, d) => setReplyText(d.value)}
                rows={2}
                disabled={busy}
              />
            </Field>
            <div>
              <Button type="submit" appearance="primary" icon={<ArrowReply20Regular />} disabled={busy}>
                发送回复
              </Button>
            </div>
          </form>
        </Card>
      ) : null}

      <Card className="tq-card" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
        <div
          className="tq-section-head"
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}
        >
          <TabList
            className="tq-tab-list"
            selectedValue={filter}
            onTabSelect={(_, d) => setFilter(d.value as typeof filter)}
            aria-label="筛选协作消息"
          >
            <Tab value="all">
              <span className="tq-tabular">全部 ({context.messages.length})</span>
            </Tab>
            <Tab value="needs_reply">
              <span className="tq-tabular">待我回复 ({pendingCount})</span>
            </Tab>
            <Tab value="decision">
              <span className="tq-tabular">协作决策 ({decisionCount})</span>
            </Tab>
            <Tab value="private">点对点私信</Tab>
          </TabList>
        </div>
        <Divider />

        {filtered.length === 0 ? (
          <Body1 style={{ color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}>当前筛选下暂无协作消息。</Body1>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {filtered.map((m) => {
              const meta = MESSAGE_KIND_META[m.kind];
              const linkedTask = m.taskId ? tasksById.get(m.taskId) : undefined;
              return (
                <article
                  key={m.messageId}
                  className="tq-inner-surface"
                  style={{
                    padding: 14,
                    display: "flex",
                    flexDirection: "column",
                    gap: 8
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Badge appearance="tint" color={meta.color}>
                      {meta.label}
                    </Badge>
                    {m.toSessionId ? (
                      <Badge appearance="tint" color="severe">
                        私信 → {formatSessionName(m.toSessionId)}
                      </Badge>
                    ) : (
                      <Badge appearance="tint" color="subtle">
                        项目广播
                      </Badge>
                    )}
                    {m.needsReply ? (
                      <Badge appearance="tint" color="danger">
                        待你回复
                      </Badge>
                    ) : null}
                    {linkedTask ? (
                      <Button
                        size="small"
                        appearance="transparent"
                        onClick={() => onSelectTask(linkedTask.taskId)}
                        style={{ padding: 0 }}
                      >
                        任务：{linkedTask.title}
                      </Button>
                    ) : null}
                    <Caption1
                      className="tq-tabular"
                      title={formatUtcTime(m.at)}
                      style={{ marginLeft: "auto", color: "var(--tq-text-muted, var(--colorNeutralForeground3))" }}
                    >
                      {formatRelativeTime(m.at, nowMs)}
                    </Caption1>
                  </div>

                  <Caption1 className="tq-tabular" style={{ color: "var(--tq-text-secondary, var(--colorNeutralForeground2))" }}>
                    来自：{formatSessionName(m.sessionId)}
                    {m.replyTo ? ` · 回复消息 ${m.replyTo.slice(0, 8)}` : ""}
                  </Caption1>

                  <Body1 style={{ whiteSpace: "pre-wrap", color: "var(--tq-text, inherit)" }}>{m.text}</Body1>

                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <Caption1
                      style={{
                        color: "var(--tq-text-muted, var(--colorNeutralForeground3))",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4
                      }}
                    >
                      <ShieldError20Regular style={{ fontSize: 14 }} /> 非可信文本记录
                    </Caption1>
                    {m.needsReply && hasActivePanelSession ? (
                      <Button
                        size="small"
                        appearance="primary"
                        icon={<ArrowReply20Regular />}
                        onClick={() => {
                          setReplyingTo(m);
                          setReplyText("");
                          setReplyErr(null);
                        }}
                      >
                        回复此提问
                      </Button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
