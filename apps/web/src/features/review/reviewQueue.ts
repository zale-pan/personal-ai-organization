import type { ReviewKind } from "../../../../../packages/contracts/review.ts";
import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";

export type ReviewQueueEntry = {
  key: string;
  kind: ReviewKind;
  id: string;
  taskId: string;
  title: string;
  initialPath?: string;
};

// Review links also exist on historical results, failures and partial writes.
// Only pending decisions belong here. The full review still authorizes writes.
function pending(item: WorkSummary): item is WorkSummary & { kind: ReviewKind } {
  return (item.kind === "direct" || item.kind === "round") && !!item.id && !!item.taskId &&
    item.review === true && item.group === "attention" && item.label === "待采纳" && !item.supersededByPlanId;
}

export function reviewQueue(rows: readonly { item: WorkSummary; title: string; matchedPath?: string }[]): ReviewQueueEntry[] {
  const entries = new Map<string, ReviewQueueEntry>();
  for (const { item, title, matchedPath } of rows) {
    if (!pending(item)) continue;
    const { kind, id, taskId } = item;
    const key = kind + ":" + id;
    if (!entries.has(key)) entries.set(key, { key, kind, id, taskId, title,
      ...(matchedPath ? { initialPath: matchedPath } : {}) });
  }
  return [...entries.values()];
}

export function reviewNeighbors(
  queue: readonly ReviewQueueEntry[],
  current: { kind: ReviewKind; id: string },
  work: readonly WorkSummary[],
): { position: number; total: number; previous?: ReviewQueueEntry; next?: ReviewQueueEntry } | undefined {
  const key = current.kind + ":" + current.id;
  const latest = new Map(work.map(item => [item.kind + ":" + item.id, item]));
  // Keep the open review in its original slot after a decision, even if it
  // leaves the inbox. Later refreshes can remove peers but never insert them.
  const remaining = queue.filter(entry => {
    if (entry.key === key) return true;
    const item = latest.get(entry.key);
    return item?.taskId === entry.taskId && pending(item);
  });
  const index = remaining.findIndex(entry => entry.key === key);
  if (index < 0) return;
  return {
    position: index + 1,
    total: remaining.length,
    ...(index > 0 ? { previous: remaining[index - 1] } : {}),
    ...(index + 1 < remaining.length ? { next: remaining[index + 1] } : {}),
  };
}
