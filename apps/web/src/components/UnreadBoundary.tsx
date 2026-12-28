import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TimelinePaging } from "../workspace/useTimelineWindow.ts";
import "./UnreadBoundary.css";

type Location = { scope?: string; first?: number; id?: string; finding?: boolean; reached?: boolean; failed?: boolean };

export function useUnreadBoundary(
  scope: string, previousCount: number | undefined, total: number,
  messages: { id: string }[], paging?: TimelinePaging,
) {
  const active = previousCount !== undefined && previousCount < total && !!paging;
  const [location, setLocation] = useState<Location>({});
  const seen = location.scope === scope ? location.first ?? previousCount : previousCount;
  const count = seen !== undefined ? total - seen : 0;
  const line = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    // Repeated interruptions extend the same unread range until its first
    // message was actually seen. Keep in-flight lookups tied to that range.
    setLocation(previous => {
      // Search temporarily hides the separator. Closing it must not revive
      // a boundary already read in this conversation.
      if (!active || previousCount === undefined) return previous.scope === scope && previous.reached ? previous : {};
      if (previous.scope === scope && previous.first !== undefined &&
          (previous.first === previousCount || !previous.reached && previous.first < previousCount)) return previous;
      return { scope, first: previousCount };
    });
  }, [scope, previousCount, active]);
  useLayoutEffect(() => () => request.current?.abort(), [scope, seen, active]);

  // The current page normally contains the first unread message. Retain its
  // real ID when older pages load. Only a user gesture may issue an OFFSET read.
  const local = !paging?.after && count > 0 && count <= messages.length ? messages[messages.length - count].id : undefined;
  const id = active ? location.id ?? local : undefined;
  const shown = id && messages.some(m => m.id === id) ? id : undefined;
  useLayoutEffect(() => {
    if (local && active && !location.id) setLocation(prev => ({ ...prev, id: local }));
  }, [active, local, location.id]);

  useEffect(() => {
    const marker = line.current;
    if (!marker || !shown || location.reached || location.finding || paging?.busy) return;
    const visible = () => document.visibilityState === "visible" && document.hasFocus();
    const observer = new IntersectionObserver(entries => {
      if (visible() && entries.some(entry => entry.intersectionRatio >= 0.5))
        setLocation(prev => prev.scope === scope && prev.first === seen ? { ...prev, reached: true } : prev);
    }, { root: marker.closest(".messages"), threshold: 0.5 });
    const update = () => {
      observer.disconnect();
      if (visible()) observer.observe(marker);
    };
    update();
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [scope, seen, shown, location.reached, location.finding, paging?.busy]);

  const [arrival, setArrival] = useState<AbortController>();
  useEffect(() => {
    if (!arrival || arrival.signal.aborted) return;
    const marker = line.current;
    if (marker) {
      marker.focus({ preventScroll: true });
      marker.scrollIntoView({ block: "start" });
    }
    setLocation(prev => ({ ...prev, finding: false, reached: !!marker, failed: !marker }));
  }, [arrival]);

  async function locate() {
    if (seen === undefined || !paging || paging.busy || location.finding) return;
    paging.markOrigin();
    const controller = request.current = new AbortController();
    setLocation(prev => ({ ...prev, finding: true, failed: false }));
    try {
      const messageId = id ?? await paging.firstUnread(seen, controller.signal);
      if (controller.signal.aborted) return;
      if (!shown) await paging.reveal(messageId, controller.signal);
      if (controller.signal.aborted) return;
      setLocation(prev => ({ ...prev, id: messageId, finding: true }));
      setArrival(controller);
    } catch {
      if (!controller.signal.aborted) setLocation(prev => ({ ...prev, id: undefined, finding: false, failed: true }));
    }
  }

  return {
    entry: shown && "msg:" + shown,
    marker: <div key="unread-boundary" className="unread-boundary" role="separator"
      ref={line} tabIndex={-1} aria-label="上次读到这里">上次读到这里</div>,
    jump: active && !location.reached && <button type="button" className="unread-locate"
      title={location.failed ? "定位失败，点击重试" : "定位首条未读消息"}
      aria-label={location.failed ? "定位失败，点击重试" : "定位首条未读消息"}
      disabled={location.finding || !!paging.busy} onClick={locate}>
      {location.finding ? "定位中…" : location.failed ? "重试定位" : count + " 条新消息"}
    </button>,
  };
}
