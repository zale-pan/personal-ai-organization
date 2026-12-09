import type { IncomingMessage, ServerResponse } from "node:http";

export interface SseStateSnapshot {
  hasActiveWork: boolean;
  queueFingerprint: string;
  stateFingerprint: string;
}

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

  constructor(options: SseHubOptions) {
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.watchIntervalMs = options.watchIntervalMs ?? 250;
    this.coalesceMs = options.coalesceMs ?? 25;
    this.getSnapshot = options.getSnapshot;
  }

  get clientCount(): number {
    return this.clients.size;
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
    response.write('event: ready\ndata: {"ok":true}\n\n');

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
    this.syncBaselineAndMaybeWatch();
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

  private scheduleStateEmit(reason: string): void {
    if (this.closed || this.clients.size === 0) return;
    this.pendingStateReason = reason;
    if (this.stateEmitTimer) return;
    this.stateEmitTimer = setTimeout(() => {
      this.stateEmitTimer = null;
      const emitReason = this.pendingStateReason ?? reason;
      this.pendingStateReason = null;
      this.broadcast("state-changed", { reason: emitReason });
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
      this.broadcast("queue-changed", { reason: emitReason });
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

  private broadcast(event: string, payload: Record<string, unknown>): void {
    if (this.closed || this.clients.size === 0) return;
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
    if (snap?.hasActiveWork) {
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
      this.lastSnapshot = next;

      if (!next) {
        this.stopWatcher();
        return;
      }

      if (prev) {
        const queueChanged = next.queueFingerprint !== prev.queueFingerprint;
        const stateChanged = next.stateFingerprint !== prev.stateFingerprint;
        if (queueChanged) {
          this.scheduleQueueEmit("background-queue");
          this.scheduleStateEmit("background-queue");
        } else if (stateChanged) {
          this.scheduleStateEmit("background-state");
        }
      }

      if (!next.hasActiveWork) {
        this.stopWatcher();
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
