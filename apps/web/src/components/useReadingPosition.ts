import { useLayoutEffect, useRef, useState } from "react";

import { useDensity } from "../theme.ts";
import type { TimelinePaging } from "../workspace/useTimelineWindow.ts";
import { useIncomingReplies } from "./useIncomingReplies.ts";

type Jump = "有新消息" | "有新动态" | "回到最新" | null;
type ReadingOrigin = {
  scope: string; anchor: string; offset: number; jump: Jump; match?: string;
  state: "saved" | "returning" | "failed";
};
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
  total = messages,
  pending = false,
) {
  // No message bodies or scroll state on disk. Closing the timeline drops the cache.
  const density = useDensity();
  const bookmarks = useRef(new Map<string, Bookmark>());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const current = useRef<string | null>(null);
  const [jump, setJump] = useState<Jump>(null);
  const [origin, setOrigin] = useState<ReadingOrigin>();
  const pageRevision = paging?.pageRevision ?? 0;
  const latestRequest = paging?.goLatest ?? 0;
  const lastRequest = useRef(latestRequest);
  const restoring = useRef<string | null>(null);
  // Chromium may clamp scrollTop when the composer shrinks, then notify the
  // scroll listener during the next window resize, before ResizeObserver runs.
  const size = useRef({ width: 0, height: 0 });
  function resized(viewport: HTMLElement) {
    return size.current.width !== viewport.clientWidth || size.current.height !== viewport.clientHeight;
  }

  function remember(next: Jump) {
    const viewport = scrollRef.current;
    if (!viewport || !viewport.clientHeight || current.current !== scope) return;
    const top = viewport.scrollTop;
    size.current = { width: viewport.clientWidth, height: viewport.clientHeight };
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
    const saved = bookmarks.current.get(scope);
    // A scroll queued by the previous resize may arrive after another reflow.
    // The reader hasn't left the end if the position we set is unchanged.
    const viewport = scrollRef.current;
    if (!active || !viewport || (watchSize && saved &&
      (saved.following ? Math.abs(saved.top - viewport.scrollTop) <= 1 || resized(viewport)
        : size.current.width !== viewport.clientWidth))) return;
    remember(saved?.jump ?? null);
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
    // The member reply action owns its own cursor, including while the
    // reader is on an older page. Don't leave a second notice on return.
    if (!paged && latest && latest !== saved.latest && messages >= saved.messages) {
      const last = paging?.tail.at(-1);
      if (!pending && latest !== paging?.own.id && !(last?.id === latest && last.roleId)) next = "有新消息";
    } else if (!paged && !pending && entries > saved.entries && next !== "有新消息") next = "有新动态";
    remember(next);
  }, [scope, active, entries, messages, latest, first, density, pageRevision, latestRequest, paging?.error, onFollowingChange, unreadEntry, pendingLayout, pending]);

  // The viewport and its content can resize independently of message count
  // (composer growth, sidebar toggles, wrapping or a member status update).
  // Only continue an existing bottom follow. A scroll may already have moved
  // the reader even if its event has not reached React yet.
  const watchSize = active && entries > 0 && !paging?.seeking;
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const content = viewport?.firstElementChild;
    if (!watchSize || !viewport || !content) return;
    const observer = new ResizeObserver(() => {
      const saved = bookmarks.current.get(scope);
      if (!saved || current.current !== scope || !viewport.clientHeight) return;
      const end = viewport.scrollHeight - viewport.clientHeight;
      const layoutChanged = resized(viewport);
      const rewrapped = size.current.width !== viewport.clientWidth;
      size.current = { width: viewport.clientWidth, height: viewport.clientHeight };
      if (!saved.following) {
        // Reflow can shorten everything above the reader. Preserve the old
        // offset even if Chromium has already clamped scrollTop to the end.
        if (rewrapped && saved.anchor && saved.offset !== undefined) {
          const row = locate(saved.anchor);
          if (row) {
            viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - saved.offset;
            saved.top = viewport.scrollTop;
          }
        }
        return;
      }
      if (!layoutChanged && Math.abs(viewport.scrollTop - Math.min(saved.top, end)) > 1) return;
      // An expanded preview positions its own toggle and first changed line.
      const focused = document.activeElement;
      if (focused && viewport.contains(focused) && focused.matches("[aria-expanded=true]")) return;
      if (end - viewport.scrollTop > 1) viewport.scrollTop = end;
      saved.top = viewport.scrollTop;
    });
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [scope, watchSize]);

  // A single one-shot return point, independent of conversation history and
  // ordinary per-thread scroll restoration. Never retain a detached DOM node.
  const reader = paging?.originReader;
  const hasNewer = !!paging?.after;
  useLayoutEffect(() => {
    setOrigin(undefined);
    const viewport = scrollRef.current;
    if (!viewport) return;
    const release = () => { delete viewport.dataset.readingMatch; };
    const abort = new AbortController();
    for (const name of ["wheel", "pointerdown", "keydown"]) {
      viewport.addEventListener(name, release, { passive: true, signal: abort.signal });
    }
    return () => { abort.abort(); release(); };
  }, [scope, active, latestRequest]);
  useLayoutEffect(() => {
    if (!reader || !active) return;
    reader.current = () => {
      const viewport = scrollRef.current;
      if (!viewport?.clientHeight || scope !== current.current) return;
      const match = viewport.dataset.readingMatch;
      delete viewport.dataset.readingMatch;
      // If already following the end, the existing latest action is enough.
      if (!hasNewer && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 12) return;
      const entry = firstVisibleEntry(viewport);
      if (!entry?.anchor) return;
      const { anchor, offset } = entry;
      const label = bookmarks.current.get(scope)?.jump ?? null;
      setOrigin(saved => saved ?? { scope, anchor, offset, jump: label, match, state: "saved" });
    };
    return () => { reader.current = null; };
  }, [reader, scope, active, hasNewer]);

  const point = active && origin?.scope === scope ? origin : undefined;
  const locate = (anchor: string) => scrollRef.current?.querySelector<HTMLElement>(
    '[data-entry-id="' + CSS.escape(anchor) + '"]',
  );
  function returnToOrigin() {
    if (!point || !paging || paging.busy || point.state === "returning") return;
    paging.finishReturn();
    setOrigin({ ...point, state: "returning" });
    if (!locate(point.anchor) && point.anchor.startsWith("msg:")) {
      void paging.reveal(point.anchor.slice(4));
    }
  }
  // Run after the around-page has rendered and ordinary paging has restored
  // its anchor. A failed or revoked cursor must not jump to an unrelated row.
  useLayoutEffect(() => {
    if (point?.state !== "returning" || paging?.busy) return;
    const viewport = scrollRef.current;
    const row = locate(point.anchor);
    if (!viewport || !row) {
      setOrigin({ ...point, state: "failed" });
      return;
    }
    if (point.match) viewport.dataset.readingMatch = point.match;
    else delete viewport.dataset.readingMatch;
    viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - point.offset;
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
    remember(jump === "有新消息" ? jump : point.jump);
    setOrigin(undefined);
  }, [point, paging?.busy]);
  function latestPage() {
    setOrigin(undefined);
    if (scrollRef.current) delete scrollRef.current.dataset.readingMatch;
    if (paging?.after) paging.latestPage();
    else scrollToBottom();
  }
  const replies = useIncomingReplies(scope, active && !!jump, total, paging, locate, scrollRef);
  return { scrollRef, handleScroll, latestPage, jump, origin: point?.state, returnToOrigin, replies };
}
