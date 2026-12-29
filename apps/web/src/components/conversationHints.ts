import type { ConversationItem } from "../types.ts";

export const conversationTitle = (item: ConversationItem) => item.title.trim() || "未命名对话";

const updated = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});

export function conversationLabels(conversations: readonly ConversationItem[]) {
  const groups = new Map<string, ConversationItem[]>();
  for (const item of conversations) {
    const title = conversationTitle(item);
    const group = groups.get(title);
    if (group) group.push(item);
    else groups.set(title, [item]);
  }
  const details = new Map<string, string>();
  const ordinals = new Map<string, number>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Use creation order across the visible project, including the current
    // chat, so changing the query or revisiting a chat never swaps numbers.
    group.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const counts = new Map<string, number>();
    const labels = group.map(item => {
      const date = new Date(item.updatedAt);
      const time = Number.isFinite(date.getTime()) ? updated.format(date) + " · " : "";
      const label = time + item.messageCount + " 条消息";
      counts.set(label, (counts.get(label) ?? 0) + 1);
      return label;
    });
    group.forEach((item, i) => {
      const label = labels[i];
      ordinals.set(item.id, i + 1);
      details.set(item.id, counts.get(label)! > 1 ? label + " · 第 " + (i + 1) + " 个" : label);
    });
  }
  return { details, ordinals };
}
