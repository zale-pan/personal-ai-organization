import type { DatabaseSync } from "node:sqlite";
import { hiddenTitles } from "./conversation-title.ts";

const header = (title: string) => `【来自「${title}」的会话流转】`;

// A private first line may be copied into later conversation titles and
// handoff headers. These are presentation metadata, not permission to disclose
// that first line to a reader of an otherwise public transfer. Track only
// generated variants along real handoff edges, including historical names.
export class HandoffVisibility {
  private readonly titles = new Map<string, Set<string>>();
  private readonly headers = new Map<string, Set<string>>();

  constructor(db: DatabaseSync, projectId: string, roots: Map<string, Set<string>>, hasHandoffs: boolean, hasTarget: boolean) {
    const outgoing = new Map<string, { to: string; title: string; message: string }[]>();
    const copies = new Map<string, string[]>();
    if (hasHandoffs && roots.size) {
      // Pre-binding restores lack target_message_id. Reconstruct only exact
      // handoff envelopes in their original target, without migrating the DB.
      const target = hasTarget ? "COALESCE(h.target_message_id, m.id)" : "m.id";
      const legacy = " LEFT JOIN messages m ON " + (hasTarget ? "h.target_message_id IS NULL AND " : "") +
        "m.conversation_id = h.to_conversation_id AND instr(m.body, '【来自「') = 1 " +
        "AND substr(m.body, -length(h.content)) = h.content";
      const edges = db.prepare(
        "SELECT h.from_conversation_id, h.to_conversation_id, h.title, " + target +
        " AS target_message_id, h.source_message_ids_json FROM conversation_handoffs h" + legacy + " WHERE h.project_id = ?",
      ).all(projectId);
      for (const edge of edges) {
        const from = String(edge.from_conversation_id);
        const message = String(edge.target_message_id);
        const links = outgoing.get(from) ?? [];
        links.push({ to: String(edge.to_conversation_id), title: String(edge.title), message });
        outgoing.set(from, links);
        let sources: unknown;
        try { sources = JSON.parse(String(edge.source_message_ids_json)); } catch { continue; }
        if (Array.isArray(sources)) {
          for (const source of sources) {
            const targets = copies.get(source) ?? [];
            targets.push(message);
            copies.set(source, targets);
          }
        }
      }
    }
    // Iterative traversal keeps back-and-forth transfers and self-references
    // bounded. Titles and quoted message headers have separate provenance.
    const titles: [string, string][] = [];
    for (const [id, names] of roots) for (const name of names) titles.push([id, name]);
    const headers: [string, string][] = [];
    for (const [id, title] of titles) {
      const hidden = this.titles.get(id) ?? new Set<string>();
      if (hidden.has(title)) continue;
      hidden.add(title);
      this.titles.set(id, hidden);
      for (const link of outgoing.get(id) ?? []) {
        headers.push([link.message, header(title)]);
        if (link.title === `${title}（续）`.slice(0, 120) || link.title === `开发：${title}`.slice(0, 120)) {
          titles.push([link.to, link.title]);
        }
        // An existing empty target automatically takes its first owner's
        // first line after the handoff title was recorded.
        if (link.title === "默认对话" || link.title === "新对话") {
          for (const generated of hiddenTitles(header(title))) titles.push([link.to, generated]);
        }
      }
    }
    for (const [id, text] of headers) {
      const hidden = this.headers.get(id) ?? new Set<string>();
      if (hidden.has(text)) continue;
      hidden.add(text);
      this.headers.set(id, hidden);
      for (const copy of copies.get(id) ?? []) headers.push([copy, text]);
    }
  }

  title(id: string, title: string): string {
    return this.titles.get(id)?.has(title) ? (id === "default" ? "默认对话" : "新对话") : title;
  }

  body(messageId: string, body: string): string {
    for (const original of this.headers.get(messageId) ?? []) {
      body = body.replaceAll(original, header("新对话"));
    }
    return body;
  }
}
