import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ChevronDownIcon, CloseIcon, CodeIcon, CopyIcon, SearchIcon } from "./Icons.tsx";
import { useConversationOverlay } from "./useConversationOverlay.ts";
import { CodeQuote } from "./MessageQuote.tsx";
import { codeQuote } from "./codeQuote.ts";
import "./CodeReader.css";

export function WrapIcon() {
  return <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2 4h16M2 9h13a3 3 0 0 1 0 6h-4m2.5-2.5L11 15l2.5 2.5M2 15h4" />
  </svg>;
}

// Search the actual source. A single hit can span several syntax tokens.
// Allocate only the active range, even on minified files with many matches.
function findRange(root: HTMLElement, start: number, length: number) {
  const range = document.createRange();
  const tree = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let base = 0;
  for (let node = tree.nextNode() as Text | null; node; node = tree.nextNode() as Text | null) {
    const next = base + node.length;
    if (start >= base && start < next) range.setStart(node, start - base);
    if (start + length <= next) {
      range.setEnd(node, start + length - base);
      return range;
    }
    base = next;
  }
}

// Inline syntax highlighting has text nodes spanning several lines. Diffs
// and the enlarged reader already have one element per logical line.
function readingPoint(box: HTMLElement, source: string) {
  // Both the code scroller and the conversation can move. A sticky header
  // can cover the first rows even while the code scroller is at offset zero.
  const header = box.closest("figure")?.querySelector("figcaption");
  const edge = box.getBoundingClientRect().top;
  const top = Math.max(edge, header?.getBoundingClientRect().bottom ?? edge);
  if (box.scrollTop < 1 && top - edge < 1) return;
  const code = box.firstElementChild as HTMLElement;
  const lineHeight = parseFloat(getComputedStyle(box).lineHeight);
  const rows = code.children;
  const offsets = [0];
  const byRow = rows[0]?.matches("[data-line], .diff-line");
  if (!byRow) {
    for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) offsets.push(i + 1);
  }
  const measure = (i: number) => byRow ? rows[i]?.getBoundingClientRect()
    : offsets[i] !== undefined ? findRange(code, offsets[i], 1)?.getClientRects()[0] : undefined;
  let lo = 0, hi = byRow ? rows.length : offsets.length;
  // A range starts at the glyph, a few pixels below the line box itself.
  // Probe halfway down the first row so an exact line boundary stays put.
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if ((measure(mid)?.top ?? Infinity) <= top + lineHeight / 2) lo = mid;
    else hi = mid;
  }
  const row = measure(lo);
  if (!row) return;
  const height = byRow ? row.height : (measure(lo + 1)?.top ?? code.getBoundingClientRect().bottom) - row.top;
  return { line: lo, fraction: height > 1.5 * lineHeight ? Math.max(0, (top - row.top) / height) : 0 };
}

function restorePoint(box: HTMLElement, point: ReturnType<typeof readingPoint>) {
  if (!point) return;
  const row = box.firstElementChild?.children[point.line]?.getBoundingClientRect();
  // Leave less than half a row above the restored line. A second wrap
  // toggle will then sample the same logical line instead of its neighbour.
  const inset = point.fraction ? 0 : parseFloat(getComputedStyle(box).lineHeight) / 4;
  if (row) box.scrollTop += row.top - box.getBoundingClientRect().top + point.fraction * row.height - inset;
}

// Read DOM offsets rather than Selection.toString(), which can include
// visual separators. The source carries the real indentation and newlines.
function sourceRange(code: Element, range: Range, source: string) {
  if (!code.contains(range.commonAncestorContainer)) return;
  const before = document.createRange();
  before.selectNodeContents(code);
  before.setEnd(range.startContainer, range.startOffset);
  let offset = before.toString().length;
  // Inline diffs render block rows, omitting their separating newline.
  // The full reader keeps literal newlines even for a diff.
  const row = range.startContainer.parentElement?.closest(".message-code-diff .diff-line");
  if (row) offset += Array.prototype.indexOf.call(code.children, row);
  const selected = range.toString();
  if (!selected || !source.startsWith(selected, offset)) return;
  return { text: source.slice(offset, offset + selected.length), offset };
}

// Only inherit the active match in this exact block, never another block
// containing the same query. The conversation keeps its own search state.
function chatMatch(trigger: HTMLElement, source: string) {
  const range = CSS.highlights?.get("atelier-message")?.values().next().value;
  const code = trigger.closest("figure")?.querySelector("pre > code");
  if (code && range instanceof Range) return sourceRange(code, range, source);
}

function selectedCode(box: HTMLPreElement | null, source: string) {
  const code = box?.firstElementChild;
  const selection = window.getSelection();
  if (!code || !selection || selection.isCollapsed || selection.rangeCount !== 1 ||
      document.activeElement?.closest(".reader-find")) return;
  const match = sourceRange(code, selection.getRangeAt(0), source);
  if (!match) return;
  const { text, offset } = match;
  const start = source.slice(0, offset).split("\n").length;
  const end = start + text.replace(/\n$/, "").split("\n").length - 1;
  const lines = "第 " + (start === end ? start : start + "–" + end) + " 行";
  return { text, offset, lines };
}

type Props = {
  trigger: HTMLButtonElement;
  source: string;
  readingKey?: string;
  language: string;
  lineCount: number;
  defaultWrap: boolean;
  onClose: () => void;
  copyState: "idle" | "pending" | "copied" | "failed";
  onCopy: () => void;
  copyText: (text: string) => Promise<boolean>;
  children: ReactNode;
};

export function CodeReader({ trigger, source, readingKey, language, lineCount, defaultWrap, onClose,
  copyState, onCopy, copyText, children }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLPreElement>(null);
  const quote = useContext(CodeQuote);
  const [excerpt, setExcerpt] = useState<ReturnType<typeof selectedCode>>();
  const [feedback, setFeedback] = useState<"copied" | "failed" | "blocked">();
  const copyId = useRef(0);
  const search = useRef<HTMLInputElement>(null);
  const [wrap, setWrap] = useState(defaultWrap);
  const [inherited] = useState(() => chatMatch(trigger, source));
  const [query, setQuery] = useState(inherited?.text ?? "");
  const [literal, setLiteral] = useState(!!inherited);
  const lastPoint = useRef<ReturnType<typeof readingPoint>>(undefined);
  useConversationOverlay();
  const initial = useRef({ source, readingKey });
  useLayoutEffect(() => {
    if (initial.current.source !== source || initial.current.readingKey !== readingKey) onClose();
  }, [source, readingKey, onClose]);
  useLayoutEffect(() => {
    const element = dialog.current!;
    const original = trigger.closest("figure")?.querySelector<HTMLElement>("pre.is-expanded");
    const point = original && readingPoint(original, source);
    element.showModal();
    const box = scroll.current!;
    box.focus({ preventScroll: true });
    if (point) restorePoint(box, point);
    // The workbench retains the conversation under the board while hidden.
    const observer = new ResizeObserver(() => {
      if (!trigger.getClientRects().length || trigger.closest("[hidden], [inert]")) onClose();
    });
    observer.observe(trigger);
    return () => {
      observer.disconnect();
      if (element.open) {
        element.close();
        if (trigger.isConnected && trigger.getClientRects().length) trigger.focus({ preventScroll: true });
      }
    };
  }, [trigger, onClose, source]);

  useEffect(() => {
    // Avoid measuring a long file on every mouse move while selecting.
    let dragging = false;
    const refresh = () => {
      if (dragging) return;
      copyId.current++;
      setFeedback(undefined);
      setExcerpt(selectedCode(scroll.current, source));
    };
    const controller = new AbortController();
    const { signal } = controller;
    scroll.current!.addEventListener("pointerdown", () => { dragging = true; }, { signal });
    const finish = () => { if (dragging) { dragging = false; refresh(); } };
    window.addEventListener("pointerup", finish, { signal });
    window.addEventListener("pointercancel", finish, { signal });
    window.addEventListener("blur", finish, { signal });
    document.addEventListener("selectionchange", refresh, { signal });
    search.current!.addEventListener("focus", refresh, { signal });
    return () => controller.abort();
  }, [source]);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(undefined), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);
  const actOnExcerpt = async (action: "copy" | "quote") => {
    const active = selectedCode(scroll.current, source);
    if (!active || active.offset !== excerpt?.offset || active.text !== excerpt.text) {
      setExcerpt(active);
      return;
    }
    if (action === "copy") {
      const id = ++copyId.current;
      const copied = await copyText(active.text);
      if (id === copyId.current) setFeedback(copied ? "copied" : "failed");
    } else if (quote && trigger.getClientRects().length && !trigger.closest("[hidden], [inert]")) {
      // Release the dialog's focus trap before the composer takes focus.
      const element = dialog.current!;
      element.close();
      if (quote(codeQuote(active.lines, language, active.text))) onClose();
      else {
        element.showModal();
        setFeedback("blocked");
      }
    }
  };

  const toLine = !literal && /^:\d*$/.test(query);
  const line = toLine ? Number(query.slice(1)) : 0;
  const validLine = line >= 1 && line <= lineCount;
  const hits = useMemo(() => {
    if (!query || toLine) return [];
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return Array.from(source.matchAll(new RegExp(literal, "giu")), hit => hit.index);
  }, [source, query, toLine]);
  const [index, setIndex] = useState(() => inherited ? Math.max(0, hits.indexOf(inherited.offset)) : 0);
  const current = hits[index];
  const step = (by: number) => {
    if (hits.length) setIndex(i => (i + by + hits.length) % hits.length);
  };
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    restorePoint(box, lastPoint.current);
    lastPoint.current = undefined;
    if (validLine) {
      const row = box.firstElementChild!.children[line - 1];
      row.classList.add("reader-target");
      box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
      box.scrollLeft = 0;
      return () => row.classList.remove("reader-target");
    }
    if (current === undefined) return;
    const range = findRange(box, current, query.length);
    if (!range) return;
    const name = "atelier-code-match";
    if (CSS.highlights && typeof Highlight !== "undefined") CSS.highlights.set(name, new Highlight(range));
    else {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    const center = () => {
      const hit = range.getClientRects()[0];
      if (!hit) return;
      const bounds = box.getBoundingClientRect();
      box.scrollTop += hit.top - bounds.top + (hit.height - box.clientHeight) / 2;
      if (hit.left < bounds.left || hit.right > bounds.right) {
        box.scrollLeft += hit.left - bounds.left - box.clientWidth / 4;
      }
    };
    center();
    const observer = new ResizeObserver(center);
    observer.observe(box);
    return () => { observer.disconnect(); CSS.highlights?.delete(name); };
  }, [current, query, wrap, line, validLine]);

  return createPortal(
    <dialog className="code-reader" ref={dialog} aria-label="代码阅读" data-chat-overlay="code"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { event.stopPropagation(); if (event.target === dialog.current) onClose(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        const key = event.key.toLowerCase();
        if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === "f" || key === "g")) {
          event.preventDefault();
          search.current?.focus();
          if (key === "f") search.current?.select();
          else {
            setLiteral(false);
            setQuery(":");
            setIndex(0);
            search.current?.setSelectionRange(1, 1);
          }
        } else if (event.target === search.current && event.key === "Enter") {
          event.preventDefault();
          if (validLine) scroll.current?.focus({ preventScroll: true });
          else step(event.shiftKey ? -1 : 1);
        }
      }}>
      <header>
        {excerpt ? <div className="reader-excerpt" onMouseDown={event => event.preventDefault()}>
          {quote ? <button type="button" title={"引用" + excerpt.lines} onClick={() => void actOnExcerpt("quote")}>
            {feedback === "blocked" ? "暂时无法引用" : <>引用<span>{excerpt.lines}</span></>}
          </button> : <span>{excerpt.lines}</span>}
          <button type="button" aria-label="复制选段" onClick={() => void actOnExcerpt("copy")}>
            <span aria-live="polite">{feedback === "copied" ? "已复制" : feedback === "failed" ? "复制失败" : "复制选段"}</span>
          </button>
        </div> : <div className="reader-language"><CodeIcon size={17} />
          <strong title={language}>{language}</strong><span>{lineCount} 行</span>
        </div>}
        <div className="reader-find">
          <SearchIcon size={15} />
          <input ref={search} aria-label="查找代码" placeholder="查找代码或 :行号" title="查找代码 (Ctrl+F) · 转到行 (Ctrl+G)"
            autoComplete="off" spellCheck={false} maxLength={2048}
            value={query} onChange={event => { setLiteral(false); setQuery(event.target.value); setIndex(0); }} />
          {toLine ? <span role="status">{validLine ? "第 " + line + " 行" : "1 – " + lineCount + " 行"}</span> : query && <>
            <span role="status">{hits.length ? (index + 1) + " / " + hits.length : "未找到"}</span>
            <button type="button" disabled={!hits.length} title="上一个匹配 (Shift+Enter)"
              aria-label="上一个匹配" onClick={() => step(-1)}><ChevronDownIcon /></button>
            <button type="button" disabled={!hits.length} title="下一个匹配 (Enter)"
              aria-label="下一个匹配" onClick={() => step(1)}><ChevronDownIcon /></button>
          </>}
        </div>
        <div className="reader-controls">
          <button type="button" aria-label="自动换行" aria-pressed={wrap}
            title={wrap ? "取消自动换行" : "自动换行"} onClick={() => {
              lastPoint.current = readingPoint(scroll.current!, source);
              setWrap(!wrap);
            }}><WrapIcon /></button>
          <button type="button" aria-label="复制完整代码" title="复制完整代码" disabled={copyState === "pending"} onClick={onCopy}>
            {copyState === "copied" ? <CheckIcon /> : <CopyIcon />}
            <span aria-live="polite">{copyState === "copied" ? "已复制" : excerpt ? "复制全部" : "复制"}</span>
          </button>
          <button type="button" aria-label="关闭代码阅读" title="关闭 (Esc)" onClick={onClose}><CloseIcon size={18} /></button>
        </div>
      </header>
      {copyState === "failed" && <p role="alert">复制失败，请选中代码手动复制。</p>}
      <pre tabIndex={0} ref={scroll} data-wrap={wrap} aria-label={language + " 完整代码"}>
        <code style={{ paddingInlineStart: Math.max(2, String(lineCount).length) + 4 + "ch" }}>{children}</code>
      </pre>
    </dialog>,
    document.body,
  );
}
