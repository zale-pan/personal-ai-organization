import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// These revisions are additive details of SQLite workspace format v2.
// They do not change the backup format, run leases or active-run limits.
const MIGRATION_NAME = "timeline-and-change-revisions";

export function migrationVersion(db: DatabaseSync): number {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='schema_migrations'").get()) return 0;
  const rows = db.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all();
  if (rows.length !== 1 || rows[0].version !== 1 || rows[0].name !== MIGRATION_NAME) {
    throw new Error("unsupported database migration version");
  }
  return 1;
}

// The writer has BEGIN IMMEDIATE but has made no changes. A separate reader
// sees the same committed snapshot, including pages currently only in WAL.
// VACUUM INTO cannot run on the connection holding the transaction.
export function backupBeforeMigration(db: DatabaseSync, metadata?: string): void {
  const file = db.location();
  if (!file || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1").get()) return;
  const folder = mkdtempSync(join(dirname(file), "pre-migration-v1-"));
  const destination = join(folder, "state.sqlite");
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    reader.prepare("VACUUM INTO ?").run(destination);
  } finally {
    reader.close();
  }
  const snapshot = new DatabaseSync(destination, { readOnly: true });
  try {
    if (snapshot.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
        snapshot.prepare("PRAGMA user_version").get()?.user_version !==
          db.prepare("PRAGMA user_version").get()?.user_version) {
      throw new Error("migration snapshot integrity check failed");
    }
    if (metadata !== undefined) {
      const id = snapshot.prepare("SELECT id FROM workspace LIMIT 1").get()?.id;
      if (!id || id !== JSON.parse(metadata).projectId) throw new Error("migration snapshot workspace mismatch");
      writeFileSync(join(folder, "metadata.json"), metadata, { flag: "wx", mode: 0o600 });
    }
  } finally {
    snapshot.close();
  }
}

export function installTimelineSchema(db: DatabaseSync, schemaSql: string, version: number): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_by_conversation_time
      ON messages(conversation_id, created_at, id, audience);
    CREATE INDEX IF NOT EXISTS attachments_by_message_time ON attachments(message_id, created_at);
    CREATE TABLE IF NOT EXISTS workspace_changes (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      state_revision INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO workspace_changes (id, revision, state_revision) VALUES (1, 0, 0);
  `);
  // Only application tables declared by the bundled schema participate.
  // No user text, IDs or timestamps are needed to invalidate a projection.
  for (const [, table] of schemaSql.matchAll(/^CREATE TABLE IF NOT EXISTS ([a-z_]+) \(/gm)) {
    const full = table !== "run_queue_jobs" && table !== "runs";
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS rev_${table}_${event} AFTER ${event} ON ${table} BEGIN
          UPDATE workspace_changes SET revision = revision + 1
            ${full ? ", state_revision = state_revision + 1" : ""} WHERE id = 1;
        END;
      `);
    }
  }
  if (version === 0) {
    db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)")
      .run(MIGRATION_NAME, new Date().toISOString());
  }
}
