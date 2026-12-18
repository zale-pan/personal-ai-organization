import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";

// This answer is rendered from the current owner projection. It never becomes
// a chat turn, a model input, a saved assistant answer or a delegation draft.
export function ProgressAnswer({ work, linked, hasInbox, inboxVisible, disabled, onOpenWork, onOpenBoard }: {
  work: WorkSummary[];
  linked: WorkSummary[];
  hasInbox: boolean;
  inboxVisible: boolean;
  disabled: boolean;
  onOpenWork: (item: WorkSummary) => void;
  onOpenBoard: (inbox: boolean) => void;
}) {
  const groups = ["attention", "running", "queued", "planned"] as const;
  const labels = { attention: "等你处理", running: "进行中", queued: "排队中", planned: "待安排" };
  const counts = groups.flatMap(group => {
    const count = work.filter(w => w.group === group).length;
    return count ? [count + " 项" + labels[group]] : [];
  });
  const inbox = hasInbox && !work.some(row => row.group === "attention");
  if (inbox) counts.unshift("有请求等你处理");
  const recent = work.find(row => row.group === "done");
  const current = counts.length ? counts.join("，") + "。" : recent ? "" : "这个项目还没有任务。";
  const targets = work.filter(row => !linked.includes(row) && !row.supersededByPlanId &&
    (row.kind !== "direct" || row.group !== "done" || row.review))
    .slice(0, Math.max(0, 3 - linked.length - Number(inbox)));
  const board = !inboxVisible && (inbox || (!targets.length && !linked.length && work.length > 0));
  return <section aria-label="项目进度">
    <p className="da-turn assistant">{current}{recent && "最近一项" + recent.label + "。"}</p>
    {(targets.length > 0 || board) && <div className="da-next">
      {board && <button type="button" className="da-many" disabled={disabled} onClick={() => onOpenBoard(inbox)}>
        <span>{inbox ? "查看待处理" : "项目任务"}</span><i aria-hidden="true">→</i>
      </button>}
      {targets.map(row => <button key={row.kind + ":" + row.id} type="button" className="da-many" title={row.title}
        disabled={disabled} onClick={() => onOpenWork(row)}>
        <strong>{row.label}</strong><span>{row.title}</span><i aria-hidden="true">→</i>
      </button>)}
    </div>}
  </section>;
}
