import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { questionLabel, type Question } from "../../../../packages/contracts/question.ts";
import type { Message } from "../types.ts";

export interface OutlineProps {
  scope: string;
  messages: Message[];
  history: boolean;
  newer: boolean;
  busy: boolean;
  jump: (id?: string) => void;
  earlier: (before: string, signal: AbortSignal) => Promise<{ questions: Question[]; more: boolean }>;
}

function prompts(messages: Message[]) {
  return messages.flatMap(m => {
    if (m.roleId || m.source || !/^(owner|user)$/i.test(m.author.trim())) return [];
    const label = questionLabel(m.body);
    return label ? [{ id: m.id, label, private: !!m.audience?.length }] : [];
  });
}

// Keep the prompt active through its reply. Only remeasure on scroll or
// reflow, and only inspect entries in the current bounded timeline page.
function useCurrentPrompt(visible: Question[], newer: boolean) {
  const [current, setCurrent] = useState<string>();
  const clicked = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const stream = document.querySelector<HTMLElement>(".messages.stream-scroll");
    if (!stream) return;
    const byId = new Set(visible.map(q => "msg:" + q.id));
    const entries = [...stream.querySelectorAll<HTMLElement>("[data-entry-id]")].filter(el => byId.has(el.dataset.entryId!));
    let frame = 0;
    function update() {
      frame = 0;
      if (!stream || !stream.clientHeight) return;
      const area = stream.getBoundingClientRect();
      const target = entries.find(row => row.dataset.entryId === "msg:" + clicked.current);
      if (target && target.getBoundingClientRect().bottom > area.top && target.getBoundingClientRect().top < area.bottom) {
        setCurrent(clicked.current);
        return;
      }
      if (!newer && stream.scrollHeight - stream.scrollTop - stream.clientHeight <= 10) {
        setCurrent(visible.at(-1)?.id);
        return;
      }
      const line = area.top + Math.min(96, area.height / 4);
      let low = 0, high = entries.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (entries[mid].getBoundingClientRect().top <= line) low = mid + 1;
        else high = mid;
      }
      setCurrent(entries[Math.max(0, low - 1)]?.dataset.entryId?.slice(4));
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const release = () => { clicked.current = undefined; };
    const observer = new ResizeObserver(schedule);
    observer.observe(stream);
    if (stream.firstElementChild) observer.observe(stream.firstElementChild);
    const abort = new AbortController();
    stream.addEventListener("scroll", schedule, { passive: true, signal: abort.signal });
    for (const name of ["wheel", "pointerdown", "keydown"]) {
      stream.addEventListener(name, release, { passive: true, signal: abort.signal });
    }
    schedule();
    return () => {
      abort.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [visible, newer]);
  return [current, (id?: string) => { clicked.current = id; setCurrent(id); }] as const;
}

export function ConversationOutline({ messages, history, newer, earlier, busy, jump }: OutlineProps) {
  const visible = useMemo(() => prompts(messages), [messages]);
  const [current, select] = useCurrentPrompt(visible, newer);
  const first = messages[0].id;
  const [extra, setExtra] = useState<{ before: string; rows: Question[]; cursors: string[]; more: boolean }>();
  const previous = extra?.before === first ? extra : undefined;
  const rows = previous?.rows.length ? previous.rows : visible;
  const canReadMore = history && (previous?.more ?? true);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    setLoading(false);
    setFailed(false);
    setExtra(undefined);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [first]);
  const readEarlier = async (direction: "older" | "newer" | "latest" = "older") => {
    if (request.current || (direction === "older" && !canReadMore)) return;
    // Only one previous page of labels is retained. Going back through the
    // index reuses opaque visible message IDs, not cached private text.
    const cursors = direction === "latest" ? [first] : direction === "newer" ? previous?.cursors.slice(0, -1) ?? [] :
      [...(previous?.cursors ?? []), previous?.rows[0]?.id ?? first];
    const before = cursors.at(-1);
    if (!before) { setExtra(undefined); return; }
    const controller = request.current = new AbortController();
    setLoading(true);
    setFailed(false);
    try {
      const result = await earlier(before, controller.signal);
      if (controller.signal.aborted) return;
      setExtra({ before: first, rows: result.questions, cursors, more: result.more });
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  };
  // A string of member replies may fill the entire visible window. Fetch one
  // batch in that case only, not on every workspace refresh or scroll event.
  useEffect(() => {
    if (!visible.length && history) void readEarlier();
  }, [first, visible.length, history]);
  const startingPage = previous && !visible.length && previous.cursors.length === 1;
  const active = current ?? (startingPage ? previous.rows.at(-1)?.id : undefined);
  useLayoutEffect(() => {
    const pane = list.current;
    if (!pane) return;
    const row = pane.querySelector<HTMLElement>('[aria-current="location"]');
    if (!row) { pane.scrollTop = pane.scrollHeight; return; }
    if (row.offsetTop < pane.scrollTop) pane.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > pane.scrollTop + pane.clientHeight) {
      pane.scrollTop = row.offsetTop + row.offsetHeight - pane.clientHeight;
    }
  }, [active, previous, first]);
  if (!rows.length && !loading && !failed) return null;
  const canBack = previous && !startingPage && !!previous.rows.length;
  const showLatest = newer || canBack || (visible.length > 0 && active !== visible.at(-1)?.id);
  return (
    <section className="inspector-card question-outline" aria-label="对话目录">
      <header className="inspector-card-head">
        <h2 className="inspector-card-title">对话目录</h2>
        {canReadMore && <button type="button" className="inspector-link-btn" disabled={loading || busy}
          onClick={() => void readEarlier()} aria-label="查看更早的提问">{loading ? "读取中…" : "更早"}</button>}
        {canBack && <button type="button" className="inspector-link-btn" disabled={loading || busy}
          onClick={() => void readEarlier("newer")} aria-label="返回较新的提问">较新</button>}
        {!!showLatest && <button type="button" className="inspector-link-btn" disabled={loading} onClick={() => {
          if (visible.length || newer) setExtra(undefined);
          else if (canBack) void readEarlier("latest");
          select(newer ? undefined : visible.at(-1)?.id);
          jump();
          if (list.current) list.current.scrollTop = list.current.scrollHeight;
        }}>最新</button>}
      </header>
      {failed && <span role="alert" className="at-warning">无法读取更早的提问，请重试。</span>}
      <div className="question-list" ref={list} onKeyDown={event => {
        const row = event.target as HTMLButtonElement;
        const next = event.key === "ArrowUp" ? row.previousElementSibling :
          event.key === "ArrowDown" ? row.nextElementSibling : undefined;
        if (next instanceof HTMLButtonElement) { event.preventDefault(); next.focus(); }
      }}>
        {rows.map(row => <button type="button" key={row.id} disabled={busy}
          aria-current={row.id === active ? "location" : undefined}
          aria-label={"定位提问 " + (row.private ? "私密 " : "") + row.label} title={row.label}
          onClick={() => { select(row.id); jump(row.id); }}>
          {row.private && <span className="question-private" aria-hidden="true">私密</span>}
          <span>{row.label}</span>
        </button>)}
      </div>
    </section>
  );
}
