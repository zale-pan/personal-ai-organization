import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { questionLabel, type Question } from "../../../../packages/contracts/question.ts";
import type { Message } from "../types.ts";
import { CloseIcon, SearchIcon } from "./Icons.tsx";
import "./ConversationOutline.css";

export interface OutlineProps {
  scope: string;
  messages: Message[];
  history: boolean;
  newer: boolean;
  busy: boolean;
  jump: (id?: string) => void;
  earlier: (before: string | undefined, signal: AbortSignal, question?: string) => Promise<{ questions: Question[]; more: boolean }>;
}

export function prompts(messages: Message[]) {
  return messages.flatMap(m => {
    if (m.roleId || m.source || !/^(owner|user)$/i.test(m.author.trim())) return [];
    const label = questionLabel(m.body);
    return label ? [{ id: m.id, label, private: !!m.audience?.length }] : [];
  });
}

// Keep just one page of matches. Clearing the field restores the original
// index, including any earlier page opened by the reader.
function useQuestionFilter(earlier: OutlineProps["earlier"], navigate: (id: string) => void) {
  const [term, setTerm] = useState<string>();
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<{ questions: Question[]; more: boolean; failed?: boolean }>();
  const query = term?.trim();
  const actions = useRef({ earlier, navigate });
  actions.current = { earlier, navigate };
  const submit = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    let started = false;
    let jump = false;
    const run = async () => {
      if (started) return;
      started = true;
      try {
        const result = await actions.current.earlier(cursors.at(-1), controller.signal, query);
        if (controller.signal.aborted) return;
        setPage(result);
        const latest = result.questions.at(-1);
        if (jump && latest) actions.current.navigate(latest.id);
      } catch {
        if (!controller.signal.aborted) setPage({ questions: [], more: false, failed: true });
      }
    };
    const timer = setTimeout(run, cursors.length ? 0 : 180);
    // Enter flushes the debounce or joins an in-flight read. Editing, Esc
    // or leaving the scope cancels both the read and any scheduled jump.
    submit.current = () => { jump = true; clearTimeout(timer); void run(); };
    return () => { submit.current = undefined; controller.abort(); clearTimeout(timer); };
  }, [query, cursors]);
  const changePage = (next: string[]) => { setPage(undefined); setCursors(next); };
  const before = page?.questions[0]?.id;
  return {
    term, query, page,
    submit: () => {
      const latest = page?.questions.at(-1);
      if (latest) navigate(latest.id);
      else if (!page) submit.current?.();
    },
    edit: (value?: string) => { setTerm(value); changePage([]); },
    retry: () => changePage([...cursors]),
    older: before && page?.more ? () => changePage([...cursors, before]) : undefined,
    newer: cursors.length ? () => changePage(cursors.slice(0, -1)) : undefined,
  };
}

function matchLabel(label: string, pattern?: RegExp) {
  const hit = pattern?.exec(label);
  if (!hit) return label;
  return <>{label.slice(0, hit.index)}<mark>{hit[0]}</mark>{label.slice(hit.index + hit[0].length)}</>;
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
    const rows = [...stream.querySelectorAll<HTMLElement>("[data-entry-id]")];
    const entries = rows.filter(el => byId.has(el.dataset.entryId!));
    const newestFirst = [...entries].reverse();
    let frame = 0;
    function update() {
      frame = 0;
      if (!stream || !stream.clientHeight) return;
      const area = stream.getBoundingClientRect();
      // Find centers the match. Preserve its question after Escape or
      // reopening the outline until the user resumes manual scrolling.
      const match = stream.dataset.readingMatch;
      const hit = match && rows.find(row => row.dataset.entryId === match);
      if (hit && hit.getBoundingClientRect().bottom > area.top && hit.getBoundingClientRect().top < area.bottom) {
        const prompt = newestFirst.find(row => row === hit || row.compareDocumentPosition(hit) & Node.DOCUMENT_POSITION_FOLLOWING);
        if (prompt) { setCurrent(prompt.dataset.entryId?.slice(4)); return; }
      }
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
  const navigate = (id: string) => {
    if (busy) return;
    select(id);
    jump(id);
  };
  const filter = useQuestionFilter(earlier, navigate);
  const pattern = filter.query ? new RegExp(filter.query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "iu") : undefined;
  const open = filter.term !== undefined;
  const trigger = useRef<HTMLButtonElement>(null);
  const closeFilter = () => {
    filter.edit();
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  const [extra, setExtra] = useState<{ before: string; rows: Question[]; cursors: string[]; more: boolean }>();
  const previous = extra?.before === first ? extra : undefined;
  const rows = filter.query ? filter.page?.questions ?? [] : previous?.rows.length ? previous.rows : visible;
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
      // If the next page emptied in the meantime, don't discard the page
      // the reader was looking at or their route back to the newer labels.
      setExtra(direction === "older" && !result.questions.length && previous
        ? { ...previous, more: false }
        : { before: first, rows: result.questions, cursors, more: result.more });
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
    const follow = () => {
      if (row.offsetTop < pane.scrollTop) pane.scrollTop = row.offsetTop;
      else if (row.offsetTop + row.offsetHeight > pane.scrollTop + pane.clientHeight) {
        pane.scrollTop = row.offsetTop + row.offsetHeight - pane.clientHeight;
      }
    };
    follow();
    // Expanding the task above the outline shrinks this pane without changing
    // the active question. Keep that question visible unless the reader has
    // independently scrolled the outline to look for something else.
    let height = pane.clientHeight;
    const observer = new ResizeObserver(() => {
      const previousHeight = height;
      height = pane.clientHeight;
      if (height < previousHeight && row.offsetTop >= pane.scrollTop &&
          row.offsetTop + row.offsetHeight <= pane.scrollTop + previousHeight + 1) follow();
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [active, previous, first, open, filter.page]);
  if (!open && !rows.length && !loading && !failed) return null;
  const canBack = previous && !startingPage && !!previous.rows.length;
  const showLatest = newer || canBack || (visible.length > 0 && active !== visible.at(-1)?.id);
  return (
    <section className="inspector-card question-outline" aria-label="对话目录" onKeyDown={e => {
      if (open && e.key === "Escape" && !e.nativeEvent.isComposing) {
        e.preventDefault(); e.stopPropagation(); closeFilter();
      }
    }}>
      {open ? <header className="inspector-card-head question-search">
        <input className="ctrl" role="searchbox" autoFocus placeholder="查找提问" aria-label="查找提问"
          maxLength={256} value={filter.term} onChange={e => filter.edit(e.target.value)} onKeyDown={e => {
            if (e.nativeEvent.isComposing || busy) return;
            if (e.key === "Enter" && filter.query) {
              e.preventDefault();
              filter.submit();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              list.current?.querySelector<HTMLButtonElement>("button:last-child")?.focus();
            }
          }} />
        {filter.older && <button type="button" className="inspector-link-btn" onClick={filter.older}
          aria-label="查看更早的匹配提问">更早</button>}
        {filter.newer && <button type="button" className="inspector-link-btn" onClick={filter.newer}
          aria-label="返回较新的匹配提问">较新</button>}
        <button className="inspector-link-btn question-search-toggle" type="button" onClick={closeFilter}
          aria-label="关闭提问查找" title="关闭提问查找 (Esc)"><CloseIcon /></button>
      </header> : <header className="inspector-card-head">
        <h2 className="inspector-card-title">对话目录</h2>
        <button ref={trigger} type="button" className="inspector-link-btn question-search-toggle"
          onClick={() => filter.edit("")} title="查找提问" aria-label="查找提问"><SearchIcon size={15} /></button>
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
      </header>}
      {filter.query && !rows.length ? <div className="question-search-status" role="status">
        {!filter.page ? "查找中…" : filter.page.failed ? <>
          查找失败，<button className="inspector-link-btn" type="button" onClick={filter.retry}>重试</button>
        </> : "未找到相关提问"}
      </div> : !filter.query && failed && <span role="alert" className="at-warning">无法读取更早的提问，请重试。</span>}
      <div className="question-list" ref={list} onKeyDown={event => {
        const row = event.target as HTMLButtonElement;
        const next = event.key === "ArrowUp" ? row.previousElementSibling :
          event.key === "ArrowDown" ? row.nextElementSibling : undefined;
        if (next instanceof HTMLButtonElement) { event.preventDefault(); next.focus(); }
      }}>
        {rows.map(row => <button type="button" key={row.id} disabled={busy}
          aria-current={row.id === active ? "location" : undefined}
          aria-label={"定位提问 " + (row.private ? "私密 " : "") + row.label} title={row.label}
          onClick={() => navigate(row.id)}>
          {row.private && <span className="question-private" aria-hidden="true">私密</span>}
          <span>{matchLabel(row.label, pattern)}</span>
        </button>)}
      </div>
    </section>
  );
}
