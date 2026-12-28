import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { startServer } from "../../apps/local-server/http.ts";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

function root(): string {
  return createTempTestDir("run-http-");
}

test("run HTTP endpoints enforce boundaries and expose persisted logs", async () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "HTTP runs");
  const task = store.createDraftTask("Task");
  const round = store.createDraftRound(task.id, "round-001");
  const server = await startServer({ store }, {
    token: "secret-token", staticDir: resolve("apps/web/dist"),
  });
  const headers = { "content-type": "application/json", "x-pa-token": "secret-token", origin: server.url };
  try {
    const unauthorized = await fetch(`${server.url}/api/runs`, {
      method: "POST", headers: { ...headers, "x-pa-token": "bad" },
      body: JSON.stringify({ taskId: task.id, roundId: round.id, backend: "local-diagnostic", requestId: "r1" }),
    });
    assert.equal(unauthorized.status, 401);
    const badBackend = await fetch(`${server.url}/api/runs`, {
      method: "POST", headers,
      body: JSON.stringify({ taskId: task.id, roundId: round.id, backend: "codex", requestId: "r1" }),
    });
    assert.equal(badBackend.status, 400);
    const wrongRound = await fetch(`${server.url}/api/runs`, {
      method: "POST", headers,
      body: JSON.stringify({ taskId: "other", roundId: round.id, backend: "local-diagnostic", requestId: "r1" }),
    });
    assert.equal(wrongRound.status, 400);
    const numeric = await fetch(`${server.url}/api/runs`, {
      method: "POST", headers,
      body: JSON.stringify({ taskId: task.id, roundId: round.id, backend: "local-diagnostic", requestId: 123 }),
    });
    assert.equal(numeric.status, 400);
    const extra = await fetch(`${server.url}/api/runs`, {
      method: "POST", headers,
      body: JSON.stringify({ taskId: task.id, roundId: round.id, backend: "local-diagnostic",
        requestId: "r1", argv: ["evil"] }),
    });
    assert.equal(extra.status, 400);
    const created = await fetch(`${server.url}/api/runs`, {
      method: "POST", headers,
      body: JSON.stringify({ taskId: task.id, roundId: round.id, backend: "local-diagnostic", requestId: "r1" }),
    });
    assert.equal(created.status, 201);
    const run = await created.json() as { id: string; state: string };
    let state = run.state;
    for (let index = 0; index < 100 && state !== "succeeded"; index += 1) {
      await new Promise((delay) => setTimeout(delay, 30));
      const list = await fetch(`${server.url}/api/runs`, { headers });
      const runs = await list.json() as Array<{ state: string }>;
      state = runs[0].state;
    }
    assert.equal(state, "succeeded");
    const logs = await fetch(`${server.url}/api/runs/${run.id}/logs?stream=stdout&offset=0`, { headers });
    assert.equal(logs.status, 200);
    const payload = await logs.json() as { bytes_base64: string; next_offset: number; total: number };
    assert.ok(payload.next_offset > 0);
    assert.equal(Buffer.from(payload.bytes_base64, "base64").length, payload.total);
    const invalidOffset = await fetch(`${server.url}/api/runs/${run.id}/logs?stream=stdout&offset=-1`, { headers });
    assert.equal(invalidOffset.status, 400);
    const unknown = await fetch(`${server.url}/api/state?roleId=forged`, { headers });
    assert.equal(unknown.status, 403);
  } finally {
    await server.close();
    store.close();
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("queue HTTP routes enforce bindings, explicit dispatch, strict inputs, and active-run workspace guard", async () => {
  const path = root();
  const secondPath = root();
  const store = WorkspaceStore.initialize(path, "HTTP queue");
  const task = store.createDraftTask("Queue HTTP Task");
  const round = store.createDraftRound(task.id, "round-001");
  const queue = new RunQueue(store);
  const host: { store: WorkspaceStore | null; queue?: RunQueue } = { store, queue };
  const server = await startServer(host, {
    token: "queue-http-token", staticDir: resolve("apps/web/dist"),
  });
  const headers = { "content-type": "application/json", "x-pa-token": "queue-http-token", origin: server.url };
  try {
    const stateRes = await fetch(`${server.url}/api/state`, { headers });
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json() as { workspaceBinding: unknown; queue: unknown[] };
    assert.deepEqual(state.queue, []);

    const badToken = await fetch(`${server.url}/api/queue`, {
      method: "POST",
      headers: { ...headers, "x-pa-token": "wrong" },
      body: JSON.stringify({
        workspaceBinding: state.workspaceBinding,
        taskId: task.id, roundId: round.id, backend: "local-diagnostic", backendVersion: "1", requestId: "qh-1",
      }),
    });
    assert.equal(badToken.status, 401);

    const extraField = await fetch(`${server.url}/api/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        workspaceBinding: state.workspaceBinding,
        taskId: task.id, roundId: round.id, backend: "local-diagnostic", backendVersion: "1", requestId: "qh-1",
        argv: ["evil"],
      }),
    });
    assert.equal(extraField.status, 400);

    const staleBinding = await fetch(`${server.url}/api/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        workspaceBinding: { ...(state.workspaceBinding as Record<string, unknown>), projectId: "foreign" },
        taskId: task.id, roundId: round.id, backend: "local-diagnostic", backendVersion: "1", requestId: "qh-1",
      }),
    });
    assert.equal(staleBinding.status, 409);

    const submit1 = await fetch(`${server.url}/api/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        workspaceBinding: state.workspaceBinding,
        taskId: task.id, roundId: round.id, backend: "local-diagnostic", backendVersion: "1", requestId: "qh-1",
      }),
    });
    assert.equal(submit1.status, 201);
    const job = await submit1.json() as { id: string; state: string };
    assert.equal(job.state, "queued");

    const submitDup = await fetch(`${server.url}/api/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        workspaceBinding: state.workspaceBinding,
        taskId: task.id, roundId: round.id, backend: "local-diagnostic", backendVersion: "1", requestId: "qh-1",
      }),
    });
    assert.equal(submitDup.status, 200);

    // GET /api/queue must not auto-start queued work
    const getList = await fetch(`${server.url}/api/queue`, { headers });
    assert.equal(getList.status, 200);
    const listDocs = await getList.json() as Array<{ state: string }>;
    assert.equal(listDocs[0].state, "queued");

    const forgedEvent = await fetch(`${server.url}/api/queue/${job.id}/events`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workspaceBinding: state.workspaceBinding, state: "succeeded" }),
    });
    assert.equal(forgedEvent.status, 404);

    const start = (options: Record<string, unknown>) => fetch(`${server.url}/api/queue/start`, {
      method: "POST", headers,
      body: JSON.stringify({ workspaceBinding: state.workspaceBinding, ...options }),
    });
    for (const expectedJobId of [null, "", "  ", 1, {}, ["job"], "bad\nvalue"]) {
      assert.equal((await start({ expectedJobId })).status, 400);
    }
    assert.equal((await start({ expectedJobId: job.id, unexpected: true })).status, 400);
    assert.equal((await start({ expectedJobId: job.id, workspaceBinding: {} })).status, 409);
    assert.equal(queue.get(job.id).attempt, 0);
    const started = await start({ expectedJobId: job.id });
    assert.equal(started.status, 200);
    assert.equal((await started.json()).id, job.id);

    let finalState = "queued";
    for (let i = 0; i < 100 && finalState !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      const r = await fetch(`${server.url}/api/queue`, { headers });
      const items = await r.json() as Array<{ state: string }>;
      finalState = items[0].state;
    }
    assert.equal(finalState, "succeeded");

    const queuedSecond = await fetch(`${server.url}/api/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        workspaceBinding: state.workspaceBinding,
        taskId: task.id, roundId: round.id, backend: "local-diagnostic", backendVersion: "1", requestId: "qh-2",
      }),
    });
    assert.equal(queuedSecond.status, 201);
    const job2 = await queuedSecond.json() as { id: string };
    const staleStart = await start({ expectedJobId: job.id });
    assert.equal(staleStart.status, 409);
    assert.equal((await staleStart.json()).code, "QUEUE_HEAD_CHANGED");
    assert.equal(queue.get(job2.id).attempt, 0);
    assert.equal(queue.get(job2.id).state, "queued");
    const cancelled = await fetch(`${server.url}/api/queue/${job2.id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workspaceBinding: state.workspaceBinding }),
    });
    assert.equal(cancelled.status, 200);
    assert.equal(((await cancelled.json()) as { state: string }).state, "cancelled");
    const empty = await start({});
    assert.equal(empty.status, 200);
    assert.equal(await empty.json(), null);

    const switchRes = await fetch(`${server.url}/api/workspace`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: secondPath, name: "Second" }),
    });
    assert.equal(switchRes.status, 201);
  } finally {
    await server.close();
    await host.queue?.close();
    if (host.store?.db.isOpen) host.store.close();
    if (store.db.isOpen) store.close();
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
    try { rmSync(secondPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("HTTP state exposes unconfigured codex status cleanly and rejects unexpected agentRequestId on local-diagnostic", async () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "HTTP Codex Compat");
  const task = store.createDraftTask("Compat Task");
  const round = store.createDraftRound(task.id, "round-001");
  const server = await startServer({ store }, { token: "tok-compat" });
  const headers = { "content-type": "application/json", "x-pa-token": "tok-compat", origin: server.url };
  try {
    const stateRes = await fetch(`${server.url}/api/state`, { headers });
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      workspaceBinding: unknown;
      codexStatus: { executableConfigured: boolean; status: string };
      agentSessions: unknown[];
      agentApprovals: unknown[];
    };
    assert.equal(state.codexStatus.executableConfigured, false);
    assert.equal(state.codexStatus.status, "unconfigured");
    assert.deepEqual(state.agentSessions, []);
    assert.deepEqual(state.agentApprovals, []);

    const badQueue = await fetch(`${server.url}/api/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        workspaceBinding: state.workspaceBinding,
        taskId: task.id,
        roundId: round.id,
        backend: "local-diagnostic",
        backendVersion: "1",
        requestId: "qh-bad-ar",
        agentRequestId: "unexpected-ar",
      }),
    });
    assert.equal(badQueue.status, 400);
  } finally {
    await server.close();
    store.close();
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});
