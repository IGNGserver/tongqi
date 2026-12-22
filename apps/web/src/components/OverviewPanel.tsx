"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowRight16Regular, Chat20Regular, Warning20Regular } from "@fluentui/react-icons";
import type { Context, Event } from "@/lib/protocol";
import { CONFLICT_META, PROGRESS_META, describeEventType, formatRelativeTime, isSessionOnlineAt } from "@/lib/presence";
import { repoTabPath } from "@/lib/routes";
import { groupThreads } from "./threads";
import styles from "./Overview.module.css";

export type NavSection =
  | "home"
  | "usage"
  | "my-repos"
  | "site-admin"
  | "overview"
  | "tasks"
  | "conflicts"
  | "dependencies"
  | "sessions"
  | "messages"
  | "admin";

interface OverviewPanelProps {
  context: Context;
  fullName?: string;
  events: Event[];
  nowMs: number;
  onNavigate: (section: NavSection) => void;
  onSelectTask: (taskId: string) => void;
}

export function OverviewPanel({ context, fullName = context.project.name, events, nowMs, onSelectTask, onNavigate }: OverviewPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const title = new Map(context.tasks.map(task => [task.taskId, task.title]));
  const threads = groupThreads(context.messages);
  const discussion = (id: string) => repoTabPath(fullName, "messages") + "?thread=" + encodeURIComponent(id);
  const conflicts = context.conflicts.filter(c => c.level !== "related").map(c => ({
    rank: CONFLICT_META[c.level].rank,
    key: [c.taskId, c.otherTaskId, c.scope.repo, c.scope.path, c.scope.symbol, c.level].join(":"),
    label: CONFLICT_META[c.level].shortLabel,
    text: c.scope.symbol ? c.scope.path + " · " + c.scope.symbol : c.scope.path,
    detail: `${title.get(c.taskId) ?? "任务"} 与 ${title.get(c.otherTaskId) ?? "任务"}`,
    href: repoTabPath(fullName, "conflicts"),
    time: ""
  }));
  const replies = threads.filter(t => t.hasNeedsReply).map(({ root, replies, latestAt }) => ({
    rank: 2.5,
    key: root.messageId,
    label: "待回复",
    text: replies.findLast(m => m.needsReply)?.text || root.text,
    detail: [root.taskId && title.get(root.taskId), replies.length + " 条回复"].filter(Boolean).join(" · "),
    href: discussion(root.messageId),
    time: formatRelativeTime(latestAt, nowMs)
  }));
  const queue = [...conflicts, ...replies].sort((a, b) => b.rank - a.rank);
  const decisions = threads.flatMap(({ root, replies }) =>
    [root, ...replies].filter(m => m.kind === "decision").map(m => ({ message: m, thread: root.messageId }))
  ).sort((a, b) => b.message.at.localeCompare(a.message.at)).slice(0, 2);
  const active = context.tasks.filter(task => task.progress !== "finished");
  const waiting = context.tasks.filter(t => t.merge === "waiting" || (t.progress === "finished" && t.merge !== "merged"));
  const online = context.sessions.filter(s => isSessionOnlineAt(s, nowMs));
  const stats = [
    ["tasks", "进行中", active.length],
    ["conflicts", "冲突", context.conflicts.length],
    ["sessions", "在线设备", online.length],
    ["messages", "待回复消息", context.messages.filter(m => m.needsReply).length]
  ] as const;
  const fresh = !context.tasks.length && !context.messages.length && !context.conflicts.length;
  const members = new Map(context.members.map(m => [m.userId, m.username]));
  return (
    <div className={styles.overview}>
      {queue.length > 0 && (
        <section>
          <h2>需要处理 <small>{queue.length}</small></h2>
          {queue.slice(0, expanded ? undefined : 3).map((item, index) => (
            <Link key={item.key + index} className={styles.action} href={item.href}>
              <span className={item.time ? styles.reply : styles.conflict}>
                {item.time ? <Chat20Regular /> : <Warning20Regular />}{item.label}
              </span>
              <span className={styles.copy}><strong>{item.text}</strong><small>{item.detail}</small></span>
              <small>{item.time || "查看冲突"} <ArrowRight16Regular /></small>
            </Link>
          ))}
          {queue.length > 3 && <button className={styles.more} aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : `查看全部 ${queue.length} 项`}</button>}
        </section>
      )}
      {fresh && (
        <section>
          <h2>还没有任务</h2>
          <button className={styles.more} onClick={() => onNavigate(
            context.project.role === "observer" ? "admin" : context.sessionId ? "tasks" : "sessions"
          )}>{context.project.role === "observer" ? "查看成员" : context.sessionId ? "前往新建任务" : "选择协作设备"}</button>
        </section>
      )}
      {!fresh && <div className={styles.columns}>
        <section>
          <div className={styles.heading}>
            <h2>最近结论</h2><Link href={repoTabPath(fullName, "messages")}>全部讨论 <ArrowRight16Regular /></Link>
          </div>
          {decisions.length === 0 && <small>还没有记录结论。</small>}
          {decisions.map(({ message, thread }) => (
            <Link key={message.messageId} href={discussion(thread)} className={styles.decision}>
              <span>{message.text}</span>
              <small>{message.taskId && title.get(message.taskId)} {formatRelativeTime(message.at, nowMs)}</small>
            </Link>
          ))}
        </section>
        <section>
          <div className={styles.heading}>
            <h2>进行中的任务</h2><Link href={repoTabPath(fullName, "tasks")}>全部任务 <ArrowRight16Regular /></Link>
          </div>
          {!active.length && <small>暂无进行中的任务。</small>}
          {active.slice(0, 4).map(t => (
            <button key={t.taskId} className={styles.row} onClick={() => onSelectTask(t.taskId)}>
              <span>{t.title}</span><small>{PROGRESS_META[t.progress].label}</small>
            </button>
          ))}
        </section>
      </div>}
      {stats.some(([, , count]) => count > 0) && <nav className={styles.stats} aria-label="项目协作指标">
        {stats.map(([id, label, value]) => <Link key={id} href={repoTabPath(fullName, id)}
          data-testid={"kpi-" + id}>{label} <strong>{value}</strong></Link>)}
      </nav>}
      <section data-testid="activity-feed">
        <h2>最近动态</h2>
        {!events.length && <small>项目有变化时会在这里更新。</small>}
        {events.slice(-8).reverse().map(ev => (
          <div className={styles.row} key={ev.cursor} data-testid="activity-item" data-event-type={ev.type}>
            <span>{ev.type.startsWith("github.") ? "GitHub" : members.get(ev.userId) || "成员"} {describeEventType(ev.type)}
              {title.has(ev.subject) && `「${title.get(ev.subject)}」`}</span>
            <small>{formatRelativeTime(ev.at, nowMs)}</small>
          </div>
        ))}
      </section>
      <details>
        <summary>在线设备、待合并任务与接口约定</summary>
        {online.map(s => <div key={s.sessionId} className={styles.row}>{members.get(s.userId)} · {s.device} · {s.harness}</div>)}
        {waiting.map(t => <button key={t.taskId} className={styles.row} onClick={() => onSelectTask(t.taskId)}>待合并 · {t.title}</button>)}
        {context.contracts.slice(-4).map(c => <button key={c.key} className={styles.row}
          onClick={() => onNavigate("dependencies")}>{c.key} · v{c.version}</button>)}
        {!online.length && !waiting.length && !context.contracts.length && <small>暂无记录。</small>}
      </details>
    </div>
  );
}
