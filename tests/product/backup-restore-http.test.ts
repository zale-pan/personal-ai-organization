import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

function testRoot(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const root = resolve(configured);
  if (root.toLowerCase() === resolve(process.cwd()).toLowerCase()) {
    throw new Error("refusing to use the project as a test root");
  }
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(join(root, "restore-http-"));
}

async function reqJson(
  url: string,
  path: string,
  init: { method?: string; token?: string; origin?: string; body?: unknown },
) {
  const headers: Record<string, string> = {};
  if (init.token !== undefined) headers["x-pa-token"] = init.token;
  if (init.origin !== undefined) headers.origin = init.origin;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${url}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    data: JSON.parse(text) as Record<string, unknown>,
  };
}

test("backup and restore HTTP endpoints enforce auth, workspaceBinding, and READ_ONLY_RESTORE", async () => {
  const base = testRoot();
  const srcRoot = join(base, "source");
  const backupDest = join(base, "backups");
  const restoreTarget = join(base, "restored");
  fs.mkdirSync(join(srcRoot, "docs"), { recursive: true });
  fs.mkdirSync(backupDest, { recursive: true });
  fs.writeFileSync(join(srcRoot, "docs", "info.md"), "# HTTP Backup Doc\n", "utf8");

  const store = WorkspaceStore.initialize(srcRoot, "HTTP Restore Workspace", [
    { name: "Implementation", kind: "implementation" },
  ]);
  const roleId = store.listRoles()[0].id;
  store.sendMessage({ roleId, author: "user", body: "initial http message", requestId: "http-msg-1" });

  const host: WorkspaceHost = { store };
  const token = "secret-http-token";
  const server = await startServer(host, { token });

  try {
    const state1 = await reqJson(server.url, "/api/state", { token });
    assert.equal(state1.status, 200);
    assert.equal(state1.data.workspaceMode, "read-write");
    assert.equal(state1.data.restoreId, null);
    assert.ok(state1.data.workspaceBinding);
    const binding1 = state1.data.workspaceBinding;

    // Missing/wrong token on new routes -> 403; foreign origin -> 403
    const unauthNew = await reqJson(server.url, "/api/backups/create", {
      method: "POST",
      origin: server.url,
      body: { workspaceBinding: binding1 },
    });
    assert.equal(unauthNew.status, 403);

    const badOrigin = await reqJson(server.url, "/api/restores/create", {
      method: "POST",
      token,
      origin: "http://evil.example",
      body: { workspaceBinding: binding1 },
    });
    assert.equal(badOrigin.status, 403);

    // Stale workspaceBinding -> 409 WORKSPACE_CHANGED
    const staleBind = await reqJson(server.url, "/api/backups/create", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: { epoch: 999, instanceId: "stale", projectId: store.projectId, root: srcRoot, workspaceMode: "read-write" },
        projectId: store.projectId,
        operationId: "bk-stale",
        destinationRoot: backupDest,
        includeProjectPaths: ["docs/info.md"],
      },
    });
    assert.equal(staleBind.status, 409);
    assert.equal(staleBind.data.code, "WORKSPACE_CHANGED");

    // Create backup
    const bkRes = await reqJson(server.url, "/api/backups/create", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding1,
        projectId: store.projectId,
        operationId: "bk-http-1",
        destinationRoot: backupDest,
        includeProjectPaths: ["docs/info.md"],
      },
    });
    assert.equal(bkRes.status, 201);
    const backupPath = String(bkRes.data.backupPath);
    const manifestHash = String(bkRes.data.manifestHash);

    // Verify backup
    const verifyRes = await reqJson(server.url, "/api/backups/verify", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding1,
        backupPath,
        expectedProjectId: store.projectId,
        expectedManifestHash: manifestHash,
      },
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.data.verified, true);

    // Restore backup (must NOT auto-switch host workspace!)
    const rstRes = await reqJson(server.url, "/api/restores/create", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding1,
        operationId: "rst-http-1",
        backupPath,
        expectedProjectId: store.projectId,
        expectedManifestHash: manifestHash,
        targetRoot: restoreTarget,
      },
    });
    assert.equal(rstRes.status, 201);
    assert.equal(rstRes.data.mode, "restored-read-only");

    // Verify host is still bound to original read-write root
    const stateStillOrig = await reqJson(server.url, "/api/state", { token });
    assert.deepEqual(stateStillOrig.data.workspaceBinding, binding1);

    // Switch host to restored copy
    const switchRes = await reqJson(server.url, "/api/workspace", {
      method: "POST",
      token,
      origin: server.url,
      body: { path: restoreTarget },
    });
    assert.equal(switchRes.status, 201);
    assert.equal(switchRes.data.workspaceMode, "restored-read-only");

    const state2 = await reqJson(server.url, "/api/state", { token });
    assert.equal(state2.status, 200);
    assert.equal(state2.data.workspaceMode, "restored-read-only");
    assert.notDeepEqual(state2.data.workspaceBinding, binding1);
    const binding2 = state2.data.workspaceBinding;

    // Old binding fails with WORKSPACE_CHANGED
    const verifyOldBind = await reqJson(server.url, "/api/backups/verify", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding1,
        backupPath,
        expectedProjectId: store.projectId,
        expectedManifestHash: manifestHash,
      },
    });
    assert.equal(verifyOldBind.status, 409);
    assert.equal(verifyOldBind.data.code, "WORKSPACE_CHANGED");

    // New binding allows verify in restored mode
    const verifyRestored = await reqJson(server.url, "/api/backups/verify", {
      method: "POST",
      token,
      origin: server.url,
      body: {
        workspaceBinding: binding2,
        backupPath,
        expectedProjectId: store.projectId,
        expectedManifestHash: manifestHash,
      },
    });
    assert.equal(verifyRestored.status, 200);

    // Storage inspect read allowed
    const storageRes = await reqJson(server.url, "/api/storage", { token });
    assert.equal(storageRes.status, 200);

    // Every mutating route returns 403 READ_ONLY_RESTORE
    const writeRoutes: Array<[string, unknown]> = [
      ["/api/messages", { workspaceBinding: binding2 }],
      ["/api/roles", { workspaceBinding: binding2 }],
      ["/api/tasks", { workspaceBinding: binding2 }],
      ["/api/rounds", { workspaceBinding: binding2 }],
      ["/api/candidates", { workspaceBinding: binding2 }],
      ["/api/workspace/lease/acquire", { workspaceBinding: binding2 }],
      ["/api/workspace/lease/release", { workspaceBinding: binding2 }],
      ["/api/runs", { workspaceBinding: binding2 }],
      ["/api/backups/create", { workspaceBinding: binding2 }],
      ["/api/backups/recover", { workspaceBinding: binding2 }],
      ["/api/restores/create", { workspaceBinding: binding2 }],
      ["/api/restores/recover", { workspaceBinding: binding2 }],
    ];
    for (const [route, payload] of writeRoutes) {
      const resp = await reqJson(server.url, route, {
        method: "POST",
        token,
        origin: server.url,
        body: payload,
      });
      assert.equal(resp.status, 403, `expected 403 for ${route}, got ${resp.status}`);
      assert.equal(resp.data.code, "READ_ONLY_RESTORE", `expected READ_ONLY_RESTORE for ${route}`);
    }

    // Switch back to original workspace -> read-write again
    const switchBack = await reqJson(server.url, "/api/workspace", {
      method: "POST",
      token,
      origin: server.url,
      body: { path: srcRoot },
    });
    assert.equal(switchBack.status, 201);
    assert.equal(switchBack.data.workspaceMode, "read-write");
    assert.notDeepEqual(switchBack.data.workspaceBinding, binding2);
  } finally {
    await server.close();
    if (host.store !== store) {
      try { store.close(); } catch { /* already closed on workspace switch */ }
    }
    try { host.store?.close(); } catch { /* closed */ }
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});
