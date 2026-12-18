import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

function fixture(t: TestContext, legacy = true) {
  const root = createTempTestDir("schema-migration-");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = WorkspaceStore.initialize(root, "迁移演练");
  const { dataPath, db, projectId } = store;
  const snapshots = () => readdirSync(dataPath).filter(name => name.startsWith("pre-migration-"));
  try {
    assert.deepEqual(snapshots(), [], "new workspaces have no pre-upgrade state");
    store.sendMessage({ author: "owner", body: "原始消息" });
    if (legacy) {
      for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'rev_%'").all()) {
        db.exec(`DROP TRIGGER "${row.name}"`);
      }
      db.exec(`
        DROP TABLE schema_migrations;
        DROP TABLE workspace_changes;
        DROP INDEX messages_by_conversation_time;
        DROP INDEX attachments_by_message_time;
      `);
    }
  } finally {
    store.close();
  }
  return { root, dataPath, projectId, file: join(dataPath, "state.sqlite"), snapshots };
}

test("migration captures the committed WAL, installs both indexes and never upgrades a read-only copy", t => {
  const { root, dataPath, file, projectId, snapshots } = fixture(t);
  const original = readFileSync(file);
  const originalMetadata = readFileSync(join(dataPath, "metadata.json"));
  const readOnly = WorkspaceStore.open(root, { readOnly: true });
  try {
    assert.equal(readOnly.hasTable("schema_migrations"), false);
    assert.equal(readOnly.listMessages()[0].body, "原始消息");
  } finally {
    readOnly.close();
  }
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(snapshots(), []);
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA wal_autocheckpoint = 0; UPDATE messages SET body = '已提交到 WAL'");
    assert.deepEqual(readFileSync(file), original);
    for (let i = 0; i < 2; i++) {
      const upgraded = WorkspaceStore.open(root);
      try {
        const { db } = upgraded;
        assert.equal(upgraded.listMessages()[0].body, "已提交到 WAL");
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
        assert.deepEqual(db.prepare("SELECT version FROM schema_migrations").all().map(r => r.version), [1]);
        assert.deepEqual(db.prepare("PRAGMA index_info(messages_by_conversation_time)").all().map(r => r.name),
          ["conversation_id", "created_at", "id", "audience"]);
        assert.deepEqual(db.prepare("PRAGMA index_info(attachments_by_message_time)").all().map(r => r.name),
          ["message_id", "created_at"]);
      } finally {
        upgraded.close();
      }
      assert.equal(snapshots().length, 1);
    }
  } finally {
    writer.close();
  }
  const saved = join(dataPath, snapshots()[0]);
  assert.deepEqual(readFileSync(join(saved, "metadata.json")), originalMetadata);
  assert.equal(JSON.parse(readFileSync(join(saved, "metadata.json"), "utf8")).projectId, projectId);
  const previous = new DatabaseSync(join(saved, "state.sqlite"), { readOnly: true });
  try {
    assert.equal(previous.prepare("SELECT body FROM messages").get()?.body, "已提交到 WAL");
    assert.equal(previous.prepare("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get(), undefined);
    assert.equal(previous.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  } finally {
    previous.close();
  }
});

test("failed schema changes roll back the ledger and indexes while preserving the pre-upgrade database", t => {
  const { root, file, snapshots } = fixture(t);
  const before = new DatabaseSync(file);
  before.exec("CREATE TABLE attachments_by_message_time (unexpected TEXT)");
  before.close();
  assert.throws(() => WorkspaceStore.open(root), /attachments_by_message_time/);
  assert.equal(snapshots().length, 1);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(db.prepare(`SELECT name FROM sqlite_schema
      WHERE name IN ('schema_migrations','workspace_changes','messages_by_conversation_time')`).all(), []);
    assert.equal(db.prepare("SELECT body FROM messages").get()?.body, "原始消息");
  } finally {
    db.close();
  }
});

test("a newer internal migration is rejected without changing journal mode, metadata or rows", t => {
  const { root, file, dataPath, snapshots } = fixture(t, false);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=DELETE; INSERT INTO schema_migrations VALUES (2, 'future', '2030')");
  db.close();
  const meta = join(dataPath, "metadata.json");
  const before = [readFileSync(file), readFileSync(meta)];
  assert.throws(() => WorkspaceStore.open(root), /unsupported database migration version/);
  assert.deepEqual(snapshots(), []);
  assert.deepEqual([readFileSync(file), readFileSync(meta)], before);
});

test("transactional change revisions track workbench-only changes and roll back with business records", t => {
  const { root } = fixture(t, false);
  const store = WorkspaceStore.open(root);
  const { db } = store;
  try {
    const counters = () => {
      const row = db.prepare("SELECT revision, state_revision FROM workspace_changes WHERE id = 1").get()!;
      return [Number(row.revision), Number(row.state_revision)];
    };
    const [r, s] = counters();
    db.exec(`BEGIN IMMEDIATE;
      INSERT INTO runs (id, project_id, task_id, round_id, backend, state, request_id,
        request_fingerprint, created_at, command_path, result_path)
      VALUES ('r','p','t','round','none','created','req','fp','now','in','out');
      UPDATE runs SET state='failed';
      DELETE FROM runs;`);
    assert.deepEqual(counters(), [r + 3, s]);
    db.exec("UPDATE messages SET body='临时消息'");
    assert.deepEqual(counters(), [r + 4, s + 1]);
    db.exec("ROLLBACK");
    assert.deepEqual(counters(), [r, s]);
    assert.equal(store.listMessages()[0].body, "原始消息");
  } finally {
    store.close();
  }
});
