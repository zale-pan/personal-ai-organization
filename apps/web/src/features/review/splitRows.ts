import type { ReviewDiffLine } from "../../../../../packages/contracts/review.ts";
import { inlineChanges } from "./inlineChanges.ts";

// Cells point into the original diff. A context line has one search position
// but two independently addressable gutters, even after a line-number shift.
export type ReviewRow = { old?: number; next?: number; hunk?: number };

export function reviewRows(lines: ReviewDiffLine[], split: boolean, full: boolean) {
  const rows: ReviewRow[] = [];
  const changes: number[] = [];
  const removed: number[] = [];
  const added: number[] = [];
  const inline = inlineChanges();

  function flush() {
    for (let i = 0; i < Math.min(removed.length, added.length); i++) {
      const old = removed[i], next = added[i];
      inline.pair(old, next, lines[old].text.slice(1), lines[next].text.slice(1));
    }
    if (split) {
      for (let i = 0; i < Math.max(removed.length, added.length); i++) {
        rows.push({ old: removed[i], next: added[i] });
      }
    }
    removed.length = added.length = 0;
  }

  lines.forEach(({ kind }, index) => {
    if (kind === "notice" || kind === "header") return;
    if (kind === "add" || kind === "delete") {
      if (!removed.length && !added.length) changes.push(index);
      if (kind === "delete") removed.push(index);
      else added.push(index);
      if (!split) rows.push(kind === "delete" ? { old: index } : { next: index });
      return;
    }
    flush();
    if (kind === "context") rows.push({ old: index, next: index });
    if (kind === "hunk" && !full) rows.push({ hunk: index });
  });
  flush();

  // Keep every anchor mounted for keyboard navigation and external note links.
  // Only the affected blocks need to update on focus, search or comment edits.
  const blocks: ReviewRow[][] = [];
  const anchorBlock = new Map<string, number>();
  const lineBlock = new Map<number, number>();
  const order: number[] = [];
  for (let start = 0; start < rows.length; start += 96) {
    const block = rows.slice(start, start + 96);
    const id = blocks.length;
    blocks.push(block);
    for (const row of block) {
      if (row.old !== undefined) {
        order.push(row.old);
        lineBlock.set(row.old, id);
        anchorBlock.set("old" + lines[row.old].oldLine, id);
      }
      if (row.next !== undefined) {
        if (row.old !== row.next) order.push(row.next);
        lineBlock.set(row.next, id);
        anchorBlock.set("new" + lines[row.next].newLine, id);
      }
    }
  }
  return { blocks, order, anchorBlock, lineBlock, changes, inline: inline.spans };
}
