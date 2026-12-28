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

export type ReviewNeighbors = {
  ordinal: number;
  size: number;
  pendingCount: number;
  position: number;
  total: number;
  previous?: ReviewQueueEntry;
  next?: ReviewQueueEntry;
};

export function reviewNeighbors(
  queue: readonly ReviewQueueEntry[],
  current: { kind: ReviewKind; id: string },
  work: readonly WorkSummary[],
): ReviewNeighbors | undefined {
  const key = current.kind + ":" + current.id;
  const original = queue.findIndex(entry => entry.key === key);
  if (original < 0) return;
  const anchor = queue[original];
  const tasks = new Map<string, string | null>();
  for (const item of work) {
    if (item.kind !== "direct" && item.kind !== "round") continue;
    const id = item.kind + ":" + item.id;
    const seen = tasks.get(id);
    // Conflicting rows must not re-enable a decision based on array order.
    tasks.set(id, pending(item) && (seen === undefined || seen === item.taskId) ? item.taskId : null);
  }
  const eligible = (entry: ReviewQueueEntry) => tasks.get(entry.key) === entry.taskId;
  // Keep the open review in its original slot after a decision. It remains
  // navigable, but only a still-pending anchor counts towards the work left.
  const remaining = queue.filter(entry => entry === anchor || eligible(entry));
  const index = remaining.indexOf(anchor);
  return {
    ordinal: original + 1,
    size: queue.length,
    pendingCount: remaining.length - (eligible(anchor) ? 0 : 1),
    position: index + 1,
    total: remaining.length,
    ...(index > 0 ? { previous: remaining[index - 1] } : {}),
    ...(index + 1 < remaining.length ? { next: remaining[index + 1] } : {}),
  };
}
