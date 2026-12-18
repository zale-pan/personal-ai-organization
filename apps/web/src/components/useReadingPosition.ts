import { useLayoutEffect, useRef, useState } from "react";

import { useDensity } from "../theme.ts";

type Jump = "有新消息" | "有新动态" | "回到最新" | null;
type Bookmark = {
  density: ReturnType<typeof useDensity>;
  top: number;
  anchor?: string;
  offset?: number;
  following: boolean;
  jump: Jump;
  entries: number;
  messages: number;
  latest?: string;
};

// A stable entry is more useful than a raw scrollTop when text has reflowed.
// The stream is a vertical list. Avoid walking every message on each scroll.
function firstVisibleEntry(viewport: HTMLElement) {
  const children = viewport.firstElementChild?.children;
  if (!children?.length) return;
  const top = viewport.getBoundingClientRect().top;
  let low = 0;
  let high = children.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (children[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  const entry = children[low];
  if (!entry) return;
  return { anchor: entry.getAttribute("data-entry-id") ?? undefined, offset: entry.getBoundingClientRect().top - top };
}

export function useReadingPosition(
  scope: string,
  active: boolean,
  entries: number,
  messages: number,
  latest: string | undefined,
) {
  // No message bodies or scroll state on disk. Closing the timeline drops the cache.
  const density = useDensity();
  const bookmarks = useRef(new Map<string, Bookmark>());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const current = useRef<string | null>(null);
  const [jump, setJump] = useState<Jump>(null);

  function remember(next: Jump) {
    const viewport = scrollRef.current;
    if (!viewport || !viewport.clientHeight || current.current !== scope) return;
    const top = viewport.scrollTop;
    const gap = viewport.scrollHeight - viewport.clientHeight - top;
    const following = gap <= 12 || !entries;
    const label = following ? null : next ?? "回到最新";
    bookmarks.current.set(scope, {
      density, top, following, entries, messages, latest, jump: label,
      ...(!following && firstVisibleEntry(viewport)),
    });
    setJump(label);
  }

  function handleScroll() {
    if (active) remember(bookmarks.current.get(scope)?.jump ?? null);
  }

  function scrollToBottom() {
    const viewport = scrollRef.current;
    if (!active || !viewport) return;
    viewport.scrollTop = entries ? viewport.scrollHeight : 0;
    remember(null);
  }

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!active || !viewport) {
      current.current = null;
      return;
    }
    const returning = current.current !== scope;
    current.current = scope;
    const cache = bookmarks.current;
    const saved = cache.get(scope);
    if (returning) {
      cache.delete(scope);
      if (cache.size >= 100) cache.delete(cache.keys().next().value!);
    }
    if (!saved || saved.following || !entries) {
      scrollToBottom();
      return;
    }
    if (returning || saved.density !== density) {
      const anchor = saved.anchor && viewport.querySelector<HTMLElement>(
        '[data-entry-id="' + CSS.escape(saved.anchor) + '"]',
      );
      viewport.scrollTop = anchor && saved.offset !== undefined
        ? viewport.scrollTop + anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - saved.offset
        : saved.top;
    }
    let next = saved.jump;
    if (latest && latest !== saved.latest && messages >= saved.messages) next = "有新消息";
    else if (entries > saved.entries && next !== "有新消息") next = "有新动态";
    remember(next);
  }, [scope, active, entries, messages, latest, density]);

  return { scrollRef, handleScroll, scrollToBottom, jump };
}
