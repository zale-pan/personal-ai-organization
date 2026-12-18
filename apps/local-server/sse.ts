import type { IncomingMessage, ServerResponse } from "node:http";

export interface SseStateSnapshot {
  queueFingerprint: string;
  stateFingerprint: string;
}

type Scope = "workbench" | "state";

export interface SseHubOptions {
  heartbeatMs?: number;
  watchIntervalMs?: number;
  coalesceMs?: number;
  getSnapshot: () => SseStateSnapshot | null;
}

export class SseHub {
  private readonly clients = new Set<ServerResponse>();
  private readonly heartbeatMs: number;
  private readonly watchIntervalMs: number;
  private readonly coalesceMs: number;
  private readonly getSnapshot: () => SseStateSnapshot | null;

  private closed = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private watcherTimer: NodeJS.Timeout | null = null;
  private stateEmitTimer: NodeJS.Timeout | null = null;
  private queueEmitTimer: NodeJS.Timeout | null = null;
  private pendingStateReason: string | null = null;
  private pendingQueueReason: string | null = null;
  private lastSnapshot: SseStateSnapshot | null = null;
  private pendingScope: Scope = "workbench";
  private seq = 0;

  constructor(options: SseHubOptions) {
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.watchIntervalMs = options.watchIntervalMs ?? 250;
    this.coalesceMs = options.coalesceMs ?? 25;
    this.getSnapshot = options.getSnapshot;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  // Per connection epoch, not the raw DB revision. Transaction counts can
  // encode private activity. Only published invalidations advance this cursor.
  get sequence(): number {
    return this.seq;
  }

  addClient(request: IncomingMessage, response: ServerResponse): void {
    if (this.closed) {
      response.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "service is shutting down", code: "SERVICE_STOPPING" }));
      return;
    }

    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "connection": "keep-alive",
      "x-accel-buffering": "no",
    });
    response.flushHeaders?.();
    response.write(`event: ready\ndata: ${JSON.stringify({ ok: true, seq: this.seq, scope: "state" })}\n\n`);

    this.clients.add(response);

    const cleanup = () => {
      if (!this.clients.delete(response)) return;
      if (this.clients.size === 0) {
        this.stopHeartbeat();
        this.stopWatcher();
      }
    };

    request.on("close", cleanup);
    response.on("close", cleanup);
    response.on("error", cleanup);

    this.ensureHeartbeat();
    // A second subscriber cannot consume the first subscriber's pending change.
    if (this.clients.size === 1) this.syncBaselineAndMaybeWatch();
  }

  emitStateChanged(reason: string): void {
    if (this.closed) return;
    this.syncBaselineAndMaybeWatch();
    this.scheduleStateEmit(reason);
  }

  emitQueueChanged(reason: string): void {
    if (this.closed) return;
    this.syncBaselineAndMaybeWatch();
    this.scheduleQueueEmit(reason);
  }

  private scheduleStateEmit(reason: string, scope: Scope = "state"): void {
    if (this.closed || this.clients.size === 0) return;
    if (scope === "state") this.pendingScope = "state";
    this.pendingStateReason = reason;
    if (this.stateEmitTimer) return;
    this.stateEmitTimer = setTimeout(() => {
      this.stateEmitTimer = null;
      const emitReason = this.pendingStateReason ?? reason;
      this.pendingStateReason = null;
      const pendingScope = this.pendingScope;
      this.pendingScope = "workbench";
      this.broadcast("state-changed", emitReason, pendingScope);
    }, this.coalesceMs);
    this.stateEmitTimer.unref();
  }

  private scheduleQueueEmit(reason: string): void {
    if (this.closed || this.clients.size === 0) return;
    this.pendingQueueReason = reason;
    if (this.queueEmitTimer) return;
    this.queueEmitTimer = setTimeout(() => {
      this.queueEmitTimer = null;
      const emitReason = this.pendingQueueReason ?? reason;
      this.pendingQueueReason = null;
      this.broadcast("queue-changed", emitReason, this.pendingScope);
    }, this.coalesceMs);
    this.queueEmitTimer.unref();
  }

  close(): void {
    this.closed = true;
    this.stopHeartbeat();
    this.stopWatcher();
    if (this.stateEmitTimer) {
      clearTimeout(this.stateEmitTimer);
      this.stateEmitTimer = null;
    }
    if (this.queueEmitTimer) {
      clearTimeout(this.queueEmitTimer);
      this.queueEmitTimer = null;
    }
    this.pendingStateReason = null;
    this.pendingQueueReason = null;
    this.lastSnapshot = null;

    const active = [...this.clients];
    this.clients.clear();
    for (const res of active) {
      try {
        res.end();
      } catch {
        // ignore write/end errors during shutdown
      }
      try {
        res.socket?.end();
      } catch {
        // ignore socket errors during shutdown
      }
    }
  }

  private broadcast(event: string, reason: string, scope: Scope): void {
    if (this.closed || this.clients.size === 0) return;
    // All viewers share the stream. Never include arbitrary reasons or route
    // segments (conversation IDs, role IDs, job IDs, project paths) on it.
    const safe = ["/api/messages", "background-queue", "background-state"].includes(reason)
      ? reason : "changed";
    const payload = { reason: safe, seq: ++this.seq, scope };
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...this.clients]) {
      if (res.writableEnded || res.destroyed) {
        this.clients.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        this.clients.delete(res);
      }
    }
    if (this.clients.size === 0) {
      this.stopHeartbeat();
      this.stopWatcher();
    }
  }

  private ensureHeartbeat(): void {
    if (this.closed || this.heartbeatTimer || this.clients.size === 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.closed || this.clients.size === 0) {
        this.stopHeartbeat();
        return;
      }
      for (const res of [...this.clients]) {
        if (res.writableEnded || res.destroyed) {
          this.clients.delete(res);
          continue;
        }
        try {
          res.write(": ping\n\n");
        } catch {
          this.clients.delete(res);
        }
      }
      if (this.clients.size === 0) {
        this.stopHeartbeat();
        this.stopWatcher();
      }
    }, this.heartbeatMs);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private syncBaselineAndMaybeWatch(): void {
    if (this.closed || this.clients.size === 0) return;
    const snap = this.safeGetSnapshot();
    this.lastSnapshot = snap;
    if (snap) {
      this.ensureWatcher();
    }
  }

  private ensureWatcher(): void {
    if (this.closed || this.watcherTimer || this.clients.size === 0) return;
    this.watcherTimer = setInterval(() => {
      if (this.closed || this.clients.size === 0) {
        this.stopWatcher();
        return;
      }
      const next = this.safeGetSnapshot();
      const prev = this.lastSnapshot;
      // A transient busy read must not discard the last observed revision.
      if (!next) return;
      this.lastSnapshot = next;

      if (prev) {
        const queueChanged = next.queueFingerprint !== prev.queueFingerprint;
        const stateChanged = next.stateFingerprint !== prev.stateFingerprint;
        if (queueChanged) {
          this.scheduleQueueEmit("background-queue");
          this.scheduleStateEmit("background-queue", stateChanged ? "state" : "workbench");
        } else if (stateChanged) {
          this.scheduleStateEmit("background-state");
        }
      }

    }, this.watchIntervalMs);
    this.watcherTimer.unref();
  }

  private stopWatcher(): void {
    if (this.watcherTimer) {
      clearInterval(this.watcherTimer);
      this.watcherTimer = null;
    }
  }

  private safeGetSnapshot(): SseStateSnapshot | null {
    try {
      return this.getSnapshot();
    } catch {
      return null;
    }
  }
}
