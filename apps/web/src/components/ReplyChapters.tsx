import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TimelinePaging } from "../workspace/useTimelineWindow.ts";
import { ChevronDownIcon } from "./Icons.tsx";
import { firstVisibleRow } from "./useReadingPosition.ts";

type Position = { entryId: string; headings: HTMLElement[]; current: number };

export function ReplyChapters({ stream, paging }: {
  stream: RefObject<HTMLDivElement | null>; paging: TimelinePaging;
}) {
  const [position, setPosition] = useState<Position>();
  useEffect(() => {
    const area = stream.current;
    if (!area) return;
    let row: Element | undefined;
    let outline: HTMLElement | null = null;
    let headings: HTMLElement[] = [];
    let selected: HTMLElement | undefined;
    let shown: Position | undefined;
    let frame = 0;
    // Measure only the topmost reply. Reuse its headings while scrolling
    // and update this control only when the current section changes.
    const update = () => {
      frame = 0;
      const { top, bottom } = area.getBoundingClientRect();
      const entry = firstVisibleRow(area, top);
      if (row !== entry || (outline && !outline.isConnected)) {
        row = entry;
        outline = row?.querySelector<HTMLElement>(".msg-agent-body > .md-reading > .timeline-outline") ?? null;
        headings = outline ? [...outline.parentElement!.querySelectorAll<HTMLElement>(
          ":scope > :is(h1,h2,h3,h4,h5,h6)",
        )] : [];
      }
      const body = outline?.parentElement;
      if (!entry || !outline || !body || !headings.length || body.offsetHeight <= area.clientHeight ||
          outline.getBoundingClientRect().bottom > top || body.getBoundingClientRect().bottom <= top) {
        selected = undefined;
        if (shown) {
          shown = undefined;
          setPosition(undefined);
        }
        return;
      }
      let low = 0, high = headings.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (headings[mid].getBoundingClientRect().top <= top + 32) low = mid + 1;
        else high = mid;
      }
      let current = Math.max(0, low - 1);
      // The final headings can share one scroll position. Keep the one
      // explicitly chosen until we leave the end or its reply.
      if (selected) {
        const index = headings.indexOf(selected);
        const box = selected.getBoundingClientRect();
        if (index >= 0 && box.top < bottom && box.bottom > top &&
            area.scrollHeight - area.clientHeight - area.scrollTop <= 1) current = index;
        else selected = undefined;
      }
      if (shown?.current !== current || shown.headings !== headings) {
        shown = { entryId: entry.getAttribute("data-entry-id")!, headings, current };
        setPosition(shown);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    // Both the inline outline and the chapter menu focus their target,
    // even if no scroll event fires. Returning to a message focuses its row.
    const focus = (event: FocusEvent) => {
      const target = event.target;
      selected = target instanceof HTMLElement && target.matches(".md-reading > :is(h1,h2,h3,h4,h5,h6)")
        ? target : undefined;
      schedule();
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(area);
    if (area.firstElementChild) resize.observe(area.firstElementChild);
    area.addEventListener("scroll", schedule, { passive: true });
    area.addEventListener("focusin", focus);
    return () => {
      resize.disconnect();
      area.removeEventListener("scroll", schedule);
      area.removeEventListener("focusin", focus);
      cancelAnimationFrame(frame);
    };
  }, [stream]);
  return position && <ChapterMenu key={position.entryId} {...position} paging={paging} />;
}

function ChapterMenu({ headings, current, paging }: Position & { paging: TimelinePaging }) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // A close followed immediately by another open can produce a single
  // open-to-open toggle. Each opening needs fresh positioning and focus.
  const [opening, setOpening] = useState(0);
  const open = opening > 0;
  const label = (i: number) => headings[i].textContent?.trim() || "第 " + (i + 1) + " 节";
  const dismiss = useCallback(() => {
    const panel = menu.current;
    if (panel?.matches(":popover-open")) panel.hidePopover();
  }, []);
  // Native popovers open synchronously, before the toggle event updates React.
  useLayoutEffect(() => {
    window.addEventListener("resize", dismiss);
    return () => window.removeEventListener("resize", dismiss);
  }, [dismiss]);
  useLayoutEffect(() => {
    if (!opening) return;
    const panel = menu.current!;
    if (!panel.matches(":popover-open")) return;
    const trigger = button.current!;
    const rect = trigger.getBoundingClientRect();
    panel.style.left = Math.max(12, Math.min(rect.left, innerWidth - panel.offsetWidth - 12)) + "px";
    panel.style.top = rect.bottom + 5 + "px";
    panel.querySelector<HTMLElement>('[aria-current="location"]')?.focus();
    const resize = new ResizeObserver(() => {
      const next = trigger.getBoundingClientRect();
      if (!next.width || next.left !== rect.left || next.bottom !== rect.bottom) dismiss();
    });
    resize.observe(trigger);
    resize.observe(trigger.parentElement!);
    return () => resize.disconnect();
  }, [opening, dismiss]);

  function jump(heading: HTMLElement) {
    menu.current?.hidePopover();
    if (!heading.isConnected) return;
    paging.markOrigin();
    paging.closeSearch();
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: "start" });
  }

  return <>
    <button ref={button} type="button" className="reply-chapters-trigger" popoverTarget={id}
      aria-label={"跳转回复章节，当前为" + label(current)} title={label(current)}
      aria-expanded={open} aria-haspopup="menu" aria-controls={id}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          button.current?.click();
        }
      }}>
      <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden="true">
        <path d="M3 4h.1M3 10h.1M3 16h.1" strokeWidth="2.6" />
        <path d="M7 4h10M7 10h10M7 16h7" strokeWidth="1.6" />
      </svg>
      <span>{label(current)}</span><ChevronDownIcon size={14} />
    </button>
    <div id={id} ref={menu} className="reply-chapters-menu" popover="auto" role="menu" aria-label="回复章节"
      onToggle={event => event.newState === "open" ? setOpening(n => n + 1) : setOpening(0)}
      onKeyDown={event => {
        if (event.key === "Escape" || event.key === "Tab") {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
          event.currentTarget.hidePopover();
          button.current?.focus({ preventScroll: true });
          return;
        }
        const items = [...event.currentTarget.querySelectorAll("button")];
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        const index = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
          event.key === "ArrowUp" ? (i + items.length - 1) % items.length :
          event.key === "ArrowDown" ? (i + 1) % items.length : -1;
        if (index >= 0) { event.preventDefault(); items[index].focus(); }
      }}>
      {open && headings.map((heading, i) => <button key={i} type="button" role="menuitem" tabIndex={-1}
        aria-current={i === current ? "location" : undefined} onClick={() => jump(heading)}>{label(i)}</button>)}
    </div>
  </>;
}
