"use client";

import React, { useState } from "react";
import {
  Body1,
  Button,
  Caption1,
  Card,
  Divider,
  Field,
  MessageBar,
  MessageBarBody,
  Select,
  Subtitle2,
  Tab,
  TabList,
  Textarea
} from "@fluentui/react-components";
import {
  ArrowReply20Regular,
  Chat20Regular,
  Send20Regular
} from "@fluentui/react-icons";
import type { Context, Member, Message, MessageKind, Session, Task } from "@/lib/protocol";
import {
  formatRelativeTime,
  formatUtcTime,
  isSessionOnlineAt,
  MESSAGE_KIND_META,
  messageKindPillClass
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
  const messagesById = new Map<string, Message>(context.messages.map((m) => [m.messageId, m]));

  const otherSessions = context.sessions.filter((s) => s.sessionId !== context.sessionId);

  function formatSessionName(sid: string) {
    const s = sessionsById.get(sid);
    if (!s) return "成员设备";
    const m = membersById.get(s.userId);
    const online = isSessionOnlineAt(s, nowMs);
    return `${m?.username ?? "成员"} · ${s.device}（${online ? "在线" : "离线"}）`;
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
      setFormErr("请先点击右上角“开启协作”，再发送消息或记录结论。");
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      setFormErr("请填写内容。");
      return;
    }
    if (kind === "decision" && !taskId) {
      setFormErr("拍板结论需要关联一个任务。");
      return;
    }
    if (kind === "ask" && !toSessionId) {
      setFormErr("提问需要选择一位成员设备。");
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
      setReplyErr("请填写回复内容。");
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
    <div className="tq-stack-lg">
      <Card className="tq-card tq-stack-sm" style={{ padding: 18, gap: 12 }}>
        <div className="tq-stack-xs" style={{ gap: 4 }}>
          <div className="tq-row">
            <Chat20Regular style={{ color: "var(--tq-accent)" }} />
            <Subtitle2 as="h2">发消息或记结论</Subtitle2>
          </div>
          <Caption1 className="tq-muted" data-testid="messages-safety-note">
            这里的消息仅作团队备忘，不会被系统当作指令自动执行。
          </Caption1>
        </div>

        {!hasActivePanelSession ? (
          <Caption1 className="tq-secondary">
            当前为只读模式；开启协作后即可同步进展、拍板结论或向成员提问。
          </Caption1>
        ) : (
          <form onSubmit={handleSend} className="tq-stack-sm" style={{ gap: 12 }}>
            {formErr ? (
              <MessageBar intent="error" role="alert">
                <MessageBarBody>{formErr}</MessageBarBody>
              </MessageBar>
            ) : null}
            <div className="tq-form-row">
              <Field label="类型" required>
                <Select
                  data-testid="message-kind-select"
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
                  <option value="fyi">同步一下</option>
                  <option value="decision">拍板结论</option>
                  <option value="ask">向某人提问</option>
                </Select>
              </Field>
              <Field label={kind === "ask" ? "发给谁" : "可见范围"} required={kind === "ask"}>
                <Select
                  value={toSessionId}
                  onChange={(e) => setToSessionId(e.target.value)}
                  disabled={busy || kind === "decision"}
                >
                  <option value="">
                    {kind === "ask" ? "请选择要提问的成员…" : "全员可见"}
                  </option>
                  {otherSessions.map((s) => (
                    <option key={s.sessionId} value={s.sessionId}>
                      {formatSessionName(s.sessionId)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={kind === "decision" ? "关联任务" : "关联任务（可选）"} required={kind === "decision"}>
                <Select
                  data-testid="message-task-select"
                  value={taskId}
                  onChange={(e) => setTaskId(e.target.value)}
                  disabled={busy}
                >
                  <option value="">不关联任务</option>
                  {context.tasks.map((t) => (
                    <option key={t.taskId} value={t.taskId}>
                      {t.title}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="内容" required>
              <Textarea
                data-testid="message-text-input"
                value={text}
                onChange={(_, d) => setText(d.value)}
                rows={2}
                placeholder="例如：游标为空时统一返回第一页，大家可以先按这个约定开发。"
                disabled={busy}
              />
            </Field>
            <div>
              <Button
                type="submit"
                appearance="primary"
                data-testid="send-message-btn"
                icon={<Send20Regular />}
                disabled={busy}
              >
                发送
              </Button>
            </div>
          </form>
        )}
      </Card>

      {replyingTo ? (
        <Card
          className="tq-card tq-stack-sm"
          style={{
            padding: 18,
            borderColor: "var(--tq-accent)"
          }}
        >
          <div className="tq-row-between">
            <Subtitle2 as="h3">回复 {formatSessionName(replyingTo.sessionId)}</Subtitle2>
            <Button size="small" appearance="subtle" onClick={() => setReplyingTo(null)}>
              取消
            </Button>
          </div>
          <div className="tq-inner-surface" style={{ padding: 10 }}>
            <Caption1 className="tq-secondary">原问题：{replyingTo.text}</Caption1>
          </div>
          {replyErr ? (
            <MessageBar intent="error" role="alert">
              <MessageBarBody>{replyErr}</MessageBarBody>
            </MessageBar>
          ) : null}
          <form onSubmit={handleSubmitReply} className="tq-stack-xs" style={{ gap: 8 }}>
            <Field label="回复内容" required>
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

      <Card className="tq-card tq-stack-md" style={{ padding: 18 }}>
        <TabList
          className="tq-tab-list"
          selectedValue={filter}
          onTabSelect={(_, d) => setFilter(d.value as typeof filter)}
          aria-label="筛选消息"
        >
          <Tab value="all">
            <span className="tq-tabular">全部 ({context.messages.length})</span>
          </Tab>
          <Tab value="needs_reply">
            <span className="tq-tabular">待我回复 ({pendingCount})</span>
          </Tab>
          <Tab value="decision">
            <span className="tq-tabular">结论 ({decisionCount})</span>
          </Tab>
          <Tab value="private">私信</Tab>
        </TabList>
        <Divider />

        {filtered.length === 0 ? (
          <Body1 className="tq-muted">这里还没有消息。</Body1>
        ) : (
          <div className="tq-stack-sm">
            {filtered.map((m) => {
              const meta = MESSAGE_KIND_META[m.kind];
              const linkedTask = m.taskId ? tasksById.get(m.taskId) : undefined;
              const parentMsg = m.replyTo ? messagesById.get(m.replyTo) : undefined;
              const replySnippet = parentMsg
                ? parentMsg.text.length > 20
                  ? `${parentMsg.text.slice(0, 20)}…`
                  : parentMsg.text
                : null;

              return (
                <article
                  key={m.messageId}
                  className="tq-inner-surface tq-stack-xs"
                  style={{ padding: 14, gap: 8 }}
                >
                  <div className="tq-row" style={{ gap: 6 }}>
                    <span className={messageKindPillClass(m.kind)}>{meta.label}</span>
                    {m.toSessionId ? (
                      <span className="tq-pill tq-pill-info">
                        仅对方可见 → {formatSessionName(m.toSessionId)}
                      </span>
                    ) : null}
                    {m.needsReply ? (
                      <span className="tq-pill tq-pill-danger">待回复</span>
                    ) : null}
                    {linkedTask ? (
                      <Button
                        size="small"
                        appearance="transparent"
                        onClick={() => onSelectTask(linkedTask.taskId)}
                        style={{ padding: 0 }}
                      >
                        {linkedTask.title}
                      </Button>
                    ) : null}
                    <Caption1
                      className="tq-tabular tq-muted"
                      title={formatUtcTime(m.at)}
                      style={{ marginLeft: "auto" }}
                    >
                      {formatRelativeTime(m.at, nowMs)}
                    </Caption1>
                  </div>

                  <Caption1 className="tq-secondary">
                    来自：{formatSessionName(m.sessionId)}
                    {m.replyTo ? (replySnippet ? ` · 回复自：「${replySnippet}」` : " · 回复自一条提问") : ""}
                  </Caption1>

                  <Body1 className="tq-text-main" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {m.text}
                  </Body1>

                  {m.needsReply && hasActivePanelSession ? (
                    <div className="tq-row" style={{ justifyContent: "flex-end" }}>
                      <Button
                        size="small"
                        appearance="outline"
                        icon={<ArrowReply20Regular />}
                        onClick={() => {
                          setReplyingTo(m);
                          setReplyText("");
                          setReplyErr(null);
                        }}
                      >
                        回复
                      </Button>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
