import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, CloseIcon, SearchIcon, TasksIcon } from "./Icons.tsx";
import type { WorkSummary } from "../../../../packages/graph/work-summary.ts";
import { boardTaskTitles, boardTitle, type BoardTitleData } from "../features/tasks/boardRows.ts";

type Item = { id: string; label: string; status?: string; searchText?: string };
const plain: Item = { id: "", label: "普通对话" };

function MessagesIcon() {
  return <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2ZM8 9h8M8 13h5" />
  </svg>;
}

// The task graph disambiguates project-wide names. Only collisions inside
// this conversation should need a suffix in the composer and plan dialog.
export function conversationTaskChoices(tasks: Item[], work: WorkSummary[], directTasks: Map<string, string>, data: BoardTitleData): Item[] {
  const status = new Map<string, string>();
  const titles = tasks.some(task => task.label.startsWith("Direct Build: ")) ? boardTaskTitles(data) : undefined;
  const generated = new Map<string, string>();
  for (const item of work) {
    // A source binding can point at a user-named task. Only shorten the
    // generated execution task itself, using the same visible data as the board.
    if (item.kind === "direct" && titles?.titles.get(item.taskId)?.startsWith("Direct Build: ")) {
      generated.set(item.taskId, boardTitle(item, titles));
    }
    const id = item.kind === "direct" ? directTasks.get(item.id) ?? item.taskId : item.taskId;
    if (!status.has(id)) status.set(id, item.label);
  }
  const display = tasks.map(({ id, label }) => {
    const title = generated.get(id);
    return title ? { id, label: title, searchText: label } : { id, label };
  });
  const statuses = new Set(tasks.map(task => status.get(task.id)));
  const groups = new Map<string, string[]>();
  for (const row of [plain, ...display]) {
    const ids = groups.get(row.label) ?? [];
    ids.push(row.id);
    groups.set(row.label, ids);
  }
  return display.map(row => {
    const ids = groups.get(row.label)!;
    let label = row.label;
    if (ids.length > 1) {
      let size = 4;
      while (size < row.id.length && ids.some(id => id !== row.id && id.startsWith(row.id.slice(0, size)))) size++;
      label += " · " + row.id.slice(0, size);
    }
    return { ...row, label, status: statuses.size > 1 ? status.get(row.id) : undefined };
  });
}

export function TaskChoice({ tasks, value, unavailable, disabled, overlayOpen, onChoose, onTaskMessages, focusComposer }: {
  tasks: Item[]; value: string; unavailable: boolean; disabled: boolean; overlayOpen: boolean;
  onTaskMessages: (id: string) => void;
  onChoose: (id: string) => void; focusComposer: () => void;
}) {
  const [open, setOpen] = useState(false);
  const options = useMemo(() => [plain, ...tasks], [tasks]);
  const current = unavailable ? undefined : options.find(task => task.id === value);
  const enabled = !disabled && !overlayOpen;
  useEffect(() => {
    if (!enabled) { setOpen(false); return; }
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || !event.altKey ||
          event.ctrlKey || event.metaKey || event.shiftKey || event.key.toLowerCase() !== "j" ||
          document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
      if (event.target instanceof HTMLElement && !event.target.closest(".composer") &&
          event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [enabled]);

  return <>
    <div className="composer-task-choice">
      <TasksIcon size={14} /><span>当前任务</span>
      <select aria-label="当前任务" value={current?.id ?? "unavailable"} disabled={disabled}
        title={current?.label ?? "请选择草稿的发送位置"}
        onChange={event => onChoose(event.target.value)}>
        {unavailable && <option value="unavailable" disabled>请重新选择</option>}
        {options.map(task => <option key={task.id} value={task.id}>{task.label}</option>)}
      </select>
      {tasks.length > 1 && <button type="button" className="composer-tool-btn task-lookup" disabled={disabled}
        title="搜索并切换任务 (Alt+J)" aria-label="搜索并切换任务" aria-keyshortcuts="Alt+J"
        aria-haspopup="dialog" onClick={() => setOpen(true)}><SearchIcon size={15} /></button>}
      {current?.id && <button className="composer-tool-btn task-messages-trigger" type="button" disabled={!enabled}
        title="本任务消息" aria-label="本任务消息" aria-haspopup="dialog"
        onClick={() => onTaskMessages(current.id)}>
        <MessagesIcon />
        <span>本任务消息</span>
      </button>}
    </div>
    {unavailable && <p role="alert" className="at-warning">
      草稿原来的任务已不可用，请重新选择任务或普通对话。
    </p>}
    {open && enabled && <TaskSearch options={options} value={current?.id} onTaskMessages={onTaskMessages}
      onClose={() => setOpen(false)} onChoose={id => { onChoose(id); focusComposer(); }} />}
  </>;
}

function TaskSearch({ options, value, onClose, onChoose, onTaskMessages }: {
  options: Item[]; value?: string; onClose: () => void; onChoose: (id: string) => void;
  onTaskMessages: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(value);
  const matches = (text: string) => {
    const needle = text.trim().toLowerCase();
    return (task: Item) => task.label.toLowerCase().includes(needle) || task.searchText?.toLowerCase().includes(needle);
  };
  const results = options.filter(matches(query));
  const index = cursor === undefined ? -1 : results.findIndex(task => task.id === cursor);
  const row = (i: number) => listId + "-" + i;
  const close = () => { dialog.current?.close(); onClose(); };
  const choose = (id: string) => { close(); onChoose(id); };
  const preview = (id?: string) => {
    if (!id || !dialog.current?.open) return;
    // Close before opening the next modal so Escape restores the original focus.
    close();
    onTaskMessages(id);
  };

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    modal.querySelector("input")?.focus();
    return () => modal.close();
  }, []);
  useLayoutEffect(() => {
    if (index >= 0) document.getElementById(row(index))?.scrollIntoView({ block: "nearest" });
  }, [index, query]);

  return <dialog ref={dialog} className="task-chooser" aria-label="切换当前任务"
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="task-chooser-query">
      <SearchIcon size={16} />
      <input aria-label="搜索当前对话的任务" role="combobox" aria-expanded="true" aria-controls={listId}
        aria-activedescendant={index >= 0 ? row(index) : undefined}
        placeholder="搜索当前对话的任务" value={query}
        onChange={event => {
          const next = event.target.value;
          setQuery(next);
          setCursor(options.find(matches(next))?.id);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey) return;
          if (event.metaKey || event.ctrlKey) {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat && !event.shiftKey) preview(results[index]?.id);
            }
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat && index >= 0) choose(results[index].id);
          } else if (results.length && ["ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            const i = event.key === "ArrowDown" ? index + 1 : (index <= 0 ? results.length : index) - 1;
            setCursor(results[i % results.length].id);
          }
        }} />
      <button type="button" className="header-action-btn icon-only" aria-label="关闭任务搜索"
        onClick={close}><CloseIcon /></button>
    </div>
    <div className="task-chooser-results" style={{ gridTemplateRows: "repeat(" + Math.max(1, results.length) + ", auto)" }}>
      <div role="listbox" aria-label="可选任务" id={listId}>
        {results.map((task, i) => <div key={task.id} id={row(i)} role="option" aria-selected={task.id === value}
          data-cursor={index === i || undefined} onMouseDown={event => event.preventDefault()}
          onClick={() => choose(task.id)}>
          <span>{task.label}</span>
          {task.id === value && <CheckIcon size={16} />}
          {task.status && <span className="task-chooser-status">{task.status}</span>}
        </div>)}
      </div>
      {results.map((task, i) => task.id && <button key={task.id} className="task-chooser-preview"
        type="button" style={{ gridRow: i + 1 }} aria-label={"查看消息 · " + task.label} aria-haspopup="dialog"
        title={"查看消息 · " + task.label + " (Ctrl+Enter / ⌘+Enter)"}
        aria-keyshortcuts={index === i ? "Control+Enter Meta+Enter" : undefined}
        tabIndex={index === i ? 0 : -1} onClick={() => preview(task.id)}>
        <MessagesIcon /><span>查看消息</span>
      </button>)}
    </div>
    {!results.length && <p role="status">没有匹配的任务</p>}
  </dialog>;
}
