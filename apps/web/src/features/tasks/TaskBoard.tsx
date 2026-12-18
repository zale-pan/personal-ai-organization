import { useState } from "react";
import type { State } from "../../types.ts";
import type { WorkSummary, WorkGroup } from "../../../../../packages/graph/work-summary.ts";
import { PendingApprovalsCard } from "../../components/settings/PendingApprovalsCard.tsx";
import { CheckIcon, SearchIcon, TasksIcon } from "../../components/Icons.tsx";

export type Board = "tasks" | "inbox";
const labels: Record<WorkGroup,string> = {
  attention: "待我处理", running: "进行中", queued: "排队中", planned: "已规划", done: "历史记录",
};
export function TaskBoard({ page, state, readOnly, busy, decide, onWork, onChat, onGraph, onCancel, onNew }: {
  page: Board;
  state: State;
  readOnly: boolean;
  busy: boolean;
  decide: Parameters<typeof PendingApprovalsCard>[0]["onDecideApproval"];
  onWork: (item:WorkSummary)=>void;
  onChat: (id?:string)=>void;
  onGraph: (item?:WorkSummary)=>void;
  onCancel: (id:string)=>Promise<void>;
  onNew: ()=>void;
}) {
  const [search,setSearch] = useState("");
  const inbox = page === "inbox";
  const query = search.trim().toLowerCase();
  const rows = (state.workSummary ?? []).filter(row => {
    if (inbox && row.group !== "attention") return false;
    return !query || [row.title,row.label,row.detail].some(text => text.toLowerCase().includes(query));
  });
  const pending = state.agentApprovals?.some(a=>a.state==="pending");
  const tasks = new Map(state.graph?.nodes.filter(n=>n.kind==="task").map(n=>[n.id,n.label]));
  return <section className="at-board" aria-label={inbox ? "待我处理" : "项目任务"}>
    <header className="at-head">
      <h1>{inbox ? "待我处理" : "项目任务"}</h1>
      <button className="btn btn-ghost" onClick={()=>onChat()}>返回对话</button>
    </header>
    <div className="at-board-body">
      <div className="at-tools">
        <label className="at-filter"><SearchIcon/><input type="search" aria-label="筛选任务" value={search}
          onChange={e=>setSearch(e.target.value)} placeholder="搜索任务或状态" /></label>
        <button className="btn btn-soft" onClick={()=>onGraph()}><TasksIcon />任务图</button>
      </div>
      <PendingApprovalsCard approvals={state.agentApprovals} roles={state.roles} isRestoredReadOnly={readOnly}
        busy={busy} onDecideApproval={decide}/>
      {!rows.length && (!pending || query) && <div className="at-empty">
        <CheckIcon size={22}/><h2>{query ? "未找到匹配项" : inbox ? "暂时没有需要你处理的事项" : "项目还没有任务"}</h2>
        {query ? <button className="btn btn-soft" onClick={()=>setSearch("")}>清除搜索</button> :
         !readOnly && <button className="btn btn-soft" onClick={onNew}>从新对话开始</button>}
      </div>}
      {(Object.keys(labels) as WorkGroup[]).map(group => {
        const items = rows.filter(item=>item.group===group);
        if (!items.length) return null;
        return <section className="at-group" key={group}><h2>{labels[group]} <small>{items.length}</small></h2>
          {items.map(item=>{
            const conv = item.conversations.map(id=>state.conversations?.find(c=>c.id===id)).filter(Boolean);
            const targets = state.graph?.edges.filter(e=>e.kind==="depends_on" && e.to===item.taskId).map(e=>tasks.get(e.from)).filter(Boolean);
            const job = state.queue?.find(q=> (item.kind==="job" ? item.id===q.id : item.jobId===q.id) &&
              ["queued","running","starting"].includes(q.state));
            return <article key={item.kind+item.id} data-work-id={item.id} className="at-row">
              <div className="at-info">
                <div className="at-line"><i className={"at-signal "+group}/><strong>{item.title}</strong><span>{item.label}</span></div>
                <p>{item.detail}</p>
                {targets?.length ? <p>前置任务 · {targets.join("、")}</p> : null}
                {!!conv.length && <div className="at-references">
                  {conv.map(c=><button type="button" key={c!.id} onClick={()=>onChat(c!.id)} title={c!.title}>↗ {c!.title}</button>)}
                </div>}
              </div>
              <div className="at-line">
                {job && !readOnly && <button type="button" className="btn btn-ghost" disabled={busy}
                 onClick={()=>{ if (window.confirm("取消当前执行？已写入的项目文件不会自动撤销。")) void onCancel(job.id); }}>取消执行</button>}
                {item.roundId && item.review && <button type="button" className="btn btn-ghost" onClick={()=>onGraph(item)}>轮次</button>}
                <button type="button" className={"btn "+(group==="attention"?"btn-primary":"btn-soft")} onClick={()=>onWork(item)}>
                  {item.review ? "审查改动" : item.kind==="plan" ? "查看方案" : conv.length ? "定位对话" : "查看详情"}
                </button>
              </div>
            </article>;
          })}
        </section>
      })}
    </div>
  </section>;
}
