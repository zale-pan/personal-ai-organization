import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

export const SCHEMA_VERSION = 2;
export const LEGACY_SCHEMA_VERSION = 1;

export function openDatabase(path: string, migrate = true, readOnly = false): DatabaseSync {
  const db = readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  if (!readOnly) {
    db.exec("PRAGMA journal_mode = WAL");
    if (migrate) applySchema(db);
  }
  return db;
}

export function applySchema(db: DatabaseSync): void {
  const schemaSql = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
  const nested = Boolean((db as DatabaseSync & { isTransaction?: boolean }).isTransaction);
  const savepoint = nested ? "pa_schema_migrate" : null;
  if (savepoint) {
    db.exec(`SAVEPOINT ${savepoint}`);
  } else {
    db.exec("BEGIN IMMEDIATE");
  }
  try {
    if (tableExists(db, "model_api_calls")) {
      ensureColumn(db, "model_api_calls", "authorization_id", "TEXT");
    }
    db.exec(schemaSql);
    ensureColumn(db, "agent_sessions", "binding_generation", "INTEGER");
    ensureColumn(db, "runs", "acknowledged_by_run_id", "TEXT");
    ensureColumn(db, "runs", "owner_pid", "INTEGER");
    ensureColumn(db, "runs", "owner_started_at", "TEXT");
    ensureColumn(db, "run_queue_jobs", "agent_request_id", "TEXT");
    ensureColumn(db, "messages", "agent_session_id", "TEXT");
    ensureColumn(db, "messages", "agent_turn_id", "TEXT");
    ensureColumn(db, "messages", "agent_item_id", "TEXT");
    ensureColumn(db, "messages", "agent_attempt", "INTEGER");
    ensureColumn(db, "messages", "mentions", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(db, "messages", "conversation_id", "TEXT");
    ensureColumn(db, "agent_requests", "purpose", "TEXT NOT NULL DEFAULT 'execute'");
    ensureColumn(db, "agent_requests", "context_snapshot_id", "TEXT");
    ensureColumn(db, "agent_requests", "visibility_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(db, "agent_sessions", "purpose", "TEXT NOT NULL DEFAULT 'execute'");
    ensureColumn(db, "agent_sessions", "visibility_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(db, "collaboration_plans", "source_message_id", "TEXT");
    ensureColumn(db, "conversation_handoffs", "task_id", "TEXT");
    ensureColumn(db, "conversation_handoffs", "target_message_id", "TEXT");
    ensureColumn(db, "collaboration_discussions", "elapsed_ms", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(db, "collaboration_discussions", "participant_configs_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(db, "development_rounds", "review_job_id", "TEXT");
    ensureColumn(db, "development_rounds", "review_session_id", "TEXT");
    ensureColumn(db, "development_rounds", "implementation_session_id", "TEXT");
    ensureColumn(db, "development_rounds", "apply_progress_json", "TEXT");
    ensureColumn(db, "roles", "backend", "TEXT NOT NULL DEFAULT 'none'");
    ensureColumn(db, "roles", "provider", "TEXT");
    ensureColumn(db, "roles", "model", "TEXT");
    ensureColumn(db, "roles", "effort", "TEXT");
    ensureColumn(db, "roles", "config_version", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn(db, "roles", "deleted_at", "TEXT");
    ensureColumn(db, "agent_requests", "backend", "TEXT NOT NULL DEFAULT 'codex-app-server'");
    ensureColumn(db, "agent_requests", "provider", "TEXT");
    ensureColumn(db, "agent_requests", "effort", "TEXT");
    ensureColumn(db, "agent_requests", "member_config_version", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn(db, "agent_requests", "member_config_fingerprint", "TEXT");
    ensureColumn(db, "agent_sessions", "provider", "TEXT");
    ensureColumn(db, "agent_sessions", "effort", "TEXT");
    ensureColumn(db, "agent_sessions", "member_config_version", "INTEGER NOT NULL DEFAULT 1");
    ensureColumn(db, "agent_sessions", "member_config_fingerprint", "TEXT");
    ensureColumn(db, "agent_attempts", "actual_provider", "TEXT");
    ensureColumn(db, "agent_attempts", "actual_model", "TEXT");
    ensureColumn(db, "agent_attempts", "actual_effort", "TEXT");
    ensureColumn(db, "model_api_calls", "provider_request_id", "TEXT");
    ensureColumn(db, "model_api_calls", "estimated_cost_usd", "REAL");
    ensureColumn(db, "model_api_calls", "authorization_id", "TEXT");
    ensureColumn(db, "model_api_tool_calls", "result_json", "TEXT");
    ensureColumn(db, "agent_requests", "context_delivery_id", "TEXT");
    ensureColumn(db, "agent_requests", "conversation_id", "TEXT");
    ensureColumn(db, "collaboration_steps", "context_delivery_id", "TEXT");
    ensureColumn(db, "tasks", "origin", "TEXT NOT NULL DEFAULT 'user'");
    ensureColumn(db, "tasks", "container_kind", "TEXT NOT NULL DEFAULT 'standard'");
    ensureColumn(db, "rounds", "origin", "TEXT NOT NULL DEFAULT 'user'");
    ensureColumn(db, "rounds", "container_kind", "TEXT NOT NULL DEFAULT 'standard'");
    if (savepoint) {
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } else {
      db.exec("COMMIT");
    }
  } catch (error) {
    try {
      if (savepoint) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else {
        db.exec("ROLLBACK");
      }
    } catch {
      /* already rolled back */
    }
    throw error;
  }
  if (!nested) {
    migrateNullableMessageRoleId(db);
  }
}

export function migrateNullableMessageRoleId(db: DatabaseSync): void {
  if (!tableExists(db, "messages")) return;
  const cols = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string; notnull?: number }>;
  const roleCol = cols.find((item) => item.name === "role_id");
  if (!roleCol || roleCol.notnull !== 1) return;

  const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
  const fkWasOn = Boolean(fkRow?.foreign_keys);
  if (fkWasOn) {
    db.exec("PRAGMA foreign_keys = OFF");
  }
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const customIndexes = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND sql IS NOT NULL",
        )
        .all() as Array<{ sql?: string }>;
      db.exec(`
        CREATE TABLE messages__nullable_role_mig (
          id TEXT PRIMARY KEY,
          role_id TEXT REFERENCES roles(id),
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
        INSERT INTO messages__nullable_role_mig (
          id, role_id, conversation_id, author, body, audience, mentions, request_id,
          agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at
        )
        SELECT
          id, role_id, conversation_id, author, body, audience, mentions, request_id,
          agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at
        FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages__nullable_role_mig RENAME TO messages;
      `);
      for (const idx of customIndexes) {
        if (typeof idx.sql === "string" && idx.sql.trim().length > 0) {
          db.exec(idx.sql);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  } finally {
    if (fkWasOn) {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(table) as { found?: number } | undefined;
  return Boolean(row?.found);
}

function ensureColumn(db: DatabaseSync, table: string, column: string, declaration: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  }
}
