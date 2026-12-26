import { useLayoutEffect, useRef, useState } from "react";

import { useDensity } from "../theme.ts";
import type { TimelinePaging } from "../workspace/useTimelineWindow.ts";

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
  first?: string;
  pageRevision: number;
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
  while (low < children.length && !children[low].hasAttribute("data-entry-id")) low++;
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
  first: string | undefined,
  paging: TimelinePaging | undefined,
  onFollowingChange: (following: boolean) => void,
  unreadEntry?: string,
  pendingLayout?: string,
) {
  // No message bodies or scroll state on disk. Closing the timeline drops the cache.
  const density = useDensity();
  const bookmarks = useRef(new Map<string, Bookmark>());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const current = useRef<string | null>(null);
  const [jump, setJump] = useState<Jump>(null);
  const pageRevision = paging?.pageRevision ?? 0;
  const latestRequest = paging?.goLatest ?? 0;
  const lastRequest = useRef(latestRequest);
  const restoring = useRef<string | null>(null);

  function remember(next: Jump) {
    const viewport = scrollRef.current;
    if (!viewport || !viewport.clientHeight || current.current !== scope) return;
    const top = viewport.scrollTop;
    const gap = viewport.scrollHeight - viewport.clientHeight - top;
    const following = (!paging?.after && gap <= 12) || !entries;
    const label = following ? null : next ?? "回到最新";
    bookmarks.current.set(scope, {
      density, top, following, entries, messages, latest, first, pageRevision, jump: label,
      ...(!following && firstVisibleEntry(viewport)),
    });
    setJump(label);
    onFollowingChange(following);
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
      restoring.current = null;
      onFollowingChange(false);
      return;
    }
    const returning = current.current !== scope;
    current.current = scope;
    const cache = bookmarks.current;
    // Explicit navigation to a message takes priority over an earlier
    // bookmark, even if that bookmark would request a different history page.
    const saved = returning && paging?.seeking ? undefined : cache.get(scope);
    if (returning) {
      cache.delete(scope);
      if (cache.size >= 100) cache.delete(cache.keys().next().value!);
      // Keep the cursor until an asynchronous around-page has actually arrived.
      if (saved) cache.set(scope, saved);
    }
    const explicitLatest = latestRequest !== lastRequest.current;
    lastRequest.current = latestRequest;
    if (!saved || saved.following || !entries || explicitLatest) {
      scrollToBottom();
      return;
    }
    const paged = !returning && saved.pageRevision !== pageRevision;
    if (returning || paged || saved.first !== first || saved.density !== density) {
      const anchor = saved.anchor && viewport.querySelector<HTMLElement>(
        '[data-entry-id="' + CSS.escape(saved.anchor) + '"]',
      );
      // The anchor may also fall just outside the newest page on refresh.
      // Restore it unless the user explicitly navigated to a different page.
      if (!anchor && !paged && saved.anchor?.startsWith("msg:") && paging?.before && !paging.error) {
        // An unread marker or density update can reflow the latest page while
        // an older bookmark is loading. Never persist this temporary viewport.
        if (restoring.current !== scope) {
          restoring.current = scope;
          void paging.reveal(saved.anchor.slice(4));
        }
        current.current = null;
        onFollowingChange(false);
        return;
      }
      restoring.current = null;
      viewport.scrollTop = anchor && saved.offset !== undefined
        ? viewport.scrollTop + anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - saved.offset
        : saved.top;
    }
    let next = saved.jump;
    if (!paged && latest && latest !== saved.latest && messages >= saved.messages) next = "有新消息";
    else if (!paged && entries > saved.entries && next !== "有新消息") next = "有新动态";
    remember(next);
  }, [scope, active, entries, messages, latest, first, density, pageRevision, latestRequest, paging?.error, onFollowingChange, unreadEntry, pendingLayout]);

  return { scrollRef, handleScroll, scrollToBottom, jump };
}
