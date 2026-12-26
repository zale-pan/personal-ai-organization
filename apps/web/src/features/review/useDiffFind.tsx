import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ReviewDiffLine } from "../../../../../packages/contracts/review.ts";
import { ChevronDownIcon, CloseIcon, SearchIcon } from "../../components/Icons.tsx";
import { formatShortcut } from "../../platform.ts";

const maxQuery = 256;
const maxHighlights = 500;
type Match = { line: number; offset: number; length: number; index: number };
type Cursor = Pick<ReviewDiffLine, "oldLine" | "newLine"> & Pick<Match, "index" | "offset">;

function tooLong(query: string) {
  // Count an astral character once, without expanding a whole pasted file.
  return query.length > maxQuery && (query.length > maxQuery * 2 || [...query].length > maxQuery);
}

function locate(lines: ReviewDiffLine[], order: number[], query: string) {
  const hits: Match[] = [];
  const byLine = new Map<number, Match[]>();
  if (query && !tooLong(query)) {
    // Use original string indices. Lowercasing Unicode can change string length.
    const literal = new RegExp(query.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"), "giu");
    // Traverse paired edits in visual order. Keep original diff indices as
    // keys so skipped headers and the two copies of context never shift hits.
    for (const line of order) {
      const { text } = lines[line];
      for (const match of text.slice(1).matchAll(literal)) {
        const hit = { line, offset: match.index, length: match[0].length, index: hits.length };
        hits.push(hit);
        // A long run of spaces should still be navigable without generating
        // tens of thousands of inline elements for a single search.
        if (hits.length <= maxHighlights) {
          if (!byLine.has(line)) byLine.set(line, []);
          byLine.get(line)!.push(hit);
        }
      }
    }
  }
  return { hits, byLine };
}

export function useDiffFind(scroll: RefObject<HTMLDivElement | null>, lines: ReviewDiffLine[], available: boolean,
  wrap: boolean, order: number[]) {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const [cursor, setCursor] = useState<Cursor>();
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const visible = open && available;
  const { hits, byLine } = useMemo(() => locate(lines, order, visible ? term : ""), [lines, order, visible, term]);
  // The same hit may have a different ordinal in a split or shortened diff.
  // Preserve its source line and column across view changes.
  const selected = useMemo(() => {
    if (!cursor || !hits.length) return hits[0];
    const same = (hit: Match) => hit.offset === cursor.offset &&
      lines[hit.line].oldLine === cursor.oldLine && lines[hit.line].newLine === cursor.newLine;
    const previous = hits[cursor.index];
    return previous && same(previous) ? previous : hits.find(same) ?? hits[0];
  }, [cursor, hits, lines]);
  const count = hits.length;

  function change(value: string) {
    setTerm(value);
    setCursor(undefined);
  }
  function focusInput() {
    input.current?.focus();
    input.current?.select();
  }
  function show() {
    const selection = document.getSelection();
    const node = selection?.anchorNode;
    const code = (node instanceof Element ? node : node?.parentElement)?.closest(".rv-line code");
    if (selection && !selection.isCollapsed && code && scroll.current?.contains(code) && code.contains(selection.focusNode)) {
      change(selection.toString());
    }
    if (!visible) {
      const target = document.activeElement;
      previous.current = target instanceof HTMLElement && scroll.current?.contains(target) ? target : null;
      setOpen(true);
    } else focusInput();
  }
  function close() {
    setOpen(false);
    const returnTo = previous.current;
    if (returnTo?.isConnected) returnTo.focus();
    else trigger.current?.focus();
  }
  function reveal() {
    scroll.current?.querySelector(".rv-mirror-current")?.scrollIntoView({ block: "center", inline: "nearest" });
    scroll.current?.querySelector("mark[aria-current]")?.scrollIntoView({ block: "center", inline: "nearest" });
  }
  function move(delta: number) {
    if (count === 1) reveal();
    if (count > 1) {
      const hit = hits[(selected.index + delta + count) % count];
      const { oldLine, newLine } = lines[hit.line];
      setCursor({ oldLine, newLine, offset: hit.offset, index: hit.index });
    }
  }
  useLayoutEffect(() => { if (visible) focusInput(); }, [visible]);
  useLayoutEffect(() => { if (selected) reveal(); }, [selected, wrap]);
  useEffect(() => {
    if (!available) return;
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const find = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f";
      if (!find && !(visible && event.key === "Escape")) return;
      const page = scroll.current?.closest(".rv-page, .rv-revision");
      const modal = document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]');
      if (!page || !scroll.current?.offsetWidth || (modal && modal !== page) ||
          (event.target !== document.body && !page.contains(event.target as Node))) return;
      if (find) show();
      else {
        // A newly opened confirmation, note or disclosure takes precedence.
        if (page.querySelector(".rollback-confirm") || (event.target as Element).closest(".rv-editor, details[open], .rv-picking")) return;
        close();
      }
      event.preventDefault();
    }
    // Run after component handlers (e.g. in a note), before the workspace's
    // window shortcuts, which otherwise consume Ctrl+F even in review mode.
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [visible, available, scroll]);

  function highlight(line: number, text: string, mirror = false): ReactNode {
    const matches = count > maxHighlights ? selected.line === line ? [selected] : undefined : byLine.get(line);
    if (!matches) return text;
    const nodes: ReactNode[] = [];
    let start = 0;
    for (const hit of matches) {
      nodes.push(text.slice(start, hit.offset));
      start = hit.offset + hit.length;
      const match = text.slice(hit.offset, start);
      nodes.push(mirror
        ? <span key={hit.offset} className={hit === selected ? "rv-mirror-current" : "rv-mirror-hit"}>{match}</span>
        : <mark key={hit.offset} aria-current={hit === selected ? "true" : undefined}>{match}</mark>);
    }
    return <>{nodes}{text.slice(start)}</>;
  }

  return {
    highlight,
    highlightedLines: count > maxHighlights ? [selected.line] : byLine.keys(),
    button: available && <button type="button" className="btn btn-ghost rv-find-toggle" ref={trigger}
      aria-label="查找差异" aria-expanded={visible} title={"查找当前文件差异（" + formatShortcut("F") + "）"}
      onClick={visible ? close : show}><SearchIcon size={16} /></button>,
    bar: visible && <div role="search" className="rv-find" aria-label="查找当前文件已显示的差异">
      <input type="text" className="ctrl" autoComplete="off" spellCheck={false} ref={input}
        aria-label="差异关键词" placeholder="查找当前文件已显示的差异" value={term}
        onChange={event => change(event.target.value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== "Enter") return;
          event.preventDefault();
          move(event.shiftKey ? -1 : 1);
        }} />
      <span aria-live="polite">{!term ? "" : tooLong(term) ? "最多 " + maxQuery + " 字"
        : count ? (selected.index + 1) + " / " + count : "未找到"}</span>
      <button type="button" className="btn btn-ghost" disabled={!count} aria-label="上一处匹配"
        title="上一处（Shift + Enter）" onClick={() => move(-1)}><ChevronDownIcon style={{ transform: "rotate(180deg)" }} /></button>
      <button type="button" className="btn btn-ghost" disabled={!count} aria-label="下一处匹配"
        title="下一处（Enter）" onClick={() => move(1)}><ChevronDownIcon /></button>
      <button type="button" className="btn btn-ghost" aria-label="关闭差异查找" title="关闭（Esc）"
        onClick={close}><CloseIcon /></button>
    </div>,
  };
}
