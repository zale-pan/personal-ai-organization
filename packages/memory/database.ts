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
    db.exec(schemaSql);
    ensureColumn(db, "runs", "acknowledged_by_run_id", "TEXT");
    ensureColumn(db, "runs", "owner_pid", "INTEGER");
    ensureColumn(db, "runs", "owner_started_at", "TEXT");
    ensureColumn(db, "run_queue_jobs", "agent_request_id", "TEXT");
    ensureColumn(db, "messages", "agent_session_id", "TEXT");
    ensureColumn(db, "messages", "agent_turn_id", "TEXT");
    ensureColumn(db, "messages", "agent_item_id", "TEXT");
    ensureColumn(db, "messages", "agent_attempt", "INTEGER");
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
}

function ensureColumn(db: DatabaseSync, table: string, column: string, declaration: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  }
}
