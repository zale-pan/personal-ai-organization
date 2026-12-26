import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir, resolveTestRoot } from "./test-root.ts";

function root(): string {
  return createTempTestDir("http-");
}

test("unbound server can initialize a workspace through the public API", async () => {
  const path = root();
  const host: { store: WorkspaceStore | null } = { store: null };
  const server = await startServer(host, {
    token: "secret-token", staticDir: resolve("apps/web/dist"),
  });
  try {
    const before = await fetch(`${server.url}/api/state`, { headers: { "x-pa-token": "secret-token" } });
    assert.equal((await before.json() as { bound: boolean }).bound, false);
    const bound = await fetch(`${server.url}/api/workspace`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": "secret-token", origin: server.url },
      body: JSON.stringify({ path, name: "Bound", roles: [] }),
    });
    assert.equal(bound.status, 201);
    const after = await fetch(`${server.url}/api/state`, { headers: { "x-pa-token": "secret-token" } });
    assert.equal((await after.json() as { bound: boolean }).bound, true);
  } finally {
    await server.close();
    host.store?.close();
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("a recent workspace never initializes a missing project or migrates an unverified identity", async t => {
  const base = root();
  const current = WorkspaceStore.initialize(join(base, "当前"), "同名项目", []);
  const host: { store: WorkspaceStore | null } = { store: current };
  const server = await startServer(host, { token: "recent-test" });
  t.after(async () => {
    await server.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const attempt = async (path: string, expectedProjectId: string | null, expectedWorkspaceMode?: string) => {
    const response = await fetch(server.url + "/api/workspace", {
      method: "POST", headers: { origin: server.url, "content-type": "application/json", "x-pa-token": "recent-test" },
      body: JSON.stringify({ path, expectedProjectId, expectedWorkspaceMode }),
    });
    assert.equal(response.status, 409);
    assert.equal(host.store, current);
  };
  const absent = join(base, "缺失");
  await attempt(absent, "other");
  await attempt(absent, current.projectId, "restored-read-only");
  await attempt(absent, current.projectId, "read-write");
  assert.equal(existsSync(absent), false);
  mkdirSync(absent);
  await attempt(absent, null);
  await attempt(absent, "unrecognized");
  assert.equal(existsSync(join(absent, ".personal-agent")), false);
  const replacement = WorkspaceStore.initialize(absent, "同名项目", []);
  const id = replacement.projectId;
  replacement.close();
  const metadata = join(absent, ".personal-agent", "metadata.json");
  const database = join(absent, ".personal-agent", "state.sqlite");
  const content = readFileSync(database);
  const original = readFileSync(metadata);
  await attempt(absent, current.projectId);
  await attempt(absent, id, "restored-read-only");
  await attempt(current.root, current.projectId, "restored-read-only");
  await attempt(absent, id, "invalid-mode");
  assert.deepEqual(readFileSync(database), content);
  assert.deepEqual(readFileSync(metadata), original);
  rmSync(database);
  await attempt(absent, id);
  assert.equal(existsSync(database), false);
});

test("a workspace switch and project writes exclude each other before reading request bodies", async t => {
  const base = root();
  const first = join(base, "first");
  const second = join(base, "second");
  const host: WorkspaceHost = { store: WorkspaceStore.initialize(join(base, "initial"), "Initial", []) };
  const server = await startServer(host, { token: "switch-test" });
  const headers = { origin: server.url, "content-type": "application/json", "x-pa-token": "switch-test" };
  const url = server.url + "/api/workspace";
  const start = async (endpoint: string) => {
    const request = httpRequest(endpoint, { method: "POST", headers: { ...headers, expect: "100-continue" } });
    const ready = once(request, "continue");
    request.flushHeaders();
    await ready;
    return request;
  };
  const finish = async (request: Awaited<ReturnType<typeof start>>, body: object) => {
    const done = once(request, "response");
    request.end(JSON.stringify(body));
    const [response] = await done;
    response.resume();
    assert.equal(response.statusCode, 201);
  };
  const request = await start(url);
  let messageRequest: typeof request | undefined;
  t.after(async () => {
    request.destroy();
    messageRequest?.destroy();
    await server.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const compete = () => fetch(url, { method: "POST", headers, body: JSON.stringify({ path: second }) });
  const rejected = await compete();
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json() as { code: string }).code, "RESOURCE_BUSY");
  assert.equal(existsSync(second), false);
  const message = { roleId: null, author: "user", body: "only in first" };
  for (const endpoint of ["messages", "conversations", "queue"]) {
    const blocked = await fetch(server.url + "/api/" + endpoint, {
      method: "POST", headers, body: JSON.stringify(message),
    });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json() as { code: string }).code, "RESOURCE_BUSY");
  }
  assert.equal(host.store?.listMessages().length, 0);
  await finish(request, { path: first });
  assert.equal(host.store?.root, first);
  assert.equal(host.store?.listMessages().length, 0);
  messageRequest = await start(server.url + "/api/messages");
  const duringMessage = await compete();
  assert.equal(duringMessage.status, 409);
  assert.equal((await duringMessage.json() as { code: string }).code, "RESOURCE_BUSY");
  assert.equal(existsSync(second), false);
  await finish(messageRequest, message);
  assert.deepEqual(host.store?.listMessages().map(row => row.body), ["only in first"]);
  assert.equal((await compete()).status, 201);
  assert.equal(host.store?.root, second);
  assert.equal(host.store?.listMessages().length, 0);
});

test("local HTTP requires token and same origin for writes", async () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "HTTP", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const server = await startServer({ store }, {
    token: "secret-token", staticDir: resolve("apps/web/dist"),
  });
  try {
    assert.equal((await fetch(`${server.url}/api/state`)).status, 401);
    const badOrigin = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": "secret-token", origin: "http://evil.test" },
      body: JSON.stringify({ roleId: "impl", author: "user", body: "blocked" }),
    });
    assert.equal(badOrigin.status, 403);
    const created = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": "secret-token", origin: server.url },
      body: JSON.stringify({ roleId: "impl", author: "user", body: "accepted" }),
    });
    assert.equal(created.status, 201);
    const state = await fetch(`${server.url}/api/state`, { headers: { "x-pa-token": "secret-token" } });
    assert.equal(state.status, 200);
    const forged = await fetch(`${server.url}/api/state?roleId=forged-role`, {
      headers: { "x-pa-token": "secret-token" },
    });
    assert.equal(forged.status, 403);
    const doc = await state.json() as { messages: Array<{ body: string }> };
    assert.equal(doc.messages[0].body, "accepted");
  } finally {
    await server.close();
    store.close();
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function rawPostWithHost(
  serverUrl: string,
  pathname: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = new URL(serverUrl);
  const bodyStr = JSON.stringify(payload);
  return new Promise((resolveRes, rejectRes) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(bodyStr)),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += String(chunk);
        });
        res.on("end", () => {
          resolveRes({
            status: res.statusCode ?? 0,
            body: JSON.parse(data || "{}") as Record<string, unknown>,
          });
        });
      },
    );
    req.on("error", rejectRes);
    req.write(bodyStr);
    req.end();
  });
}

test("W07: candidate and write-lease HTTP endpoints enforce token, bound origin/host, status mappings, and block workspace switch while lease is held", async () => {
  const path = root();
  const nextPath = join(root(), "uninitialized-next");
  mkdirSync(join(path, "src"), { recursive: true });
  writeFileSync(join(path, "src", "app.ts"), "export const v = 1;\n");

  const store = WorkspaceStore.initialize(path, "W07 Workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const task = store.createDraftTask("W07 Task");
  const round = store.createDraftRound(task.id, "round-001");

  const unboundHost: { store: WorkspaceStore | null } = { store: null };
  const unboundServer = await startServer(unboundHost, { token: "tok-unbound" });
  const host: { store: WorkspaceStore | null } = { store };
  const server = await startServer(host, { token: "tok-main" });

  const get = (urlBase: string, token: string, route: string) =>
    fetch(`${urlBase}${route}`, { headers: { "x-pa-token": token } });
  const post = (urlBase: string, token: string, route: string, payload: unknown, origin = urlBase) =>
    fetch(`${urlBase}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": token, origin },
      body: JSON.stringify(payload),
    });

  const validCandReq = {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "http-cand-op-1",
    inputs: ["src"],
    exclusions: [],
  };

  try {
    // 1. Unbound workspace returns 409 on candidate and lease endpoints.
    assert.equal((await get(unboundServer.url, "tok-unbound", "/api/workspace/lease")).status, 409);
    assert.equal((await get(unboundServer.url, "tok-unbound", "/api/candidates/c1")).status, 409);
    assert.equal((await get(unboundServer.url, "tok-unbound", "/api/candidates/c1/diff")).status, 409);
    assert.equal((await post(unboundServer.url, "tok-unbound", "/api/candidates", validCandReq)).status, 409);
    assert.equal(
      (
        await post(unboundServer.url, "tok-unbound", "/api/workspace/lease/acquire", {
          candidateId: "c1",
          ownerId: "o1",
          operationId: "op1",
        })
      ).status,
      409,
    );

    // 2. Missing/invalid token returns 401; wrong origin or spoofed Host+Origin returns 403.
    assert.equal((await fetch(`${server.url}/api/workspace/lease`)).status, 401);
    assert.equal((await get(server.url, "wrong-token", "/api/candidates/any")).status, 401);
    assert.equal((await post(server.url, "tok-main", "/api/candidates", validCandReq, "http://foreign.example")).status, 403);

    const spoofedHostRes = await rawPostWithHost(
      server.url,
      "/api/candidates",
      {
        "x-pa-token": "tok-main",
        host: "spoofed.example",
        origin: "http://spoofed.example",
      },
      validCandReq,
    );
    assert.equal(spoofedHostRes.status, 403);

    // 3. Rejects beforeCommit / afterReadyMetadata hooks or invalid input over HTTP with 400 (INVALID_INPUT / PATH_UNSAFE).
    const hookAttempt = await post(server.url, "tok-main", "/api/candidates", {
      ...validCandReq,
      beforeCommit: "not-allowed",
    });
    assert.equal(hookAttempt.status, 400);
    assert.equal(((await hookAttempt.json()) as { code: string }).code, "INVALID_INPUT");

    const afterReadyHookAttempt = await post(server.url, "tok-main", "/api/candidates", {
      ...validCandReq,
      afterReadyMetadata: "not-allowed",
    });
    assert.equal(afterReadyHookAttempt.status, 400);
    assert.equal(((await afterReadyHookAttempt.json()) as { code: string }).code, "INVALID_INPUT");

    const unsafePathAttempt = await post(server.url, "tok-main", "/api/candidates", {
      ...validCandReq,
      inputs: ["../escape"],
    });
    assert.equal(unsafePathAttempt.status, 400);
    assert.equal(((await unsafePathAttempt.json()) as { code: string }).code, "PATH_UNSAFE");

    // 4. Wrong projectId returns 409 (IDENTITY_MISMATCH); missing candidate returns 404 (NOT_FOUND).
    const wrongProjectRes = await post(server.url, "tok-main", "/api/candidates", {
      ...validCandReq,
      projectId: "wrong-project",
    });
    assert.equal(wrongProjectRes.status, 409);
    assert.equal(((await wrongProjectRes.json()) as { code: string }).code, "IDENTITY_MISMATCH");

    const missingCandRes = await get(server.url, "tok-main", "/api/candidates/does-not-exist");
    assert.equal(missingCandRes.status, 404);
    assert.equal(((await missingCandRes.json()) as { code: string }).code, "NOT_FOUND");

    // 5. Create candidate (201) + idempotent retry (201), GET candidate (200), GET diff (200).
    const { workspaceBinding } = await (await get(server.url, "tok-main", "/api/state")).json() as {
      workspaceBinding: { epoch: number };
    };
    const stale = await post(server.url, "tok-main", "/api/candidates", {
      ...validCandReq, workspaceBinding: { ...workspaceBinding, epoch: workspaceBinding.epoch + 1 },
    });
    assert.equal(stale.status, 409);
    assert.equal(((await stale.json()) as { code: string }).code, "WORKSPACE_CHANGED");
    const unknownField = await post(server.url, "tok-main", "/api/candidates", {
      ...validCandReq, workspaceBinding, unexpected: "reject",
    });
    assert.equal(unknownField.status, 400);
    assert.equal(((await unknownField.json()) as { code: string }).code, "INVALID_INPUT");
    const createdRes = await post(server.url, "tok-main", "/api/candidates", { ...validCandReq, workspaceBinding });
    assert.equal(createdRes.status, 201);
    const created = (await createdRes.json()) as { candidateId: string; sourcePath: string; state: string };
    assert.equal(created.state, "ready");

    const retryCandRes = await post(server.url, "tok-main", "/api/candidates", validCandReq);
    assert.equal(retryCandRes.status, 201);
    assert.equal(((await retryCandRes.json()) as { candidateId: string }).candidateId, created.candidateId);

    const conflictCandRes = await post(server.url, "tok-main", "/api/candidates", {
      ...validCandReq,
      inputs: ["src/app.ts"],
    });
    assert.equal(conflictCandRes.status, 409);
    assert.equal(((await conflictCandRes.json()) as { code: string }).code, "REQUEST_CONFLICT");

    const gotRes = await get(server.url, "tok-main", `/api/candidates/${created.candidateId}`);
    assert.equal(gotRes.status, 200);
    assert.equal(((await gotRes.json()) as { candidateId: string }).candidateId, created.candidateId);

    writeFileSync(join(created.sourcePath, "src", "app.ts"), "export const v = 2;\n");
    const diffRes = await get(server.url, "tok-main", `/api/candidates/${created.candidateId}/diff`);
    assert.equal(diffRes.status, 200);
    const diffBody = (await diffRes.json()) as {
      sourceChanges: Array<{ path: string; operation: string }>;
      candidateChanges: Array<{ path: string; operation: string }>;
    };
    assert.deepEqual(diffBody.sourceChanges, []);
    assert.deepEqual(diffBody.candidateChanges, [{ path: "src/app.ts", operation: "modify" }]);

    // 6. Lease endpoints: GET null -> acquire (201) -> retry (201) -> conflict (409) -> block workspace switch (409) -> release (200).
    const leaseBefore = await get(server.url, "tok-main", "/api/workspace/lease");
    assert.equal(leaseBefore.status, 200);
    assert.equal(await leaseBefore.json(), null);

    const acquireReq = {
      candidateId: created.candidateId,
      ownerId: "http-owner-1",
      operationId: "http-lease-op-1",
    };
    const acquireRes = await post(server.url, "tok-main", "/api/workspace/lease/acquire", acquireReq);
    assert.equal(acquireRes.status, 201);
    const lease = (await acquireRes.json()) as {
      leaseId: string;
      candidateId: string;
      ownerId: string;
      generation: number;
      state: string;
    };
    assert.equal(lease.state, "held");
    assert.equal(lease.generation, 1);

    const retryLeaseRes = await post(server.url, "tok-main", "/api/workspace/lease/acquire", acquireReq);
    assert.equal(retryLeaseRes.status, 201);
    assert.deepEqual(await retryLeaseRes.json(), lease);

    const competingRes = await post(server.url, "tok-main", "/api/workspace/lease/acquire", {
      candidateId: created.candidateId,
      ownerId: "http-owner-2",
      operationId: "http-lease-op-2",
    });
    assert.equal(competingRes.status, 409);
    assert.equal(((await competingRes.json()) as { code: string }).code, "LEASE_HELD");

    // Attempting to switch bound workspace while lease is held must return 409 BEFORE initializing nextPath or closing store.
    const switchBlocked = await post(server.url, "tok-main", "/api/workspace", {
      path: nextPath,
      name: "Should Not Initialize",
    });
    assert.equal(switchBlocked.status, 409);
    assert.equal(existsSync(join(nextPath, ".personal-agent")), false);
    assert.equal(host.store, store);

    const badRelease = await post(server.url, "tok-main", "/api/workspace/lease/release", {
      ...lease,
      ownerId: "wrong-owner",
    });
    assert.equal(badRelease.status, 409);
    assert.equal(((await badRelease.json()) as { code: string }).code, "LEASE_MISMATCH");

    const releaseRes = await post(server.url, "tok-main", "/api/workspace/lease/release", lease);
    assert.equal(releaseRes.status, 200);
    assert.deepEqual(await releaseRes.json(), { released: true });

    // After releasing the lease, workspace switch succeeds.
    const switchOk = await post(server.url, "tok-main", "/api/workspace", {
      path: nextPath,
      name: "Switched Workspace",
    });
    assert.equal(switchOk.status, 201);
  } finally {
    await unboundServer.close();
    await server.close();
    try {
      host.store?.close();
    } catch {
      /* closed */
    }
    try {
      store.close();
    } catch {
      /* closed */
    }
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(resolve(nextPath, ".."), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});

test("storage HTTP endpoints require token/origin/host, reject unsafe inputs, and never authorize deletion", async () => {
  const { draftTask, draftRound } = await import("../../packages/collaboration/drafts.ts");
  const { ResourceStore } = await import("../../packages/memory/resource-store.ts");
  const wsPath = root();
  const store = WorkspaceStore.initialize(wsPath, "HTTP Storage", [
    { name: "Steward", kind: "review" },
  ]);
  const task = draftTask(store, "HTTP task", "http-task");
  const round = draftRound(store, task.id, "round-001", "http-round");
  const matDir = join(wsPath, ".personal-agent", "runtime", "http-sample");
  mkdirSync(matDir, { recursive: true });
  writeFileSync(join(matDir, "secret.txt"), "do-not-leak-file-bytes");

  const resources = new ResourceStore(store);
  const res = resources.register({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "http-reg-1",
    kind: "temporary",
    producerId: "http-host",
    path: ".personal-agent/runtime/http-sample",
    consumer: {
      consumerId: "http-review",
      taskId: task.id,
      roundId: round.id,
      reason: "http preview test",
      releaseCondition: "test ends",
      nextTrigger: "on close",
    },
  });

  const server = await startServer({ store }, { token: "tok-storage" });
  const unboundServer = await startServer({ store: null }, { token: "tok-storage" });
  try {
    const auth = { "x-pa-token": "tok-storage" };

    // Unbound -> 409 UNBOUND_WORKSPACE
    const unboundGet = await fetch(`${unboundServer.url}/api/storage`, { headers: auth });
    assert.equal(unboundGet.status, 409);
    assert.equal(((await unboundGet.json()) as { code: string }).code, "UNBOUND_WORKSPACE");

    const unboundPost = await fetch(`${unboundServer.url}/api/storage/preview`, {
      method: "POST",
      headers: { ...auth, origin: unboundServer.url, "content-type": "application/json" },
      body: JSON.stringify({ resourceIds: [res.resourceId] }),
    });
    assert.equal(unboundPost.status, 409);

    // Token enforcement
    assert.equal((await fetch(`${server.url}/api/storage`)).status, 401);
    assert.equal(
      (await fetch(`${server.url}/api/storage?path=.personal-agent/state.sqlite`, { headers: auth })).status,
      400,
    );

    // Valid GET /api/storage
    const getRes = await fetch(`${server.url}/api/storage`, { headers: auth });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.text();
    assert.equal(getBody.includes("do-not-leak-file-bytes"), false);
    const snap = JSON.parse(getBody) as {
      entries: Array<{ resourceId: string; canDelete: boolean }>;
      unregisteredBytes: null;
    };
    assert.equal(snap.unregisteredBytes, null);
    assert.equal(snap.entries.find((e) => e.resourceId === res.resourceId)?.canDelete, false);

    // POST /api/storage/preview strict origin/host checks
    const evilOrigin = await fetch(`${server.url}/api/storage/preview`, {
      method: "POST",
      headers: { ...auth, origin: "http://evil.invalid", "content-type": "application/json" },
      body: JSON.stringify({ resourceIds: [res.resourceId] }),
    });
    assert.equal(evilOrigin.status, 403);

    const parsedUrl = new URL(server.url);
    const spoofedHostStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          hostname: parsedUrl.hostname,
          port: Number(parsedUrl.port),
          path: "/api/storage/preview",
          method: "POST",
          headers: {
            ...auth,
            origin: server.url,
            host: "evil.invalid",
            "content-type": "application/json",
          },
        },
        (resMsg) => resolveStatus(resMsg.statusCode ?? 0),
      );
      req.on("error", rejectStatus);
      req.write(JSON.stringify({ resourceIds: [res.resourceId] }));
      req.end();
    });
    assert.equal(spoofedHostStatus, 403);

    // Invalid preview payloads -> 400; missing -> 404
    const post = (body: unknown) =>
      fetch(`${server.url}/api/storage/preview`, {
        method: "POST",
        headers: { ...auth, origin: server.url, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    for (const invalid of [
      { resourceIds: [] },
      { resourceIds: [res.resourceId, res.resourceId] },
      { resourceIds: [res.resourceId], path: "../outside" },
      { resourceIds: [res.resourceId], delete: true },
      { resourceIds: [res.resourceId], force: true },
    ]) {
      assert.equal((await post(invalid)).status, 400);
    }
    assert.equal((await post({ resourceIds: ["not-found"] })).status, 404);

    // Valid preview returns canDelete: false and no file contents
    const okPreview = await post({ resourceIds: [res.resourceId] });
    assert.equal(okPreview.status, 200);
    const okText = await okPreview.text();
    assert.equal(okText.includes("do-not-leak-file-bytes"), false);
    const okJson = JSON.parse(okText) as { entries: Array<{ resourceId: string; canDelete: boolean }> };
    assert.equal(okJson.entries[0]?.resourceId, res.resourceId);
    assert.equal(okJson.entries[0]?.canDelete, false);
  } finally {
    await unboundServer.close();
    await server.close();
    try {
      store.close();
    } catch {
      /* closed */
    }
    try {
      rmSync(wsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});

test("round summary HTTP endpoint is read-only, authenticated, and preserves corrupt/pending state", async () => {
  const { draftTask, draftRound } = await import("../../packages/collaboration/drafts.ts");
  const { RoundSummaryStore } = await import("../../packages/memory/round-summary.ts");
  const wsPath = root();
  const store = WorkspaceStore.initialize(wsPath, "HTTP Summary", [
    { name: "Steward", kind: "review" },
  ]);
  const task = draftTask(store, "Summary task", "http-sum-task");
  const round = draftRound(store, task.id, "round-001", "http-sum-round");
  const pendingRound = draftRound(store, task.id, "round-pending", "http-sum-pending");

  const summaryStore = new RoundSummaryStore(store);
  const server = await startServer({ store }, { token: "tok-summary" });
  const unboundServer = await startServer({ store: null }, { token: "tok-summary" });
  try {
    const auth = { "x-pa-token": "tok-summary" };
    const path = `/api/rounds/${round.id}/summary`;

    // Auth & unbound
    assert.equal((await fetch(`${server.url}${path}`)).status, 401);
    assert.equal((await fetch(`${unboundServer.url}${path}`, { headers: auth })).status, 409);

    // Missing summary & unknown round -> 404
    assert.equal((await fetch(`${server.url}${path}`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${server.url}/api/rounds/missing-round/summary`, { headers: auth })).status, 404);

    // Invalid ID or query params -> 400
    assert.equal((await fetch(`${server.url}/api/rounds/bad%3Aid/summary`, { headers: auth })).status, 400);
    assert.equal((await fetch(`${server.url}${path}?path=../outside`, { headers: auth })).status, 400);

    // POST cannot write summary -> 404 after auth/origin checks
    assert.equal(
      (
        await fetch(`${server.url}${path}`, {
          method: "POST",
          headers: { ...auth, origin: server.url, "content-type": "application/json" },
          body: JSON.stringify({ result: "verified" }),
        })
      ).status,
      404,
    );

    // Valid read -> 200
    const written = summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "http-sum-op",
      expectedVersion: 0,
      summary: {
        result: "failed",
        changes: "summary via HTTP",
        validation: "http tests",
        importantDefects: "none-yet",
        remaining: "next",
        limitations: "read-only HTTP",
      },
    });
    const okRes = await fetch(`${server.url}${path}`, { headers: auth });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), written);

    // Tampered disk file -> 409 IDENTITY_MISMATCH without leaking file content or external paths
    const mdAbs = join(wsPath, ...written.locator.path.split("/"));
    writeFileSync(mdAbs, "SECRET_RAW_DISK_TEXT");
    const tamperRes = await fetch(`${server.url}${path}`, { headers: auth });
    assert.equal(tamperRes.status, 409);
    const tamperText = await tamperRes.text();
    assert.equal(tamperText.includes("SECRET_RAW_DISK_TEXT"), false);
    assert.equal(tamperText.includes(wsPath), false);

    // Pending write -> 409 RECOVERY_REQUIRED without modifying requests
    try {
      summaryStore.writeSummary(
        {
          projectId: store.projectId,
          taskId: task.id,
          roundId: pendingRound.id,
          operationId: "pending-http-op",
          expectedVersion: 0,
          summary: {
            result: "unknown",
            changes: "partial",
            validation: "n/a",
            importantDefects: "interrupted",
            remaining: "recover",
            limitations: "synthetic",
          },
        },
        {
          onStage(stage) {
            if (stage === "journal_persisted") throw new Error("abort-stage");
          },
        },
      );
    } catch {
      /* simulated abort leaving pending */
    }
    const beforeRows = store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all();
    const pendingRes = await fetch(`${server.url}/api/rounds/${pendingRound.id}/summary`, { headers: auth });
    assert.equal(pendingRes.status, 409);
    assert.equal(((await pendingRes.json()) as { code: string }).code, "RECOVERY_REQUIRED");
    assert.deepEqual(store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all(), beforeRows);
  } finally {
    await unboundServer.close();
    await server.close();
    try {
      store.close();
    } catch {
      /* closed */
    }
    try {
      rmSync(wsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});





test("P4-T01 HTTP: POST /api/tasks dependsOnTaskIds, graph depends_on edges, replay compatibility, and validation", async () => {
  const wsPath = mkdtempSync(join(resolveTestRoot(), "http-p4-t01-"));
  const store = WorkspaceStore.initialize(wsPath, "P4 HTTP");
  const server = await startServer({ store }, { token: "p4-http-token" });
  const auth = { "x-pa-token": "p4-http-token", "content-type": "application/json", origin: server.url };
  try {
    const initState = (await (await fetch(`${server.url}/api/state`, { headers: auth })).json()) as {
      workspaceBinding: Record<string, unknown>;
      graph: { nodes: unknown[]; edges: unknown[]; revision: string };
    };
    const create = async (title: string, requestId: string, dependsOnTaskIds?: string[]) => {
      const body: Record<string, unknown> = { title, requestId, workspaceBinding: initState.workspaceBinding };
      if (dependsOnTaskIds !== undefined) body.dependsOnTaskIds = dependsOnTaskIds;
      const res = await fetch(`${server.url}/api/tasks`, { method: "POST", headers: auth, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as { id?: string; error?: string } };
    };
    const a = await create("A", "http-req-a");
    assert.equal(a.status, 201);
    const aReplay = await create("A", "http-req-a", []);
    assert.equal(aReplay.status, 201);
    assert.equal(aReplay.json.id, a.json.id);

    const b = await create("B", "http-req-b", [a.json.id!]);
    const c = await create("C", "http-req-c", [a.json.id!]);
    const d = await create("D", "http-req-d", [b.json.id!, c.json.id!]);
    const e = await create("E", "http-req-e");
    assert.equal(b.status, 201);
    assert.equal(c.status, 201);
    assert.equal(d.status, 201);
    assert.equal(e.status, 201);

    const state1 = (await (await fetch(`${server.url}/api/state`, { headers: auth })).json()) as {
      graph: { nodes: Array<{ id: string; label: string; kind: string }>; edges: Array<{ from: string; to: string; kind: string }>; revision: string };
    };
    const alias: Record<string, string> = {
      [a.json.id!]: "A",
      [b.json.id!]: "B",
      [c.json.id!]: "C",
      [d.json.id!]: "D",
      [e.json.id!]: "E",
    };
    assert.deepEqual(
      state1.graph.edges.filter((ed) => ed.kind === "depends_on").map((ed) => `${alias[ed.from]}>${alias[ed.to]}`).sort(),
      ["A>B", "A>C", "B>D", "C>D"],
    );
    assert.notEqual(state1.graph.revision, initState.graph.revision);

    // Reject duplicate, missing, and conflicting replay without mutating graph
    assert.equal((await create("Dup", "http-req-dup", [a.json.id!, a.json.id!])).status, 400);
    assert.equal((await create("Miss", "http-req-miss", ["missing-task-id"])).status, 400);
    assert.ok((await create("A", "http-req-a", [b.json.id!])).status >= 400);

    const state2 = (await (await fetch(`${server.url}/api/state`, { headers: auth })).json()) as {
      graph: { nodes: unknown[]; edges: unknown[]; revision: string };
    };
    assert.deepEqual(state2.graph.nodes, state1.graph.nodes);
    assert.deepEqual(state2.graph.edges, state1.graph.edges);
  } finally {
    await server.close();
    try {
      store.close();
    } catch {
      /* closed */
    }
    try {
      rmSync(wsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});


test("FLOW-F02: LocalRunner.close waits for terminal persistence before returning, supports repeated close, and errors on timeout", async () => {
  const { existsSync } = await import("node:fs");
  const { LocalRunner } = await import("../../packages/execution/local-runner.ts");
  const { RunStore } = await import("../../packages/execution/run-store.ts");
  const wsPath = mkdtempSync(join(resolveTestRoot(), "runner-close-"));
  const store = WorkspaceStore.initialize(wsPath, "Runner Close");
  try {
    const task = store.createDraftTask("T-Close", "req-t-close");
    const round = store.createDraftRound(task.id, "round-001", "req-r-close");
    const runStore = new RunStore(store);
    const runner = new LocalRunner(store, runStore, { extraEnv: { PA_DIAGNOSTIC_DELAY_MS: "1500" } });
    const run = runStore.create({
      taskId: task.id,
      roundId: round.id,
      backend: "local-diagnostic",
      requestId: "req-run-close-1",
    });
    runner.start(run);
    await assert.rejects(() => runner.close(1), /timed out/i);
    // Materials remain intact after timeout error; subsequent close with sufficient timeout settles cleanly
    await runner.close(5_000);
    await runner.close(5_000);
    const finalRun = runStore.get(run.id);
    assert.ok(["cancelled", "succeeded", "failed", "timed_out", "interrupted_unknown"].includes(finalRun.state));
    assert.equal(runner.hasActive(run.id), false);
    assert.equal(existsSync(join(store.dataPath, "runs", run.id, "result.json")), true);
    assert.equal(existsSync(join(store.dataPath, "runs", run.id, "stdout.bin")), true);
  } finally {
    try { store.close(); } catch { /* closed */ }
    try { rmSync(wsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* scratch */ }
  }
});

test("FLOW-F03 & FLOW-F04 HTTP: summary detail invalidation on tamper/missing, v2 recovery, and viewer-scoped privacy", async () => {
  const { unlinkSync, writeFileSync } = await import("node:fs");
  const { RoundSummaryStore } = await import("../../packages/memory/round-summary.ts");
  const wsPath = mkdtempSync(join(resolveTestRoot(), "http-f03-f04-"));
  const store = WorkspaceStore.initialize(wsPath, "HTTP F03 F04", [
    { id: "impl", name: "Impl", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
    { id: "outsider", name: "Outsider", kind: "review" },
  ]);
  const task = store.createDraftTask("T-Flow", "req-t-flow");
  const rTamper = store.createDraftRound(task.id, "round-tamper", "req-r-tamper");
  const rMissing = store.createDraftRound(task.id, "round-missing", "req-r-missing");
  const rPriv = store.createDraftRound(task.id, "round-priv", "req-r-priv");

  store.db.prepare(
    "INSERT INTO collaboration_plans (plan_id, version, project_id, revision, request_id, task_id, round_id, candidate_id, title, body, paths_json, inputs_json, acceptance_json, budget_json, visibility_json, state, fingerprint, created_at, updated_at) " +
    "VALUES (?, 1, ?, 1, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', '{}', ?, 'approved', 'fp-priv', datetime('now'), datetime('now'))",
  ).run("plan-priv-http", store.projectId, "req-plan-priv", task.id, rPriv.id, "cand-http-1", "Private Plan", "Secret", JSON.stringify(["impl", "review"]));

  const summaryStore = new RoundSummaryStore(store);
  const wTamper = summaryStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: rTamper.id,
    operationId: "op-http-tamper",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "initial",
      validation: "ok",
      importantDefects: "none",
      remaining: "none",
      limitations: "none",
    },
  });
  const wMissing = summaryStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: rMissing.id,
    operationId: "op-http-missing",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "initial",
      validation: "ok",
      importantDefects: "none",
      remaining: "none",
      limitations: "none",
    },
  });
  summaryStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: rPriv.id,
    operationId: "op-http-priv",
    expectedVersion: 0,
    summary: {
      result: "failed",
      changes: "secret-changes",
      validation: "secret-fail",
      importantDefects: "secret-defect",
      remaining: "secret-fix",
      limitations: "none",
    },
  });

  const server = await startServer({ store }, { token: "f03-f04-token" });
  const auth = { "x-pa-token": "f03-f04-token" };
  try {
    // 1. FLOW-F04: owner and review allowed; outsider gets 403 on summary AND zero leaked metadata in /api/state
    const ownerSummary = await fetch(`${server.url}/api/rounds/${rPriv.id}/summary`, { headers: auth });
    assert.equal(ownerSummary.status, 200);
    const reviewSummary = await fetch(`${server.url}/api/rounds/${rPriv.id}/summary?roleId=review`, { headers: auth });
    assert.equal(reviewSummary.status, 200);
    const outsiderSummary = await fetch(`${server.url}/api/rounds/${rPriv.id}/summary?roleId=outsider`, { headers: auth });
    assert.equal(outsiderSummary.status, 403);

    const outsiderState = (await (await fetch(`${server.url}/api/state?roleId=outsider`, { headers: auth })).json()) as {
      graph: { roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string; version: number | null; result: string | null; contentHash: string | null }; evidenceRefs: unknown[] }> };
    };
    const privDetail = outsiderState.graph.roundDetails[rPriv.id]!;
    assert.equal(privDetail.summaryRef.available, false);
    assert.equal(privDetail.summaryRef.status, "unauthorized");
    assert.equal(privDetail.summaryRef.version, null);
    assert.equal(privDetail.summaryRef.result, null);
    assert.equal(privDetail.summaryRef.contentHash, null);
    assert.equal(privDetail.verdict, "unknown");
    assert.deepEqual(privDetail.evidenceRefs, []);
    // Legacy chat drafts copied their private plan title into both public labels.
    // Keep independently named tasks/rounds visible, and mask copied labels only.
    assert.ok(JSON.stringify(outsiderState).includes("round-priv"));
    const legacy = store.createDraftTask("Private draft title");
    const legacyRound = store.createDraftRound(legacy.id, legacy.title);
    store.db.prepare(
      "INSERT INTO collaboration_plans (plan_id, version, project_id, revision, request_id, task_id, round_id, candidate_id, title, body, paths_json, inputs_json, acceptance_json, budget_json, visibility_json, state, fingerprint, created_at, updated_at) " +
      "VALUES (?, 1, ?, 1, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', '{}', ?, 'approved', 'fp-legacy', datetime('now'), datetime('now'))",
    ).run("plan-legacy", store.projectId, "req-legacy", legacy.id, legacyRound.id, "cand-legacy", legacy.title, "Secret", '["review"]');
    const restricted = await (await fetch(server.url + "/api/state?viewerRoleId=outsider", { headers: auth })).json();
    assert.ok(!JSON.stringify(restricted).includes(legacy.title));
    assert.equal(restricted.graph.roundDetails[legacyRound.id].summaryRef.status, "unauthorized");
    assert.equal(restricted.tasks.find((t: { id: string }) => t.id === task.id).title, task.title);
    const allowed = await (await fetch(server.url + "/api/state?roleId=review", { headers: auth })).json();
    assert.equal(allowed.graph.roundDetails[legacyRound.id].title, legacy.title);

    // 2. FLOW-F03: tamper on disk is NOT detected until detail read, then invalidates graph + revision
    writeFileSync(join(store.root, wTamper.locator.path), "# tampered\n", "utf8");
    const stateBefore = (await (await fetch(`${server.url}/api/state`, { headers: auth })).json()) as {
      graph: { revision: string; roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string; verifiedBody?: boolean; version: number | null } }> };
    };
    assert.equal(stateBefore.graph.roundDetails[rTamper.id]?.summaryRef.status, "available");
    assert.equal(stateBefore.graph.roundDetails[rTamper.id]?.summaryRef.verifiedBody, false);

    const tamperDetailRes = await fetch(`${server.url}/api/rounds/${rTamper.id}/summary`, { headers: auth });
    assert.equal(tamperDetailRes.status, 409);

    const stateAfterTamper = (await (await fetch(`${server.url}/api/state`, { headers: auth })).json()) as {
      graph: { revision: string; roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string; result: string | null } }> };
    };
    assert.notEqual(stateAfterTamper.graph.revision, stateBefore.graph.revision);
    assert.equal(stateAfterTamper.graph.roundDetails[rTamper.id]?.summaryRef.available, false);
    assert.equal(stateAfterTamper.graph.roundDetails[rTamper.id]?.summaryRef.status, "tampered");
    assert.equal(stateAfterTamper.graph.roundDetails[rTamper.id]?.summaryRef.result, null);
    assert.equal(stateAfterTamper.graph.roundDetails[rTamper.id]?.verdict, "unknown");

    // 3. FLOW-F03: missing file on disk -> detail rejects, /api/state reflects missing
    unlinkSync(join(store.root, wMissing.locator.path));
    const missingDetailRes = await fetch(`${server.url}/api/rounds/${rMissing.id}/summary`, { headers: auth });
    assert.equal(missingDetailRes.status, 409);
    const stateAfterMissing = (await (await fetch(`${server.url}/api/state`, { headers: auth })).json()) as {
      graph: { revision: string; roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string } }> };
    };
    assert.equal(stateAfterMissing.graph.roundDetails[rMissing.id]?.summaryRef.available, false);
    assert.equal(stateAfterMissing.graph.roundDetails[rMissing.id]?.summaryRef.status, "missing");
    assert.equal(stateAfterMissing.graph.roundDetails[rMissing.id]?.verdict, "unknown");

    // 4. Restoring v1 file and writing v2 of rTamper invalidates v1 failure and restores available v2
    writeFileSync(join(store.root, wTamper.locator.path), wTamper.markdown, "utf8");
    summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: rTamper.id,
      operationId: "op-http-tamper-v2",
      expectedVersion: wTamper.locator.version,
      summary: {
        result: "verified",
        changes: "fixed v2",
        validation: "ok v2",
        importantDefects: "none",
        remaining: "none",
        limitations: "none",
      },
    });
    const stateAfterV2 = (await (await fetch(`${server.url}/api/state`, { headers: auth })).json()) as {
      graph: { revision: string; roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string; version: number | null } }> };
    };
    assert.notEqual(stateAfterV2.graph.revision, stateAfterTamper.graph.revision);
    assert.equal(stateAfterV2.graph.roundDetails[rTamper.id]?.summaryRef.available, true);
    assert.equal(stateAfterV2.graph.roundDetails[rTamper.id]?.summaryRef.version, 2);
    const v2DetailRes = await fetch(`${server.url}/api/rounds/${rTamper.id}/summary`, { headers: auth });
    assert.equal(v2DetailRes.status, 200);
  } finally {
    await server.close();
    try { store.close(); } catch { /* closed */ }
    try { rmSync(wsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* scratch */ }
  }
});

test("FLOW-F03 round-004: observed summary failures persist across full server/store reopen, clear on repair/v2, isolate across projects, and never write on read-only restore", async () => {
  const { createHash } = await import("node:crypto");
  const { readFileSync, unlinkSync, writeFileSync } = await import("node:fs");
  const { RoundSummaryStore } = await import("../../packages/memory/round-summary.ts");
  const { createBackup } = await import("../../packages/memory/workspace-backup.ts");
  const { restoreBackup } = await import("../../packages/memory/workspace-restore.ts");

  const baseRoot = resolveTestRoot();
  const wsPath = mkdtempSync(join(baseRoot, "http-f03-reopen-a-"));
  const wsPathOther = mkdtempSync(join(baseRoot, "http-f03-reopen-b-"));
  const backupDest = mkdtempSync(join(baseRoot, "http-f03-backup-"));
  const restoreTarget = join(baseRoot, `http-f03-restore-${Date.now()}`);
  const auth = { "x-pa-token": "f03-reopen-token" };

  try {
    // Seed workspace A with 3 rounds: tampered, missing, identity-mismatch
    const storeA = WorkspaceStore.initialize(wsPath, "Reopen A");
    const taskA = storeA.createDraftTask("T-Reopen", "req-t-reopen");
    const rTamper = storeA.createDraftRound(taskA.id, "r-tamper", "req-r-tamper-4");
    const rMissing = storeA.createDraftRound(taskA.id, "r-missing", "req-r-missing-4");
    const rIdentity = storeA.createDraftRound(taskA.id, "r-identity", "req-r-identity-4");

    const sumA = new RoundSummaryStore(storeA);
    const wTamper = sumA.writeSummary({
      projectId: storeA.projectId,
      taskId: taskA.id,
      roundId: rTamper.id,
      operationId: "op-r4-tamper",
      expectedVersion: 0,
      summary: { result: "verified", changes: "orig", validation: "ok", importantDefects: "none", remaining: "none", limitations: "none" },
    });
    const wMissing = sumA.writeSummary({
      projectId: storeA.projectId,
      taskId: taskA.id,
      roundId: rMissing.id,
      operationId: "op-r4-missing",
      expectedVersion: 0,
      summary: { result: "verified", changes: "orig", validation: "ok", importantDefects: "none", remaining: "none", limitations: "none" },
    });
    const wIdentity = sumA.writeSummary({
      projectId: storeA.projectId,
      taskId: taskA.id,
      roundId: rIdentity.id,
      operationId: "op-r4-identity",
      expectedVersion: 0,
      summary: { result: "verified", changes: "orig", validation: "ok", importantDefects: "none", remaining: "none", limitations: "none" },
    });

    // Create a clean backup before tampering so we can test restored-read-only later
    const backup = await createBackup(storeA, {
      projectId: storeA.projectId,
      operationId: "op-r4-backup",
      destinationRoot: backupDest,
      includeProjectPaths: [],
    });

    // Tamper rTamper body, delete rMissing body, and corrupt rIdentity markdown+locator hash so identity check fails
    writeFileSync(join(storeA.root, wTamper.locator.path), "# tampered-r4\n", "utf8");
    unlinkSync(join(storeA.root, wMissing.locator.path));
    const wrongMd = wIdentity.markdown.replace(`- taskId: \`${taskA.id}\``, "- taskId: `wrong-task-id`");
    const wrongHash = createHash("sha256").update(wrongMd, "utf8").digest("hex");
    writeFileSync(join(storeA.root, wIdentity.locator.path), wrongMd, "utf8");
    const updatedLoc = { ...wIdentity.locator, contentHash: wrongHash };
    storeA.db
      .prepare("UPDATE requests SET fingerprint = ?, result = ? WHERE key = ?")
      .run(wrongHash, JSON.stringify(updatedLoc), `__pa_internal__:summary:current:${rIdentity.id}`);

    // Session 1: observe all 3 failures via normal HTTP detail endpoint
    const server1 = await startServer({ store: storeA }, { token: "f03-reopen-token" });
    let s1: {
      graph: { revision: string; roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string } }> };
    };
    try {
      const dTamper = await fetch(`${server1.url}/api/rounds/${rTamper.id}/summary`, { headers: auth });
      assert.equal(dTamper.status, 409);
      const dMissing = await fetch(`${server1.url}/api/rounds/${rMissing.id}/summary`, { headers: auth });
      assert.equal(dMissing.status, 409);
      const dIdentity = await fetch(`${server1.url}/api/rounds/${rIdentity.id}/summary`, { headers: auth });
      assert.equal(dIdentity.status, 409);

      s1 = (await (await fetch(`${server1.url}/api/state`, { headers: auth })).json()) as typeof s1;
      assert.equal(s1.graph.roundDetails[rTamper.id]?.summaryRef.status, "tampered");
      assert.equal(s1.graph.roundDetails[rTamper.id]?.verdict, "unknown");
      assert.equal(s1.graph.roundDetails[rMissing.id]?.summaryRef.status, "missing");
      assert.equal(s1.graph.roundDetails[rIdentity.id]?.summaryRef.status, "identity_mismatch");
    } finally {
      await server1.close();
      storeA.close();
    }

    // Session 2 (first reopen) & Session 3 (repeated reopen): failures MUST remain blocked with unchanged revision
    for (let restart = 0; restart < 2; restart += 1) {
      const reopenedStore = WorkspaceStore.open(wsPath);
      const reopenedServer = await startServer({ store: reopenedStore }, { token: "f03-reopen-token" });
      try {
        const st = (await (await fetch(`${reopenedServer.url}/api/state`, { headers: auth })).json()) as {
          graph: { revision: string; roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string } }> };
        };
        assert.equal(st.graph.revision, s1.graph.revision);
        assert.equal(st.graph.roundDetails[rTamper.id]?.summaryRef.available, false);
        assert.equal(st.graph.roundDetails[rTamper.id]?.summaryRef.status, "tampered");
        assert.equal(st.graph.roundDetails[rTamper.id]?.verdict, "unknown");
        assert.equal(st.graph.roundDetails[rMissing.id]?.summaryRef.status, "missing");
        assert.equal(st.graph.roundDetails[rIdentity.id]?.summaryRef.status, "identity_mismatch");
      } finally {
        await reopenedServer.close();
        reopenedStore.close();
      }
    }

    // Cross-project isolation: another workspace with a clean round must never inherit failures
    const storeB = WorkspaceStore.initialize(wsPathOther, "Reopen B");
    const taskB = storeB.createDraftTask("T-Other", "req-t-other");
    const rB = storeB.createDraftRound(taskB.id, "r-other", "req-r-other");
    new RoundSummaryStore(storeB).writeSummary({
      projectId: storeB.projectId,
      taskId: taskB.id,
      roundId: rB.id,
      operationId: "op-r4-other",
      expectedVersion: 0,
      summary: { result: "verified", changes: "clean", validation: "ok", importantDefects: "none", remaining: "none", limitations: "none" },
    });
    const serverB = await startServer({ store: storeB }, { token: "f03-reopen-token" });
    try {
      const stB = (await (await fetch(`${serverB.url}/api/state`, { headers: auth })).json()) as {
        graph: { roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string } }> };
      };
      assert.equal(stB.graph.roundDetails[rB.id]?.summaryRef.available, true);
      assert.equal(stB.graph.roundDetails[rB.id]?.summaryRef.status, "available");
    } finally {
      await serverB.close();
      storeB.close();
    }

    // Repair original file for rTamper -> detail returns 200 -> reopen shows available again!
    writeFileSync(join(wsPath, wTamper.locator.path), wTamper.markdown, "utf8");
    const storeRepair = WorkspaceStore.open(wsPath);
    const serverRepair = await startServer({ store: storeRepair }, { token: "f03-reopen-token" });
    try {
      const okRepair = await fetch(`${serverRepair.url}/api/rounds/${rTamper.id}/summary`, { headers: auth });
      assert.equal(okRepair.status, 200);
    } finally {
      await serverRepair.close();
      storeRepair.close();
    }
    const storeAfterRepair = WorkspaceStore.open(wsPath);
    const serverAfterRepair = await startServer({ store: storeAfterRepair }, { token: "f03-reopen-token" });
    try {
      const stRep = (await (await fetch(`${serverAfterRepair.url}/api/state`, { headers: auth })).json()) as {
        graph: { roundDetails: Record<string, { verdict: string; summaryRef: { available: boolean; status: string } }> };
      };
      assert.equal(stRep.graph.roundDetails[rTamper.id]?.summaryRef.available, true);
      assert.equal(stRep.graph.roundDetails[rTamper.id]?.summaryRef.status, "available");
      assert.equal(stRep.graph.roundDetails[rTamper.id]?.verdict, "verified");

      // New version v2 on rMissing (after restoring v1 so writeSummary can advance cleanly) clears old v1 failure
      writeFileSync(join(wsPath, wMissing.locator.path), wMissing.markdown, "utf8");
      new RoundSummaryStore(storeAfterRepair).writeSummary({
        projectId: storeAfterRepair.projectId,
        taskId: taskA.id,
        roundId: rMissing.id,
        operationId: "op-r4-missing-v2",
        expectedVersion: wMissing.locator.version,
        summary: { result: "verified", changes: "v2", validation: "ok", importantDefects: "none", remaining: "none", limitations: "none" },
      });
      const stV2 = (await (await fetch(`${serverAfterRepair.url}/api/state`, { headers: auth })).json()) as {
        graph: { roundDetails: Record<string, { summaryRef: { available: boolean; status: string; version: number | null } }> };
      };
      assert.equal(stV2.graph.roundDetails[rMissing.id]?.summaryRef.available, true);
      assert.equal(stV2.graph.roundDetails[rMissing.id]?.summaryRef.version, 2);
      const dV2 = await fetch(`${serverAfterRepair.url}/api/rounds/${rMissing.id}/summary`, { headers: auth });
      assert.equal(dV2.status, 200);
    } finally {
      await serverAfterRepair.close();
      storeAfterRepair.close();
    }

    // Restored read-only workspace: corrupt detail rejects without modifying DB bytes or claiming persistence
    restoreBackup({
      operationId: "op-r4-restore",
      backupPath: backup.backupPath,
      expectedProjectId: backup.projectId,
      expectedManifestHash: backup.manifestHash,
      targetRoot: restoreTarget,
    });
    writeFileSync(join(restoreTarget, wTamper.locator.path), "# tampered-readonly\n", "utf8");
    const dbFile = join(restoreTarget, ".personal-agent", "state.sqlite");
    const dbBytesBefore = readFileSync(dbFile);
    const roStore = WorkspaceStore.open(restoreTarget);
    assert.equal(roStore.workspaceMode, "restored-read-only");
    const roServer = await startServer({ store: roStore }, { token: "f03-reopen-token" });
    try {
      const roDetail = await fetch(`${roServer.url}/api/rounds/${rTamper.id}/summary`, { headers: auth });
      assert.equal(roDetail.status, 409);
      const roBody = (await roDetail.json()) as { failurePersisted?: boolean; summaryStatus?: string };
      assert.equal(roBody.failurePersisted, false);
      assert.equal(roBody.summaryStatus, "tampered");
      const roState = (await (await fetch(`${roServer.url}/api/state`, { headers: auth })).json()) as {
        graph: { roundDetails: Record<string, { summaryRef: { status: string } }> };
      };
      assert.equal(roState.graph.roundDetails[rTamper.id]?.summaryRef.status, "tampered");
    } finally {
      await roServer.close();
      roStore.close();
    }
    const dbBytesAfter = readFileSync(dbFile);
    assert.equal(Buffer.compare(dbBytesBefore, dbBytesAfter), 0);
  } finally {
    for (const dir of [wsPath, wsPathOther, backupDest, restoreTarget]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* scratch */ }
    }
  }
});

test("DELETE /api/roles/:roleId enforces auth/origin, soft-deletes role while preserving messages, and returns 404 on repeat", async () => {
  const wsPath = root();
  const store = WorkspaceStore.initialize(wsPath, "Delete Member HTTP", [
    { name: "Implementer", kind: "implementation" },
    { name: "Reviewer", kind: "review" },
  ]);
  const [implRole, reviewRole] = store.listRoles();
  const server = await startServer({ store }, { token: "tok-del-role" });
  const unboundServer = await startServer({ store: null }, { token: "tok-del-role" });
  try {
    // 1. Send a historical message attributed to reviewRole before deleting it
    const msgRes = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers: {
        "x-pa-token": "tok-del-role",
        origin: server.url,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        roleId: reviewRole.id,
        author: "Reviewer",
        body: "Historical review feedback that must survive member deletion",
        requestId: "del-role-hist-msg-1",
      }),
    });
    assert.equal(msgRes.status, 201);

    // 2. Auth & origin enforcement
    const noToken = await fetch(`${server.url}/api/roles/${encodeURIComponent(reviewRole.id)}`, {
      method: "DELETE",
      headers: { origin: server.url },
    });
    assert.equal(noToken.status, 401);

    const badOrigin = await fetch(`${server.url}/api/roles/${encodeURIComponent(reviewRole.id)}`, {
      method: "DELETE",
      headers: { "x-pa-token": "tok-del-role", origin: "http://evil.example" },
    });
    assert.equal(badOrigin.status, 403);

    // 3. Unbound workspace -> 409
    const unboundDel = await fetch(`${unboundServer.url}/api/roles/${encodeURIComponent(reviewRole.id)}`, {
      method: "DELETE",
      headers: { "x-pa-token": "tok-del-role", origin: unboundServer.url },
    });
    assert.equal(unboundDel.status, 409);

    // 4. Delete reviewRole succeeds
    const delRes = await fetch(`${server.url}/api/roles/${encodeURIComponent(reviewRole.id)}`, {
      method: "DELETE",
      headers: { "x-pa-token": "tok-del-role", origin: server.url },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { deleted: true, roleId: reviewRole.id });

    // 5. GET /api/state excludes deleted role but preserves its historical message
    const stateRes = await fetch(`${server.url}/api/state`, {
      headers: { "x-pa-token": "tok-del-role" },
    });
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      roles: Array<{ id: string; name: string }>;
      messages: Array<{ roleId: string; body: string }>;
    };
    assert.deepEqual(
      state.roles.map((r) => r.id),
      [implRole.id],
    );
    assert.ok(
      state.messages.some(
        (m) =>
          m.roleId === reviewRole.id &&
          m.body === "Historical review feedback that must survive member deletion",
      ),
    );

    // 6. Second delete returns 404
    const secondDel = await fetch(`${server.url}/api/roles/${encodeURIComponent(reviewRole.id)}`, {
      method: "DELETE",
      headers: { "x-pa-token": "tok-del-role", origin: server.url },
    });
    assert.equal(secondDel.status, 404);
  } finally {
    await unboundServer.close();
    await server.close();
    store.close();
    try {
      rmSync(wsPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});

test("new workspace bind creates zero default roles and supports user & handoff messages with roleId: null", async () => {
  const path = root();
  const host: { store: WorkspaceStore | null } = { store: null };
  const server = await startServer(host, {
    token: "tok-zero-roles",
    staticDir: resolve("apps/web/dist"),
  });
  try {
    const bindRes = await fetch(`${server.url}/api/workspace`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": "tok-zero-roles", origin: server.url },
      body: JSON.stringify({ path, name: "CleanWorkspace" }),
    });
    assert.equal(bindRes.status, 201);
    const bindBody = (await bindRes.json()) as {
      bound: boolean;
      workspace: { roles: Array<{ id: string; name: string }> };
    };
    assert.equal(bindBody.bound, true);
    assert.deepEqual(bindBody.workspace.roles, []);

    const msgRes = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": "tok-zero-roles", origin: server.url },
      body: JSON.stringify({ roleId: null, author: "user", body: "hello without any roles" }),
    });
    assert.equal(msgRes.status, 201);
    const createdMsg = (await msgRes.json()) as { id: string; roleId: string | null; author: string; body: string };
    assert.equal(createdMsg.roleId, null);
    assert.equal(createdMsg.author, "user");
    assert.equal(createdMsg.body, "hello without any roles");

    const handoffRes = await fetch(`${server.url}/api/conversations/default/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": "tok-zero-roles", origin: server.url },
      body: JSON.stringify({
        content: "handoff summary without roles",
        targetTitle: "Build Handoff",
        mode: "build",
        sourceMessageIds: [createdMsg.id],
      }),
    });
    assert.equal(handoffRes.status, 201);
    const handoffBody = (await handoffRes.json()) as {
      targetConversation: { id: string; title: string; mode: string };
      message: { id: string; roleId: string | null; author: string; body: string };
    };
    assert.equal(handoffBody.targetConversation.mode, "build");
    assert.equal(handoffBody.message.roleId, null);
    assert.equal(handoffBody.message.author, "owner");
    assert.match(handoffBody.message.body, /^【来自「hello without any roles」的会话流转】/);

    const stateRes = await fetch(
      `${server.url}/api/state?conversationId=${encodeURIComponent(handoffBody.targetConversation.id)}`,
      { headers: { "x-pa-token": "tok-zero-roles" } },
    );
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      roles: Array<{ id: string }>;
      messages: Array<{ id: string; roleId: string | null; author: string }>;
    };
    assert.deepEqual(state.roles, []);
    assert.equal(state.messages.length, 1);
    assert.equal(state.messages[0].roleId, null);
    assert.equal(state.messages[0].author, "owner");
  } finally {
    await server.close();
    host.store?.close();
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* scratch */
    }
  }
});

test("state never mixes workspaces when another window switches projects during a read", async t => {
  const scratch = root();
  const initial = WorkspaceStore.initialize(join(scratch, "initial"), "Initial");
  const host: WorkspaceHost = { store: initial, autoDiscoverEnabled: false };
  const token = "state-rebind";
  const server = await startServer(host, { token });
  const headers = { "x-pa-token": token, "content-type": "application/json", origin: server.url };
  const read = () => fetch(server.url + "/api/state?messages=active", { headers });
  try {
    assert.equal((await read()).status, 200);
    for (const closedRead of [false, true]) {
      const old = host.store!;
      old.sendMessage({ author: "owner", body: "private data from old workspace" });
      let start!: () => void;
      let finish!: () => void;
      const started = new Promise<void>(resolve => { start = resolve; });
      const barrier = new Promise<void>(resolve => { finish = resolve; });
      t.mock.method(host.developmentLoop!, "waitForShortMutations", async () => {
        start();
        await barrier;
        if (closedRead) old.listConversations();
      });
      const inflight = read();
      try {
        await started;
        const change = await fetch(server.url + "/api/workspace", {
          method: "POST", headers,
          body: JSON.stringify({ path: join(scratch, closedRead ? "last" : "middle"), name: "New" }),
        });
        assert.equal(change.status, 201);
        assert.equal(old.db.isOpen, false);
      } finally {
        finish();
      }
      const result = await inflight;
      assert.equal(result.status, 409);
      assert.equal((await result.json()).code, "WORKSPACE_CHANGED");
      const fresh = await read();
      assert.equal(fresh.status, 200);
      const snapshot = await fresh.json();
      assert.equal(snapshot.workspaceBinding.projectId, host.store!.projectId);
      assert.deepEqual(snapshot.messages, []);
      assert.doesNotMatch(JSON.stringify(snapshot), /private data from old workspace/);
    }
  } finally {
    await server.close();
    host.store?.close();
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
