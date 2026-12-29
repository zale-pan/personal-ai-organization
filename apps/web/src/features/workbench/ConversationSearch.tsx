import { useEffect, useRef, useState, type RefObject } from "react";
import { findInMessage } from "./messageHighlight.ts";
import type { Message } from "../../types.ts";
import { ChevronDownIcon, CloseIcon } from "../../components/Icons.tsx";
import { formatShortcut, isMacPlatform } from "../../platform.ts";
import type { TimelinePaging } from "../../workspace/useTimelineWindow.ts";

interface SearchProps {
  input: RefObject<HTMLInputElement | null>;
  initial?: { id: string; query: string };
  messages: Message[];
  total?: number;
  search?: (query: string, signal: AbortSignal) => Promise<string[]>;
  reveal: TimelinePaging["reveal"];
  markOrigin: () => void;
  close: () => void;
}

export function ConversationSearch({ input, initial, messages, total, search, reveal, close, markOrigin }: SearchProps) {
  const [term, setTerm] = useState(initial?.query ?? "");
  const [target, setTarget] = useState(initial?.id);
  const [composing, setComposing] = useState(false);
  const [retry, setRetry] = useState(0);
  const [place, setPlace] = useState<{ id: string; query: string; index: number; count: number }>();
  const fromEnd = useRef(false);
  const cursor = useRef<ReturnType<typeof findInMessage> | undefined>(undefined);
  const [results, setResults] = useState<{ query: string; ids: string[]; failed?: boolean }>();
  const actions = useRef({ search, reveal, close });
  actions.current = { search, reveal, close };
  const query = composing ? "" : term.trim();
  const needle = query.toLocaleLowerCase();
  const remote = !!search;
  const pending = remote && !!query && results?.query !== query;
  const ids = !query || pending ? [] : remote ? results?.ids ?? [] :
    messages.filter(m => m.body.toLocaleLowerCase().includes(needle) ||
      m.attachments?.some(file => file.name.toLocaleLowerCase().includes(needle))).map(m => m.id);
  const selected = target ? ids.indexOf(target) : 0;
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
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || composing || event.repeat ||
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
  }, [composing, input]);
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
  }, [current, retry]);
  // Code blocks in a newly mounted page register in their layout effects.
  useEffect(() => {
    if (!current || !inWindow) return;
    const el = document.querySelector<HTMLElement>('[data-entry-id="msg:' + CSS.escape(current) + '"]');
    if (!el) return;
    const view = findInMessage(el, query, fromEnd.current, (index, count) => {
      setPlace({ id: current, query, index, count });
    });
    cursor.current = view;
    return () => {
      cursor.current = undefined;
      view.clear();
    };
  }, [current, inWindow, query]);

  const advance = (n: number, skipMessage = false) => {
    if (!ids.length) return;
    if (!skipMessage && inWindow && cursor.current?.step(n, ids.length === 1)) return;
    fromEnd.current = n < 0 && !skipMessage;
    const next = ids[selected < 0 ? 0 : (selected + n + ids.length) % ids.length];
    if (!inWindow && current === next) setRetry(value => value + 1);
    setTarget(next);
  };
  const change = (value: string) => {
    fromEnd.current = false;
    setTarget(undefined);
    setTerm(value);
  };
  const multiple = inWindow && place && place.id === current && place.query === query && place.count > 1 ? place : null;
  const arrows = (messages: boolean) => {
    const action = (n: number) => {
      input.current?.focus({ preventScroll: true });
      advance(n, messages);
    };
    const prev = messages ? "上一条匹配消息" : "上一处匹配";
    const next = messages ? "下一条匹配消息" : "下一处匹配";
    return <>
      <button type="button" className="btn btn-ghost at-find-up" disabled={!ids.length}
        title={prev + " (" + (messages ? isMacPlatform() ? "⌘⇧Enter" : "Ctrl+Shift+Enter" : "Shift+Enter") + ")"} aria-label={prev}
        onClick={() => action(-1)}><ChevronDownIcon /></button>
      <button type="button" className="btn btn-ghost" disabled={!ids.length}
        title={next + " (" + (messages ? formatShortcut("Enter") : "Enter") + ")"} aria-label={next}
        onClick={() => action(1)}><ChevronDownIcon /></button>
    </>;
  };
  return <div className="at-search" role="search" aria-label="搜索当前对话">
    <input className="ctrl" type="search" aria-label="消息关键词" ref={input} placeholder="查找当前对话中的消息" value={term}
      autoComplete="off" spellCheck={false}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={e => { change(e.currentTarget.value); setComposing(false); }}
      onChange={e => change(e.currentTarget.value)} onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || composing) return;
        if (e.key === "Enter") { e.preventDefault(); advance(e.shiftKey ? -1 : 1, e.ctrlKey || e.metaKey); }
      }}/>
    <span className="at-find-count" aria-live="polite">{!query ? "" : pending ? "查找中" : results?.failed ? "查找失败" :
      selected < 0 ? "消息不可用" : (ids.length ? selected + 1 : 0) + "/" + ids.length + " 条"}</span>
    {multiple && <>
      {ids.length > 1 && arrows(true)}
      <span className="at-find-count at-find-place" aria-live="polite">{multiple.index + 1}/{multiple.count} 处</span>
    </>}
    {arrows(false)}
    <button type="button" className="btn btn-ghost" aria-label="关闭查找" onClick={close}><CloseIcon/></button>
  </div>;
}
