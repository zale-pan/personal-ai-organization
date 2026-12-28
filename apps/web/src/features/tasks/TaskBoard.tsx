import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { State } from "../../types.ts";
import type { WorkSummary, WorkGroup } from "../../../../../packages/graph/work-summary.ts";
import { PendingApprovalsCard } from "../../components/settings/PendingApprovalsCard.tsx";
import { BuildIcon, CheckIcon, CodeIcon, PlanIcon, RadioIcon, SearchIcon, TasksIcon, UsersIcon } from "../../components/Icons.tsx";
import { FoldedSheet } from "../../components/StudioMarks.tsx";
import { formatShortcut } from "../../platform.ts";
import { boardRows, filterLabels, groupLabels, groups, matchRows } from "./boardRows.ts";
import { reviewQueue, type ReviewQueueEntry } from "../review/reviewQueue.ts";
import { OutcomeOverview, type OverviewPosition } from "./OutcomeOverview.tsx";
import "./TaskBoard.css";

export type Board = "tasks" | "inbox";
type ReadingPosition = { top?: number; pathsTop?: number; expanded?: boolean };
export interface BoardBookmark {
  page: Board;
  taskId?: string;
  search: string;
  filter?: WorkGroup;
  group: WorkGroup;
  order: string[];
  index: number;
  offset: number;
  focus: { conversation: string } | { file: string } | "detail" | "row";
  review: boolean;
  preview?: ReadingPosition;
  overview?: OverviewPosition;
}

const taskMarks = {
  plan: PlanIcon, round: CodeIcon, direct: BuildIcon,
  task: TasksIcon, job: RadioIcon, discussion: UsersIcon,
};

function Changes({ change }: { change: string }) {
  const delta = /^(\+\d+) (−\d+)$/.exec(change);
  return delta ? <span className="at-delta"><span>{delta[1]}</span> <span>{delta[2]}</span></span> : <span>{change}</span>;
}

const Updated = memo(function Updated({ value, dayStart }: { value: string; dayStart: number }) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const today = new Date(dayStart);
  const pad = (part: number) => String(part).padStart(2, "0");
  const day = today.toDateString() === date.toDateString() ? "今天" :
    (today.getFullYear() === date.getFullYear() ? "" : date.getFullYear() + "年") +
    (date.getMonth() + 1) + "月" + date.getDate() + "日";
  return <time dateTime={value} title={"更新于 " + date.toLocaleString()}>
    {day} {pad(date.getHours())}:{pad(date.getMinutes())}
  </time>;
});
function PreviewCopy({ title, detail, required, initialExpanded, onExpand }: {
  title: string; detail: string; required: string[]; initialExpanded?: boolean; onExpand: (expanded: boolean) => void;
}) {
  const copy = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(initialExpanded ?? false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const container = copy.current;
    if (!container || expanded) return;
    const blocks = Array.from(container.querySelectorAll("h2, p"));
    const previewHeading = container.querySelector("h2");
    // The list title doubles as the preview heading on narrow screens.
    const heading = container.closest("article")?.querySelector(".at-title strong");
    if (heading) blocks.push(heading);
    const measure = () => setClipped(blocks.some(block => {
      if (!block.clientHeight || (block === heading && previewHeading?.clientHeight)) return false;
      if (block.scrollHeight > block.clientHeight + 1) return true;
      // A clamped box may report only the visible height during layout.
      const text = document.createRange();
      text.selectNodeContents(block);
      return text.getBoundingClientRect().height > block.clientHeight + 1;
    }));
    const observer = new ResizeObserver(measure);
    blocks.forEach(block => observer.observe(block));
    measure();
    const frame = requestAnimationFrame(measure);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [expanded, title, detail, required]);
  return <div className="at-preview-copy" ref={copy} data-expanded={expanded || undefined}>
    <h2>{title}</h2>
    {detail && detail !== title && <p>{detail}</p>}
    {required.length > 0 && <p>前置任务 · {required.join("、")}</p>}
    {(clipped || expanded) && <button className="btn btn-ghost" type="button" aria-expanded={expanded}
      onClick={() => { setExpanded(!expanded); onExpand(!expanded); }}>{expanded ? "收起全文" : "展开全文"}</button>}
  </div>;
}

export function TaskBoard({ page, onBoard, state, canReview, readOnly, busy, decide, onWork, onChat, onGraph, onCancel, onNew, bookmark }: {
  page: Board;
  onBoard: (page: Board) => void;
  bookmark: { current: BoardBookmark | null };
  state: State;
  canReview: boolean;
  readOnly: boolean;
  busy: boolean;
  decide: Parameters<typeof PendingApprovalsCard>[0]["onDecideApproval"];
  onWork: (item: WorkSummary, initialPath?: string, queue?: ReviewQueueEntry[]) => void;
  onChat: (id?:string)=>void;
  onGraph: (item?:WorkSummary)=>void;
  onCancel: (id:string)=>Promise<void>;
  onNew?: ()=>void;
}) {
  const [saved] = useState(() => bookmark.current?.page === page ? bookmark.current : null);
  const [search,setSearch] = useState(saved?.search ?? "");
  const [composing, setComposing] = useState<string | null>(null);
  const [filter, setFilter] = useState(saved?.filter);
  const [selection, setSelection] = useState(saved?.order[saved.index]);
  const [collapsed, setCollapsed] = useState(false);
  const select = (key?: string) => {
    setSelection(key);
    setCollapsed(false);
  };
  const field = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLElement>(null);
  const returning = useRef(!!saved);
  // Each task has its own reading position for this visit. Only the selected
  // task travels with the existing bookmark when following a conversation.
  const [positions] = useState(() => new Map<string, ReadingPosition>(
    saved?.preview ? [[saved.order[saved.index], saved.preview]] : [],
  ));
  const rememberPosition = (key: string, patch: ReadingPosition) => {
    positions.set(key, { ...positions.get(key), ...patch });
  };
  const inbox = page === "inbox";
  const dayStart = new Date().setHours(0, 0, 0, 0);
  const all = useMemo(() => boardRows(state), [state]);
  const categories = groups.filter(group => group === filter || all.some(row => row.item.group === group));
  // Count matches across categories so changing the filter is predictable.
  const { matches, byGroup } = useMemo(() => {
    const matches = matchRows(all, search, inbox ? "attention" : undefined);
    const byGroup = new Map(groups.map(group => [group, [] as typeof matches]));
    for (const row of matches) byGroup.get(row.item.group)!.push(row);
    return { matches, byGroup };
  }, [all, search, inbox]);
  const rows = filter ? byGroup.get(filter)! : matches;
  const queue = useMemo(() => canReview && !readOnly ? reviewQueue(rows) : [], [canReview, readOnly, rows]);
  const firstReview = queue.length > 1 ? rows.find(row => row.key === queue[0].key) : undefined;
  const pending = state.agentApprovals?.filter(a => a.state === "pending").length ?? 0;
  const count = all.filter(row => row.item.group === "attention").length + pending;
  const selected = rows.find(row => row.key === selection) ?? rows[0];
  useLayoutEffect(() => {
    const list = body.current;
    const row = preview.current?.closest("article");
    const control = document.activeElement;
    if (!list || !row || !control || !row.contains(control) || !control.matches(".at-title button, .at-open")) return;
    // On narrow screens selecting a row moves the inline preview from its
    // previous position. Measure after that move, before the browser paints.
    const area = list.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < area.top || rect.height > area.height) list.scrollTop += rect.top - area.top;
    else if (rect.bottom > area.bottom) list.scrollTop += rect.bottom - area.bottom;
  }, [selected?.key, collapsed]);
  useLayoutEffect(() => {
    if (!selected || !preview.current) return;
    const position = positions.get(selected.key);
    const paths = preview.current.querySelector<HTMLElement>(".at-paths");
    if (position?.top) preview.current.scrollTop = position.top;
    if (paths && position?.pathsTop) paths.scrollTop = position.pathsTop;
  }, [positions, selected?.key]);
  useLayoutEffect(() => {
    if (returning.current) {
      returning.current = false;
      // A deliberate click on another file overrides the first search hit.
      if (saved?.preview?.pathsTop !== undefined && selected?.key === saved.order[saved.index]) return;
    }
    if (!selected?.matchedPath) return;
    const paths = preview.current?.querySelector<HTMLElement>(".at-paths");
    const match = paths?.querySelector("[data-found]");
    if (!paths || !match) return;
    // Scroll just the file list. scrollIntoView would also move the board.
    const area = paths.getBoundingClientRect();
    const row = match.getBoundingClientRect();
    if (row.top < area.top) paths.scrollTop += row.top - area.top;
    else if (row.bottom > area.bottom) paths.scrollTop += row.bottom - area.bottom;
  }, [selected?.key, selected?.matchedPath]);
  const filtered = !!search.trim() || !!filter;
  const commitSearch = (text: string) => {
    setComposing(null);
    if (text === search) return;
    select();
    setSearch(text);
    body.current?.scrollTo(0, 0);
  };
  const reset = () => {
    select();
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
    if (composing !== null || event.nativeEvent.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey ||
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
    const current = event.currentTarget.closest("article");
    const index = buttons.findIndex(button => current?.contains(button));
    const next = event.key === "ArrowDown" ? index + 1 : input ? buttons.length - 1 : index - 1;
    const target = buttons[next];
    if (!target) field.current?.focus();
    else {
      // Avoid the browser jumping to the old layout before the new preview
      // has replaced the previous one. The layout effect reveals it once.
      target.focus({ preventScroll: true });
      if (target.dataset.boardKey === selected?.key && !collapsed) target.scrollIntoView({ block: "nearest" });
    }
  };
  const remember = (item: WorkSummary, key: string, focus: BoardBookmark["focus"], review = false,
    overview?: OverviewPosition) => {
    const list = body.current;
    if (!list) return;
    const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>("[data-board-key]"));
    const trigger = buttons.find(button => button.dataset.boardKey === key);
    const detail = trigger?.closest("article")?.querySelector<HTMLElement>(".at-preview");
    bookmark.current = trigger ? {
      page, search, filter, group: item.group, taskId: item.taskId, index: buttons.indexOf(trigger), focus,
      review, overview,
      preview: detail ? { ...positions.get(key), top: detail.scrollTop,
        pathsTop: detail.querySelector(".at-paths")?.scrollTop } : positions.get(key),
      order: buttons.map(button => button.dataset.boardKey!),
      offset: trigger.getBoundingClientRect().top - list.getBoundingClientRect().top,
    } : null;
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
    const previousKey = saved.order[saved.index];
    const same = saved.review ? available.get(previousKey) : buttons.find(button => button.dataset.boardKey === previousKey);
    const target = same ?? available.get(sequence.find(key => available.has(key)) ?? "") ?? group[0] ?? buttons[0];
    if (target) {
      setSelection(target.dataset.boardKey);
      list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset;
      const preview = same?.closest("article")?.querySelector<HTMLElement>(".at-preview");
      let selector = saved.focus === "detail" ? ".at-board-actions .btn-primary" : null;
      if (typeof saved.focus === "object") {
        selector = "file" in saved.focus ? '[data-board-file="' + CSS.escape(saved.focus.file) + '"]'
          : '[data-board-chat="' + CSS.escape(saved.focus.conversation) + '"]';
      }
      const control = (selector && preview?.querySelector<HTMLButtonElement>(selector)) || target;
      if (!list.closest(".at-task-board")?.querySelector(".at-outcomes[open]")) {
        control.focus({ preventScroll: true });
        control.scrollIntoView({ block: "nearest" });
      }
    } else field.current?.focus();
  }, [saved]);
  return <section className="at-board at-task-board" aria-label={inbox ? "待我处理" : "项目任务"}>
    <header className="at-head">
      <div className="at-switch">
        <h1>{inbox ? "待我处理" : "项目任务"}</h1>
        {inbox ? <button type="button" onClick={() => onBoard("tasks")}>全部任务</button> :
          <button type="button" onClick={() => onBoard("inbox")}>待我处理{count > 0 && <> <span>{count}</span></>}</button>}
      </div>
      <div className="at-batch-actions">
        <OutcomeOverview state={state} all={all} queue={queue} saved={saved?.overview} onReview={(entry, entries, position) => {
          const row = rows.find(r => r.key === entry.key && r.item.taskId === entry.taskId);
          if (!row) return;
          remember(row.item, entry.key, "row", true, position);
          onWork(row.item, entry.initialPath, entries.length > 1 ? entries : undefined);
        }}/>
        {firstReview && <button type="button" className="at-review-start" title="按当前顺序逐项审查改动"
          onClick={() => {
            remember(firstReview.item, firstReview.key, "row", true);
            onWork(firstReview.item, queue[0].initialPath, queue);
          }}>
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="6" y="2.5" width="11" height="12.5" rx="2"/>
            <path d="M3 6v9.5a2 2 0 0 0 2 2h8M8.8 8.9l1.8 1.8 3.6-3.8"/>
          </svg>
          连续审查 <span>{queue.length}</span>
        </button>}
      </div>
      {readOnly && <span className="at-readonly">只读</span>}
      <button type="button" className="btn btn-ghost" aria-label="任务图" title="任务图" onClick={()=>onGraph()}><TasksIcon /><span>任务图</span></button>
      <button type="button" className="btn btn-ghost" onClick={()=>onChat()}>返回对话</button>
    </header>
    <div className="at-tools">
      <label className="at-filter" title={"查找任务（" + formatShortcut("F") + "）"}>
        <SearchIcon/><input ref={field} type="search" aria-label="筛选任务" value={composing ?? search}
          autoComplete="off" spellCheck={false} onKeyDown={navigate}
          onCompositionStart={() => setComposing(search)}
          onCompositionEnd={event => commitSearch(event.currentTarget.value)}
          onBlur={event => { if (composing !== null) commitSearch(event.currentTarget.value); }}
          onChange={event => composing === null ? commitSearch(event.target.value) : setComposing(event.target.value)}
          placeholder="搜索任务、状态、对话或文件" />
        {!(composing ?? search) && <kbd aria-hidden="true">{formatShortcut("F")}</kbd>}
      </label>
      {!inbox && (categories.length > 1 || filter) && <div className="at-groups" role="group" aria-label="按状态筛选">
        {[undefined, ...categories].map(group => <button type="button" key={group ?? "all"}
          aria-pressed={filter === group} onClick={() => {
            select();
            setFilter(group);
            body.current?.scrollTo(0, 0);
          }}>
          {group ? filterLabels[group] : "全部"}
          <span aria-hidden="true">{group ? byGroup.get(group)!.length : matches.length}</span>
        </button>)}
      </div>}
    </div>
    {pending > 0 && <div className="at-approvals">
      <PendingApprovalsCard approvals={state.agentApprovals} roles={state.roles} isRestoredReadOnly={readOnly}
        busy={busy} onDecideApproval={decide}/>
    </div>}
    <div className="at-board-layout" data-split={!!rows.length || undefined}>
      <div className="at-board-body" ref={body}>
      {!rows.length && (!pending || filtered) && <div className="at-empty">
        {filtered ? <SearchIcon size={26}/> : inbox ? <CheckIcon size={26}/> : <FoldedSheet />}
        <h2>{filtered ? "未找到匹配项" : inbox ? "暂时没有需要你处理的事项" : "项目还没有任务"}</h2>
        {filtered ? <button className="btn btn-soft" onClick={reset}>{filter ? "清除筛选" : "清除搜索"}</button> :
         !readOnly && <button className="btn btn-soft" disabled={!onNew} onClick={onNew}>从新对话开始</button>}
      </div>}
      {groups.map(group => {
        if (filter && group !== filter) return null;
        const items = byGroup.get(group)!;
        if (!items.length) return null;
        return <section className="at-group" key={group}>
          {!inbox && <h2><i className={"at-signal " + group} aria-hidden="true"/>{groupLabels[group]} <small>{items.length}</small></h2>}
          {items.map(({ item, key, title, label, detail, sources, required, job, paths, changes, checkSummary, matchedPath }) => {
            const active = key === selected?.key;
            const Mark = taskMarks[item.kind];
            const reviewable = canReview && !!item.review && (item.kind === "direct" || item.kind === "round");
            const open = (focus: "row" | "detail" | { file: string }) => {
              remember(item, key, focus, reviewable);
              const path = typeof focus === "object" ? focus.file : matchedPath;
              onWork(item, reviewable && path ? path : undefined,
                firstReview && queue.some(entry => entry.key === key) ? queue : undefined);
            };
            const primary = reviewable ? "审查改动" : item.kind === "plan" ? "查看方案" :
              item.kind === "task" || item.kind === "job" || !sources.length ? "查看详情" : "定位对话";
            return <article key={key} data-work-id={item.id} className="at-row" data-active={active || undefined}
              data-state={group}>
              <div className="at-title">
                <button type="button" title={title} aria-pressed={active} onKeyDown={navigate}
                  onClick={() => select(key)}>
                  <Mark className="at-task-kind" size={16} />
                  <strong>{title}</strong>
                  <span className="at-meta">
                    <span>{label}</span>
                    <Updated value={item.updatedAt} dayStart={dayStart} />
                  </span>
                </button>
              </div>
              <button type="button" className="at-open" data-board-key={key} data-group={group}
                aria-label={primary} title={primary} aria-description={title} onKeyDown={navigate}
                onFocus={event => {
                  // A pointer press must not move the row before click on narrow screens.
                  if (event.currentTarget.matches(":focus-visible")) select(key);
                }} onClick={() => open("row")}>
                <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor"
                  strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 10h13m-5-5 5 5-5 5" />
                </svg>
              </button>
              {active && <section ref={preview} className="at-preview" aria-label="任务详情" data-collapsed={collapsed || undefined}
                onScroll={event => rememberPosition(key, { top: event.currentTarget.scrollTop })}>
                <div className="at-preview-page">
                  <div className="at-preview-status">
                    <span><i className={"at-signal " + group} aria-hidden="true"/>{label}</span>
                  </div>
                  <PreviewCopy title={title} detail={detail} required={required}
                    initialExpanded={positions.get(key)?.expanded}
                    onExpand={expanded => rememberPosition(key, { expanded })} />
                  {!!paths.length && <div className="at-paths" aria-label="涉及文件"
                    onScroll={event => rememberPosition(key, { pathsTop: event.currentTarget.scrollTop })}>
                    <div className="at-paths-title">涉及文件 <span>{paths.length}</span></div>
                    {paths.map(path => {
                      const found = path === matchedPath || undefined;
                      const file = <><CodeIcon size={15}/><code>{path}</code>
                        {changes.has(path) && <Changes change={changes.get(path)!} />}</>;
                      return reviewable ? <button type="button" key={path} data-board-file={path} data-found={found}
                        title={"审查 " + path} aria-label={"审查文件 " + path} onClick={() => open({ file: path })}>
                        {file}<span aria-hidden="true">→</span>
                      </button> : <div key={path} data-found={found}>{file}</div>;
                    })}
                  </div>}
                  {checkSummary && <p className="at-check-summary">{checkSummary}</p>}
                  {sources.length > 0 && <div className="at-references">
                    {sources.map(({ id, name }, index) =>
                      <button type="button" key={id} data-board-chat={id} title={name}
                        onClick={() => { remember(item, key, { conversation: id }); onChat(id); }}>
                        <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none"
                          strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H7L3.5 14v-2.5H3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5ZM5 6h6M5 8.5h3" />
                        </svg>
                        {index === 0 ? "原对话" : "关联对话"}{name !== title && " · " + name}
                      </button>)}
                  </div>}
                  <div className="at-line at-board-actions">
                    <button type="button" className="btn btn-ghost at-fold" onClick={event => {
                      setCollapsed(true);
                      event.currentTarget.closest("article")?.querySelector<HTMLButtonElement>(".at-title button")?.focus();
                    }}>收起详情</button>
                    {job && !readOnly && <button type="button" className="btn btn-ghost" disabled={busy}
                      onClick={() => { if (window.confirm("取消当前执行？已写入的项目文件不会自动撤销。")) void onCancel(job.id); }}>取消执行</button>}
                    {item.roundId && item.review && <button type="button" className="btn btn-ghost" onClick={() => onGraph(item)}>任务记录</button>}
                    <button type="button" className="btn btn-primary" onClick={() => open("detail")}>
                      {reviewable ? "查看改动" : primary}
                    </button>
                  </div>
                </div>
              </section>}
            </article>;
          })}
        </section>;
      })}
      </div>
    </div>
  </section>;
}
