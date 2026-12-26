import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Lexer, type MarkedToken, type Token } from "marked";
import { isFileSubmission } from "../../../../packages/contracts/handoff.ts";
import type { Message, MessagePage, Role } from "../types.ts";
import { CloseIcon, PaperclipIcon, SearchIcon } from "./Icons.tsx";
import { roleToneClass } from "../role-tone.ts";
import "./TaskMessages.css";

type Page = { messages: Message[]; messagePage: MessagePage };

// Use the chat parser so a literal #, ** or backtick inside code stays intact.
function replyExcerpt(text: string, query?: string) {
  const inline = (items: Token[]): string => (items as MarkedToken[]).map(token => {
    if (token.type === "strong" || token.type === "em" || token.type === "del") return inline(token.tokens);
    if (token.type === "codespan") return token.text;
    return token.raw;
  }).join("");
  try {
    const blocks = Lexer.lex(text) as MarkedToken[];
    const render = (block: MarkedToken) =>
      block.type === "paragraph" || (block.type === "heading" && /^ {0,3}#{1,6}\s/.test(block.raw))
        ? inline(block.tokens) : block.raw;
    if (query) {
      const needle = query.toLocaleLowerCase();
      const block = blocks.find(item => item.raw.toLocaleLowerCase().includes(needle));
      if (!block) return text;
      const visible = render(block);
      return visible.toLocaleLowerCase().includes(needle) ? visible : block.raw;
    }
    return blocks.map(render).join(" ");
  } catch { return text; }
}

// Slice around the actual match before rendering. The visible portion of a
// long reply (or a filename with a long prefix) need not contain the hit.
function excerpt(text: string, query: string, prefix = 15) {
  const folded = text.toLocaleLowerCase();
  const needle = query.toLocaleLowerCase();
  const at = folded.indexOf(needle);
  if (at < 0) return null;
  let start = at, end = at + needle.length;
  if (folded.length !== text.length) {
    // Some case mappings expand a character. Translate folded offsets back
    // to the original string instead of changing or splitting the source.
    let i = 0, offset = 0;
    for (const char of text) {
      if (offset <= at) start = i;
      offset += char.toLocaleLowerCase().length;
      i += char.length;
      if (offset >= at + needle.length) { end = i; break; }
    }
  }
  const line = text.lastIndexOf("\n", start - 1) + 1;
  let left = Math.max(line, start - prefix);
  if (left > line) {
    const boundary = /[。！？!?]\s*|\.\s+/.exec(text.slice(left, start));
    if (boundary) left += boundary.index + boundary[0].length;
  }
  const nextLine = text.indexOf("\n", end);
  const tail = nextLine < 0 ? text.length : nextLine;
  let right = Math.min(tail, end + 56);
  if (right < tail) {
    const boundary = /[。！？!?]|\.(?=\s)/.exec(text.slice(end, right));
    if (boundary) right = end + boundary.index + 1;
  }
  const truncated = left > line && !/[。！？!?.]\s*$/.test(text.slice(line, left));
  return <>{truncated ? "…" : ""}{text.slice(left, start)}<mark>{text.slice(start, end)}</mark>
    {text.slice(end, right)}{right < tail && !/[。！？!?.]$/.test(text.slice(0, right)) ? "…" : ""}</>;
}

function preview(message: Message, query: string) {
  const submission = isFileSubmission(message.body);
  const body = submission ? "" : message.body.startsWith("[方案评审] ") ? message.body.split("\n", 1)[0] : message.body;
  const agent = message.roleId && !/^(owner|user|system)$/i.test(message.author);
  if (query) {
    const match = excerpt(agent ? replyExcerpt(body, query) : body, query);
    if (match) return match;
    for (const attachment of message.attachments ?? []) {
      const name = excerpt(attachment.name, query, 8);
      if (name) return <><PaperclipIcon size={14} /> {name}</>;
    }
  }
  if (submission) return "文件提交";
  const text = body.slice(0, 300);
  const summary = agent ? replyExcerpt(text) : text;
  return summary.replace(/\s+/g, " ").trim() || message.attachments[0]?.name || "附件";
}

const time = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

// The timeline stays unfiltered. Keep one page of visible messages and fetch
// earlier pages only on demand; choosing a result uses the same jump as the outline.
export function TaskMessages({ taskId, label, read, roles, jump, onClose, busy }: {
  taskId: string; label: string; roles: Role[]; busy: boolean;
  read: (taskId: string, signal: AbortSignal, before?: string, query?: string) => Promise<Page>;
  jump: (id: string, query?: string) => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [term, setTerm] = useState("");
  const [composing, setComposing] = useState(false);
  const query = term.trim();
  const load = useRef(read);
  load.current = read;
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<(Page & { query: string }) | null>();
  const entries = useMemo(() => page?.messages.map(message => ({
    message, summary: preview(message, page.query),
  })).reverse(), [page]);
  const flush = useRef<(() => void) | undefined>(undefined);
  const enterPending = useRef(false);
  const change = (value: string) => {
    enterPending.current = false;
    setTerm(value);
    if (cursors.length) setCursors([]);
  };
  const clear = () => { change(""); input.current?.focus(); };
  const move = (next: string[]) => { enterPending.current = false; setCursors(next); input.current?.focus(); };
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    input.current?.focus({ preventScroll: true });
    const find = (event: KeyboardEvent) => {
      if (!element.open || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
          !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      event.stopPropagation();
      enterPending.current = false;
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener("keydown", find, true);
    return () => { window.removeEventListener("keydown", find, true); element.close(); };
  }, []);
  useLayoutEffect(() => {
    setPage(undefined);
    if (composing) return;
    const request = new AbortController();
    const run = () => void load.current(taskId, request.signal, cursors.at(-1), query).then(
      result => { if (!request.signal.aborted) setPage({ ...result, query }); },
      () => { if (!request.signal.aborted) setPage(null); },
    );
    if (query && !cursors.length) {
      const timer = setTimeout(() => flush.current?.(), 160);
      flush.current = () => { clearTimeout(timer); flush.current = undefined; run(); };
      return () => { clearTimeout(timer); flush.current = undefined; request.abort(); };
    }
    run();
    return () => request.abort();
  }, [taskId, query, composing, cursors]);
  const before = page?.messagePage.hasMore && page.messages[0]?.id;
  const close = () => { enterPending.current = false; dialog.current?.close(); onClose(); };
  useLayoutEffect(() => {
    if (page === undefined || !enterPending.current) return;
    enterPending.current = false;
    const latest = page?.messages.at(-1);
    if (latest && !busy && !composing && document.activeElement === input.current) {
      close();
      jump(latest.id, query);
    }
  }, [page]);
  return <dialog ref={dialog} className="task-messages" aria-label={"本任务消息 · " + label}
      onCancel={event => { event.preventDefault(); if (!composing) term ? clear() : close(); }}
      onClick={event => { if (event.target === event.currentTarget) close(); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || composing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (!event.repeat) term ? clear() : close();
          return;
        }
        if (event.key === "Enter" && event.target === input.current) {
          event.preventDefault();
          if (event.repeat || busy) return;
          const latest = page?.messages.at(-1);
          if (latest) { close(); jump(latest.id, query); }
          else if (page === undefined) { enterPending.current = true; flush.current?.(); }
          return;
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".task-message")];
        if (!items.length) return;
        event.preventDefault();
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "ArrowDown") items[Math.min(index + 1, items.length - 1)].focus();
        else if (index === 0) input.current?.focus();
        else items[index < 0 ? items.length - 1 : index - 1].focus();
      }}>
    <header>
      <strong title={label}>{label}</strong>
      {!!cursors.length && <button type="button" className="btn btn-ghost btn-xs"
        onClick={() => move(cursors.slice(0, -1))}>较新</button>}
      {before && <button type="button" className="btn btn-ghost btn-xs"
        onClick={() => move([...cursors, before])}>更早</button>}
      <button type="button" className="header-action-btn icon-only" aria-label="关闭任务消息"
        onClick={close}><CloseIcon /></button>
    </header>
    <div className="task-messages-search">
      <SearchIcon size={16} />
      <input ref={input} type="search" aria-label="搜索本任务消息" placeholder="搜索本任务消息"
        autoComplete="off" value={term} maxLength={256} onChange={event => change(event.currentTarget.value)}
        onBlur={() => { enterPending.current = false; }}
        onCompositionStart={() => { enterPending.current = false; setComposing(true); }}
        onCompositionEnd={event => { change(event.currentTarget.value); setComposing(false); }}/>
      {term && <button type="button" className="header-action-btn icon-only" aria-label="清空搜索"
        onClick={clear}><CloseIcon size={14} /></button>}
    </div>
    {!entries?.length ? <div role="status">
      {page === null ? <>读取失败，<button className="btn btn-ghost btn-xs"
        onClick={() => move([...cursors])}>重试</button></> :
        page ? query ? "没有匹配的消息" : "当前对话没有相关消息" : "正在查找…"}
    </div> : <div className="task-messages-list">
      {entries.map(({ message, summary }) => {
        const mine = /^(owner|user)$/i.test(message.author);
        const system = message.author.toLowerCase() === "system";
        const speaker = mine ? "我" : system ? "系统" :
          roles.find(role => role.id === message.roleId)?.name ?? message.author;
        const identity = !mine && !system && message.roleId
          ? "role-identity " + roleToneClass(message.roleId, roles) : undefined;
        const stamp = Date.parse(message.createdAt ?? "");
        return <button key={message.id} type="button" className="task-message" disabled={busy}
          onClick={() => { close(); jump(message.id, query); }}>
          <span><strong className={identity}>{speaker}</strong>{!!message.audience?.length && <span>私密</span>}
            {Number.isFinite(stamp) && <time dateTime={message.createdAt}>{time.format(stamp)}</time>}
          </span>
          <span>{summary}</span>
        </button>;
      })}
    </div>}
  </dialog>;
}
