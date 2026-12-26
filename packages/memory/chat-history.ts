import type { Message } from "../workspace/project-store.ts";
import { truncateUtf8Safe } from "./context.ts";

/** The caller reserves the full instruction and output contract first.
 *  Fit recent history into the remainder, in its original reading order. */
export function recentChatText(messages: Message[], budget: number, mode: "discussion" | "build"): string {
  const build = mode === "build";
  const heading = build ? "最近对话上下文：\n" : "相关对话记录\n";
  const ending = build ? "\n\n" : "\n\n当前消息\n";
  const separator = build ? "\n\n" : "\n";
  const limit = build ? 1200 : 800;
  let remaining = budget - Buffer.byteLength(heading + ending);
  const lines: string[] = [];
  for (let i = messages.length - 1; i >= 0 && remaining > 0; i--) {
    const { author, body } = messages[i];
    const label = build ? `${author.trim().toLowerCase() === "user" ? "用户" : author}: ` : `[${author}] `;
    const text = build ? body.trim().replace(/\r\n/g, "\n") : body;
    const available = remaining - Buffer.byteLength(label);
    const excerpt = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
    const clipped = excerpt.length < text.length || Buffer.byteLength(excerpt) > available;
    const content = clipped ? truncateUtf8Safe(excerpt, available - Buffer.byteLength("…")) : excerpt;
    if (!content) continue;
    const line = label + content + (clipped ? "…" : "");
    lines.push(line);
    remaining -= Buffer.byteLength(line + separator);
  }
  return lines.length ? heading + lines.reverse().join(separator) + ending : "";
}
