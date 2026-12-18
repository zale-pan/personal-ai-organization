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
    assert.deepEqual(JSON.parse(ready.data), { ok: true, seq: 0, scope: "state" });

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
    assert.deepEqual(JSON.parse(changed.data), { reason: "/api/messages", seq: 1, scope: "state" });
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

test("background writes invalidate an idle snapshot, omit private identifiers and resume with the latest sequence", async () => {
  const dir = createTempTestDir("sse-background-");
  const store = WorkspaceStore.initialize(dir, "SSE", [
    { id: "private-role", name: "Implementation", kind: "implementation" },
  ]);
  const token = "sse-change-test";
  const server = await startServer({ store, autoDiscoverEnabled: false }, { token });
  const headers = { "x-pa-token": token };
  const connect = async () => new SseReader((await fetch(server.url + "/api/events", { headers })).body!);
  let reader: SseReader | undefined;
  try {
    reader = await connect();
    assert.deepEqual(JSON.parse((await reader.nextEvent())!.data), { ok: true, scope: "state", seq: 0 });
    // No HTTP write, no active jobs. This exercises the watcher itself.
    const thread = store.createConversation({ title: "PRIVATE-CONVERSATION" });
    const message = store.sendMessage({
      author: "user", audience: ["private-role"], conversationId: thread.id, body: "PRIVATE-BODY",
    });
    const observed = await reader.nextEvent();
    assert.equal(observed?.event, "state-changed");
    assert.deepEqual(JSON.parse(observed.data), { reason: "background-state", scope: "state", seq: 1 });
    server.emitStateChanged("/api/conversations/" + thread.id + "/handoff");
    server.emitStateChanged("/api/private-role/" + message.id);
    const merged = await reader.nextEvent();
    assert.deepEqual(JSON.parse(merged!.data), { reason: "changed", scope: "state", seq: 2 });
    await reader.cancel();
    reader = await connect();
    assert.deepEqual(JSON.parse((await reader.nextEvent())!.data), { ok: true, scope: "state", seq: 2 });
    for (const endpoint of ["/api/state", "/api/workbench"]) {
      const snapshot = await (await fetch(server.url + endpoint, { headers })).json();
      assert.equal(snapshot.changeSeq, 2);
    }
  } finally {
    await reader?.cancel();
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("revision watcher distinguishes log progress from execution transitions and coalesces mixed updates", async () => {
  const dir = createTempTestDir("sse-scopes-");
  const store = WorkspaceStore.initialize(dir, "SSE", []);
  const db = store.db;
  const token = "sse-scope-test";
  const server = await startServer({ store, autoDiscoverEnabled: false }, { token });
  let reader: SseReader | undefined;
  try {
    const headers = { "x-pa-token": token };
    const res = await fetch(server.url + "/api/events", { headers });
    reader = new SseReader(res.body!);
    await reader.nextEvent();
    db.prepare(
      "INSERT INTO runs(id,project_id,task_id,round_id,backend,state,request_id,request_fingerprint,created_at,command_path,result_path) " +
      "VALUES('r',?,'t','round','stub','running','req','fp','now','cmd','out')",
    ).run(store.projectId);
    let seq = 0;
    const pair = async (scope: string) => {
      for (const kind of ["queue-changed", "state-changed"]) {
        const frame = await reader!.nextEvent();
        assert.equal(frame?.event, kind);
        assert.deepEqual(JSON.parse(frame.data), { seq: ++seq, scope, reason: "background-queue" });
      }
    };
    await pair("state");
    db.exec("UPDATE runs SET stdout_bytes=88 WHERE id='r'");
    await pair("workbench");
    db.exec("UPDATE runs SET stdout_bytes=96 WHERE id='r'");
    store.sendMessage({ author: "owner", body: "同时更新" });
    await pair("state");
    db.exec("UPDATE runs SET state='succeeded' WHERE id='r'");
    await pair("state");
  } finally {
    await reader?.cancel();
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
