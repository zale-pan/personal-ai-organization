import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { compareCandidate, createCandidate, getCandidate } from "../../packages/workspace/candidates.ts";
import { acquireWriteLease, readWriteLease, releaseWriteLease } from "../../packages/workspace/write-lease.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { CODEX_BACKEND_ID } from "../../packages/execution/codex-protocol.ts";
import { ProviderStore } from "../../packages/execution/provider-store.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { createTempTestDir } from "./test-root.ts";

function testRoot(): string {
  return createTempTestDir("persistence-");
}

test("workspace identity, roles and messages survive reopen", () => {
  const root = testRoot();
  try {
    const store = WorkspaceStore.initialize(root, "Synthetic workspace", [
      { name: "Implementation", kind: "implementation" },
      { name: "Review", kind: "review" },
    ]);
    const projectId = store.projectId;
    const role = store.listRoles()[0];
    store.sendMessage({ roleId: role.id, author: "user", body: "persisted message" });
    store.close();

    const reopened = WorkspaceStore.open(root);
    assert.equal(reopened.projectId, projectId);
    assert.equal(reopened.listRoles().length, 2);
    assert.deepEqual(reopened.listRoles().map((item) => item.providerStatus),
      ["disconnected", "disconnected"]);
    assert.equal(reopened.listMessages()[0].body, "persisted message");
    assert.ok(reopened.dataPath.endsWith(".personal-agent"));
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("workspaces are isolated and unknown metadata is rejected", () => {
  const root = testRoot();
  try {
    const first = WorkspaceStore.initialize(join(root, "one"), "One");
    const second = WorkspaceStore.initialize(join(root, "two"), "Two");
    assert.notEqual(first.projectId, second.projectId);
    assert.equal(first.info().name, "One");
    assert.equal(second.info().name, "Two");
    first.close();
    second.close();
    const metadataPath = join(root, "one", ".personal-agent", "metadata.json");
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as Record<string, unknown>;
    metadata.root = resolve(root, "elsewhere");
    writeFileSync(metadataPath, JSON.stringify(metadata), "utf8");
    assert.throws(() => WorkspaceStore.open(join(root, "one")), /ownership/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("test root cannot be the project root", () => {
  const previous = process.env.PA_TEST_ROOT;
  process.env.PA_TEST_ROOT = process.cwd();
  try {
    assert.throws(() => testRoot(), /refusing/);
  } finally {
    if (previous === undefined) {
      delete process.env.PA_TEST_ROOT;
    } else {
      process.env.PA_TEST_ROOT = previous;
    }
  }
});

test("metadata/database identity mismatch is rejected", () => {
  const root = testRoot();
  try {
    const store = WorkspaceStore.initialize(join(root, "project"), "Identity");
    store.close();
    const db = new DatabaseSync(join(root, "project", ".personal-agent", "state.sqlite"));
    db.prepare("UPDATE workspace SET id = 'other'").run();
    db.close();
    assert.throws(() => WorkspaceStore.open(join(root, "project")), /identity/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("object directory junction escaping the project is rejected", () => {
  const root = testRoot();
  const outside = mkdtempSync(join(root, "outside-"));
  try {
    const store = WorkspaceStore.initialize(join(root, "linked"), "Linked");
    store.close();
    const objects = join(root, "linked", ".personal-agent", "objects");
    rmSync(objects, { recursive: true, force: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, objects, "junction");
    assert.throws(() => WorkspaceStore.open(join(root, "linked")), /link|reparse|escapes/);
    assert.equal(readdirSync(outside).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("objects junction replaced after open cannot receive new writes", () => {
  const root = testRoot();
  const outside = mkdtempSync(join(root, "outside-live-"));
  try {
    const store = WorkspaceStore.initialize(join(root, "live"), "Live", [
      { id: "impl", name: "Implementation", kind: "implementation" },
    ]);
    const objects = join(root, "live", ".personal-agent", "objects");
    rmSync(objects, { recursive: true, force: true });
    symlinkSync(outside, objects, "junction");
    assert.throws(() => store.sendMessage({
      roleId: "impl", author: "user", body: "escape",
      attachments: [{ name: "x.bin", mime: "application/octet-stream", bytes: new Uint8Array([1, 2, 3]) }],
    }), /escapes|link|reparse/);
    assert.equal(readdirSync(outside).length, 0);
    store.close();
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("v1 workspace migrates transactionally without changing data", () => {
  const root = testRoot();
  try {
    const project = join(root, "legacy");
    const data = join(project, ".personal-agent");
    mkdirSync(join(data, "objects"), { recursive: true });
    const projectId = "legacy-project";
    writeFileSync(join(data, "metadata.json"), JSON.stringify({
      schemaVersion: 1, projectId, name: "Legacy", root: project,
      status: "committed", createdAt: "2026-01-01T00:00:00.000Z",
    }));
    const db = new DatabaseSync(join(data, "state.sqlite"));
    db.exec("CREATE TABLE workspace (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)");
    db.exec("CREATE TABLE roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, agent_config TEXT NOT NULL DEFAULT 'none', provider_status TEXT NOT NULL DEFAULT 'disconnected', created_at TEXT NOT NULL)");
    db.exec("CREATE TABLE messages (id TEXT PRIMARY KEY, role_id TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, audience TEXT NOT NULL DEFAULT '', request_id TEXT UNIQUE, created_at TEXT NOT NULL)");
    db.exec("CREATE TABLE attachments (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, object_sha TEXT NOT NULL, created_at TEXT NOT NULL)");
    db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, synthetic INTEGER NOT NULL, created_at TEXT NOT NULL)");
    db.exec("CREATE TABLE rounds (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, synthetic INTEGER NOT NULL, created_at TEXT NOT NULL)");
    db.exec("CREATE TABLE requests (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL)");
    db.prepare("INSERT INTO workspace VALUES (?, ?, ?)").run(projectId, "Legacy", "2026-01-01");
    db.prepare("INSERT INTO roles VALUES (?, ?, 'implementation', 'none', 'disconnected', ?)")
      .run("role-1", "Implementation", "2026-01-01");
    db.prepare("INSERT INTO messages VALUES (?, 'role-1', 'user', 'old message', '', NULL, ?)")
      .run("message-1", "2026-01-01");
    db.prepare("INSERT INTO tasks VALUES ('task-1', 'Old task', 'draft', 1, ?)").run("2026-01-01");
    db.prepare("INSERT INTO rounds VALUES ('round-1', 'task-1', 'round-001', 'draft', 1, ?)").run("2026-01-01");
    db.close();
    const migrated = WorkspaceStore.open(project);
    assert.equal(migrated.projectId, projectId);
    assert.equal(migrated.listMessages()[0].body, "old message");
    assert.equal(migrated.listTasks()[0].id, "task-1");
    assert.ok(migrated.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runs'").get());
    const metadata = JSON.parse(readFileSync(join(data, "metadata.json"), "utf8")) as { schemaVersion: number };
    assert.equal(metadata.schemaVersion, 2);
    migrated.close();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("unknown database version is rejected without rewriting metadata", () => {
  const root = testRoot();
  try {
    const store = WorkspaceStore.initialize(join(root, "project"), "Version");
    store.close();
    const db = new DatabaseSync(join(root, "project", ".personal-agent", "state.sqlite"));
    db.exec("PRAGMA user_version = 99");
    db.close();
    const before = readFileSync(join(root, "project", ".personal-agent", "metadata.json"), "utf8");
    assert.throws(() => WorkspaceStore.open(join(root, "project")), /database version/);
    assert.equal(readFileSync(join(root, "project", ".personal-agent", "metadata.json"), "utf8"), before);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("W08: logical user data, candidates, and write leases persist intact across reopen", async () => {
  const root = testRoot();
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "core.ts"), "export const persisted = 1;\n");

    const store = WorkspaceStore.initialize(root, "W08 Persistent Workspace", [
      { id: "impl", name: "Implementation", kind: "implementation" },
      { id: "review", name: "Review", kind: "review" },
    ]);
    const schemaBefore = store.db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const versionBefore = store.db.prepare("PRAGMA user_version").get();
    const msg = store.sendMessage({
      roleId: "impl",
      author: "user",
      body: "keep across candidate and lease operations",
      requestId: "w08-msg-1",
      attachments: [{ name: "note.txt", mime: "text/plain", bytes: new Uint8Array(Buffer.from("attachment-bytes")) }],
    });
    const task = store.createDraftTask("W08 Task", "w08-task-1");
    const round = store.createDraftRound(task.id, "round-001", "w08-round-1");

    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "w08-cand-1",
      inputs: ["src"],
      exclusions: [],
    });
    const lease = await acquireWriteLease(store, {
      candidateId: cand.candidateId,
      ownerId: "w08-owner",
      operationId: "w08-lease-1",
    });
    store.close();

    const reopened = WorkspaceStore.open(root);
    try {
      assert.equal(reopened.projectId, cand.projectId);
      assert.equal(reopened.listRoles().length, 2);
      const messages = reopened.listMessages();
      assert.equal(messages.length, 1);
      assert.equal(messages[0].id, msg.id);
      assert.equal(messages[0].body, "keep across candidate and lease operations");
      assert.equal(
        Buffer.from(reopened.readAttachment(messages[0].attachments[0].sha256)).toString("utf8"),
        "attachment-bytes",
      );
      assert.equal(reopened.listTasks().length, 1);
      assert.equal(reopened.listTasks()[0].id, task.id);

      const loadedCand = await getCandidate(reopened, cand.candidateId);
      assert.equal(loadedCand.state, "ready");
      assert.equal(loadedCand.sourcePath, cand.sourcePath);
      const diff = await compareCandidate(reopened, cand.candidateId);
      assert.deepEqual(diff, { sourceChanges: [], candidateChanges: [] });

      const loadedLease = await readWriteLease(reopened);
      assert.deepEqual(loadedLease, lease);
      assert.deepEqual(await releaseWriteLease(reopened, lease), { released: true });
      assert.equal(await readWriteLease(reopened), null);
      const schemaAfter = reopened.db
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .all();
      const versionAfter = reopened.db.prepare("PRAGMA user_version").get();
      assert.deepEqual(schemaAfter, schemaBefore);
      assert.deepEqual(versionAfter, versionBefore);
    } finally {
      reopened.close();
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});

test("persists agent sessions, requests, message source provenance, and incomplete agent_* checks across reopen", async () => {
  const root = testRoot();
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const v = 1;\n", "utf8");
    const store = WorkspaceStore.initialize(root, "Agent Persistence Test", [
      { name: "Dev", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    ]);
    const role = store.listRoles().find((r) => r.agentConfig === CODEX_BACKEND_ID)!;
    const task = draftTask(store, "Persist Task");
    const round = draftRound(store, task.id, "round-001");
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "p2-cand-1",
      inputs: ["src"],
      exclusions: [],
    });
    const provider = new ProviderStore(store);
    const session = provider.createSession({
      roleId: role.id,
      taskId: task.id,
      roundId: round.id,
      candidateId: cand.candidateId,
      backend: CODEX_BACKEND_ID,
      backendVersion: "0.169.0-alpha.11.1-adapter.1",
      threadId: "thr-persist-1",
      model: "gpt-5.3-codex",
      effectivePolicy: {
        roleKind: "implementation",
        sandbox: "workspace-write",
        sandboxPolicyType: "workspaceWrite",
        writableRoot: cand.sourcePath,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        networkAccess: false,
      },
    });
    const { request } = await provider.createAgentRequest({
      requestId: "p2-ar-persist",
      taskId: task.id,
      roundId: round.id,
      roleId: role.id,
      candidateId: cand.candidateId,
      sessionId: session.id,
      prompt: "Persist prompt across reopen",
      model: "gpt-5.3-codex",
    });
    provider.persistTurnAssistantMessage({
      roleId: role.id,
      author: "Dev",
      body: "Persisted codex reply",
      sessionId: session.id,
      turnId: "turn-persist-1",
      itemId: "item-persist-1",
      attempt: 1,
    });
    store.close();

    const reopened = WorkspaceStore.open(root);
    try {
      const roProvider = new ProviderStore(reopened);
      const loadedSession = roProvider.getSession(session.id);
      assert.equal(loadedSession?.threadId, "thr-persist-1");
      assert.equal(roProvider.getAgentRequest(request.id)?.prompt, "Persist prompt across reopen");
      const msgs = reopened.listMessages();
      assert.equal(msgs.length, 1);
      assert.deepEqual(msgs[0].source, {
        sessionId: session.id,
        turnId: "turn-persist-1",
        itemId: "item-persist-1",
        attempt: 1,
      });
      const versionRow = reopened.db.prepare("PRAGMA user_version").get() as { user_version: number };
      assert.equal(versionRow.user_version, 2);
    } finally {
      reopened.close();
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});

void 0;

test("persists member backend, provider, model, effort, configVersion across reopen and updates fingerprint", () => {
  const root = testRoot();
  try {
    const store = WorkspaceStore.initialize(root, "Member Config Persist", [
      {
        name: "DSHImpl",
        kind: "implementation",
        agentConfig: "deepseek-harness",
        backend: "deepseek-harness",
        provider: "deepseek-official",
        model: "deepseek-v4-flash",
        effort: "medium",
      },
    ]);
    const role = store.listRoles()[0];
    assert.equal(role.backend, "deepseek-harness");
    assert.equal(role.provider, "deepseek-official");
    assert.equal(role.model, "deepseek-v4-flash");
    assert.equal(role.effort, "medium");
    assert.equal(role.configVersion, 1);

    const updated = store.updateRoleConfig(role.id, {
      backend: "deepseek-harness",
      provider: "deepseek-official",
      model: "deepseek-v4",
      effort: "high",
    });
    assert.equal(updated.configVersion, 2);
    assert.equal(updated.model, "deepseek-v4");
    assert.equal(updated.effort, "high");
    store.close();

    const reopened = WorkspaceStore.open(root);
    try {
      const loaded = reopened.getRole(role.id);
      assert.equal(loaded?.backend, "deepseek-harness");
      assert.equal(loaded?.model, "deepseek-v4");
      assert.equal(loaded?.effort, "high");
      assert.equal(loaded?.configVersion, 2);
    } finally {
      reopened.close();
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});

test("migrates existing messages.role_id NOT NULL schema to nullable while preserving rows and foreign keys", () => {
  const root = testRoot();
  try {
    const store = WorkspaceStore.initialize(root, "LegacyNotNullMsgRole", [
      { id: "role-a", name: "Architect", kind: "discussion" },
    ]);
    const original = store.sendMessage({
      roleId: "role-a",
      author: "Architect",
      body: "existing message before migration",
      attachments: [
        {
          name: "spec.txt",
          mime: "text/plain",
          bytes: new TextEncoder().encode("hello spec"),
        },
      ],
    });
    const dbPath = join(store.dataPath, "state.sqlite");
    store.close();

    // Simulate an existing pre-migration SQLite DB where messages.role_id has NOT NULL
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec("PRAGMA foreign_keys = OFF");
      rawDb.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE messages_old_notnull (
          id TEXT PRIMARY KEY,
          role_id TEXT NOT NULL REFERENCES roles(id),
          conversation_id TEXT,
          author TEXT NOT NULL,
          body TEXT NOT NULL,
          audience TEXT NOT NULL DEFAULT '',
          mentions TEXT NOT NULL DEFAULT '[]',
          request_id TEXT UNIQUE,
          agent_session_id TEXT,
          agent_turn_id TEXT,
          agent_item_id TEXT,
          agent_attempt INTEGER,
          created_at TEXT NOT NULL
        );
        INSERT INTO messages_old_notnull
          (id, role_id, conversation_id, author, body, audience, mentions, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at)
        SELECT
          id, role_id, conversation_id, author, body, audience, mentions, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at
        FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_old_notnull RENAME TO messages;
        COMMIT;
      `);
      const beforeCols = rawDb.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string; notnull?: number }>;
      const beforeRoleCol = beforeCols.find((c) => c.name === "role_id");
      assert.equal(beforeRoleCol?.notnull, 1);
    } finally {
      rawDb.close();
    }

    // Reopen through WorkspaceStore.open -> should migrate idempotently
    const reopened = WorkspaceStore.open(root);
    try {
      const afterCols = reopened.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string; notnull?: number }>;
      const afterRoleCol = afterCols.find((c) => c.name === "role_id");
      assert.equal(afterRoleCol?.notnull, 0);

      const fkViolations = reopened.db.prepare("PRAGMA foreign_key_check").all();
      assert.deepEqual(fkViolations, []);

      const preserved = reopened.getMessage(original.id);
      assert.equal(preserved.roleId, "role-a");
      assert.equal(preserved.body, "existing message before migration");
      assert.equal(preserved.attachments.length, 1);
      assert.equal(preserved.attachments[0].name, "spec.txt");

      const userMsg = reopened.sendMessage({
        roleId: null,
        author: "user",
        body: "user message with null role_id after migration",
      });
      assert.equal(userMsg.roleId, null);
      assert.equal(reopened.listMessages().length, 2);
    } finally {
      reopened.close();
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      /* scratch */
    }
  }
});

