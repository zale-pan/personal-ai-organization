import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { applySchema, LEGACY_SCHEMA_VERSION, openDatabase, SCHEMA_VERSION } from "../memory/database.ts";

export type RoleKind = "implementation" | "review" | "discussion";
export type RoleProviderStatus = "disconnected" | "unconfigured" | "auth_required" | "ready" | "running" | "error";

export interface RoleInput {
  id?: string;
  name: string;
  kind: RoleKind;
  agentConfig?: string;
}

export interface Role {
  id: string;
  name: string;
  kind: RoleKind;
  agentConfig: string;
  providerStatus: RoleProviderStatus;
}

export type WorkspaceMode = "read-write" | "restored-read-only";

export interface RestoreReceiptSummary {
  formatVersion: 1;
  mode: "restored-read-only";
  restoreId: string;
  backupId: string;
  backupManifestHash: string;
  projectId: string;
  operationId: string;
  sourceRoot: string;
  targetRoot: string;
  completedAt: string;
}

export class ReadOnlyRestoreError extends Error {
  readonly code = "READ_ONLY_RESTORE" as const;

  constructor(message = "workspace is restored read-only and refuses write operations") {
    super(message);
    this.name = "ReadOnlyRestoreError";
  }
}

export interface WorkspaceInfo {
  projectId: string;
  name: string;
  dataPath: string;
  workspaceMode: WorkspaceMode;
  restoreId: string | null;
  restoreInfo: RestoreReceiptSummary | null;
  roles: Role[];
}

export interface AttachmentInput {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface MessageSourceRef {
  sessionId: string;
  turnId: string;
  itemId: string;
  attempt: number;
}

export interface MessageInput {
  roleId: string;
  author: string;
  body: string;
  audience?: string[];
  attachments?: AttachmentInput[];
  requestId?: string;
  source?: MessageSourceRef;
}

export interface Message {
  id: string;
  roleId: string;
  author: string;
  body: string;
  createdAt: string;
  attachments: Array<{ name: string; mime: string; sha256: string }>;
  source?: MessageSourceRef;
}

const META = "metadata.json";
const PENDING = "metadata.pending.json";
const RESTORE_FILE = "restore.json";
const SHA256_RE = /^[0-9a-f]{64}$/;

function parseRestoreReceipt(
  projectRoot: string,
  dataPath: string,
  meta: Record<string, unknown>,
): RestoreReceiptSummary | null {
  const restorePath = join(dataPath, RESTORE_FILE);
  const hasRestoreFile = existsSync(restorePath);
  const hasRestoreMeta = "workspaceMode" in meta || "restoreId" in meta;
  if (!hasRestoreFile && !hasRestoreMeta) {
    return null;
  }
  if (hasRestoreFile !== hasRestoreMeta) {
    throw new Error("restored workspace receipt and metadata disagree");
  }
  assertContained(projectRoot, restorePath);
  if (
    meta.schemaVersion !== SCHEMA_VERSION ||
    meta.status !== "committed" ||
    meta.workspaceMode !== "restored-read-only" ||
    typeof meta.restoreId !== "string" ||
    meta.restoreId.length === 0
  ) {
    throw new Error("restored workspace metadata is invalid");
  }
  let receipt: Record<string, unknown>;
  try {
    const raw = JSON.parse(readFileSync(restorePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("invalid");
    }
    receipt = raw as Record<string, unknown>;
  } catch {
    throw new Error("restored workspace receipt is missing or corrupt");
  }
  if (
    receipt.formatVersion !== 1 ||
    receipt.mode !== "restored-read-only" ||
    receipt.restoreId !== meta.restoreId ||
    receipt.projectId !== meta.projectId ||
    receipt.targetRoot !== projectRoot ||
    typeof receipt.backupId !== "string" ||
    receipt.backupId.length === 0 ||
    typeof receipt.backupManifestHash !== "string" ||
    !SHA256_RE.test(receipt.backupManifestHash) ||
    typeof receipt.operationId !== "string" ||
    receipt.operationId.length === 0 ||
    typeof receipt.sourceRoot !== "string" ||
    receipt.sourceRoot.length === 0 ||
    typeof receipt.completedAt !== "string" ||
    receipt.completedAt.length === 0
  ) {
    throw new Error("restored workspace receipt identity mismatch");
  }
  return {
    formatVersion: 1,
    mode: "restored-read-only",
    restoreId: receipt.restoreId,
    backupId: receipt.backupId,
    backupManifestHash: receipt.backupManifestHash,
    projectId: String(receipt.projectId),
    operationId: receipt.operationId,
    sourceRoot: receipt.sourceRoot,
    targetRoot: receipt.targetRoot,
    completedAt: receipt.completedAt,
  };
}

function now(): string {
  return new Date().toISOString();
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fingerprint(value: unknown): string {
  return sha256(new TextEncoder().encode(JSON.stringify(value)));
}

function atomicWrite(path: string, bytes: Uint8Array): void {
  const tmp = `${path}.tmp-${randomUUID()}`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, path);
}

function atomicJson(path: string, value: unknown): void {
  atomicWrite(path, new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`));
}

export function assertContained(root: string, path: string): void {
  const normalizedRoot = realpathSync.native(root);
  let existing = resolve(path);
  while (!existsSync(existing)) {
    const parent = resolve(existing, "..");
    if (parent === existing) break;
    existing = parent;
  }
  const realExisting = realpathSync.native(existing);
  const suffix = resolve(path).slice(existing.length).replace(/^[\\/]+/, "");
  const resolved = suffix ? join(realExisting, suffix) : realExisting;
  if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${sep}`)) {
    throw new Error("workspace path escapes its bound root");
  }
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new Error("workspace path uses a link or reparse");
  }
}

export class WorkspaceStore {
  readonly root: string;
  readonly dataPath: string;
  readonly projectId: string;
  readonly db: DatabaseSync;
  readonly workspaceMode: WorkspaceMode;
  readonly restoreId: string | null;
  readonly restoreInfo: RestoreReceiptSummary | null;

  private constructor(
    root: string,
    dataPath: string,
    projectId: string,
    db: DatabaseSync,
    workspaceMode: WorkspaceMode = "read-write",
    restoreId: string | null = null,
    restoreInfo: RestoreReceiptSummary | null = null,
  ) {
    this.root = root;
    this.dataPath = dataPath;
    this.projectId = projectId;
    this.db = db;
    this.workspaceMode = workspaceMode;
    this.restoreId = restoreId;
    this.restoreInfo = restoreInfo;
    this.db.exec("PRAGMA busy_timeout = 5000");
  }

  assertWritable(operation = "write"): void {
    if (this.workspaceMode === "restored-read-only") {
      throw new ReadOnlyRestoreError(
        `workspace is restored read-only (restoreId=${this.restoreId ?? "unknown"}); '${operation}' is prohibited`,
      );
    }
  }

  static initialize(root: string, name: string, roles: RoleInput[] = []): WorkspaceStore {
    const requestedRoot = resolve(root);
    mkdirSync(requestedRoot, { recursive: true });
    const projectRoot = realpathSync.native(requestedRoot);
    const dataPath = join(projectRoot, ".personal-agent");
    assertContained(projectRoot, dataPath);
    if (existsSync(dataPath)) {
      const pendingPath = join(dataPath, PENDING);
      if (
        !existsSync(join(dataPath, META)) &&
        !existsSync(join(dataPath, RESTORE_FILE)) &&
        existsSync(pendingPath)
      ) {
        const pending = JSON.parse(readFileSync(pendingPath, "utf8")) as Record<string, unknown>;
        if (pending.schemaVersion === SCHEMA_VERSION && pending.root === projectRoot &&
            typeof pending.projectId === "string") {
          const db = openDatabase(join(dataPath, "state.sqlite"), false);
          db.exec("PRAGMA busy_timeout = 5000");
          applySchema(db);
          const row = db.prepare("SELECT id FROM workspace LIMIT 1").get();
          db.close();
          if (row) {
            atomicJson(join(dataPath, META), {
              schemaVersion: SCHEMA_VERSION, projectId: pending.projectId, name: pending.name,
              root: projectRoot, status: "committed", createdAt: pending.createdAt ?? now(),
            });
          }
        }
      }
      return WorkspaceStore.open(projectRoot);
    }
    mkdirSync(join(dataPath, "objects"), { recursive: true });
    assertContained(projectRoot, dataPath);
    const projectId = randomUUID();
    atomicJson(join(dataPath, PENDING), {
      schemaVersion: SCHEMA_VERSION, projectId, name, root: projectRoot,
      status: "pending", createdAt: now(),
    });
    const db = openDatabase(join(dataPath, "state.sqlite"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA user_version = 2");
    db.prepare("INSERT INTO workspace (id, name, created_at) VALUES (?, ?, ?)")
      .run(projectId, name, now());
    for (const role of roles) WorkspaceStore.insertRole(db, role);
    atomicJson(join(dataPath, META), {
      schemaVersion: SCHEMA_VERSION, projectId, name, root: projectRoot,
      status: "committed", createdAt: now(),
    });
    db.close();
    return WorkspaceStore.open(projectRoot);
  }

  static open(root: string): WorkspaceStore {
    const projectRoot = realpathSync.native(resolve(root));
    const dataPath = join(projectRoot, ".personal-agent");
    assertContained(projectRoot, dataPath);
    if (!existsSync(dataPath)) throw new Error("workspace data directory is missing");
    assertContained(projectRoot, join(dataPath, "objects"));
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(readFileSync(join(dataPath, META), "utf8")) as Record<string, unknown>;
    } catch {
      throw new Error("workspace metadata is missing or corrupt");
    }
    if (meta.schemaVersion !== SCHEMA_VERSION && meta.schemaVersion !== LEGACY_SCHEMA_VERSION) {
      throw new Error("unsupported workspace schema");
    }
    if (meta.status !== "committed") throw new Error("workspace initialization is not committed");
    if (meta.root !== projectRoot) throw new Error("workspace ownership does not match its root");
    const projectId = meta.projectId;
    if (typeof projectId !== "string" || !projectId) throw new Error("workspace identity missing");
    const restoreReceipt = parseRestoreReceipt(projectRoot, dataPath, meta);
    const readOnly = restoreReceipt !== null;
    const db = openDatabase(join(dataPath, "state.sqlite"), false, readOnly);
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db.prepare("SELECT id FROM workspace LIMIT 1").get() as { id?: string } | undefined;
    if (!row || row.id !== projectId) {
      db.close();
      throw new Error("workspace identity disagrees between metadata and database");
    }
    const migrationPath = join(dataPath, "migration.pending.json");
    if (readOnly && existsSync(migrationPath)) {
      db.close();
      throw new Error("restored workspace unexpectedly contains pending migration state");
    }
    let pendingRecord: Record<string, unknown> | null = null;
    if (existsSync(migrationPath)) {
      try {
        pendingRecord = JSON.parse(readFileSync(migrationPath, "utf8")) as Record<string, unknown>;
      } catch {
        db.close();
        throw new Error("migration pending record is corrupt");
      }
      if (pendingRecord.from !== 1 || pendingRecord.to !== 2 ||
          pendingRecord.projectId !== projectId || pendingRecord.root !== projectRoot) {
        db.close();
        throw new Error("migration pending record disagrees with workspace identity");
      }
    }
    const versionRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    const dbVersion = versionRow?.user_version ?? 0;
    if (meta.schemaVersion === LEGACY_SCHEMA_VERSION && dbVersion === 2) {
      if (pendingRecord === null) {
        db.close();
        throw new Error("database is v2 but no migration pending record exists");
      }
      atomicJson(join(dataPath, META), {
        schemaVersion: SCHEMA_VERSION, projectId, name: meta.name,
        root: projectRoot, status: "committed", createdAt: meta.createdAt ?? now(),
      });
      unlinkSync(migrationPath);
      return WorkspaceStore.open(projectRoot);
    }
    if (meta.schemaVersion === LEGACY_SCHEMA_VERSION && ![0, 1].includes(dbVersion)) {
      db.close();
      throw new Error(`unsupported legacy database version: ${dbVersion}`);
    }
    if (meta.schemaVersion === SCHEMA_VERSION && dbVersion !== SCHEMA_VERSION) {
      db.close();
      throw new Error(`database version ${dbVersion} disagrees with workspace metadata`);
    }
    if (!readOnly && meta.schemaVersion === LEGACY_SCHEMA_VERSION) {
      atomicJson(migrationPath, { from: 1, to: 2, projectId, root: projectRoot, startedAt: now() });
      try {
        db.exec("BEGIN IMMEDIATE");
        applySchema(db);
        db.exec("PRAGMA user_version = 2");
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        db.close();
        throw new Error(`workspace migration failed: ${String(error)}`);
      }
      atomicJson(join(dataPath, META), {
        schemaVersion: SCHEMA_VERSION, projectId, name: meta.name,
        root: projectRoot, status: "committed", createdAt: meta.createdAt ?? now(),
      });
      unlinkSync(migrationPath);
    } else if (!readOnly) {
      applySchema(db);
    } else {
      const queueTables = db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('run_queue_jobs', 'run_queue_attempts')",
      ).all() as Array<{ name?: string }>;
      if (queueTables.length === 1) {
        db.close();
        throw new Error("restored database has incomplete queue extension tables");
      }
      const agentTables = db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('agent_requests', 'agent_sessions', 'agent_attempts', 'agent_approvals')",
      ).all() as Array<{ name?: string }>;
      if (agentTables.length > 0 && agentTables.length < 4) {
        db.close();
        throw new Error("restored database has incomplete agent provider extension tables");
      }
    }
    return new WorkspaceStore(
      projectRoot,
      dataPath,
      projectId,
      db,
      readOnly ? "restored-read-only" : "read-write",
      restoreReceipt?.restoreId ?? null,
      restoreReceipt,
    );
  }

  hasTable(name: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
    return Boolean(row);
  }

  private static insertRole(db: DatabaseSync, role: RoleInput): void {
    if (!["implementation", "review", "discussion"].includes(role.kind)) {
      throw new Error("unsupported role kind");
    }
    db.prepare("INSERT INTO roles (id, name, kind, agent_config, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(role.id ?? randomUUID(), role.name, role.kind, role.agentConfig ?? "none", now());
  }

  info(): WorkspaceInfo {
    const row = this.db.prepare("SELECT id, name FROM workspace LIMIT 1").get() as
      { id: string; name: string } | undefined;
    if (!row) throw new Error("workspace row missing");
    return {
      projectId: row.id,
      name: row.name,
      dataPath: this.dataPath,
      workspaceMode: this.workspaceMode,
      restoreId: this.restoreId,
      restoreInfo: this.restoreInfo,
      roles: this.listRoles(),
    };
  }

  listRoles(): Role[] {
    return (this.db.prepare(
      "SELECT id, name, kind, agent_config, provider_status FROM roles ORDER BY created_at, id",
    ).all() as Array<Record<string, string>>).map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind as RoleKind,
      agentConfig: row.agent_config,
      providerStatus: (row.provider_status as RoleProviderStatus) || "disconnected",
    }));
  }

  getRole(roleId: string): Role | null {
    const row = this.db.prepare(
      "SELECT id, name, kind, agent_config, provider_status FROM roles WHERE id = ?",
    ).get(roleId) as Record<string, string> | undefined;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      kind: row.kind as RoleKind,
      agentConfig: row.agent_config,
      providerStatus: (row.provider_status as RoleProviderStatus) || "disconnected",
    };
  }

  updateRoleProviderStatus(roleId: string, status: RoleProviderStatus): void {
    this.assertWritable("updateRoleProviderStatus");
    this.db.prepare("UPDATE roles SET provider_status = ? WHERE id = ?").run(status, roleId);
  }

  addRole(role: RoleInput): Role {
    this.assertWritable("addRole");
    WorkspaceStore.insertRole(this.db, role);
    const created = this.listRoles().find((item) => item.id === (role.id ?? "")) ??
      this.listRoles().find((item) => item.name === role.name && item.kind === role.kind);
    if (!created) throw new Error("role was not created");
    return created;
  }

  private requestResult(key: string | undefined, print: string): unknown | undefined {
    if (!key) return undefined;
    if (key.startsWith("__pa_internal__:")) throw new Error("reserved request key namespace");
    const row = this.db.prepare("SELECT fingerprint, result FROM requests WHERE key = ?").get(key) as
      { fingerprint: string; result: string } | undefined;
    if (!row) return undefined;
    if (row.fingerprint !== print) throw new Error("request id reused with different content");
    return JSON.parse(row.result) as unknown;
  }

  private ensureObjectsRoot(): void {
    assertContained(this.root, join(this.dataPath, "objects"));
  }

  hasRole(roleId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM roles WHERE id = ?").get(roleId));
  }

  private remember(key: string | undefined, print: string, value: unknown): void {
    if (key) this.db.prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
      .run(key, print, JSON.stringify(value));
  }

  private objectPath(digest: string): string {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("invalid object id");
    return join(this.dataPath, "objects", digest);
  }

  sendMessage(input: MessageInput): Message {
    this.assertWritable("sendMessage");
    const print = fingerprint({
      roleId: input.roleId, author: input.author, body: input.body,
      audience: input.audience ?? [],
      attachments: (input.attachments ?? []).map((item) => ({
        name: item.name, mime: item.mime, sha: sha256(item.bytes),
      })),
    });
    const previous = this.requestResult(input.requestId, print);
    if (previous) return previous as Message;
    if (!this.db.prepare("SELECT id FROM roles WHERE id = ?").get(input.roleId)) {
      throw new Error("message role is not configured");
    }
    const prepared = (input.attachments ?? []).map((attachment) => {
      const digest = sha256(attachment.bytes);
      this.ensureObjectsRoot();
      const target = this.objectPath(digest);
      assertContained(this.root, target);
      atomicWrite(target, attachment.bytes);
      return { ...attachment, digest };
    });
    const messageId = randomUUID();
    const createdAt = now();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      this.db.prepare(
        "INSERT INTO messages (id, role_id, author, body, audience, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        messageId,
        input.roleId,
        input.author,
        input.body,
        (input.audience ?? []).join(","),
        input.requestId ?? null,
        input.source?.sessionId ?? null,
        input.source?.turnId ?? null,
        input.source?.itemId ?? null,
        input.source?.attempt ?? null,
        createdAt,
      );
      for (const attachment of prepared) {
        this.db.prepare(
          "INSERT INTO attachments (id, message_id, name, mime, object_sha, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(randomUUID(), messageId, attachment.name, attachment.mime, attachment.digest, createdAt);
      }
      const message = this.getMessage(messageId);
      this.remember(input.requestId, print, message);
      this.db.exec("COMMIT");
      return message;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getMessage(id: string): Message {
    const row = this.db.prepare(
      "SELECT id, role_id, author, body, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at FROM messages WHERE id = ?",
    ).get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error("message not found");
    const attachments = this.db.prepare(
      "SELECT name, mime, object_sha FROM attachments WHERE message_id = ? ORDER BY created_at",
    ).all(id) as Array<Record<string, string>>;
    const msg: Message = {
      id: String(row.id),
      roleId: String(row.role_id),
      author: String(row.author),
      body: String(row.body),
      createdAt: String(row.created_at),
      attachments: attachments.map((item) => ({
        name: item.name, mime: item.mime, sha256: item.object_sha,
      })),
    };
    if (
      typeof row.agent_session_id === "string" &&
      typeof row.agent_turn_id === "string" &&
      typeof row.agent_item_id === "string" &&
      typeof row.agent_attempt === "number"
    ) {
      msg.source = {
        sessionId: row.agent_session_id,
        turnId: row.agent_turn_id,
        itemId: row.agent_item_id,
        attempt: row.agent_attempt,
      };
    }
    return msg;
  }

  readAttachment(digest: string): Uint8Array {
    this.ensureObjectsRoot();
    const path = this.objectPath(digest);
    assertContained(this.root, path);
    if (!existsSync(path)) throw new Error("attachment object is missing");
    const bytes = readFileSync(path);
    if (sha256(bytes) !== digest) throw new Error("attachment content hash mismatch");
    return bytes;
  }

  attachmentVisible(roleId: string, digest: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM attachments a JOIN messages m ON m.id = a.message_id " +
      "WHERE a.object_sha = ? AND (m.audience = '' OR instr(','||m.audience||',', ','||?||',') > 0) LIMIT 1",
    ).get(digest, roleId));
  }

  listMessages(roleId?: string): Message[] {
    const rows = roleId
      ? this.db.prepare(
        "SELECT id FROM messages WHERE audience = '' OR instr(','||audience||',', ','||?||',') > 0 ORDER BY created_at, id",
      ).all(roleId) as Array<{ id: string }>
      : this.db.prepare("SELECT id FROM messages ORDER BY created_at, id").all() as Array<{ id: string }>;
    return rows.map((row) => this.getMessage(row.id));
  }

  createDraftTask(title: string, requestId?: string): { id: string; title: string; state: string; synthetic: true } {
    this.assertWritable("createDraftTask");
    const print = fingerprint({ title });
    const previous = this.requestResult(requestId, print);
    if (previous) return previous as { id: string; title: string; state: string; synthetic: true };
    const id = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "INSERT INTO tasks (id, title, state, synthetic, created_at) VALUES (?, ?, 'draft', 1, ?)",
      ).run(id, title, now());
      const result = { id, title, state: "draft", synthetic: true as const };
      this.remember(requestId, print, result);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createDraftRound(taskId: string, title: string, requestId?: string): {
    id: string; taskId: string; title: string; state: string; synthetic: true;
  } {
    this.assertWritable("createDraftRound");
    if (!this.db.prepare("SELECT id FROM tasks WHERE id = ?").get(taskId)) {
      throw new Error("task not found");
    }
    const print = fingerprint({ taskId, title });
    const previous = this.requestResult(requestId, print);
    if (previous) return previous as {
      id: string; taskId: string; title: string; state: string; synthetic: true;
    };
    const id = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "INSERT INTO rounds (id, task_id, title, state, synthetic, created_at) VALUES (?, ?, ?, 'draft', 1, ?)",
      ).run(id, taskId, title, now());
      const result = { id, taskId, title, state: "draft", synthetic: true as const };
      this.remember(requestId, print, result);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listTasks(): Array<{ id: string; title: string; state: string; synthetic: boolean }> {
    return (this.db.prepare("SELECT id, title, state, synthetic FROM tasks ORDER BY created_at, id")
      .all() as Array<Record<string, unknown>>).map((row) => ({
        id: String(row.id), title: String(row.title), state: String(row.state),
        synthetic: row.synthetic === 1,
      }));
  }

  hasTask(taskId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(taskId));
  }

  hasRound(taskId: string, roundId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM rounds WHERE id = ? AND task_id = ?").get(roundId, taskId));
  }

  assertIntact(): void {
    assertContained(this.root, this.dataPath);
    const metaPath = join(this.dataPath, META);
    assertContained(this.root, metaPath);
    if (!existsSync(metaPath)) {
      throw new Error("workspace metadata is missing");
    }
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    if (meta.status !== "committed" || meta.projectId !== this.projectId || meta.root !== this.root) {
      throw new Error("workspace identity mismatch");
    }
    const receipt = parseRestoreReceipt(this.root, this.dataPath, meta);
    if (this.workspaceMode === "restored-read-only") {
      if (!receipt || receipt.restoreId !== this.restoreId) {
        throw new Error("restored workspace identity mismatch");
      }
    } else if (receipt !== null) {
      throw new Error("workspace unexpectedly converted to restored mode");
    }
    const row = this.db.prepare("SELECT id FROM workspace LIMIT 1").get() as { id?: string } | undefined;
    if (!row || row.id !== this.projectId) {
      throw new Error("workspace database identity mismatch");
    }
  }

  close(): void {
    this.db.close();
  }
}
