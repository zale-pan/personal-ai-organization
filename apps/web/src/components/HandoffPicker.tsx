import { useLayoutEffect, useRef, useState } from "react";
import type { HandoffSource, HandoffSources } from "./handoffSources.ts";
import { SearchIcon } from "./Icons.tsx";
import "./HandoffPicker.css";

const time = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function HandoffPicker({ sources, initial, edited, cancel, apply }: {
  sources: HandoffSources;
  initial: string[];
  edited: boolean;
  cancel: () => void;
  apply: (rows: HandoffSource[]) => void;
}) {
  const [selection, setSelection] = useState(() => new Set(initial));
  const [filter, setFilter] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const query = filter.trim().toLocaleLowerCase();
  const rows = sources.rows.filter(row => (!onlySelected || selection.has(row.id)) &&
    (!query || row.body.toLocaleLowerCase().includes(query) || row.speaker.toLocaleLowerCase().includes(query)));
  const changed = selection.size !== initial.length || initial.some(id => !selection.has(id));
  useLayoutEffect(() => {
    search.current?.focus();
    const first = list.current?.querySelector<HTMLElement>("[data-picked]");
    first?.scrollIntoView({ block: "center" });
  }, []);
  useLayoutEffect(() => {
    if (filter || onlySelected) list.current?.scrollTo(0, 0);
  }, [filter, onlySelected]);
  const toggle = (row: HandoffSource) => {
    const next = new Set(selection);
    if (!next.delete(row.id)) next.add(row.id);
    setSelection(next);
  };
  return <>
    <div className="handoff-pick-tools">
      <label className="handoff-filter"><SearchIcon size={16} />
        <input type="search" aria-label="筛选可选消息" placeholder="查找已加载的公开消息" value={filter} ref={search}
          onChange={event => setFilter(event.target.value)} />
      </label>
      <div className="handoff-pick-actions">
        <button type="button" className="btn btn-ghost" aria-pressed={onlySelected}
          onClick={() => setOnlySelected(value => !value)}>已选 {selection.size} 条</button>
        {sources.recent.length > 0 && <button type="button" className="btn btn-ghost"
          onClick={() => { setSelection(new Set(sources.recent)); setFilter(""); setOnlySelected(true); }}>
          最近 {sources.recent.length} 条
        </button>}
        <button type="button" className="btn btn-ghost" disabled={!selection.size}
          onClick={() => { setSelection(new Set()); setOnlySelected(false); }}>清空</button>
      </div>
    </div>
    <div className="handoff-pick-list" data-short={onlySelected || undefined} role="group" aria-label="可选消息" ref={list}>
      {!rows.length && <p>{onlySelected && !selection.size ? "还没有选择消息" : "没有匹配的公开消息"}</p>}
      {rows.map(row => (
        <div key={row.id} className="handoff-source" data-picked={selection.has(row.id) || undefined}>
          <label>
            <input type="checkbox" checked={selection.has(row.id)} onChange={() => toggle(row)} />
            <span className="handoff-source-main">
              <span className="handoff-byline">
                <strong>{row.speaker}</strong>
                {row.id === sources.anchor && <span>正在阅读</span>}
                {row.at && Number.isFinite(Date.parse(row.at)) && <time dateTime={row.at}>{time.format(Date.parse(row.at))}</time>}
              </span>
              <span className="handoff-excerpt" data-expanded={expanded === row.id || undefined}>{row.body}</span>
            </span>
          </label>
          {(row.body.length > 32 || /[\n\r]/.test(row.body)) && (
            <button type="button" className="btn btn-ghost" aria-expanded={expanded === row.id}
              onClick={() => setExpanded(expanded === row.id ? undefined : row.id)}>
              {expanded === row.id ? "收起" : "全文"}
            </button>
          )}
        </div>
      ))}
    </div>
    <footer className="plan-dialog-footer">
      <button type="button" className="btn btn-soft" onClick={cancel}>返回</button>
      <button type="button" className="btn btn-primary" disabled={!changed}
        onClick={() => apply(sources.rows.filter(row => selection.has(row.id)))}>
        {edited ? (selection.size ? "替换已编辑内容" : "清空已编辑内容") :
          selection.size ? "带入 " + selection.size + " 条" : "清空并手写"}
      </button>
    </footer>
  </>;
}
