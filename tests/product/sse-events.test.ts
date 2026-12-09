import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { startServer } from "../../apps/local-server/http.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

interface ParsedSseEvent {
  event: string;
  data: string;
}

class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";
  private readonly queue: ParsedSseEvent[] = [];

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }

  private drainFrames(): void {
    const normalized = this.buffer.replace(/\r\n/g, "\n");
    let rest = normalized;
    while (true) {
      const idx = rest.indexOf("\n\n");
      if (idx === -1) break;
      const raw = rest.slice(0, idx);
      rest = rest.slice(idx + 2);
      if (!raw.trim()) continue;
      let event = "message";
      const dataLines: string[] = [];
      for (const line of raw.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value || "message";
        else if (field === "data") dataLines.push(value);
      }
      if (dataLines.length > 0 || event !== "message") {
        this.queue.push({ event, data: dataLines.join("\n") });
      }
    }
    this.buffer = rest;
  }

  async nextEvent(timeoutMs = 3000): Promise<ParsedSseEvent | null> {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }
    const deadline = Date.now() + timeoutMs;
    while (this.queue.length === 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for SSE event`);
      }
      let timer: NodeJS.Timeout | null = null;
      const result = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE event`)), remaining);
          timer.unref();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      if (result.done) {
        this.drainFrames();
        return this.queue.shift() ?? null;
      }
      this.buffer += this.decoder.decode(result.value, { stream: true });
      this.drainFrames();
    }
    return this.queue.shift()!;
  }

  async cancel(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // ignore cancel errors
    }
  }
}

test("GET /api/events enforces x-pa-token header and origin checks (no query string token)", async () => {
  const dir = createTempTestDir("sse-auth-");
  const store = WorkspaceStore.initialize(dir, "SSE Auth", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const server = await startServer({ store }, { token: "sse-secret" });
  try {
    const noToken = await fetch(`${server.url}/api/events`);
    assert.equal(noToken.status, 401);

    const wrongToken = await fetch(`${server.url}/api/events`, {
      headers: { "x-pa-token": "wrong-token" },
    });
    assert.equal(wrongToken.status, 401);

    const queryToken = await fetch(`${server.url}/api/events?token=sse-secret`);
    assert.equal(queryToken.status, 401);

    const badOrigin = await fetch(`${server.url}/api/events`, {
      headers: { "x-pa-token": "sse-secret", origin: "http://evil.example" },
    });
    assert.equal(badOrigin.status, 403);
  } finally {
    await server.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* scratch */ }
  }
});

test("GET /api/events streams ready and state-changed on POST /api/messages", async () => {
  const dir = createTempTestDir("sse-stream-");
  const store = WorkspaceStore.initialize(dir, "SSE Stream", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const server = await startServer({ store }, { token: "sse-secret" });
  const controller = new AbortController();
  let reader: SseReader | null = null;
  try {
    const res = await fetch(`${server.url}/api/events`, {
      headers: { "x-pa-token": "sse-secret" },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/i);
    assert.match(res.headers.get("cache-control") ?? "", /no-cache/i);
    assert.ok(res.body, "SSE response must have a readable body");

    reader = new SseReader(res.body);
    const ready = await reader.nextEvent(3000);
    assert.ok(ready, "expected ready event");
    assert.equal(ready.event, "ready");
    assert.deepEqual(JSON.parse(ready.data), { ok: true });

    const postRes = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pa-token": "sse-secret",
        origin: server.url,
      },
      body: JSON.stringify({ roleId: "impl", author: "user", body: "hello sse" }),
    });
    assert.equal(postRes.status, 201);

    const changed = await reader.nextEvent(3000);
    assert.ok(changed, "expected state-changed event");
    assert.equal(changed.event, "state-changed");
    const parsed = JSON.parse(changed.data) as { reason?: string };
    assert.equal(parsed.reason, "/api/messages");
  } finally {
    controller.abort();
    if (reader) await reader.cancel();
    await server.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* scratch */ }
  }
});

test("running.close() completes promptly with an open SSE client connected", async () => {
  const dir = createTempTestDir("sse-close-");
  const store = WorkspaceStore.initialize(dir, "SSE Close", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const server = await startServer({ store }, { token: "sse-secret" });
  let reader: SseReader | null = null;
  try {
    const res = await fetch(`${server.url}/api/events`, {
      headers: { "x-pa-token": "sse-secret" },
    });
    assert.equal(res.status, 200);
    assert.ok(res.body);
    reader = new SseReader(res.body);
    const ready = await reader.nextEvent(3000);
    assert.equal(ready?.event, "ready");

    const startedAt = Date.now();
    await server.close();
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 2000, `server.close() took too long with open SSE client: ${elapsedMs}ms`);

    const eof = await reader.nextEvent(2000);
    assert.equal(eof, null, "expected SSE stream to end cleanly on server close");
  } finally {
    if (reader) await reader.cancel();
    store.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* scratch */ }
  }
});
