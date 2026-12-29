import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { questionLabel, questionText, type Question } from "../../../../packages/contracts/question.ts";
import type { Message } from "../types.ts";
import { CloseIcon, SearchIcon } from "./Icons.tsx";
import { useConversationOverlay } from "./useConversationOverlay.ts";

export interface QuestionHistory {
  conversationId: string;
  latest: Message[];
  more: boolean;
  earlier: (before: string | undefined, signal: AbortSignal, query?: string) => Promise<{ questions: Question[]; more: boolean }>;
  readMessage: (id: string, signal: AbortSignal) => Promise<Message>;
}

function eligible(message: Message, conversationId: string) {
  return (message.conversationId ?? "default") === conversationId && !message.audience?.length &&
    !message.roleId && !message.source && !message.progress && /^(owner|user)$/i.test(message.author.trim());
}

type QuestionPage = { rows: Question[]; before?: string; failed?: boolean };

// The timeline may be anchored in old history. Start with the latest server
// page, and freeze its ordering so a live update can't change what Enter means.
function latestPage({ latest, conversationId, more }: QuestionHistory): QuestionPage {
  const rows = latest.flatMap(m => {
    const label = eligible(m, conversationId) && questionLabel(m.body);
    return label ? [{ id: m.id, label, private: false }] : [];
  }).reverse();
  return { rows, before: more ? latest[0]?.id : undefined };
}

export function QuestionPicker({ history, insert, close: onClose }: {
  history: QuestionHistory; insert: (text: string, dismiss: () => void) => boolean; close: () => void;
}) {
  useConversationOverlay();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const listId = useId();
  const [initial] = useState(() => latestPage(history));
  const [term, setTerm] = useState("");
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<QuestionPage>();
  const [index, setIndex] = useState(0);
  const [reading, setReading] = useState<string>();
  const [failed, setFailed] = useState(false);
  const read = useRef<AbortController | null>(null);
  const submit = useRef<(() => void) | null>(null);
  const query = term.trim();
  const match = query ? new RegExp("(" + query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&") + ")", "iu") : undefined;
  const rows = page?.rows ?? [];
  const selected = rows[index];
  function close() {
    dialog.current?.close();
    onClose();
  }

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    input.current?.focus();
    return () => { read.current?.abort(); el.close(); };
  }, []);
  useLayoutEffect(() => {
    if (!index) document.getElementById(listId)?.scrollTo(0, 0);
    else document.getElementById(listId + index)?.scrollIntoView({ block: "nearest" });
  }, [listId, index, page]);

  const choose = async (id: string) => {
    if (read.current || composing.current) return;
    const controller = read.current = new AbortController();
    setReading(id);
    setFailed(false);
    try {
      // Read the exact source again. Labels are abbreviated, and an earlier
      // result may no longer be visible or eligible in the current project.
      const message = await history.readMessage(id, controller.signal);
      if (controller.signal.aborted) return;
      const text = eligible(message, history.conversationId) && questionText(message.body);
      if (!text || !insert(text, close)) setFailed(true);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) { read.current = null; setReading(undefined); }
    }
  };

  const actions = useRef({ earlier: history.earlier, choose });
  actions.current = { earlier: history.earlier, choose };
  useLayoutEffect(() => {
    if (!query && !cursors.length && (initial.rows.length || !initial.before)) {
      setPage(initial);
      return;
    }
    const before = cursors.at(-1) ?? (!query ? initial.before : undefined);
    const controller = new AbortController();
    let started = false, accept = false;
    const load = async () => {
      if (started) return;
      started = true;
      try {
        const result = await actions.current.earlier(before, controller.signal, query || undefined);
        if (controller.signal.aborted) return;
        const rows = result.questions.filter(q => !q.private).reverse();
        setPage({ rows, before: result.more ? result.questions[0]?.id : undefined });
        if (accept && rows.length) void actions.current.choose(rows[0].id);
      } catch {
        if (!controller.signal.aborted) setPage({ rows: [], failed: true });
      }
    };
    const timer = setTimeout(load, query && !cursors.length ? 160 : 0);
    submit.current = () => { accept = true; clearTimeout(timer); void load(); };
    return () => { submit.current = null; clearTimeout(timer); controller.abort(); };
  }, [query, cursors, initial]);

  const changePage = (next: string[]) => {
    read.current?.abort();
    read.current = null;
    setReading(undefined);
    setFailed(false);
    setIndex(0);
    setPage(undefined);
    setCursors(next);
    input.current?.focus();
  };

  return createPortal(<dialog ref={dialog} className="question-picker" data-chat-overlay="reuse" aria-label="复用提问"
    onCancel={e => { e.preventDefault(); if (!composing.current) close(); }}
    onClick={e => { if (e.target === e.currentTarget) close(); }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.keyCode === 229 || composing.current) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (!e.repeat) close();
      } else if (e.target === input.current && e.key === "Enter") {
        e.preventDefault();
        if (e.repeat || reading) return;
        if (selected) void choose(selected.id);
        else submit.current?.();
      } else if (e.target === input.current && rows.length && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        if (!reading) setIndex((index + (e.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length);
      }
    }}>
    <div className="question-picker-query">
      <SearchIcon size={17} />
      <input ref={input} role="combobox" placeholder="查找我的提问…" aria-label="查找我的提问" autoComplete="off"
        aria-controls={listId} aria-expanded="true" aria-autocomplete="list" maxLength={256}
        aria-activedescendant={selected && listId + index}
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
        value={term} onChange={event => { setTerm(event.target.value); changePage([]); }} />
      <button type="button" className="btn btn-ghost icon-only" aria-label="关闭" title="关闭 (Esc)" onClick={close}><CloseIcon size={16} /></button>
    </div>
    <div id={listId} role="listbox" aria-label="我的提问" aria-busy={!page || !!reading}>
      {rows.map((row, i) => <div key={row.id} role="option" id={listId + i} aria-label={row.label}
        aria-selected={reading ? reading === row.id : i === index}
        onMouseDown={e => e.preventDefault()} onClick={() => { setIndex(i); void choose(row.id); }}>
        <span>{match ? row.label.split(match).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part) : row.label}</span>
        <span aria-hidden="true">{reading === row.id ? "读取中" : "插入"}</span>
      </div>)}
    </div>
    {!page ? <p role="status">正在查找…</p> : page.failed ?
      <p role="alert">无法加载提问。<button type="button" onClick={() => changePage([...cursors])}>重试</button></p>
      : !rows.length && <p role="status">{query ? "没有匹配的公开提问" : "本页没有可复用的提问"}</p>}
    {failed && <p role="alert">未能插入，原稿已保留。请重新选择。</p>}
    {(!!cursors.length || page?.before) && <div className="question-picker-pages">
      {!!cursors.length && <button type="button" onClick={() => changePage(cursors.slice(0, -1))}>较新提问</button>}
      {page?.before && <button type="button" onClick={() => changePage([...cursors, page.before!])}>更早提问</button>}
    </div>}
  </dialog>, document.body);
}
