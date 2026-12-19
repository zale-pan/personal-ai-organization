import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { State } from "../../types.ts";
import type { WorkSummary, WorkGroup } from "../../../../../packages/graph/work-summary.ts";
import { PendingApprovalsCard } from "../../components/settings/PendingApprovalsCard.tsx";
import { CheckIcon, ChevronDownIcon, SearchIcon, TasksIcon } from "../../components/Icons.tsx";
import { formatShortcut } from "../../platform.ts";
import { boardRows, filterLabels, groupLabels, groups, matchRows } from "./boardRows.ts";
import "./TaskBoard.css";

export type Board = "tasks" | "inbox";
export interface BoardBookmark {
  page: Board;
  search: string;
  filter?: WorkGroup;
  expanded: Set<string>;
  group: WorkGroup;
  order: string[];
  index: number;
  offset: number;
}

function Updated({ value }: { value: string }) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const today = new Date();
  const pad = (part: number) => String(part).padStart(2, "0");
  const day = today.toDateString() === date.toDateString() ? "今天" :
    (today.getFullYear() === date.getFullYear() ? "" : date.getFullYear() + "年") +
    (date.getMonth() + 1) + "月" + date.getDate() + "日";
  return <time dateTime={value} title={"更新于 " + date.toLocaleString()}>
    {day} {pad(date.getHours())}:{pad(date.getMinutes())}
  </time>;
}
export function TaskBoard({ page, state, readOnly, busy, decide, onWork, onChat, onGraph, onCancel, onNew, bookmark }: {
  page: Board;
  bookmark: { current: BoardBookmark | null };
  state: State;
  readOnly: boolean;
  busy: boolean;
  decide: Parameters<typeof PendingApprovalsCard>[0]["onDecideApproval"];
  onWork: (item:WorkSummary)=>void;
  onChat: (id?:string)=>void;
  onGraph: (item?:WorkSummary)=>void;
  onCancel: (id:string)=>Promise<void>;
  onNew?: ()=>void;
}) {
  const [saved] = useState(() => bookmark.current?.page === page ? bookmark.current : null);
  const [search,setSearch] = useState(saved?.search ?? "");
  const [filter, setFilter] = useState(saved?.filter);
  const [expanded, setExpanded] = useState<Set<string>>(() => saved?.expanded ?? new Set());
  const field = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const inbox = page === "inbox";
  const all = useMemo(() => boardRows(state), [state]);
  const categories = groups.filter(group => group === filter || all.some(row => row.item.group === group));
  const rows = matchRows(all, search, inbox ? "attention" : filter);
  const pending = state.agentApprovals?.some(a=>a.state==="pending");
  const filtered = !!search.trim() || !!filter;
  const reset = () => {
    setSearch("");
    setFilter(undefined);
    field.current?.focus();
    body.current?.scrollTo(0, 0);
  };
  useEffect(() => {
    function find(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f" ||
          document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      event.preventDefault();
      field.current?.focus();
      field.current?.select();
    }
    document.addEventListener("keydown", find);
    return () => document.removeEventListener("keydown", find);
  }, []);
  const navigate = (event: KeyboardEvent<HTMLInputElement | HTMLButtonElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey ||
        event.shiftKey || !body.current) return;
    const input = event.currentTarget === field.current;
    if (event.key === "Escape") {
      event.preventDefault();
      if (input) reset();
      else field.current?.focus();
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && !(input && event.key === "Enter")) return;
    event.preventDefault();
    const buttons = Array.from(body.current.querySelectorAll<HTMLButtonElement>("[data-board-key]"));
    if (event.key === "Enter") {
      buttons[0]?.click();
      return;
    }
    const index = buttons.findIndex(button => button === event.currentTarget);
    const next = event.key === "ArrowDown" ? index + 1 : input ? buttons.length - 1 : index - 1;
    (buttons[next] ?? field.current)?.focus();
  };
  const open = (item: WorkSummary, trigger: HTMLButtonElement) => {
    if (item.review && body.current) {
      const buttons = Array.from(body.current.querySelectorAll<HTMLButtonElement>("[data-board-key]"));
      bookmark.current = {
        page, search, filter, expanded, group: item.group, index: buttons.indexOf(trigger),
        order: buttons.map(button => button.dataset.boardKey!),
        offset: trigger.getBoundingClientRect().top - body.current.getBoundingClientRect().top,
      };
    }
    onWork(item);
  };
  useLayoutEffect(() => {
    const list = body.current;
    if (!list || !saved) return;
    // A completed review can leave the inbox or move to history. Prefer
    // the next entry in the original group, even if the list was reordered.
    const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>("[data-board-key]"));
    const group = buttons.filter(button => button.dataset.group === saved.group);
    const available = new Map(group.map(button => [button.dataset.boardKey!, button]));
    const sequence = [...saved.order.slice(saved.index), ...saved.order.slice(0, saved.index).reverse()];
    const target = available.get(sequence.find(key => available.has(key)) ?? "") ?? group[0] ?? buttons[0];
    if (target) {
      list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    } else field.current?.focus();
  }, [saved]);
  return <section className="at-board" aria-label={inbox ? "待我处理" : "项目任务"}>
    <header className="at-head">
      <h1>{inbox ? "待我处理" : "项目任务"}</h1>
      <button type="button" className="btn btn-ghost" onClick={()=>onGraph()}><TasksIcon />任务图</button>
      <button type="button" className="btn btn-ghost" onClick={()=>onChat()}>返回对话</button>
    </header>
    <div className="at-tools">
      <label className="at-filter" title={"查找任务（" + formatShortcut("F") + "）"}>
        <SearchIcon/><input ref={field} type="search" aria-label="筛选任务" value={search}
          autoComplete="off" spellCheck={false} onKeyDown={navigate}
          onChange={event => { setSearch(event.target.value); body.current?.scrollTo(0, 0); }}
          placeholder="搜索任务、状态、对话或文件" />
      </label>
      {!inbox && (categories.length > 1 || filter) && <div className="at-groups" role="group" aria-label="按状态筛选">
        {[undefined, ...categories].map(group => <button type="button" key={group ?? "all"}
          aria-pressed={filter === group} onClick={() => {
            setFilter(group);
            body.current?.scrollTo(0, 0);
          }}>{group ? filterLabels[group] : "全部"}</button>)}
      </div>}
    </div>
    <div className="at-board-body" ref={body}>
      <PendingApprovalsCard approvals={state.agentApprovals} roles={state.roles} isRestoredReadOnly={readOnly}
        busy={busy} onDecideApproval={decide}/>
      {!rows.length && (!pending || filtered) && <div className="at-empty">
        {filtered ? <SearchIcon size={22}/> : <CheckIcon size={22}/>}
        <h2>{filtered ? "未找到匹配项" : inbox ? "暂时没有需要你处理的事项" : "项目还没有任务"}</h2>
        {filtered ? <button className="btn btn-soft" onClick={reset}>{filter ? "清除筛选" : "清除搜索"}</button> :
         !readOnly && <button className="btn btn-soft" disabled={!onNew} onClick={onNew}>从新对话开始</button>}
      </div>}
      {groups.map(group => {
        const items = rows.filter(row => row.item.group === group);
        if (!items.length) return null;
        return <section className="at-group" key={group}>
          {!inbox && <h2>{groupLabels[group]} <small>{items.length}</small></h2>}
          {items.map(({ item, key, title, label, detail, sources, required, job, paths, matchedPath }) => {
            const more = paths.length > 0 || required.length > 0 || sources.length > 1 ||
              title.length > 18 || detail.length > 24 || sources.some(source => source.name.length > 12);
            const show = more && expanded.has(key);
            const primary = item.review ? "审查改动" : item.kind === "plan" ? "查看方案" :
              item.kind === "task" || item.kind === "job" || !sources.length ? "查看详情" : "定位对话";
            const dependency = required.length ? "前置任务 · " + required.join("、") : "";
            const summary = show ? detail : matchedPath || dependency || detail;
            const heading = !show && title.length > 38 ? [...title].slice(0, 36).join("") + "…" : title;
            return <article key={key} data-work-id={item.id} className="at-row" data-expanded={show || undefined}>
              <div className="at-info">
                <div className="at-line at-title">
                  <i className={"at-signal " + group} aria-hidden="true"/>
                  {more ? <button type="button" aria-expanded={show}
                    title={show ? "收起任务信息" : title} onClick={() => setExpanded(current => {
                      const next = new Set(current);
                      if (next.has(key)) next.delete(key); else next.add(key);
                      return next;
                    })}><strong>{heading}</strong><ChevronDownIcon size={14}/></button> : <strong>{title}</strong>}
                  <span>{label}</span>
                </div>
                {(summary || sources.length > 0 || item.updatedAt) && <div className="at-references">
                  {summary && summary !== title && <span title={summary}>{summary}</span>}
                  {sources.slice(0, show ? sources.length : 1).map(({ id, name }, i) =>
                    <button type="button" key={id} onClick={() => onChat(id)} title={name}>
                      <span aria-hidden="true">↗</span>
                      <span>{name !== title ? name : sources.length === 1 ? "来源对话" : "来源对话 " + (i + 1)}</span>
                    </button>)}
                  <Updated value={item.updatedAt} />
                </div>}
                {show && <div className="at-extra">
                  {dependency && <p>{dependency}</p>}
                  {paths.length > 0 && <div className="at-paths">
                    {paths.map((path, index) => <code key={index} data-found={path === matchedPath || undefined}>{path}</code>)}
                  </div>}
                </div>}
              </div>
              <div className="at-line at-board-actions">
                {job && !readOnly && <button type="button" className="btn btn-ghost" disabled={busy}
                 onClick={()=>{ if (window.confirm("取消当前执行？已写入的项目文件不会自动撤销。")) void onCancel(job.id); }}>取消执行</button>}
                {item.roundId && item.review && <button type="button" className="btn btn-ghost" onClick={()=>onGraph(item)}>任务记录</button>}
                <button type="button" className={"btn "+(group==="attention"?"btn-primary":"btn-soft")} onKeyDown={navigate}
                  data-board-key={key} data-group={group} aria-description={title} onClick={event => open(item, event.currentTarget)}>
                  {primary}
                </button>
              </div>
            </article>;
          })}
        </section>;
      })}
    </div>
  </section>;
}
