import { useEffect, useRef, useState } from "react";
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
  poll: boolean;
  running: boolean;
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
  const [connected, setConnected] = useState(false);
  const { token } = options;
  useEffect(() => {
    if (!token) {
      setConnected(false);
      return;
    }
    let stopped = false;
    let live = false;
    let seenReady = false;
    let seenSeq: number | undefined;
    let pending: Refresh | undefined;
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
      // A direct action (send, switch, etc.) may already have read this revision.
      if (change.seq !== undefined && change.seq <= (reads.snapshotSeq() ?? -1)) return;
      running = true;
      try {
        if (change.scope === "state" || !reads.bound) await reads.readState();
        else await reads.readWorkbench();
      } finally {
        running = false;
        schedule();
      }
    }

    const disconnect = connectSse({
      token,
      onStatusChange(active) {
        if (stopped) return;
        live = active;
        setConnected(active);
      },
      onEvent(frame) {
        if (stopped || !["ready", "state-changed", "queue-changed"].includes(frame.event)) return;
        let data: { seq?: number; scope?: string } | null;
        try { data = JSON.parse(frame.data); } catch { data = null; }
        const seq = typeof data?.seq === "number" && Number.isSafeInteger(data.seq) ? data.seq : undefined;
        if (frame.event === "ready") {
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
    window.addEventListener("online", online);
    // A queue event can precede the final plan transaction. Do not rely on
    // the queue alone while a collaboration is still in flight.
    const fallback = setInterval(() => {
      const { bound, poll, running } = latest.current;
      if (bound && (poll || (running && !live))) invalidate({ scope: "state" });
    }, 2000);
    return () => {
      stopped = true;
      clearInterval(fallback);
      clearTimeout(timer);
      window.removeEventListener("online", online);
      disconnect();
    };
  }, [token]);
  return connected;
}
