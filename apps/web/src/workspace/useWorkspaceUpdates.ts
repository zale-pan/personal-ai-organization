import { useCallback, useEffect, useRef, useState } from "react";
import { connectSse } from "../sse.ts";

type Scope = "workbench" | "state";
interface Refresh {
  scope: Scope;
  // No version means an unconditional resync (legacy event, reconnect or a gap).
  seq?: number;
}

interface Options {
  token: string;
  bound: boolean;
  collaborating: boolean;
  queueActive: boolean;
  busy: () => boolean;
  snapshotSeq: () => number | undefined;
  readState: () => Promise<void>;
  readWorkbench: () => Promise<void>;
}

function combine(a: Refresh | undefined, b: Refresh): Refresh {
  if (!a) return b;
  return {
    scope: a.scope === "state" || b.scope === "state" ? "state" : "workbench",
    seq: a.seq === undefined || b.seq === undefined ? undefined : Math.max(a.seq, b.seq),
  };
}

/** Coalesce bursts without postponing the first refresh. Interactive loads take priority. */
export function useWorkspaceUpdates(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const sawJob = useRef(false);
  useEffect(() => {
    if (options.queueActive) sawJob.current = true;
  }, [options.queueActive]);
  const [connected, setConnected] = useState(false);
  const requestSnapshot = useRef<() => number | undefined>(undefined);
  const requested = useRef(0);
  const [caughtUp, setCaughtUp] = useState(0);
  const catchUp = useCallback(() => requestSnapshot.current?.(), []);
  const { token } = options;
  useEffect(() => {
    if (!token) {
      setConnected(false);
      return;
    }
    let stopped = false;
    let live = false;
    let lastSync = performance.now();
    let seenReady = false;
    let seenSeq: number | undefined;
    let pending: Refresh | undefined;
    let arrival = 0;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      if (!stopped && pending && !timer && !running) timer = setTimeout(flush, 35);
    }
    function invalidate(change: Refresh) {
      pending = combine(pending, change);
      schedule();
    }
    async function flush() {
      timer = undefined;
      const reads = latest.current;
      if (stopped || !pending || token !== reads.token) return;
      if (reads.busy()) return schedule();
      const change = pending;
      pending = undefined;
      const ticket = arrival;
      arrival = 0;
      // A direct action (send, switch, etc.) may already have read this revision.
      if (change.seq !== undefined && change.seq <= (reads.snapshotSeq() ?? -1)) return;
      running = true;
      try {
        if (change.scope === "state" || !reads.bound) {
          await reads.readState();
          lastSync = performance.now();
        } else await reads.readWorkbench();
      } finally {
        if (ticket && !stopped) setCaughtUp(ticket);
        running = false;
        schedule();
      }
    }

    const disconnect = connectSse({
      token,
      onStatusChange(active) {
        // Headers alone don't guarantee that subscription events can reach us.
        if (stopped || active) return;
        live = false;
        setConnected(false);
      },
      onEvent(frame) {
        if (stopped || !["ready", "state-changed", "queue-changed"].includes(frame.event)) return;
        let data: { seq?: number; scope?: string } | null;
        try { data = JSON.parse(frame.data); } catch { data = null; }
        const seq = typeof data?.seq === "number" && Number.isSafeInteger(data.seq) ? data.seq : undefined;
        if (frame.event === "ready") {
          live = true;
          setConnected(true);
          // Subscription and the initial snapshot can complete in either order.
          if (seenReady) invalidate({ scope: "state" });
          else if (seq !== undefined) invalidate({ scope: "state", seq });
          seenReady = true;
          seenSeq = seq;
          return;
        }
        if (seq === undefined || seenSeq === undefined || seq > seenSeq + 1 || seq < seenSeq) {
          invalidate({ scope: "state" });
        } else {
          invalidate({ scope: data?.scope === "workbench" ? "workbench" : "state", seq });
        }
        seenSeq = seq;
      },
    });
    const online = () => {
      if (latest.current.bound) invalidate({ scope: "state" });
    };
    // A returning window may have missed the final SSE event. Coalesce
    // with any pending read and include task links, file paths and messages.
    requestSnapshot.current = () => {
      if (!latest.current.bound) return;
      arrival = ++requested.current;
      online();
      return arrival;
    };
    window.addEventListener("online", online);
    // The server watches both queue transitions and collaboration commits.
    // An idle live stream needs only a bounded catch-up for a lost final event.
    // A queue job may finish before the plan transaction, so check once soon
    // after it ends if the collaboration still looks active.
    const fallback = setInterval(() => {
      const reads = latest.current;
      if (running || reads.busy()) return;
      const settled = sawJob.current && !reads.queueActive;
      sawJob.current = reads.queueActive;
      if (!reads.bound || !(reads.queueActive || reads.collaborating)) {
        lastSync = performance.now();
        return;
      }
      if (!live || settled || performance.now() - lastSync >= 30_000) invalidate({ scope: "state" });
    }, 2000);
    return () => {
      stopped = true;
      clearInterval(fallback);
      clearTimeout(timer);
      window.removeEventListener("online", online);
      disconnect();
      requestSnapshot.current = undefined;
    };
  }, [token]);
  return { connected, catchUp, caughtUp };
}
