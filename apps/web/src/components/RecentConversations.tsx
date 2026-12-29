import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { isDesktopPlatform, isMacPlatform } from "../platform.ts";
import type { ConversationItem, State } from "../types.ts";
import { boardRows } from "../features/tasks/boardRows.ts";
import { ChevronDownIcon, CloseIcon, SearchIcon } from "./Icons.tsx";
import { conversationLabels, conversationTitle } from "./conversationHints.ts";
import "./RecentConversations.css";

type Props = {
  title: string;
  current: string | null;
  projectId?: string;
  conversations: ConversationItem[];
  taskData?: State;
  viewer: string;
  blocked: boolean;
  switching: boolean;
  drafts?: ReadonlySet<string>;
  onSelect: (id: string, keyboard: boolean) => void;
  onOpenChange: (open: boolean) => void;
};

// Visit order is different from the back/forward trail. After A → B → C
// and Back, C is the quickest return even though A is the previous page.
// The caller remounts this component for each workspace and viewer.
export function RecentConversations({ title, current, projectId, conversations, switching, blocked, drafts, taskData, viewer,
    onSelect, onOpenChange }: Props) {
  const visible = useMemo(() => new Map(conversations
    .filter(item => projectId && item.projectId === projectId && !item.archivedAt)
    .map(item => [item.id, item])), [conversations, projectId]);
  const recent = useRef<string[]>([]);
  // The title and draft can be ready before the new timeline. Remember only
  // a request to reopen the picker, never an Enter or a second destination.
  const returning = useRef<{ id: string; until: number; reopen: boolean } | undefined>(undefined);
  const [picker, setPicker] = useState<{ from: string; ids: string[]; visits: Set<string>; cycle: 0 | 1 | -1 }>();
  const desktop = isDesktopPlatform();
  const available = !blocked && !!current && visible.has(current) && visible.size > 1;
  const enabled = !switching && available;
  useLayoutEffect(() => {
    if (!switching && current && visible.has(current)) {
      recent.current = [current, ...recent.current.filter(id => id !== current && visible.has(id))].slice(0, 50);
    }
    if (picker && (!enabled || picker.from !== current)) setPicker(undefined);
  }, [current, visible, switching, enabled, picker]);

  function open(cycle: 0 | 1 | -1 = 0) {
    if (!enabled || picker || document.querySelector('dialog[open], [aria-modal="true"]')) return;
    // A background update may rename or hide a destination while picking.
    // Keep the order stable, but resolve labels and permission from live data.
    // Cycling is limited to real visits. A new conversation arriving in the
    // background must never become the target of a quick Ctrl+Tab.
    const ids = new Set(recent.current.filter(id => visible.has(id)));
    if (!cycle) for (const id of visible.keys()) ids.add(id);
    ids.delete(current);
    if (ids.size) setPicker({ from: current, ids: [...ids], visits: new Set(recent.current), cycle });
  }
  useLayoutEffect(() => {
    const cancel = () => { returning.current = undefined; };
    const pending = returning.current;
    if (!available || picker || pending?.id !== current) cancel();
    if (!available || picker) return;
    if (!switching) {
      cancel();
      if (pending?.id === current && pending.reopen && performance.now() < pending.until) {
        open();
        return;
      }
    } else if (!returning.current) return;

    const key = (event: KeyboardEvent) => {
      const cycle = desktop && event.ctrlKey && !event.metaKey && event.key === "Tab";
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey ||
          (!cycle && (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.key.toLowerCase() !== "k"))) {
        if (!["Control", "Shift", "Meta"].includes(event.key)) cancel();
        return;
      }
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable ||
          (target.closest('input, textarea, select, [role="textbox"]') && !target.matches(".composer-input")))) return cancel();
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return cancel();
      if (cycle) {
        event.preventDefault();
        event.stopPropagation();
        // Install the release handler before this event returns. Fast
        // Ctrl+Tab taps may dispatch both events before the next paint.
        if (!switching && !event.repeat) flushSync(() => open(event.shiftKey ? -1 : 1));
        return;
      }
      if (switching) {
        const request = returning.current;
        if (!request || performance.now() >= request.until) return cancel();
        if (!event.repeat) request.reopen = true;
      } else if (!event.repeat) open();
      event.preventDefault();
    };
    const controller = new AbortController();
    const { signal } = controller;
    // While switching, listen in capture so the Enter that just selected
    // the conversation cannot bubble into the new listener and cancel it.
    window.addEventListener("keydown", key, { signal, capture: switching || desktop });
    if (switching) {
      for (const name of ["pointerdown", "focusin", "compositionstart", "beforeinput", "blur"]) {
        window.addEventListener(name, cancel, { signal });
      }
    }
    return () => controller.abort();
  }, [available, switching, picker, visible, current, desktop]);

  if (visible.size < 2) return <>{title}</>;
  return <>
    <button type="button" className="recent-title" disabled={!enabled} aria-label="最近访问"
      title={title + " · " + (current && visible.get(current)?.messageCount || 0) + " 条消息 · 最近访问 (" +
        (isMacPlatform() ? "⌘⇧K" : "Ctrl+Shift+K") + ")" + (desktop ? " · Ctrl+Tab 切换" : "")}
      aria-haspopup="dialog" aria-expanded={!!picker}
      aria-keyshortcuts={"Control+Shift+K Meta+Shift+K" + (desktop ? " Control+Tab Control+Shift+Tab" : "")}
      onClick={() => open()}>
      <span>{title}</span><ChevronDownIcon size={15}/>
    </button>
    {picker && enabled && picker.from === current && createPortal(
      <Picker ids={picker.ids} visits={picker.visits} visible={visible} drafts={drafts} cycle={picker.cycle}
        taskData={taskData?.workspaceBinding?.projectId === projectId ? taskData : undefined} viewer={viewer}
        close={() => setPicker(undefined)} onOpenChange={onOpenChange} onSelect={(id, keyboard) => {
          returning.current = { id, until: performance.now() + 1500, reopen: false };
          onSelect(id, keyboard);
        }} />,
      document.body)}
  </>;
}

function Picker({ ids, visits, visible, drafts, taskData, viewer, cycle, close, onOpenChange, onSelect }:
    Pick<Props, "drafts" | "taskData" | "viewer" | "onOpenChange" | "onSelect"> & {
  ids: string[]; visits: Set<string>; cycle: 0 | 1 | -1; visible: Map<string, ConversationItem>; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  const [term, setTerm] = useState("");
  const composing = useRef(false);
  const [selected, setSelected] = useState<string | undefined>(cycle === -1 ? ids.at(-1) : ids[0]);
  const { details, ordinals } = useMemo(() => conversationLabels([...visible.values()]), [visible]);
  const searching = !!term.trim();
  // The board already validates file versions and limits its titles to
  // viewer-visible data. Never search draft text, original messages or IDs.
  const tasks = useMemo(() => {
    if (!searching || !taskData) return [];
    // Plans and rounds display a proposal title that may differ from the
    // linked task. Keep generated direct-build titles shortened by the board.
    const labels = new Map(taskData.graph?.nodes.filter(node => node.kind === "task").map(node => [node.id, node.label]));
    return boardRows(viewer === "owner" ? taskData : { ...taskData, taskFilePaths: undefined }).map(({ item, title, paths }) => ({
      conversations: item.conversations, title, paths,
      taskName: item.kind === "plan" || item.kind === "round" ? labels.get(item.taskId) : undefined,
    }));
  }, [searching, taskData, viewer]);
  const rows = useMemo(() => {
    const query = term.trim().toLowerCase();
    const pathQuery = query.replaceAll("\\", "/");
    const clues = new Map<string, { label: string; path?: string }>();
    for (const task of tasks) {
      const path = task.paths.find(file => file.toLowerCase().replaceAll("\\", "/").includes(pathQuery));
      const name = [task.title, task.taskName].find(text => text?.toLowerCase().includes(query));
      if (!path && !name) continue;
      const clue = path ? { label: "文件 · " + path, path } : { label: "任务 · " + name };
      for (const id of task.conversations) if (!clues.has(id)) clues.set(id, clue);
    }
    return ids.flatMap(id => {
      const item = visible.get(id);
      if (!item) return [];
      const title = conversationTitle(item);
      const titleMatch = title.toLowerCase().includes(query);
      const clue = titleMatch ? undefined : clues.get(id);
      return titleMatch || clue ? [{ id, title, visited: visits.has(id), detail: details.get(id), clue }] : [];
    }).sort((a, b) => Number(!!a.clue) - Number(!!b.clue));
  }, [ids, visible, term, visits, details, tasks]);
  const index = rows.findIndex(row => row.id === selected);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    (input.current ?? document.getElementById(list))?.focus({ preventScroll: true });
    onOpenChange(true);
    return () => { element.close(); onOpenChange(false); };
  }, [onOpenChange, list]);
  useLayoutEffect(() => {
    // Pin the first match by id. If it disappears while the user is typing,
    // Enter must not silently switch to the next conversation.
    if (selected === undefined && rows.length) setSelected(rows[0].id);
  }, [rows, selected]);
  useLayoutEffect(() => {
    if (index === 0) document.getElementById(list)?.scrollTo(0, 0);
    else if (index > 0) document.getElementById(list + index)?.scrollIntoView({ block: "nearest" });
  }, [list, term, index]);
  const pick = (id: string, keyboard: boolean) => {
    if (!visible.has(id) || composing.current) return;
    close();
    onSelect(id, keyboard);
  };
  const step = (forward: boolean) => {
    if (!rows.length) return;
    const next = forward ? (index + 1) % rows.length : index <= 0 ? rows.length - 1 : index - 1;
    setSelected(rows[next].id);
  };
  useLayoutEffect(() => {
    if (!cycle) return;
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => flushSync(close);
    const key = (event: KeyboardEvent) => {
      if (event.key === "Control" || event.key === "Shift") return;
      if (event.isComposing || event.keyCode === 229 || event.altKey || event.metaKey) return cancel();
      if (event.key === "Escape" || event.key === "Tab" && event.ctrlKey) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") cancel();
        else if (!event.repeat) flushSync(() => step(!event.shiftKey));
      } else cancel();
    };
    const release = (event: KeyboardEvent) => {
      if (event.key !== "Control" || event.ctrlKey) return;
      // A removed or newly hidden destination cannot be silently replaced.
      if (index < 0 || event.isComposing || event.altKey || event.metaKey ||
          !dialog.current?.contains(document.activeElement)) return cancel();
      flushSync(() => pick(rows[index].id, true));
    };
    window.addEventListener("keydown", key, { signal, capture: true });
    window.addEventListener("keyup", release, { signal, capture: true });
    window.addEventListener("blur", cancel, { signal });
    window.addEventListener("compositionstart", cancel, { signal });
    document.addEventListener("visibilitychange", cancel, { signal });
    return () => controller.abort();
  });
  return <dialog ref={dialog} aria-label="最近访问" className="recent-picker"
    onCancel={event => { event.preventDefault(); if (!composing.current) close(); }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!event.repeat) close();
      } else if (event.target === input.current) {
        if (event.key === "Enter") {
          event.preventDefault();
          if (index >= 0 && !event.repeat) pick(rows[index].id, true);
        } else if (rows.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault();
          step(event.key === "ArrowDown");
        }
      }
    }}>
    {cycle ? <div className="recent-query recent-cycle">
      <strong>最近访问</strong><span>松开 Ctrl 切换</span>
    </div> : <div className="recent-query">
      <SearchIcon size={18} />
      <input ref={input} placeholder="输入对话、任务名或文件路径…" role="combobox" aria-label="筛选对话" autoComplete="off"
        aria-controls={list} aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={index < 0 ? undefined : list + index}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        value={term} onChange={event => { setTerm(event.target.value); setSelected(undefined); }} />
      <button type="button" className="btn btn-ghost icon-only" aria-label="关闭" title="关闭 (Esc)" onClick={close}>
        <CloseIcon size={16}/>
      </button>
    </div>}
    <div className="recent-list" id={list} role="listbox" aria-label="切换对话" tabIndex={cycle ? 0 : undefined}
      aria-activedescendant={cycle && index >= 0 ? list + index : undefined}>
      {rows.map(({ id, title, visited, detail, clue }, i) => <Fragment key={id}>
        {!cycle && !term.trim() && visited !== rows[i - 1]?.visited &&
          <div className="recent-heading" role="presentation">{visited ? "最近访问" : "其他对话"}</div>}
        <div id={list + i} role="option" aria-selected={index === i} aria-label={detail ? title + "，" + detail : title}
          aria-description={[clue?.label, drafts?.has(id) ? "草稿" : ""].filter(Boolean).join("，") || undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => pick(id, false)}>
          <span title={title}>{ordinals.has(id) && <span aria-hidden="true" className="recent-ordinal">{ordinals.get(id)}</span>}{title}</span>
          {drafts?.has(id) && <span className="recent-draft">草稿</span>}
          {!cycle && index === i && <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M16 4v6a2 2 0 0 1-2 2H4m4-4-4 4 4 4" />
          </svg>}
          {clue ? <span className="recent-clue" title={clue.label}>
            {clue.path ? <>文件 · <span className="recent-path" dir="rtl"><bdi dir="ltr">{clue.path}</bdi></span></> : clue.label}
          </span>
            : detail && <span className="recent-detail">{detail.replace(/ · 第 \d+ 个$/, "")}</span>}
        </div>
      </Fragment>)}
    </div>
    {!rows.length && <div role="status">{cycle ? "对话已不可用" : "没有匹配的对话"}</div>}
  </dialog>;
}
