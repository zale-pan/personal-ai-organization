import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { startServer } from "../../apps/local-server/http.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

function root(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  mkdirSync(resolve(configured), { recursive: true });
  return mkdtempSync(join(resolve(configured), "http-"));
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
    const createdRes = await post(server.url, "tok-main", "/api/candidates", validCandReq);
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



