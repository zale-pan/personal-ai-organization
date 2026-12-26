import { useLayoutEffect, useRef, useState } from "react";
import { Lexer, type MarkedToken, type Token } from "marked";
import { isFileSubmission } from "../../../../packages/contracts/handoff.ts";
import type { Message, MessagePage, Role } from "../types.ts";
import { CloseIcon } from "./Icons.tsx";
import { roleToneClass } from "../role-tone.ts";
import "./TaskMessages.css";

type Page = { messages: Message[]; messagePage: MessagePage };

// Use the chat parser so a literal #, ** or backtick inside code stays intact.
function replyExcerpt(text: string) {
  const inline = (items: Token[]): string => (items as MarkedToken[]).map(token => {
    if (token.type === "strong") return inline(token.tokens);
    if (token.type === "codespan") return token.text;
    return token.raw;
  }).join("");
  try {
    return (Lexer.lex(text) as MarkedToken[]).map(block =>
      block.type === "paragraph" || (block.type === "heading" && /^ {0,3}#{1,6}\s/.test(block.raw))
        ? inline(block.tokens) : block.raw,
    ).join(" ");
  } catch { return text; }
}

function preview(message: Message) {
  if (isFileSubmission(message.body)) return "文件提交";
  if (message.body.startsWith("[方案评审] ")) return message.body.split("\n", 1)[0];
  const text = message.body.slice(0, 300);
  const excerpt = message.roleId && !/^(owner|user|system)$/i.test(message.author) ? replyExcerpt(text) : text;
  return excerpt.replace(/\s+/g, " ").trim() || message.attachments[0]?.name || "附件";
}

const time = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

// The timeline stays unfiltered. Keep one page of visible messages and fetch
// earlier pages only on demand; choosing a result uses the same jump as the outline.
export function TaskMessages({ taskId, label, read, roles, jump, onClose, busy }: {
  taskId: string; label: string; roles: Role[]; busy: boolean;
  read: (taskId: string, signal: AbortSignal, before?: string) => Promise<Page>;
  jump: (id: string) => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const load = useRef(read);
  load.current = read;
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<Page | null>();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    const request = new AbortController();
    setPage(undefined);
    void load.current(taskId, request.signal, cursors.at(-1)).then(
      result => { if (!request.signal.aborted) setPage(result); },
      () => { if (!request.signal.aborted) setPage(null); },
    );
    return () => request.abort();
  }, [taskId, cursors]);
  const before = page?.messagePage.hasMore && page.messages[0]?.id;
  const close = () => { dialog.current?.close(); onClose(); };
  return <dialog ref={dialog} className="task-messages" aria-label={"本任务消息 · " + label}
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => { if (event.target === event.currentTarget) close(); }}
      onKeyDown={event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".task-message")];
        if (!items.length) return;
        event.preventDefault();
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "ArrowDown") items[Math.min(index + 1, items.length - 1)].focus();
        else items[index < 0 ? items.length - 1 : Math.max(index - 1, 0)].focus();
      }}>
    <header>
      <strong title={label}>{label}</strong>
      {!!cursors.length && <button type="button" className="btn btn-ghost btn-xs"
        onClick={() => setCursors(cursors.slice(0, -1))}>较新</button>}
      {before && <button type="button" className="btn btn-ghost btn-xs"
        onClick={() => setCursors([...cursors, before])}>更早</button>}
      <button type="button" className="header-action-btn icon-only" aria-label="关闭任务消息"
        onClick={close}><CloseIcon /></button>
    </header>
    {!page?.messages.length ? <div role="status">
      {page === null ? <>读取失败，<button className="btn btn-ghost btn-xs"
        onClick={() => setCursors([...cursors])}>重试</button></> :
        page ? "当前对话没有相关消息" : "正在查找…"}
    </div> : <div className="task-messages-list">
      {[...page.messages].reverse().map(message => {
        const mine = /^(owner|user)$/i.test(message.author);
        const system = message.author.toLowerCase() === "system";
        const speaker = mine ? "我" : system ? "系统" :
          roles.find(role => role.id === message.roleId)?.name ?? message.author;
        const identity = !mine && !system && message.roleId
          ? "role-identity " + roleToneClass(message.roleId, roles) : undefined;
        const stamp = Date.parse(message.createdAt ?? "");
        return <button key={message.id} type="button" className="task-message" disabled={busy}
          onClick={() => { close(); jump(message.id); }}>
          <span><strong className={identity}>{speaker}</strong>{!!message.audience?.length && <span>私密</span>}
            {Number.isFinite(stamp) && <time dateTime={message.createdAt}>{time.format(stamp)}</time>}
          </span>
          <span>{preview(message)}</span>
        </button>;
      })}
    </div>}
  </dialog>;
}
