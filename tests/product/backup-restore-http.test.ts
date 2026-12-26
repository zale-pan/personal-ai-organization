import assert from "node:assert/strict";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { COLLABORATION_TABLES } from "../../packages/collaboration/contracts.ts";
import { confirmKnowledge, createKnowledge, listKnowledge } from "../../packages/memory/context.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

function testRoot(): string {
  return createTempTestDir("restore-http-");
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

    // The restored copy has the same id, but must not stand in for the writable original.
    for (const expectedWorkspaceMode of [undefined, "read-write"]) {
      const mismatch = await reqJson(server.url, "/api/workspace", {
        method: "POST", token, origin: server.url,
        body: { path: restoreTarget, expectedProjectId: store.projectId, expectedWorkspaceMode },
      });
      assert.equal(mismatch.status, 409);
      assert.deepEqual((await reqJson(server.url, "/api/state", { token })).data.workspaceBinding, binding1);
    }
    // Switch host to restored copy
    const switchRes = await reqJson(server.url, "/api/workspace", {
      method: "POST",
      token,
      origin: server.url,
      body: { path: restoreTarget, expectedProjectId: store.projectId, expectedWorkspaceMode: "restored-read-only" },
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
      body: { path: srcRoot, expectedProjectId: store.projectId, expectedWorkspaceMode: "read-write" },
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

test("P2-T02-R02: GET /api/state succeeds on restored read-only DB missing project_knowledge and preserves current-format knowledge", async () => {
  const base = testRoot();
  try {
    // 1) Legacy source without project_knowledge (and without collaboration_* / messages.mentions)
    const legacySrc = join(base, "legacy-http-src");
    const legacyBackups = join(base, "legacy-http-backups");
    const legacyRestore = join(base, "legacy-http-restore");
    fs.mkdirSync(legacySrc, { recursive: true });
    fs.mkdirSync(legacyBackups, { recursive: true });

    const legacyStore = WorkspaceStore.initialize(legacySrc, "Legacy HTTP Workspace", [
      { name: "Implementation", kind: "implementation" },
    ]);
    const legacyProjectId = legacyStore.projectId;
    const legacyRoleId = legacyStore.listRoles()[0].id;
    let legacyMsgId = "";
    let legacyBk: Awaited<ReturnType<typeof createBackup>>;
    try {
      const msg = legacyStore.sendMessage({
        roleId: legacyRoleId,
        author: "user",
        body: "legacy http message without knowledge table",
        attachments: [{ name: "legacy.txt", mime: "text/plain", bytes: new TextEncoder().encode("legacy-http-bytes") }],
        requestId: "legacy-http-msg-1",
      });
      legacyMsgId = msg.id;

      const rawDb = new DatabaseSync(join(legacySrc, ".personal-agent", "state.sqlite"));
      try {
        rawDb.exec("PRAGMA foreign_keys = OFF;");
        for (const tbl of COLLABORATION_TABLES) {
          rawDb.exec(`DROP TABLE IF EXISTS "${tbl}";`);
        }
        rawDb.exec(`
          CREATE TABLE messages_legacy (
            id TEXT PRIMARY KEY,
            role_id TEXT NOT NULL,
            author TEXT NOT NULL,
            body TEXT NOT NULL,
            audience TEXT NOT NULL DEFAULT '',
            request_id TEXT,
            agent_session_id TEXT,
            agent_turn_id TEXT,
            agent_item_id TEXT,
            agent_attempt INTEGER,
            created_at TEXT NOT NULL
          );
          INSERT INTO messages_legacy (id, role_id, author, body, audience, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at)
          SELECT id, role_id, author, body, audience, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at FROM messages;
          DROP TABLE messages;
          ALTER TABLE messages_legacy RENAME TO messages;
          PRAGMA foreign_keys = ON;
        `);
      } finally {
        rawDb.close();
      }

      legacyBk = await createBackup(legacyStore, {
        projectId: legacyProjectId,
        operationId: "bk-http-legacy-1",
        destinationRoot: legacyBackups,
        includeProjectPaths: [],
      });
    } finally {
      legacyStore.close();
    }

    restoreBackup({
      operationId: "rst-http-legacy-1",
      backupPath: legacyBk.backupPath,
      expectedProjectId: legacyProjectId,
      expectedManifestHash: legacyBk.manifestHash,
      targetRoot: legacyRestore,
    });

    const checkDb = new DatabaseSync(join(legacyRestore, ".personal-agent", "state.sqlite"), { readOnly: true });
    try {
      const knTable = checkDb.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'project_knowledge'",
      ).get();
      assert.equal(knTable, undefined, "project_knowledge table must be absent in legacy restored DB");
      const msgCols = checkDb.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
      assert.equal(msgCols.some((c) => c.name === "mentions"), false, "mentions column must be absent");
    } finally {
      checkDb.close();
    }

    const token = "secret-r02-token";
    const legacyRo = WorkspaceStore.open(legacyRestore);
    const legacyServer = await startServer({ store: legacyRo }, { token });
    try {
      const stateRes = await reqJson(legacyServer.url, "/api/state", { token });
      assert.equal(stateRes.status, 200);
      assert.equal(stateRes.data.workspaceMode, "restored-read-only");
      const binding = stateRes.data.workspaceBinding as Record<string, unknown>;
      assert.equal(binding.projectId, legacyProjectId);
      const msgs = stateRes.data.messages as Array<Record<string, unknown>>;
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].id, legacyMsgId);
      assert.equal(msgs[0].body, "legacy http message without knowledge table");
      assert.deepEqual(msgs[0].mentions, []);
      assert.equal((msgs[0].attachments as Array<unknown>).length, 1);
      const collab = stateRes.data.collaboration as Record<string, unknown>;
      assert.deepEqual(collab.knowledge, []);
      assert.deepEqual(collab.plans, []);

      const knRes = await reqJson(legacyServer.url, "/api/collaboration/knowledge", { token });
      assert.equal(knRes.status, 200);
      assert.deepEqual(knRes.data, []);

      const badRoleRes = await reqJson(legacyServer.url, "/api/collaboration/knowledge?roleId=nonexistent-role", { token });
      assert.equal(badRoleRes.status, 403);
      assert.throws(() => listKnowledge(legacyRo, "nonexistent-role"), /unknown roleId/);
    } finally {
      await legacyServer.close();
      legacyRo.close();
    }

    // 2) Current format control with non-empty mentions and confirmed knowledge
    const currSrc = join(base, "curr-http-src");
    const currBackups = join(base, "curr-http-backups");
    const currRestore = join(base, "curr-http-restore");
    fs.mkdirSync(currSrc, { recursive: true });
    fs.mkdirSync(currBackups, { recursive: true });

    const currStore = WorkspaceStore.initialize(currSrc, "Current HTTP Workspace", [
      { name: "Implementation", kind: "implementation" },
    ]);
    const currRoleId = currStore.listRoles()[0].id;
    const currMsg = currStore.sendMessage({
      roleId: currRoleId,
      author: "user",
      body: "current http message",
      mentions: [currRoleId],
      requestId: "curr-http-msg-1",
    });
    const kn = createKnowledge(currStore, {
      text: "Current confirmed knowledge",
      sourceRefs: [{ kind: "message", id: currMsg.id, version: 1 }],
      requestId: "curr-http-kn-1",
    });
    confirmKnowledge(currStore, kn.id, { expectedVersion: 1, requestId: "curr-http-kn-c1" });
    const currBk = await createBackup(currStore, {
      projectId: currStore.projectId,
      operationId: "bk-http-curr-1",
      destinationRoot: currBackups,
      includeProjectPaths: [],
    });
    const currProjectId = currStore.projectId;
    currStore.close();

    restoreBackup({
      operationId: "rst-http-curr-1",
      backupPath: currBk.backupPath,
      expectedProjectId: currProjectId,
      expectedManifestHash: currBk.manifestHash,
      targetRoot: currRestore,
    });

    const currRo = WorkspaceStore.open(currRestore);
    const currServer = await startServer({ store: currRo }, { token });
    try {
      const stateRes = await reqJson(currServer.url, "/api/state", { token });
      assert.equal(stateRes.status, 200);
      assert.equal(stateRes.data.workspaceMode, "restored-read-only");
      const msgs = stateRes.data.messages as Array<Record<string, unknown>>;
      assert.deepEqual(msgs[0].mentions, [currRoleId]);
      const collab = stateRes.data.collaboration as Record<string, unknown>;
      const knowledge = collab.knowledge as Array<Record<string, unknown>>;
      assert.equal(knowledge.length, 1);
      assert.equal(knowledge[0].text, "Current confirmed knowledge");
    } finally {
      await currServer.close();
      currRo.close();
    }
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});
