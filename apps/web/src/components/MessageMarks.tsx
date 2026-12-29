import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Lexer, type MarkedToken, type Token } from "marked";
import { isHandoffText } from "../../../../packages/contracts/handoff.ts";
import { questionText } from "../../../../packages/contracts/question.ts";
import { roleToneClass } from "../role-tone.ts";
import type { WorkspaceBinding } from "../types.ts";
import type { TimelineMessage, TimelineRole } from "./ChatTimeline.tsx";
import { CloseIcon } from "./Icons.tsx";
import { useConversationOverlay } from "./useConversationOverlay.ts";
import "./MessageMarks.css";

export type ReadMarkedMessage = (id: string, signal: AbortSignal) => Promise<TimelineMessage>;
type Scope = { workspaceRoot: string; projectId: string; viewer: string; conversationId: string };
type Options = {
  binding?: WorkspaceBinding | null;
  viewer: string;
  conversationId: string | null;
  messages: TimelineMessage[];
  roles: TimelineRole[];
  excluded: Set<string>;
  readMessage?: ReadMarkedMessage;
  jump?: (id: string) => void;
  busy: boolean;
};
const PAGE_SIZE = 6;
const LIMIT = 100;
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const storageKey = (scope: Scope) => "atelier:message-marks:v1:" + JSON.stringify(scope);

async function readIds(scope: Scope): Promise<string[]> {
  const api = window.desktopAPI?.recent.messageMarks;
  const result = api ? await api(scope) : { ok: true, ids: JSON.parse(localStorage.getItem(storageKey(scope)) ?? "[]") };
  const ids = result.ids;
  if (!result.ok || !Array.isArray(ids) || ids.length > LIMIT || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== "string" || !idPattern.test(id))) throw new Error("无法读取标记");
  return ids;
}

async function writeIds(scope: Scope, ids: string[]) {
  const api = window.desktopAPI?.recent.messageMarks;
  if (api) {
    const result = await api({ ...scope, ids });
    if (!result.ok) throw new Error(result.code);
  } else if (ids.length) localStorage.setItem(storageKey(scope), JSON.stringify(ids));
  else localStorage.removeItem(storageKey(scope));
}

function MarkIcon({ selected = false }: { selected?: boolean }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor"
    fill={selected ? "currentColor" : "none"} strokeWidth="1.7" strokeLinejoin="round">
    <path d="M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4.5L6 21Z" />
  </svg>;
}

function markable(m: TimelineMessage, options: Options) {
  return idPattern.test(m.id) && (m.conversationId ?? "default") === options.conversationId &&
    !m.audience?.length && !options.excluded.has(m.id) && !("progress" in m && m.progress) &&
    isHandoffText(m.author, m.body);
}

// Parse a small prefix as in the conversation reader, but render text only.
// Prefer the explanation over the source in an accompanying code block.
function MarkText({ body }: { body: string }) {
  const text = useMemo(() => {
    const source = questionText(body.slice(0, 900));
    let code = "";
    const plain = (tokens: Token[], depth = 0): string => depth > 12 ? "" :
      (tokens as MarkedToken[]).map(t => {
        if (t.type === "code") {
          if (!code) code = (t.lang?.split(/\s/)[0] || "代码") + " · " + t.text.trim().split(/\r?\n/, 1)[0];
          return "";
        }
        if (t.type === "list") return plain(t.items, depth + 1);
        if (t.type === "table") return t.header.map(cell => plain(cell.tokens, depth + 1)).join(" ");
        if (t.type === "hr" || t.type === "def" || t.type === "br") return " ";
        if ("tokens" in t && t.tokens) return plain(t.tokens, depth + 1);
        return "text" in t ? t.text : t.raw;
      }).join(depth ? "" : " ");
    try {
      return (plain(Lexer.lex(source)).replace(/\s+/g, " ").trim() || code || source || "消息").slice(0, 120);
    } catch { return source.slice(0, 120); }
  }, [body]);
  return <span>{text}</span>;
}

export function useMessageMarks(options: Options) {
  const { binding, conversationId, viewer } = options;
  const scope = useMemo(() => binding?.workspaceMode === "read-write" && binding.root && binding.projectId &&
      viewer && conversationId ? { workspaceRoot: binding.root, projectId: binding.projectId, viewer, conversationId } : null,
    [binding?.workspaceMode, binding?.root, binding?.projectId, binding?.epoch, binding?.instanceId, viewer, conversationId]);
  const [record, setRecord] = useState<{ scope: Scope; ids: string[] }>();
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<string[] | undefined>(undefined);
  const submitted = useRef(0);
  const confirmed = useRef(0);
  const live = useRef(scope);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    live.current = scope;
    pending.current = undefined;
    setOpened(false);
    setError("");
    if (!scope) return;
    void readIds(scope).then(ids => {
      if (live.current === scope) setRecord({ scope, ids });
    }, () => {
      if (live.current === scope) setError("无法读取标记，请重新打开对话。");
    });
    return () => { live.current = null; };
  }, [scope]);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(""), 4500);
    return () => clearTimeout(timer);
  }, [error]);

  // The host serializes IPC writes and reads. Always send the latest intended
  // set (including other clicks in flight), but display confirmed writes only.
  const ids = record?.scope === scope ? record.ids : undefined;
  const toggle = async (id: string) => {
    if (!scope || !ids || live.current !== scope) return;
    const base = pending.current ?? ids;
    if (ids.includes(id) !== base.includes(id)) return;
    const next = base.includes(id) ? base.filter(x => x !== id) : [id, ...base];
    if (next.length > LIMIT) return setError("此对话已有 100 条标记，请先取消一条。");
    pending.current = next;
    const revision = ++submitted.current;
    setError("");
    try {
      await writeIds(scope, next);
      if (live.current !== scope || revision < confirmed.current) return;
      confirmed.current = revision;
      setRecord({ scope, ids: next });
      if (!next.length && opened && pending.current === next) {
        const header = trigger.current?.closest("header");
        const target = header?.querySelector<HTMLButtonElement>("button.recent-title:enabled, .conversation-handoff-btn:enabled");
        setOpened(false);
        requestAnimationFrame(() => {
          if (live.current === scope && document.activeElement === document.body) target?.focus({ preventScroll: true });
        });
      }
    } catch (e) {
      if (live.current === scope && pending.current === next) setError(e instanceof Error && e.message === "DESKTOP_MARKS_FULL"
        ? "已有 128 个对话包含标记，请先清空一个对话的标记。" : "标记未保存，请重试。");
    } finally {
      if (pending.current === next) pending.current = undefined;
    }
  };

  const action = (message: TimelineMessage) => {
    if (!ids || !markable(message, options)) return null;
    const selected = ids.includes(message.id);
    const label = selected ? "取消标记" : "标记消息";
    return <button type="button" className="msg-action-btn msg-mark" title={label} aria-label={label}
      aria-pressed={selected} onClick={() => void toggle(message.id)}><MarkIcon selected={selected} /></button>;
  };
  const menu = <>
    {error && !opened && <span role="alert" className="marks-notice">{error}</span>}
    {ids && ids.length > 0 && <button type="button" ref={trigger} className="marks-trigger" aria-haspopup="dialog"
      aria-expanded={opened} aria-label="已标记的消息" title={"已标记的消息 · " + ids.length}
      onClick={() => setOpened(true)}><MarkIcon />{ids.length}</button>}
    {ids && ids.length > 0 && opened && createPortal(
      <MarkList options={options} ids={ids} error={error} close={() => setOpened(false)} remove={toggle} />, document.body)}
  </>;
  return { action, menu };
}

function MarkList({ options, ids, error, close, remove }: {
  options: Options; ids: string[]; error: string; close: () => void; remove: (id: string) => void;
}) {
  useConversationOverlay();
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(0);
  const pages = Math.ceil(ids.length / PAGE_SIZE);
  const current = Math.min(page, pages - 1);
  const visible = ids.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<Map<string, TimelineMessage | null>>(new Map());
  const latest = useRef(options);
  latest.current = options;
  const list = useRef<HTMLUListElement>(null);
  const focusAt = useRef<number | null>(0);
  const focusRow = (index: number) => {
    const items = list.current?.querySelectorAll<HTMLButtonElement>(".marks-link");
    if (items?.length) items[Math.min(items.length - 1, Math.max(0, index))].focus();
  };
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    if (focusAt.current === null) return;
    focusRow(focusAt.current);
    focusAt.current = null;
  }, [current, ids]);
  // The timeline is authoritative for its own rows. For older messages fetch
  // only the requested page and only while this dialog is visible.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoaded(new Map());
    const pending = visible.filter(id => !latest.current.messages.some(m => m.id === id));
    const worker = async () => {
      while (!signal.aborted && pending.length) {
        const id = pending.shift()!;
        let result: TimelineMessage | null = null;
        try {
          const message = await latest.current.readMessage?.(id, signal);
          if (message?.id === id && markable(message, latest.current)) result = message;
        } catch { /* Stale and no-longer-accessible messages are removable. */ }
        if (!signal.aborted) setLoaded(previous => new Map(previous).set(id, result));
      }
    };
    void worker();
    void worker();
    return () => controller.abort();
  }, [current, ids, retry]);

  const select = (id: string) => {
    if (options.busy || !options.jump) return;
    close();
    options.jump(id);
  };
  return <dialog ref={dialog} className="marks-list" aria-label="已标记的消息" data-chat-overlay="marks"
    onCancel={e => { e.preventDefault(); close(); }}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="marks-inner">
      <header>
        <h2>已标记的消息</h2>
        {ids.length > 1 && <span>最近标记在前</span>}
        <button className="btn btn-ghost icon-only" type="button" aria-label="关闭" onClick={close}><CloseIcon size={16} /></button>
      </header>
      {error && <p role="alert">{error}</p>}
      <ul ref={list} onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing ||
            (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        event.preventDefault();
        const row = (event.target as HTMLElement).closest("li");
        const index = Array.from(event.currentTarget.children).findIndex(item => item === row);
        focusRow(index + (event.key === "ArrowUp" ? -1 : 1));
      }}>
        {visible.map((id, i) => {
          const entry = options.messages.find(m => m.id === id) ?? loaded.get(id);
          const m = entry && markable(entry, options) ? entry : null;
          const name = m && (/^(user|owner)$/i.test(m.author) ? "我" :
            options.roles.find(role => role.id === m.roleId)?.name ?? (m.author === m.roleId ? "成员" : m.author));
          return <li key={id}>
            <button type="button" className="marks-link"
              aria-disabled={entry === undefined || (m && (options.busy || !options.jump)) || undefined}
              onClick={() => { if (m) select(id); else if (entry !== undefined) setRetry(retry + 1); }}>
              {m ? <>
                <span className={m.roleId ? "role-identity " + roleToneClass(m.roleId, options.roles) : undefined}>{name}</span>
                <MarkText body={m.body} />
              </> : entry === undefined ? "正在读取…" : "暂时无法读取，重试"}
            </button>
            <button type="button" className="marks-remove" aria-label="取消标记" title="取消标记"
              onClick={() => { focusAt.current = i; remove(id); }}><MarkIcon selected /></button>
          </li>;
        })}
      </ul>
      {pages > 1 && <footer>
        <button type="button" disabled={current === 0} onClick={() => { focusAt.current = 0; setPage(current - 1); }}>上一页</button>
        <span>{current + 1} / {pages}</span>
        <button type="button" disabled={current + 1 === pages} onClick={() => { focusAt.current = 0; setPage(current + 1); }}>下一页</button>
      </footer>}
    </div>
  </dialog>;
}
