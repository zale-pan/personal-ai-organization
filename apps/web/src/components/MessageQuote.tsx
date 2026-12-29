import { createContext, useEffect, useRef, useState, type RefObject } from "react";

type Quote = (text: string) => boolean;

// The enlarged code reader is a portal. Only an eligible message can
// expose the active conversation's quote action to its code blocks.
export const CodeQuote = createContext<Quote | undefined>(undefined);

export function QuoteAction({ text, onQuote }: { text: string; onQuote: Quote }) {
  const clip = text.length > 1200;
  return <button type="button" className="msg-action-btn"
    title={clip ? "引用前 1200 个字符，也可以选中一段文字引用" : "引用这条消息的文字"}
    onClick={() => onQuote(clip ? text.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, "") + "…" : text)}>
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h6v7q0 4-5 6M4 6v7h6M14 6h6v7q0 4-5 6M14 6v7h6"/>
    </svg>
    <span className="msg-action-label">{clip ? "引用开头" : "引用"}</span>
  </button>;
}

function selectionIn(stream: HTMLElement) {
  const selected = window.getSelection();
  if (!selected || selected.isCollapsed || selected.rangeCount !== 1) return;
  const range = selected.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const body = (node instanceof Element ? node : node.parentElement)?.closest("[data-can-quote] > .message-rich-text");
  if (!body || !stream.contains(body)) return;
  // Code toolbars, table-of-contents labels and desktop link controls are not message text.
  for (const ui of body.querySelectorAll("button,details,figcaption,[role=alert]")) {
    if (range.intersectsNode(ui)) return;
  }
  const text = selected.toString();
  if (text.trim()) return { text, range };
}

// One transient action per timeline. Re-read the current selection on activation
// so a stale range cannot be inserted after paging or a project switch.
export function QuoteSelection({ stream, onQuote }: {
  stream: RefObject<HTMLElement | null>; onQuote: Quote;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [point, setPoint] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    let dragging = false;
    const hide = () => setPoint(null);
    const refresh = () => {
      const viewport = stream.current;
      if (!viewport || dragging) return;
      const selection = selectionIn(viewport);
      if (!selection) return hide();
      const bounds = viewport.getBoundingClientRect();
      const rect = [...selection.range.getClientRects()].find(r => r.width && r.bottom > bounds.top && r.top < bounds.bottom);
      if (!rect) return hide();
      setPoint({
        left: Math.max(8, Math.min(rect.left + rect.width / 2 - 40, window.innerWidth - 88)),
        top: rect.top > bounds.top + 40 ? rect.top - 38 : Math.min(rect.bottom + 5, window.innerHeight - 40),
      });
    };
    const start = (event: PointerEvent) => {
      if (button.current?.contains(event.target as Node)) return;
      hide();
      dragging = true;
    };
    const end = () => { if (dragging) { dragging = false; refresh(); } };
    const dismiss = (event: KeyboardEvent) => { if (event.key === "Escape") hide(); };
    const controller = new AbortController();
    const { signal } = controller;
    document.addEventListener("selectionchange", refresh, { signal });
    document.addEventListener("pointerdown", start, { signal, capture: true });
    document.addEventListener("pointerup", end, { signal });
    document.addEventListener("pointercancel", end, { signal });
    document.addEventListener("keydown", dismiss, { signal });
    window.addEventListener("scroll", hide, { signal, capture: true });
    window.addEventListener("resize", hide, { signal });
    window.addEventListener("blur", hide, { signal });
    return () => controller.abort();
  }, [stream]);
  return point && <button ref={button} className="msg-selection-quote" type="button" style={point}
    onMouseDown={event => event.preventDefault()}
    onClick={() => {
      const selection = stream.current && selectionIn(stream.current);
      if (selection && onQuote(selection.text)) window.getSelection()?.removeAllRanges();
      setPoint(null);
    }}>引用选段</button>;
}
