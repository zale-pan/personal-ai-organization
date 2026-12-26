import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConversationItem } from "../types.ts";
import type { Board } from "../features/tasks/TaskBoard.tsx";
import { TasksIcon } from "./Icons.tsx";
import "./ConversationHistory.css";

type Trail = { ids: string[]; index: number };

function visit(previous: Trail, current: string, titles: Map<string, string>, pending: number | null): Trail {
  let { ids, index } = previous;
  if (pending !== null && ids[pending] === current) {
    index = pending;
  } else if (ids[index] !== current) {
    // Only a new visit replaces the forward path. A title change or a
    // refresh of the open conversation must leave that path intact.
    ids = [...ids.slice(0, index + 1), current].slice(-50);
    index = ids.length - 1;
  }
  if (ids.every(id => titles.has(id))) {
    return ids === previous.ids && index === previous.index ? previous : { ids, index };
  }
  const visible: string[] = [];
  let position = 0;
  ids.forEach((id, at) => {
    if (titles.has(id) && visible.at(-1) !== id) visible.push(id);
    if (at === index) position = visible.length - 1;
  });
  return { ids: visible, index: position };
}

// Scoped by workspace and viewer at the call site. Only successful loads
// enter the trail. Drafts and reading positions stay with their usual owners.
export function ConversationHistory({ conversations, current, switching, blocked, onSelect, boardReturn }: {
  conversations: ConversationItem[];
  current: string | null;
  switching: boolean;
  blocked: boolean;
  onSelect: (id: string) => void;
  boardReturn?: { page: Board; go: () => void };
}) {
  const [trail, setTrail] = useState<Trail>({ ids: [], index: -1 });
  const pending = useRef<number | null>(null);
  const titles = useMemo(() => new Map(conversations.filter(c => !c.archivedAt)
    .map(c => [c.id, c.title || "未命名对话"])), [conversations]);
  useLayoutEffect(() => {
    if (switching) return;
    const target = pending.current;
    pending.current = null;
    if (current && titles.has(current)) setTrail(previous => visit(previous, current, titles, target));
    else setTrail(previous => previous.ids.length ? { ids: [], index: -1 } : previous);
  }, [current, switching, titles]);

  function move(step: number) {
    const position = trail.index + step;
    const id = trail.ids[position];
    if (blocked || switching || pending.current !== null || !titles.has(id) || id === current) return;
    pending.current = position;
    onSelect(id);
  }

  useEffect(() => {
    if (blocked || trail.ids.length < 2) return;
    const navigate = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
          !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
          (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      const node = event.target;
      // Project search places focus in the local find bar after a jump.
      // Let the reader go straight back from there, but leave editors alone.
      if (node instanceof HTMLElement && (node.isContentEditable ||
          (node.closest("input, textarea, select, [role=textbox]") && !node.matches(".at-search input[type=search]")))) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      if (!event.repeat) move(event.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", navigate);
    return () => window.removeEventListener("keydown", navigate);
  }, [blocked, switching, trail, titles, current, onSelect]);

  const back = boardReturn?.page === "inbox" ? "返回待我处理" : "返回项目任务";
  return (
    <>
    {boardReturn && <button type="button" className="conversation-board-return"
      disabled={blocked || switching} aria-label={back} title={back} onClick={boardReturn.go}>
      <TasksIcon size={15} />
      <span>{boardReturn.page === "inbox" ? "返回待办" : "返回任务"}</span>
    </button>}
    {trail.ids.length >= 2 && <div role="group" aria-label="对话浏览历史" className="conversation-history">
      {[-1, 1].map(step => {
        const title = titles.get(trail.ids[trail.index + step]);
        const label = step < 0 ? "后退" : "前进";
        const shortcut = step < 0 ? "Alt+←" : "Alt+→";
        return <button key={step} type="button" disabled={!title || switching || blocked}
          aria-label={title ? label + "到「" + title + "」" : label}
          aria-keyshortcuts={step < 0 ? "Alt+ArrowLeft" : "Alt+ArrowRight"}
          title={label + (title ? "到「" + title + "」" : "") + " (" + shortcut + ")"}
          onClick={() => move(step)}>
          <svg width="16" height="16" viewBox="0 0 20 20" stroke="currentColor" strokeWidth="1.6"
            fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={step < 0 ? "M17 10H3m6-6-6 6 6 6" : "M3 10h14m-6-6 6 6-6 6"} />
          </svg>
        </button>;
      })}
    </div>}
    </>
  );
}
