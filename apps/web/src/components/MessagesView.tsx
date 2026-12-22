"use client";

import React, { useMemo, useState } from "react";
import {
  Body1,
  Button,
  Caption1,
  Card,
  Field,
  MessageBar,
  MessageBarBody,
  Subtitle2,
  Tab,
  TabList,
  Textarea
} from "@fluentui/react-components";
import {
  Add20Regular,
  ArrowReply20Regular,
  Chat20Regular,
  ChevronDown16Regular,
  ChevronUp16Regular,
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
import { TqCombobox, TqDropdown, TqSegmentedControl } from "@/components/ui";

import { groupThreads } from "./threads";
import Link from "next/link";
import { usePathname } from "next/navigation";

interface MessagesViewProps {
  context: Context;
  nowMs: number;
  busy: boolean;
  hasActivePanelSession: boolean;
  initialThreadId?: string | null;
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
  initialThreadId = null,
  onSendMessage,
  onSelectTask
}: MessagesViewProps) {
  const [filter, setFilter] = useState<"all" | "needs_reply" | "decision" | "private">("all");
  const [composerOpen, setComposerOpen] = useState(false);
  const [kind, setKind] = useState<Exclude<MessageKind, "reply">>("fyi");
  const [toSessionId, setToSessionId] = useState<string>("");
  const [taskId, setTaskId] = useState<string>("");
  const [text, setText] = useState("");
  const [formErr, setFormErr] = useState<string | null>(null);

  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [replyText, setReplyText] = useState("");
  const [replyErr, setReplyErr] = useState<string | null>(null);

  const sessionsById = useMemo(
    () => new Map<string, Session>(context.sessions.map((s) => [s.sessionId, s])),
    [context.sessions]
  );
  const membersById = useMemo(
    () => new Map<string, Member>(context.members.map((m) => [m.userId, m])),
    [context.members]
  );
  const tasksById = useMemo(
    () => new Map<string, Task>(context.tasks.map((t) => [t.taskId, t])),
    [context.tasks]
  );
  const pathname = usePathname();
  const otherSessions = context.sessions.filter((s) => s.sessionId !== context.sessionId);

  function formatSessionName(sid: string) {
    const s = sessionsById.get(sid);
    if (!s) return "成员设备";
    const m = membersById.get(s.userId);
    const online = isSessionOnlineAt(s, nowMs);
    return `${m?.username ?? "成员"} · ${s.device}（${online ? "在线" : "离线"}）`;
  }

  function formatAgentShort(sid: string) {
    const s = sessionsById.get(sid);
    if (!s) return "未知代理";
    const m = membersById.get(s.userId);
    return `${m?.username ?? "成员"} / ${s.harness || s.device}`;
  }

  const threads = useMemo(() => groupThreads(context.messages)
      .filter((t) => {
        if (initialThreadId && t.root.messageId !== initialThreadId) {
          return false;
        }
        if (filter === "needs_reply") return t.hasNeedsReply;
        if (filter === "decision") return t.root.kind === "decision" || t.replies.some((r) => r.kind === "decision");
        if (filter === "private") return t.root.toSessionId !== null || t.replies.some((r) => r.toSessionId !== null);
        return true;
      })
    , [context.messages, filter, initialThreadId]);

  const pendingCount = context.messages.filter((m) => m.needsReply).length;
  const decisionCount = context.messages.filter((m) => m.kind === "decision").length;

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    const body = text.trim();
    if (!body) {
      setFormErr("请输入消息内容。");
      return;
    }
    if (kind === "ask" && !toSessionId) {
      setFormErr("请选择要提问的成员设备。");
      return;
    }
    if (kind === "decision" && !taskId) {
      setFormErr("拍板结论需要关联一个任务。");
      return;
    }
    setFormErr(null);
    const ok = await onSendMessage({
      kind,
      text: body,
      ...(kind !== "decision" && toSessionId ? { toSessionId } : {}),
      ...(taskId ? { taskId } : {})
    });
    if (ok) {
      setText("");
      setComposerOpen(false);
    }
  }

  async function handleReplySubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!replyingTo) return;
    const body = replyText.trim();
    if (!body) {
      setReplyErr("请输入回复内容。");
      return;
    }
    setReplyErr(null);
    const ok = await onSendMessage({
      kind: "reply",
      text: body,
      replyTo: replyingTo.messageId,
      ...(replyingTo.taskId ? { taskId: replyingTo.taskId } : {})
    });
    if (ok) {
      setReplyingTo(null);
      setReplyText("");
    }
  }

  function renderMessageBubble(m: Message, isReply = false) {
    const meta = MESSAGE_KIND_META[m.kind];
    const linkedTask = m.taskId ? tasksById.get(m.taskId) : undefined;
    const isHighlighted = initialThreadId === m.messageId;
    const s = sessionsById.get(m.sessionId);
    const online = s ? isSessionOnlineAt(s, nowMs) : false;

    return (
      <div
        key={m.messageId}
        className={`tq-msg-bubble${isReply ? " is-reply" : ""}${isHighlighted ? " is-highlighted" : ""}`}
        data-testid={`message-item-${m.messageId}`}
      >
        <div className="tq-msg-header">
          <div className="tq-row" style={{ gap: 6, flexWrap: "wrap" }}>
            <span className={`tq-status-dot${online ? " is-online" : ""}`} aria-hidden="true" />
            <strong className="tq-text-main" style={{ fontSize: 13 }}>
              {formatAgentShort(m.sessionId)}
            </strong>
            {m.toSessionId ? (
              <Caption1 className="tq-muted">→ {formatAgentShort(m.toSessionId)}</Caption1>
            ) : (
              <Caption1 className="tq-muted">→ 全员</Caption1>
            )}
            <span className={messageKindPillClass(m.kind)}>{meta.label}</span>
            {m.needsReply ? <span className="tq-pill tq-pill-warning">待回复</span> : null}
          </div>
          <div className="tq-row" style={{ gap: 6 }}>
            <Caption1 className="tq-muted tq-tabular" title={formatUtcTime(m.at)}>
              {formatRelativeTime(m.at, nowMs)}
            </Caption1>
            {hasActivePanelSession ? (
              <Button
                size="small"
                appearance="subtle"
                icon={<ArrowReply20Regular style={{ width: 14, height: 14 }} />}
                aria-label="回复"
                onClick={() => {
                  setReplyingTo(m);
                  setReplyText("");
                  setReplyErr(null);
                }}
              >
                回复
              </Button>
            ) : null}
          </div>
        </div>

        <Body1 className="tq-msg-body">{m.text}</Body1>

        {linkedTask ? (
          <div className="tq-msg-footer">
            <button
              type="button"
              className="tq-chip-link"
              onClick={() => onSelectTask(linkedTask.taskId)}
            >
              任务：{linkedTask.title}
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="tq-stack-md" data-testid="messages-view">
      {/* Primary Communication Stream */}
      <Card className="tq-card tq-stack-md" style={{ paddingInline: 0 }}>
        <div className="tq-row-between" style={{ flexWrap: "wrap", gap: 8 }}>
          <div className="tq-row" style={{ gap: 8 }}>
            <Chat20Regular style={{ color: "var(--tq-accent)" }} aria-hidden="true" />
            <Subtitle2 as="h2" style={{ margin: 0 }}>
              {initialThreadId ? "讨论详情" : "讨论"}
            </Subtitle2>
            <span className="tq-pill tq-pill-neutral tq-tabular">{threads.length} 条会话</span>
          </div>

          {initialThreadId ? <Link className="tq-link-inline" href={pathname} onClick={() => setFilter("all")}>返回全部讨论</Link> :
          <TabList className="tq-tab-list"
            selectedValue={filter}
            onTabSelect={(_, d) => setFilter(d.value as typeof filter)}
            aria-label="筛选消息"
            size="small"
          >
            <Tab value="all">
              <span className="tq-tabular">全部 ({context.messages.length})</span>
            </Tab>
            <Tab value="needs_reply">
              <span className="tq-tabular">待回复 ({pendingCount})</span>
            </Tab>
            <Tab value="decision">
              <span className="tq-tabular">结论 ({decisionCount})</span>
            </Tab>
            <Tab value="private">定向</Tab>
          </TabList>}
        </div>

        {threads.length === 0 ? (
          <div className="tq-empty-subtle">
            <Body1 className="tq-secondary">
              {filter === "all"
                ? "暂无可见讨论。"
                : "当前筛选条件下暂无消息。"}
            </Body1>
          </div>
        ) : (
          <div className="tq-thread-list" role="feed" aria-label="代理沟通会话流">
            {threads.map((thread) => (
              <article
                key={thread.root.messageId}
                className="tq-thread-card"
                data-testid={`thread-${thread.root.messageId}`}
              >
                {renderMessageBubble(thread.root, false)}
                {thread.replies.length > 0 ? (
                  <div className="tq-thread-replies">
                    {thread.replies.map((reply) => renderMessageBubble(reply, true))}
                  </div>
                ) : null}

                {replyingTo &&
                (replyingTo.messageId === thread.root.messageId ||
                  thread.replies.some((r) => r.messageId === replyingTo.messageId)) ? (
                  <form onSubmit={handleReplySubmit} className="tq-inline-reply-form">
                    <div className="tq-row-between">
                      <Caption1 className="tq-secondary">
                        回复 {formatSessionName(replyingTo.sessionId)}
                      </Caption1>
                      <Button size="small" appearance="subtle" onClick={() => setReplyingTo(null)}>
                        取消
                      </Button>
                    </div>
                    {replyErr ? (
                      <MessageBar intent="error" role="alert">
                        <MessageBarBody>{replyErr}</MessageBarBody>
                      </MessageBar>
                    ) : null}
                    <div className="tq-row" style={{ alignItems: "flex-end", gap: 8 }}>
                      <Textarea
                        value={replyText}
                        onChange={(_, d) => setReplyText(d.value)}
                        placeholder="输入回复内容…"
                        disabled={busy}
                        style={{ flex: 1 }}
                        resize="vertical"
                        rows={2}
                      />
                      <Button
                        type="submit"
                        appearance="primary"
                        size="small"
                        disabled={busy}
                        icon={<Send20Regular style={{ width: 14, height: 14 }} />}
                      >
                        发送
                      </Button>
                    </div>
                  </form>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </Card>

      {/* Docked / Collapsible Composer */}
      <Card className="tq-card tq-composer-dock" style={{ padding: composerOpen ? 16 : 12 }}>
        <button
          type="button"
          data-testid="message-composer-toggle"
          className="tq-composer-toggle"
          aria-expanded={composerOpen}
          onClick={() => setComposerOpen((prev) => !prev)}
        >
          <span className="tq-row" style={{ gap: 8 }}>
            <Add20Regular style={{ color: "var(--tq-accent)", width: 18, height: 18 }} />
            <strong className="tq-text-main" style={{ fontSize: 13.5 }}>
              发消息或记结论
            </strong>
            {!hasActivePanelSession ? (
              <Caption1 className="tq-muted">（只读）</Caption1>
            ) : null}
          </span>
          {composerOpen ? <ChevronDown16Regular /> : <ChevronUp16Regular />}
        </button>

        {composerOpen ? (
          <div className="tq-stack-sm" style={{ marginTop: 12 }}>
            {!hasActivePanelSession ? (
              <Caption1 className="tq-muted" data-testid="messages-safety-note">
                {context.project.role === "observer" ? "观察者仅可查看消息。" : "请先开启协作再发送消息。"}
              </Caption1>
            ) : (
              <form onSubmit={handleSend} className="tq-stack-sm" style={{ gap: 12 }}>
                <Caption1 data-testid="messages-safety-note">消息会同步给协作者，请勿发送凭据。</Caption1>
                {formErr ? (
                  <MessageBar intent="error" role="alert">
                    <MessageBarBody>{formErr}</MessageBarBody>
                  </MessageBar>
                ) : null}
                <div className="tq-form-row">
                  <Field label="类型" required>
                    <TqSegmentedControl
                      testId="message-kind-select"
                      ariaLabel="消息类型"
                      value={kind}
                      disabled={busy}
                      onChange={(next) => {
                        if (next === "decision") {
                          setToSessionId("");
                          if (!taskId && context.tasks.length === 1) setTaskId(context.tasks[0].taskId);
                        }
                        setKind(next);
                      }}
                      options={[
                        { value: "fyi", label: "同步" },
                        { value: "decision", label: "拍板结论" },
                        { value: "ask", label: "提问" }
                      ]}
                    />
                  </Field>
                  <Field label={kind === "ask" ? "发给谁" : "可见范围"} required={kind === "ask"}>
                    <TqDropdown
                      ariaLabel={kind === "ask" ? "发给谁" : "可见范围"}
                      value={toSessionId}
                      disabled={busy || kind === "decision"}
                      fullWidth
                      onChange={setToSessionId}
                      options={[
                        {
                          value: "",
                          label: kind === "ask" ? "请选择要提问的成员…" : "全员可见"
                        },
                        ...otherSessions.map((s) => ({
                          value: s.sessionId,
                          label: formatSessionName(s.sessionId)
                        }))
                      ]}
                    />
                  </Field>
                  <Field
                    label={kind === "decision" ? "关联任务" : "关联任务（可选）"}
                    required={kind === "decision"}
                  >
                    <TqCombobox
                      testId="message-task-select"
                      ariaLabel="关联任务"
                      value={taskId}
                      disabled={busy}
                      fullWidth
                      placeholder="不关联任务"
                      searchPlaceholder="搜索任务…"
                      onChange={setTaskId}
                      options={[
                        { value: "", label: "不关联任务" },
                        ...context.tasks.map((t) => ({
                          value: t.taskId,
                          label: t.title
                        }))
                      ]}
                    />
                  </Field>
                </div>

                <Field label="内容" required>
                  <Textarea
                    data-testid="message-text-input"
                    value={text}
                    onChange={(_, d) => setText(d.value)}
                    placeholder={
                      kind === "decision"
                        ? "记录已拍板的结论，方便所有代理遵循…"
                        : kind === "ask"
                          ? "向指定代理设备提问…"
                          : "同步进度或背景信息…"
                    }
                    disabled={busy}
                    resize="vertical"
                    rows={3}
                  />
                </Field>

                <div className="tq-row" style={{ justifyContent: "flex-end" }}>
                  <Button
                    type="submit"
                    appearance="primary"
                    data-testid="send-message-btn"
                    disabled={busy}
                    icon={<Send20Regular style={{ width: 16, height: 16 }} />}
                  >
                    发送
                  </Button>
                </div>
              </form>
            )}
          </div>
        ) : null}
      </Card>
    </div>
  );
}
