import { useLayoutEffect, useRef, useState } from "react";
import type { State } from "../../types.ts";
import type { WorkSummary, WorkGroup } from "../../../../../packages/graph/work-summary.ts";
import { PendingApprovalsCard } from "../../components/settings/PendingApprovalsCard.tsx";
import { CheckIcon, SearchIcon, TasksIcon } from "../../components/Icons.tsx";
import { workProgressText } from "../../components/reviewMessage.ts";
import "./TaskBoard.css";

export type Board = "tasks" | "inbox";
export interface BoardBookmark {
  page: Board;
  search: string;
  group: WorkGroup;
  order: string[];
  index: number;
  offset: number;
}
const labels: Record<WorkGroup,string> = {
  attention: "待我处理", running: "进行中", queued: "排队中", planned: "已规划", done: "历史记录",
};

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
  const body = useRef<HTMLDivElement>(null);
  const open = (item: WorkSummary, trigger: HTMLButtonElement) => {
    if (item.review && body.current) {
      const buttons = Array.from(body.current.querySelectorAll<HTMLButtonElement>("[data-board-key]"));
      bookmark.current = {
        page, search, group: item.group, index: buttons.indexOf(trigger),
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
    } else list.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
  }, [saved]);
  const inbox = page === "inbox";
  const query = search.trim().toLowerCase();
  const sources = new Map(state.conversations?.map(c => [c.id, c.title]));
  const rounds = new Map((state.developmentRounds ?? state.collaboration?.developmentRounds ?? []).map(r => [r.id, r]));
  const rows = (state.workSummary ?? []).filter(row => {
    if (inbox && row.group !== "attention") return false;
    const progress = workProgressText(row, rounds.get(row.id));
    return !query || [row.title,progress.label,progress.detail, ...row.conversations.map(id => sources.get(id) ?? "")]
      .some(text => text.toLowerCase().includes(query));
  });
  const pending = state.agentApprovals?.some(a=>a.state==="pending");
  const tasks = new Map(state.graph?.nodes.filter(n=>n.kind==="task").map(n=>[n.id,n.label]));
  return <section className="at-board" aria-label={inbox ? "待我处理" : "项目任务"}>
    <header className="at-head">
      <h1>{inbox ? "待我处理" : "项目任务"}</h1>
      <button className="btn btn-ghost" onClick={()=>onChat()}>返回对话</button>
    </header>
    <div className="at-board-body" ref={body}>
      <div className="at-tools">
        <label className="at-filter"><SearchIcon/><input type="search" aria-label="筛选任务" value={search}
          onChange={e=>setSearch(e.target.value)} placeholder="搜索任务、状态或对话" /></label>
        <button className="btn btn-soft" onClick={()=>onGraph()}><TasksIcon />任务图</button>
      </div>
      <PendingApprovalsCard approvals={state.agentApprovals} roles={state.roles} isRestoredReadOnly={readOnly}
        busy={busy} onDecideApproval={decide}/>
      {!rows.length && (!pending || query) && <div className="at-empty">
        <CheckIcon size={22}/><h2>{query ? "未找到匹配项" : inbox ? "暂时没有需要你处理的事项" : "项目还没有任务"}</h2>
        {query ? <button className="btn btn-soft" onClick={()=>setSearch("")}>清除搜索</button> :
         !readOnly && <button className="btn btn-soft" disabled={!onNew} onClick={onNew}>从新对话开始</button>}
      </div>}
      {(Object.keys(labels) as WorkGroup[]).map(group => {
        const items = rows.filter(item=>item.group===group);
        if (!items.length) return null;
        return <section className="at-group" key={group}>
          {!inbox && <h2>{labels[group]} <small>{items.length}</small></h2>}
          {items.map(item=>{
            const conv = item.conversations.filter(id=>sources.has(id));
            const progress = workProgressText(item, rounds.get(item.id));
            const detail = progress.detail === "查看任务关系与历史轮次" ? "查看任务关系与执行记录" : progress.detail;
            const targets = state.graph?.edges.filter(e=>e.kind==="depends_on" && e.to===item.taskId).map(e=>tasks.get(e.from)).filter(Boolean);
            const job = state.queue?.find(q=> (item.kind==="job" ? item.id===q.id : item.jobId===q.id) &&
              ["queued","running","starting"].includes(q.state));
            return <article key={item.kind+item.id} data-work-id={item.id} className="at-row">
              <div className="at-info">
                <div className="at-line"><i className={"at-signal "+group}/><strong>{item.title}</strong><span>{progress.label}</span></div>
                {detail && detail !== item.title && <p>{detail}</p>}
                {targets?.length ? <p>前置任务 · {targets.join("、")}</p> : null}
                {(conv.length > 0 || item.updatedAt) && <div className="at-references">
                  <Updated value={item.updatedAt} />
                  {conv.map((id,index) => {
                    const name = sources.get(id)!;
                    const label = name !== item.title ? name : conv.length === 1 ? "来源对话" : "来源对话 " + (index+1);
                    return <button type="button" key={id} onClick={()=>onChat(id)} title={name}>
                      <span aria-hidden="true">↗</span> {label}
                    </button>;
                  })}
                </div>}
              </div>
              <div className="at-line at-board-actions">
                {job && !readOnly && <button type="button" className="btn btn-ghost" disabled={busy}
                 onClick={()=>{ if (window.confirm("取消当前执行？已写入的项目文件不会自动撤销。")) void onCancel(job.id); }}>取消执行</button>}
                {item.roundId && item.review && <button type="button" className="btn btn-ghost" onClick={()=>onGraph(item)}>任务记录</button>}
                <button type="button" className={"btn "+(group==="attention"?"btn-primary":"btn-soft")}
                  data-board-key={item.kind+":"+item.id} data-group={group} onClick={e=>open(item,e.currentTarget)}>
                  {item.review ? "审查改动" : item.kind==="plan" ? "查看方案" :
                    item.kind==="task" || item.kind==="job" || !conv.length ? "查看详情" : "定位对话"}
                </button>
              </div>
            </article>;
          })}
        </section>
      })}
    </div>
  </section>;
}
