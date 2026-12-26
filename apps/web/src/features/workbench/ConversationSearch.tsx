import { useEffect, useRef, useState } from "react";
import { highlightMessage } from "./messageHighlight.ts";
import type { Message } from "../../types.ts";
import { CloseIcon } from "../../components/Icons.tsx";
import type { TimelinePaging } from "../../workspace/useTimelineWindow.ts";

interface SearchProps {
  initial?: { id: string; query: string };
  messages: Message[];
  total?: number;
  search?: (query: string, signal: AbortSignal) => Promise<string[]>;
  reveal: TimelinePaging["reveal"];
  markOrigin: () => void;
  close: () => void;
}

export function ConversationSearch({ initial, messages, total, search, reveal, close, markOrigin }: SearchProps) {
  const [term, setTerm] = useState(initial?.query ?? "");
  const [target, setTarget] = useState(initial?.id);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const [results, setResults] = useState<{ query: string; ids: string[]; failed?: boolean }>();
  const actions = useRef({ search, reveal, close });
  actions.current = { search, reveal, close };
  const query = term.trim();
  const needle = query.toLocaleLowerCase();
  const remote = !!search;
  const pending = remote && !!query && results?.query !== query;
  const ids = !query || pending ? [] : remote ? results?.ids ?? [] :
    messages.filter(m => m.body.toLocaleLowerCase().includes(needle) ||
      m.attachments?.some(file => file.name.toLocaleLowerCase().includes(needle))).map(m => m.id);
  const selected = target ? ids.indexOf(target) : index < ids.length ? index : 0;
  const current = ids[selected];
  const inWindow = messages.some(m => m.id === current);
  const visited = useRef(false);
  useEffect(() => {
    // Treat successive matches as one excursion. No match means no movement.
    if (current && !visited.current) {
      visited.current = true;
      markOrigin();
    }
  }, [current, markOrigin]);

  useEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  useEffect(() => {
    // A preview returns focus to its attachment button. Let the next Escape
    // exit find without intercepting the preview, project search or drafts.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat ||
          !input.current?.getClientRects().length ||
          document.querySelector('dialog[open], [aria-modal="true"], .msg-selection-quote')) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target !== input.current && (target.isContentEditable ||
          target.closest('input, textarea, select, form, [role="textbox"], [role="menu"]'))) return;
      if (target !== document.body && !target.closest(".at-search, .stream-scroll")) return;
      event.preventDefault();
      actions.current.close();
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, []);
  useEffect(() => {
    if (!query || !remote) {
      setResults(undefined);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const ids = await actions.current.search?.(query, controller.signal);
        if (!controller.signal.aborted && ids) setResults({ query, ids });
      } catch {
        if (!controller.signal.aborted) setResults({ query, ids: [], failed: true });
      }
    }, target ? 0 : 160);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [query, remote, total]);

  useEffect(() => {
    if (!current || inWindow) return;
    const controller = new AbortController();
    void actions.current.reveal(current, controller.signal);
    return () => controller.abort();
    // Only navigate for a newly selected result, not when the reader manually loads other pages.
  }, [current]);
  // Code blocks in a newly mounted page register in their layout effects.
  useEffect(() => {
    if (!current || !inWindow) return;
    const el = document.querySelector<HTMLElement>('[data-entry-id="msg:' + CSS.escape(current) + '"]');
    if (el) return highlightMessage(el, query);
  }, [current, inWindow, query]);

  const advance = (n: number) => {
    if (!ids.length) return;
    setTarget(undefined);
    if (ids.length === 1 && !inWindow) void reveal(ids[0]);
    setIndex(selected < 0 ? 0 : (selected + n + ids.length) % ids.length);
  };
  return <div className="at-search" role="search" aria-label="搜索当前对话">
    <input className="ctrl" type="search" aria-label="消息关键词" ref={input} placeholder="查找当前对话中的消息" value={term}
      onChange={e => { setTarget(undefined); setIndex(0); setTerm(e.target.value); }} onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") { e.preventDefault(); advance(e.shiftKey ? -1 : 1); }
      }}/>
    <span aria-live="polite">{pending ? "查找中" : results?.failed ? "查找失败" :
      selected < 0 ? "消息不可用" : (ids.length ? selected + 1 : 0) + "/" + ids.length}</span>
    <button type="button" className="btn btn-ghost" disabled={!ids.length} aria-label="上一条匹配消息" onClick={() => advance(-1)}>↑</button>
    <button type="button" className="btn btn-ghost" disabled={!ids.length} aria-label="下一条匹配消息" onClick={() => advance(1)}>↓</button>
    <button type="button" className="btn btn-ghost" aria-label="关闭查找" onClick={close}><CloseIcon/></button>
  </div>;
}
