import type { Message } from "@/lib/protocol";

interface MessageThread {
  root: Message;
  replies: Message[];
  latestAt: string;
  hasNeedsReply: boolean;
}

export function groupThreads(messages: Message[]): MessageThread[] {
  const messagesById = new Map(messages.map(message => [message.messageId, message]));
  const findRootId = (msg: Message): string => {
    let cur = msg;
    const seen = new Set<string>();
    while (cur.replyTo && messagesById.has(cur.replyTo) && !seen.has(cur.replyTo)) {
      seen.add(cur.replyTo);
      cur = messagesById.get(cur.replyTo)!;
    }
    return cur.messageId;
  };

  const groups = new Map<string, { root: Message; replies: Message[] }>();
  for (const m of messages) {
    const rootId = findRootId(m);
    const rootMsg = messagesById.get(rootId) ?? m;
    if (!groups.has(rootId)) {
      groups.set(rootId, { root: rootMsg, replies: [] });
    }
    if (m.messageId !== rootId) {
      groups.get(rootId)!.replies.push(m);
    }
  }

  const built: MessageThread[] = Array.from(groups.values()).map(({ root, replies }) => {
    const sortedReplies = [...replies].sort((a, b) => a.at.localeCompare(b.at));
    const latestAt = sortedReplies.length > 0 ? sortedReplies[sortedReplies.length - 1].at : root.at;
    const hasNeedsReply = root.needsReply || sortedReplies.some((r) => r.needsReply);
    return { root, replies: sortedReplies, latestAt, hasNeedsReply };
  });

  return built.sort((a, b) => b.latestAt.localeCompare(a.latestAt));
}
