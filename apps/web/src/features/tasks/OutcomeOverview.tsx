import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { State } from "../../types.ts";
import { BuildIcon, CloseIcon, CodeIcon, FolderIcon } from "../../components/Icons.tsx";
import { outcomeIndex, type OutcomeFile } from "../review/outcomeIndex.ts";
import { reviewQueue, type ReviewQueueEntry } from "../review/reviewQueue.ts";
import type { boardRows } from "./boardRows.ts";

type Rows = ReturnType<typeof boardRows>;
export type OverviewPosition = { button: string; top: number; expanded?: string };

function summarize(state: State, all: Rows, queue: ReviewQueueEntry[], visibleOnly: boolean) {
  if (!queue.length || all.length < 2) return null;
  const index = outcomeIndex(state);
  const rows = new Map(all.map(row => [row.key, row]));
  const selected = new Set<string>();
  const paths = new Set<string>();
  const tasks = queue.flatMap(entry => {
    const source = index.tasks.get(entry.key);
    if (!source || entry.taskId !== source.taskId) return [];
    selected.add(entry.key);
    for (const path of source.paths) paths.add(index.pathKey(path));
    return [{ entry, source, checks: rows.get(entry.key)?.checkSummary }];
  });
  // Count files once in the current selection. Other visible pending proposals
  // matter only when they change one of those same files.
  const shared = [...paths].flatMap(key => {
    const file = index.files.get(key);
    return file && file.items.length > 1 ? [file] : [];
  });
  if (!tasks.length || (tasks.length === 1 && !shared.length)) return null;
  return {
    tasks, shared, selected, visibleOnly, incomplete: index.incomplete, fileCount: paths.size,
    entries: tasks.map(task => task.entry),
    allEntries: new Map(reviewQueue(all).map(entry => [entry.key, entry])),
  };
}

type Summary = NonNullable<ReturnType<typeof summarize>>;
type Open = (entry: ReviewQueueEntry, entries: ReviewQueueEntry[], position: OverviewPosition) => void;

export function OutcomeOverview({ state, all, queue, saved, onReview, visibleOnly = false }: {
  state: State; all: Rows; queue: ReviewQueueEntry[]; saved?: OverviewPosition; onReview: Open; visibleOnly?: boolean;
}) {
  const summary = useMemo(() => summarize(state, all, queue, visibleOnly), [state, all, queue, visibleOnly]);
  const [open, setOpen] = useState(summary ? saved : undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!summary) setOpen(undefined);
  }, [summary]);
  if (!summary) return null;
  const { shared, fileCount, incomplete } = summary;
  return <>
    <button type="button" className="at-outcome-trigger" ref={trigger} aria-haspopup="dialog"
      onClick={() => setOpen({ button: "", top: 0 })}>
      <FolderIcon size={15}/>成果总览
      {shared.length > 0 ? <span className="at-overlap">{shared.length} 个文件有多项改动</span>
        : <span>{incomplete ? "部分文件待核对" : fileCount + " 个文件"}</span>}
    </button>
    {open && <OverviewDialog summary={summary} position={open} onReview={onReview}
      onClose={() => { setOpen(undefined); trigger.current?.focus(); }} />}
  </>;
}

function OverviewDialog({ summary, position, onReview, onClose }: {
  summary: Summary; position: OverviewPosition; onReview: Open; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const { shared, selected, tasks, entries, allEntries, incomplete, fileCount } = summary;
  const quick = entries.filter(entry => entry.kind === "direct").length;
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    const scroll = body.current!;
    scroll.scrollTop = position.top;
    const trigger = [...scroll.querySelectorAll<HTMLButtonElement>("[data-overview-key]")]
      .find(button => button.dataset.overviewKey === position.button);
    trigger?.focus({ preventScroll: true });
    trigger?.scrollIntoView({ block: "nearest" });
    return () => node.close();
  }, [position]);
  function start(button: string, entry: ReviewQueueEntry, batch: ReviewQueueEntry[], expanded?: string) {
    onReview(entry, batch, { button, top: body.current!.scrollTop, expanded });
  }
  function group(file: OutcomeFile) {
    const matches = file.items.flatMap(({ key, path }) => {
      const entry = allEntries.get(key);
      return entry ? [{ ...entry, initialPath: path }] : [];
    });
    // A deferred or filtered proposal is still a conflict risk, but cannot
    // join the inbox review even through an explicit shared-file click.
    const inside = matches.filter(entry => selected.has(entry.key));
    const outside = matches.filter(entry => !selected.has(entry.key));
    const batch = summary.visibleOnly ? inside : [...inside, ...outside];
    const key = "shared:" + file.path;
    return <button type="button" className="at-shared-file" data-overview-key={key} key={key}
      onClick={() => start(key, inside[0], batch)}>
      <span><code>{file.path}</code><span>审查这 {batch.length} 项 →</span></span>
      <span>{batch.map(entry => entry.title).join("、")}</span>
      {!!outside.length && <span className="at-overlap">{summary.visibleOnly
        ? `另有 ${outside.length} 项改动不在当前列表` : `包含筛选外的 ${outside.length} 项`}</span>}
    </button>;
  }
  function close() {
    // The board is inert while a native modal is open. Close it before
    // restoring focus, including when this visit began by returning from review.
    dialog.current?.close();
    onClose();
  }
  return <dialog ref={dialog} className="at-outcomes" aria-label="成果总览"
    onCancel={event => { event.preventDefault(); close(); }}>
    <header>
      <h2>成果总览</h2>
      <button type="button" className="btn btn-ghost" aria-label="关闭成果总览" onClick={close}><CloseIcon /></button>
    </header>
    <div className="at-outcomes-body" ref={body}>
      <p>当前 {entries.length} 项待采纳 · {incomplete ? "已知 " : ""}{fileCount} 个文件
        {quick > 0 && quick < entries.length && <span> · {quick} 项未独立验收</span>}
      </p>
      {incomplete && <p className="at-overlap">部分文件尚未核对，可能还有其他任务改动了同一文件。</p>}
      {!!shared.length && <section>
        <h3 className="at-overlap">多项任务改了同一文件</h3>
        {shared.map(group)}
      </section>}
      <section>
        <h3>按任务审查</h3>
        {tasks.map(({ entry, source, checks }) => {
          const { key, kind, title } = entry;
          const Mark = kind === "direct" ? BuildIcon : CodeIcon;
          const files = source.paths.map(path => {
            const id = JSON.stringify([key, path]);
            return <button type="button" className="at-outcome-file" key={path} data-overview-key={id}
              aria-label={"审查 " + title + " 的 " + path} title={path}
              onClick={() => start(id, { ...entry, initialPath: path }, entries, key)}>
              <code>{path}</code>
            </button>;
          });
          return <div key={key} className="at-outcome-row">
            <button type="button" data-overview-key={key} aria-label={"审查任务 " + title}
              onClick={() => start(key, entry, entries)}>
              <Mark size={15}/><strong>{title}</strong><span aria-hidden="true">→</span>
            </button>
            <div>
              {kind === "direct" ? <span>快速修改 · 未独立验收</span> : <span>独立验收通过{checks && " · " + checks}</span>}
              {source.incomplete && <span className="at-overlap">文件待核对</span>}
            </div>
            {files.length > 3 ? <details open={position.expanded === key}>
              <summary>{source.incomplete && "已知 "}{files.length} 个文件</summary>
              <div>{files}</div>
            </details> : !!files.length && <div>{files}</div>}
          </div>;
        })}
      </section>
    </div>
  </dialog>;
}
