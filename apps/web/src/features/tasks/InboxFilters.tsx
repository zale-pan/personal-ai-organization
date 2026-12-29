import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDownIcon } from "../../components/Icons.tsx";
import type { boardRows, matchRows } from "./boardRows.ts";
import type { useInboxTriage } from "./useInboxTriage.ts";

const labels = {
  current: "当前", issues: "需解决", review: "看改动", advance: "待推进", approvals: "待审批", later: "稍后",
};
export type InboxFilter = keyof typeof labels;
const filters = Object.keys(labels) as InboxFilter[];
type Category = ReturnType<typeof useInboxTriage>["category"];

// Keep the available filters stable as the query changes, but count only
// search hits. Filtering in place preserves the original order of work.
export function inboxRows(all: ReturnType<typeof boardRows>, hits: ReturnType<typeof matchRows>,
  category: Category, filter: InboxFilter, pending: number, matching: number) {
  const available = new Set<InboxFilter>(["current", filter]);
  if (pending) available.add("approvals");
  for (const row of all) {
    if (row.item.group === "attention") available.add(category(row.item));
  }
  const counts = { current: matching, issues: 0, review: 0, advance: 0, approvals: matching, later: 0 };
  const rows = hits.filter(({ item }) => {
    const kind = category(item);
    counts[kind]++;
    if (kind !== "later") counts.current++;
    return filter === "current" ? kind !== "later" : filter === kind;
  });
  return { rows, counts, available };
}

export function InboxFilters({ active, results, onChange }: {
  active: InboxFilter;
  results: ReturnType<typeof inboxRows>;
  onChange: (value: InboxFilter) => void;
}) {
  if (results.available.size < 2) return null;
  return <div className="at-groups at-inbox-filters" role="group" aria-label="按下一步筛选">
    {filters.map(key => results.available.has(key) && <button type="button" key={key}
      aria-pressed={key === active} onClick={() => onChange(key)}>
      {labels[key]}<span aria-hidden="true">{results.counts[key]}</span>
    </button>)}
  </div>;
}

export function LaterMenu({ onChange }: { onChange: (choice: "hour" | "tomorrow") => void }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    options.current?.scrollIntoView({ block: "nearest" });
    if (toggle.current?.matches(":focus-visible")) options.current?.querySelector("button")?.focus();
  }, [open]);
  const close = () => {
    setOpen(false);
    toggle.current?.focus();
  };
  return <div className="at-later" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) return setOpen(true);
      const buttons = Array.from(options.current!.querySelectorAll("button"));
      const index = buttons.findIndex(button => button === event.target);
      const next = event.key === "ArrowDown" ? index + 1 : Math.max(index, 0) - 1;
      (buttons.at(next) ?? buttons[0])?.focus();
    }
  }}>
    <button type="button" className="btn btn-ghost" ref={toggle} aria-expanded={open}
      aria-label="稍后处理" onClick={() => setOpen(!open)}>
      稍后<ChevronDownIcon size={14}/>
    </button>
    {open && <div className="at-later-options" ref={options} role="group" aria-label="回到当前列表的时间">
      <button type="button" onClick={() => { close(); onChange("hour"); }}>1 小时后</button>
      <button type="button" onClick={() => { close(); onChange("tomorrow"); }}>明早 9 点</button>
    </div>}
  </div>;
}
