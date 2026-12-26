import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TimelinePaging } from "../workspace/useTimelineWindow.ts";
import { isHandoffText } from "../../../../packages/contracts/handoff.ts";

type Reply = { id: string; roleId: string };
type Notice = { scope: string; items: Reply[]; partial: boolean; failed?: boolean };

function remove(notice: Notice | undefined, seen: Set<string>) {
  if (!notice) return;
  const items = notice.items.filter(m => !seen.has(m.id));
  if (items.length === notice.items.length) return notice;
  return items.length ? { ...notice, items, failed: notice.failed && items[0] === notice.items[0] } : undefined;
}

// Only the independently refreshed tail can announce a reply. Loading an
// older page, searching, or returning to an anchor never creates an arrival.
export function useIncomingReplies(scope: string, reading: boolean, total: number,
  paging: TimelinePaging | undefined, locate: (anchor: string) => HTMLElement | null | undefined,
  stream: RefObject<HTMLDivElement | null>) {
  const tail = paging?.tail;
  const previous = useRef<{ scope: string; total: number; last?: string; pending: Map<string, boolean> } | undefined>(undefined);
  const [next, setNext] = useState<Notice>();
  const [opening, setOpening] = useState<string>();
  const viewer = paging?.viewer;
  useLayoutEffect(() => {
    const prior = previous.current;
    const last = tail?.at(-1)?.id;
    const pending = new Map<string, boolean>();
    previous.current = { scope, total, last, pending };
    if (!reading || !tail || prior?.scope !== scope || total < prior.total) {
      setNext(undefined);
      setOpening(undefined);
      return;
    }
    // The last item can be saved before the attempt selects its answer.
    // Reconsider those new rows even if the snapshot count didn't change.
    const delta = last !== prior.last ? total - prior.total : 0;
    const arrived: Reply[] = [];
    // A reconnect can exceed the tail. Keep that uncertainty until the
    // whole notification is dismissed, including replies confirmed later.
    let partial = delta > tail.length;
    tail.forEach((m, i) => {
      if ((i < tail.length - delta && !prior.pending.has(m.id)) || !m.roleId || m.roleId === viewer ||
          /^(owner|user)$/i.test(m.author.trim())) return;
      if (m.progress) pending.set(m.id, partial || !!prior.pending.get(m.id));
      else if (isHandoffText(m.author, m.body)) {
        partial ||= !!prior.pending.get(m.id);
        arrived.push({ id: m.id, roleId: m.roleId });
      }
    });
    if (arrived.length) setNext(old => {
      if (!old || old.scope !== scope) return { scope, items: arrived, partial };
      const ids = new Set(old.items.map(item => item.id));
      const fresh = arrived.filter(item => !ids.has(item.id));
      return fresh.length ? { ...old, items: [...old.items, ...fresh], partial: old.partial || partial } : old;
    });
  }, [scope, reading, total, tail, viewer]);

  // A task jump or manual scrolling can expose replies without using the
  // button. Reaching the bottom of a long answer counts, glimpsing its start
  // does not. Only measure pending rows mounted in the bounded reading window.
  useLayoutEffect(() => {
    const viewport = stream.current;
    if (!viewport || !reading || opening || !next || next.scope !== scope) return;
    const rows = next.items.map(item => locate("msg:" + item.id)).filter((row): row is HTMLElement => !!row);
    if (!rows.length) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (document.hidden || !viewport.clientHeight) return;
      const area = viewport.getBoundingClientRect();
      const seen = new Set<string>();
      for (const row of rows) {
        const box = row.getBoundingClientRect();
        if (box.height && box.bottom <= area.bottom + 1 && box.bottom - area.top >= Math.min(40, box.height * 0.5)) {
          seen.add(row.dataset.entryId!.slice(4));
        }
      }
      if (seen.size) setNext(old => remove(old, seen));
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    viewport.addEventListener("scroll", schedule, { passive: true });
    document.addEventListener("visibilitychange", schedule);
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", schedule);
      document.removeEventListener("visibilitychange", schedule);
      cancelAnimationFrame(frame);
    };
  }, [scope, reading, next, opening, paging?.pageRevision, tail]);

  const first = next?.scope === scope ? next.items[0] : undefined;
  function open() {
    if (!paging || paging.busy || !first || opening) return;
    paging.markOrigin();
    paging.closeSearch();
    setOpening(first.id);
    if (!locate("msg:" + first.id)) void paging.reveal(first.id);
  }
  useLayoutEffect(() => {
    if (!opening) return;
    if (first?.id !== opening || !reading) {
      setOpening(undefined);
      return;
    }
    if (paging?.busy) return;
    const target = locate("msg:" + opening);
    setOpening(undefined);
    if (!target) {
      setNext(old => old && { ...old, failed: true });
      return;
    }
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
    setNext(old => remove(old, new Set([opening])));
  }, [opening, first, paging?.busy, reading]);
  return reading && next && first ? {
    roleId: first.roleId, multiple: next.items.some(m => m.roleId !== first.roleId),
    count: next.items.length, partial: next.partial,
    failed: next.failed, open, busy: !!opening || !!paging?.busy,
  } : undefined;
}
