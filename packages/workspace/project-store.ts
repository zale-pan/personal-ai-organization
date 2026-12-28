import { conversationTaskLinks } from "../graph/conversation-links.ts";
import { HandoffVisibility } from "./handoff-visibility.ts";
import { automaticTitle, hiddenTitles } from "./conversation-title.ts";
import { questionLabel, questionText, type Question } from "../contracts/question.ts";
import { isHandoffText } from "../contracts/handoff.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  COLLABORATION_TABLES,
  CollaborationError,
  normalizeStringArray,
} from "../collaboration/contracts.ts";
import {
  normalizeLegacyRoleBackendConfig,
  type RoleBackendId,
} from "../execution/role-backends.ts";
import {
  applySchema,
  LEGACY_SCHEMA_VERSION,
  openDatabase,
  SCHEMA_VERSION,
} from "../memory/database.ts";

export type RoleKind = "implementation" | "review" | "discussion";
export type RoleProviderStatus = "disconnected" | "unconfigured" | "auth_required" | "ready" | "running" | "error";

export interface RoleInput {
  id?: string;
  name: string;
  kind: RoleKind;
  agentConfig?: string;
  backend?: RoleBackendId | string;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  configVersion?: number;
}

export interface Role {
  id: string;
  name: string;
  kind: RoleKind;
  agentConfig: string;
  backend: RoleBackendId;
  provider: string | null;
  model: string | null;
  effort: string | null;
  configVersion: number;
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

export const DEFAULT_CONVERSATION_ID = "default";
export type ConversationMode = "plan" | "build";

export interface ConversationRecord {
  id: string;
  projectId: string;
  title: string;
  mode: ConversationMode;
  sourceConversationId: string | null;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ConversationHandoffRecord {
  id: string;
  projectId: string;
  fromConversationId: string;
  toConversationId: string;
  title: string;
  content: string;
  mode: ConversationMode;
  sourceMessageIds: string[];
  taskId?: string;
  targetMessageId?: string;
  createdAt: string;
}

export interface ConversationHandoffInput {
  requestId?: string;
  fromConversationId: string;
  toConversationId?: string | null;
  targetTitle?: string;
  mode?: ConversationMode;
  content: string;
  sourceMessageIds?: string[];
  publicSelection?: boolean;
  taskId?: string;
}

export interface MessageInput {
  workTaskId?: string;
  roleId?: string | null;
  author: string;
  body: string;
  conversationId?: string;
  audience?: string[];
  mentions?: string[];
  attachments?: AttachmentInput[];
  requestId?: string;
  source?: MessageSourceRef;
}

export interface Message {
  audience?: string[];
  id: string;
  roleId: string | null;
  conversationId: string;
  author: string;
  body: string;
  createdAt: string;
  mentions: string[];
  attachments: Array<{ name: string; mime: string; sha256: string }>;
  source?: MessageSourceRef;
}

export interface MessagePageRequest {
  conversationId: string;
  roleId?: string;
  limit: number;
  includeSendReceipts?: boolean;
  before?: string;
  after?: string;
  around?: string;
  messageIds?: string[];
}

export interface MessagePage {
  messages: Message[];
  sendReceipts?: Record<string, string>;
  messagePage: { hasMore: boolean; hasNewer: boolean; before?: string; after?: string };
}

const VISIBLE_MESSAGE = "(audience = '' OR instr(','||audience||',', ','||?||',') > 0)";

// Old imports can contain a client-side path. Use the same basename for
// timeline display and search, including a Windows path on another OS.
function attachmentName(value: string): string {
  const name = value.slice(1 + Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")));
  return name.replace(/^[A-Za-z]:/, "").replace(/[\u0000-\u001f\u007f]/g, "");
}

function messageAudience(raw: unknown): string[] {
  return typeof raw === "string" ? raw.trim().split(",").filter(Boolean) : [];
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

// Match only viewer-safe text. Some characters expand on case conversion.
// Convert the hit back to the original offset and don't split emoji at the edges.
function searchSnippet(text: string, needle: string, keepShort = false) {
  const folded = text.toLocaleLowerCase();
  const index = folded.indexOf(needle);
  if (index < 0) return "";
  if (keepShort && text.length <= 40) return text;
  let offset = index;
  if (folded.length !== text.length) {
    let consumed = 0;
    offset = 0;
    for (const char of text) {
      consumed += char.toLocaleLowerCase().length;
      if (consumed > index) break;
      offset += char.length;
    }
  }
  const left = offset <= 8 ? text.slice(0, offset) :
    Array.from(text.slice(Math.max(0, offset - 10), offset)).slice(-5).join("");
  const right = Array.from(text.slice(offset, offset + 120)).slice(0, 60).join("");
  return (offset > left.length ? "…" : "") + left + right + (offset + right.length < text.length ? "…" : "");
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
    // SQLite lower() only handles ASCII. Keep history search consistent with
    // the renderer, including on restored databases. No schema changes.
    this.db.function("pa_fold", { deterministic: true, directOnly: true }, value =>
      String(value).toLocaleLowerCase());
    this.db.function("pa_filename", { deterministic: true, directOnly: true }, value =>
      attachmentName(String(value)));
    if (this.workspaceMode !== "restored-read-only") {
      this.ensureDefaultConversation();
    }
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
          let row;
          try {
            db.exec("PRAGMA busy_timeout = 5000");
            applySchema(db);
            row = db.prepare("SELECT id FROM workspace LIMIT 1").get();
          } finally {
            db.close();
          }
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

  static open(root: string, options?: {
    readOnly?: boolean; expectedProjectId?: string; expectedWorkspaceMode?: WorkspaceMode;
  }): WorkspaceStore {
    const projectRoot = realpathSync.native(resolve(root));
    const dataPath = join(projectRoot, ".personal-agent");
    assertContained(projectRoot, dataPath);
    if (!existsSync(dataPath)) throw new Error("workspace data directory is missing");
    assertContained(projectRoot, join(dataPath, "objects"));
    let meta: Record<string, unknown>;
    let metadata: string;
    try {
      metadata = readFileSync(join(dataPath, META), "utf8");
      meta = JSON.parse(metadata) as Record<string, unknown>;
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
    if (options?.expectedWorkspaceMode && options.expectedWorkspaceMode !== (restoreReceipt ? "restored-read-only" : "read-write")) {
      throw new Error("workspace mode mismatch");
    }
    if (options?.expectedProjectId !== undefined) {
      // A recent path may have been recycled. Verify identity without creating a database or
      // invoking writable schema migration on the replacement.
      const file = join(dataPath, "state.sqlite");
      if (options.expectedProjectId !== projectId || !lstatSync(file).isFile()) {
        throw new Error("recent workspace identity mismatch");
      }
      const check = openDatabase(file, false, true);
      try {
        if (check.prepare("SELECT id FROM workspace LIMIT 1").get()?.id !== projectId) {
          throw new Error("recent workspace database identity mismatch");
        }
      } finally { check.close(); }
    }
    const readOnly = Boolean(options?.readOnly) || restoreReceipt !== null;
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
      db.close();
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
      try {
        applySchema(db, {
          metadata,
          startLegacyMigration: () =>
            atomicJson(migrationPath, { from: 1, to: 2, projectId, root: projectRoot, startedAt: now() }),
        });
      } catch (error) {
        db.close();
        throw new Error(`workspace migration failed: ${String(error)}`);
      }
      atomicJson(join(dataPath, META), {
        schemaVersion: SCHEMA_VERSION, projectId, name: meta.name,
        root: projectRoot, status: "committed", createdAt: meta.createdAt ?? now(),
      });
      unlinkSync(migrationPath);
    } else if (!readOnly) {
      try {
        applySchema(db, { metadata });
      } catch (error) {
        db.close();
        throw error;
      }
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
      const collabTables = db.prepare(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${COLLABORATION_TABLES.map(() => "?").join(", ")})`,
      ).all(...COLLABORATION_TABLES) as Array<{ name?: string }>;
      if (collabTables.length > 0 && collabTables.length < COLLABORATION_TABLES.length) {
        db.close();
        throw new Error("restored database has incomplete collaboration extension tables");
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
    const base = normalizeLegacyRoleBackendConfig(role.backend ?? role.agentConfig ?? "none");
    const backend = (role.backend ?? base.backend) as RoleBackendId;
    const provider = role.provider !== undefined ? role.provider : base.provider;
    const model = role.model !== undefined ? role.model : base.model;
    const effort = role.effort !== undefined ? role.effort : base.effort;
    const configVersion =
      Number.isInteger(role.configVersion) && (role.configVersion ?? 0) > 0 ? role.configVersion! : 1;
    const agentConfig = role.agentConfig ?? (backend === "none" ? "none" : backend);
    db.prepare(
      "INSERT INTO roles (id, name, kind, agent_config, backend, provider, model, effort, config_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      role.id ?? randomUUID(),
      role.name,
      role.kind,
      agentConfig,
      backend,
      provider,
      model,
      effort,
      configVersion,
      now(),
    );
  }

  private hasRoleConfigColumns(): boolean {
    const cols = this.db.prepare("PRAGMA table_info(roles)").all() as Array<{ name?: string }>;
    return cols.some((c) => c.name === "backend") && cols.some((c) => c.name === "config_version");
  }

  private mapRoleRow(row: Record<string, unknown>, hasExtCols: boolean): Role {
    const agentConfig = String(row.agent_config ?? "none");
    if (!hasExtCols) {
      const legacy = normalizeLegacyRoleBackendConfig(agentConfig);
      return {
        id: String(row.id),
        name: String(row.name),
        kind: row.kind as RoleKind,
        agentConfig,
        backend: legacy.backend,
        provider: legacy.provider,
        model: legacy.model,
        effort: legacy.effort,
        configVersion: 1,
        providerStatus: (row.provider_status as RoleProviderStatus) || "disconnected",
      };
    }
    const legacy = normalizeLegacyRoleBackendConfig(agentConfig);
    const rawBackend = String(row.backend ?? "none");
    const backend = (rawBackend === "none" && legacy.backend !== "none" ? legacy.backend : rawBackend) as RoleBackendId;
    return {
      id: String(row.id),
      name: String(row.name),
      kind: row.kind as RoleKind,
      agentConfig,
      backend,
      provider: row.provider !== null && row.provider !== undefined ? String(row.provider) : legacy.provider,
      model: row.model !== null && row.model !== undefined ? String(row.model) : legacy.model,
      effort: row.effort !== null && row.effort !== undefined ? String(row.effort) : legacy.effort,
      configVersion: Number(row.config_version ?? 1),
      providerStatus: (row.provider_status as RoleProviderStatus) || "disconnected",
    };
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

  listRoles(options?: { includeDeleted?: boolean }): Role[] {
    const hasExt = this.hasRoleConfigColumns();
    const filterDeleted = !options?.includeDeleted && this.hasColumn("roles", "deleted_at");
    const whereClause = filterDeleted ? " WHERE deleted_at IS NULL" : "";
    const sql = hasExt
      ? `SELECT id, name, kind, agent_config, backend, provider, model, effort, config_version, provider_status FROM roles${whereClause} ORDER BY created_at, id`
      : `SELECT id, name, kind, agent_config, provider_status FROM roles${whereClause} ORDER BY created_at, id`;
    return (this.db.prepare(sql).all() as Array<Record<string, unknown>>).map((row) =>
      this.mapRoleRow(row, hasExt),
    );
  }

  getRole(roleId: string, options?: { includeDeleted?: boolean }): Role | null {
    const hasExt = this.hasRoleConfigColumns();
    const filterDeleted = !options?.includeDeleted && this.hasColumn("roles", "deleted_at");
    const whereClause = filterDeleted ? " WHERE id = ? AND deleted_at IS NULL" : " WHERE id = ?";
    const sql = hasExt
      ? `SELECT id, name, kind, agent_config, backend, provider, model, effort, config_version, provider_status FROM roles${whereClause}`
      : `SELECT id, name, kind, agent_config, provider_status FROM roles${whereClause}`;
    const row = this.db.prepare(sql).get(roleId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapRoleRow(row, hasExt);
  }

  updateRoleConfig(
    roleId: string,
    patch: {
      name?: string;
      backend: RoleBackendId;
      provider: string | null;
      model: string | null;
      effort: string | null;
    },
  ): Role {
    this.assertWritable("updateRoleConfig");
    const existing = this.getRole(roleId);
    if (!existing) {
      throw new Error(`role '${roleId}' not found`);
    }
    const nextVersion = existing.configVersion + 1;
    const nextName = patch.name ?? existing.name;
    const nextAgentConfig = patch.backend === "none" ? "none" : patch.backend;
    this.db
      .prepare(
        "UPDATE roles SET name = ?, agent_config = ?, backend = ?, provider = ?, model = ?, effort = ?, config_version = ? WHERE id = ?",
      )
      .run(nextName, nextAgentConfig, patch.backend, patch.provider, patch.model, patch.effort, nextVersion, roleId);
    return this.getRole(roleId)!;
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

  deleteRole(roleId: string): { deleted: boolean; roleId: string } {
    this.assertWritable("deleteRole");
    const existing = this.getRole(roleId);
    if (!existing) {
      throw new CollaborationError("not_found", `role '${roleId}' not found`);
    }
    const ts = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.hasTable("collaboration_config")) {
        this.db
          .prepare(
            "UPDATE collaboration_config " +
              "SET revision = revision + 1, " +
              "implementation_role_id = CASE WHEN implementation_role_id = ? THEN NULL ELSE implementation_role_id END, " +
              "review_role_id = CASE WHEN review_role_id = ? THEN NULL ELSE review_role_id END, " +
              "discussion_role_id = CASE WHEN discussion_role_id = ? THEN NULL ELSE discussion_role_id END, " +
              "updated_at = ? " +
              "WHERE project_id = ? AND (implementation_role_id = ? OR review_role_id = ? OR discussion_role_id = ?)",
          )
          .run(roleId, roleId, roleId, ts, this.projectId, roleId, roleId, roleId);
      }
      this.db
        .prepare("UPDATE roles SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL")
        .run(ts, roleId);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    }
    return { deleted: true, roleId };
  }

  private requestResult(key: string | undefined, print: string, operation?: "handoff"): unknown | undefined {
    if (!key) return undefined;
    if (!operation && key.startsWith("__pa_internal__:")) throw new Error("reserved request key namespace");
    const row = this.db.prepare("SELECT fingerprint, result FROM requests WHERE key = ?").get(key) as
      { fingerprint: string; result: string } | undefined;
    if (!row) return undefined;
    if (row.fingerprint !== print) {
      if (operation === "handoff") throw new CollaborationError("conflict", "同一流转请求已提交，内容不一致");
      throw new Error("request id reused with different content");
    }
    return JSON.parse(row.result) as unknown;
  }

  private ensureObjectsRoot(): void {
    assertContained(this.root, join(this.dataPath, "objects"));
  }

  hasRole(roleId: string): boolean {
    const sql = this.hasColumn("roles", "deleted_at")
      ? "SELECT 1 FROM roles WHERE id = ? AND deleted_at IS NULL"
      : "SELECT 1 FROM roles WHERE id = ?";
    return Boolean(this.db.prepare(sql).get(roleId));
  }

  private remember(key: string | undefined, print: string, value: unknown): void {
    if (key) this.db.prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
      .run(key, print, JSON.stringify(value));
  }

  private objectPath(digest: string): string {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("invalid object id");
    return join(this.dataPath, "objects", digest);
  }

  // Called after INSERT so this savepoint already owns the write lock. Only
  // the new row can move, preserving existing (created_at, id) cursors.
  private orderNewMessage(id: string, conversation: string, stamp: string): string {
    const wall = Date.parse(stamp);
    const ceiling = wall + 1000;
    const end = new Date(ceiling).toISOString();
    const tail = this.db.prepare(
      "SELECT created_at FROM messages WHERE conversation_id IS ? AND created_at BETWEEN ? AND ? " +
      "AND id <> ? ORDER BY created_at DESC LIMIT 1",
    );
    const latest = (key: string | null) => {
      const time = tail.get(key, stamp, end, id)?.created_at;
      if (typeof time !== "string") return -Infinity;
      const ms = Date.parse(time);
      return Number.isFinite(ms) && new Date(ms).toISOString() === time ? ms : -Infinity;
    };
    // Two bounded index seeks keep legacy NULL rows in the default thread.
    let previous = latest(conversation);
    if (conversation === DEFAULT_CONVERSATION_ID) previous = Math.max(previous, latest(null));
    if (previous < wall) return stamp;
    // Ignore distant future timestamps after a clock reset. At saturation
    // keep the existing ID tie-break rather than drifting further ahead.
    const ordered = new Date(Math.min(previous + 1, ceiling)).toISOString();
    this.db.prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(ordered, id);
    return ordered;
  }

  sendMessage(input: MessageInput): Message {
    this.assertWritable("sendMessage");
    const audience = normalizeStringArray(input.audience, "audience", { allowEmpty: true, unique: true });
    const mentions = normalizeStringArray(input.mentions, "mentions", {
      allowEmpty: true,
      maxItems: 2,
      unique: true,
    });
    const explicitConversationId =
      typeof input.conversationId === "string" && input.conversationId.trim().length > 0
        ? input.conversationId.trim()
        : undefined;
    const resolvedConversationId =
      explicitConversationId ??
      this.getConversation(DEFAULT_CONVERSATION_ID)?.id ??
      this.listConversations()[0]?.id ??
      DEFAULT_CONVERSATION_ID;
    const workTaskId = input.workTaskId;
    const normalizedRoleId =
      typeof input.roleId === "string" && input.roleId.trim().length > 0
        ? input.roleId.trim()
        : null;
    const print = fingerprint({
      roleId: normalizedRoleId,
      ...(workTaskId !== undefined ? { workTaskId } : {}),
      author: input.author,
      body: input.body,
      audience,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(explicitConversationId && explicitConversationId !== DEFAULT_CONVERSATION_ID
        ? { conversationId: explicitConversationId }
        : {}),
      attachments: (input.attachments ?? []).map((item) => ({
        name: item.name, mime: item.mime, sha: sha256(item.bytes),
      })),
    });
    const previous = this.requestResult(input.requestId, print);
    if (previous) return previous as Message;
    const authorNorm = input.author.trim().toLowerCase();
    const isNonRoleAuthor = authorNorm === "user" || authorNorm === "owner" || authorNorm === "system";
    if (normalizedRoleId !== null) {
      if (!this.hasRole(normalizedRoleId)) {
        throw new Error("message role is not configured");
      }
    } else if (!isNonRoleAuthor) {
      throw new Error("message role is not configured");
    }
    if (explicitConversationId && !this.getConversation(explicitConversationId)) {
      throw new CollaborationError("not_found", `conversation '${explicitConversationId}' not found`);
    }
    if (workTaskId !== undefined) {
      if (typeof workTaskId !== "string" || !workTaskId || this.isSystemDiscussionTask(workTaskId) ||
          !conversationTaskLinks(this).some(link => link.conversationId === resolvedConversationId && link.taskId === workTaskId)) {
        throw new CollaborationError("invalid_input", "所选任务不属于当前对话");
      }
      const members = this.listRoles();
      const allowed = members.filter(member => conversationTaskLinks(this, member.id, { anchorsOnly: true }).some(link =>
        link.conversationId === resolvedConversationId && link.taskId === workTaskId)).map(member => member.id);
      if ([...mentions, ...audience].some(id => !allowed.includes(id)) || (members.length && !allowed.length)) {
        throw new CollaborationError("forbidden", "所选成员无权查看当前任务");
      }
      if (!audience.length && allowed.length < members.length) audience.push(...allowed);
    }
    for (const mention of mentions) {
      if (!this.hasRole(mention)) {
        throw new CollaborationError("invalid_input", `mentioned role is not configured: ${mention}`);
      }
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
    let createdAt = now();
    const hasConvCol = this.hasMessageConversationIdColumn();
    try {
      this.db.exec("SAVEPOINT send_message");
      if (hasConvCol) {
        this.db.prepare(
          "INSERT INTO messages (id, role_id, conversation_id, author, body, audience, mentions, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          messageId,
          normalizedRoleId,
          resolvedConversationId,
          input.author,
          input.body,
          audience.join(","),
          JSON.stringify(mentions),
          input.requestId ?? null,
          input.source?.sessionId ?? null,
          input.source?.turnId ?? null,
          input.source?.itemId ?? null,
          input.source?.attempt ?? null,
          createdAt,
        );
        createdAt = this.orderNewMessage(messageId, resolvedConversationId, createdAt);
      } else {
        this.db.prepare(
          "INSERT INTO messages (id, role_id, author, body, audience, mentions, request_id, agent_session_id, agent_turn_id, agent_item_id, agent_attempt, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          messageId,
          normalizedRoleId,
          input.author,
          input.body,
          audience.join(","),
          JSON.stringify(mentions),
          input.requestId ?? null,
          input.source?.sessionId ?? null,
          input.source?.turnId ?? null,
          input.source?.itemId ?? null,
          input.source?.attempt ?? null,
          createdAt,
        );
      }
      for (const attachment of prepared) {
        this.db.prepare(
          "INSERT INTO attachments (id, message_id, name, mime, object_sha, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(randomUUID(), messageId, attachment.name, attachment.mime, attachment.digest, createdAt);
      }
      if (this.hasTable("conversations")) {
        const convRow = this.db
          .prepare("SELECT id, title FROM conversations WHERE id = ? AND project_id = ? AND archived_at IS NULL")
          .get(resolvedConversationId, this.projectId) as { id?: string; title?: string } | undefined;
        if (convRow) {
          let nextTitle: string | null = null;
          const authorNorm = input.author.trim().toLowerCase();
          if (
            (authorNorm === "owner" || authorNorm === "user") &&
            (convRow.title === "新对话" || convRow.title === "默认对话")
          ) {
            const countRow = hasConvCol
              ? (this.db
                  .prepare(
                    "SELECT COUNT(*) AS cnt FROM messages " +
                    "WHERE (conversation_id = ? OR (? = 'default' AND conversation_id IS NULL)) " +
                    "AND LOWER(TRIM(author)) IN ('owner', 'user')",
                  )
                  .get(resolvedConversationId, resolvedConversationId) as { cnt?: number } | undefined)
              : (this.db
                  .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE LOWER(TRIM(author)) IN ('owner', 'user')")
                  .get() as { cnt?: number } | undefined);
            if (Number(countRow?.cnt ?? 0) === 1) {
              nextTitle = automaticTitle(input.body, mentions, mentions.length ? this.listRoles() : []);
            }
          }
          if (nextTitle !== null) {
            this.db
              .prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND project_id = ?")
              .run(nextTitle, createdAt, resolvedConversationId, this.projectId);
          } else {
            this.db
              .prepare("UPDATE conversations SET updated_at = ? WHERE id = ? AND project_id = ?")
              .run(createdAt, resolvedConversationId, this.projectId);
          }
        }
      }
      if (workTaskId) {
        this.db.prepare("INSERT INTO message_work_tasks (message_id, task_id) VALUES (?, ?)").run(messageId, workTaskId);
      }
      const message = this.getMessage(messageId);
      this.remember(input.requestId, print, message);
      this.db.exec("RELEASE send_message");
      return message;
    } catch (error) {
      this.db.exec("ROLLBACK TO send_message; RELEASE send_message");
      throw error;
    }
  }

  private messagesHasMentionsColumn: boolean | null = null;
  private messagesHasConversationIdColumn: boolean | null = null;
  private messageSourceColumns: string[] | undefined;

  private sourceColumns(): string[] {
    if (this.messageSourceColumns) return this.messageSourceColumns;
    const names = ["agent_session_id", "agent_turn_id", "agent_item_id", "agent_attempt"];
    if (this.workspaceMode !== "restored-read-only") return this.messageSourceColumns = names;
    const columns = this.db.prepare("PRAGMA table_info(messages)").all();
    return this.messageSourceColumns = names.filter(name => columns.some(c => c.name === name));
  }

  private hasMessageMentionsColumn(): boolean {
    if (this.messagesHasMentionsColumn === null) {
      const cols = this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string }>;
      this.messagesHasMentionsColumn = cols.some((c) => c.name === "mentions");
    }
    return this.messagesHasMentionsColumn;
  }

  private hasMessageConversationIdColumn(): boolean {
    if (this.messagesHasConversationIdColumn === null) {
      const cols = this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string }>;
      this.messagesHasConversationIdColumn = cols.some((c) => c.name === "conversation_id");
    }
    return this.messagesHasConversationIdColumn;
  }

  private ensureDefaultConversation(): void {
    if (!this.hasTable("conversations")) return;
    const active = this.db
      .prepare("SELECT id FROM conversations WHERE project_id = ? AND archived_at IS NULL LIMIT 1")
      .get(this.projectId) as { id?: string } | undefined;
    if (!active) {
      const ts = now();
      const existingDefault = this.db
        .prepare("SELECT id FROM conversations WHERE id = ?")
        .get(DEFAULT_CONVERSATION_ID) as { id?: string } | undefined;
      if (existingDefault) {
        this.db
          .prepare("UPDATE conversations SET archived_at = NULL, updated_at = ? WHERE id = ?")
          .run(ts, DEFAULT_CONVERSATION_ID);
      } else {
        this.db
          .prepare(
            "INSERT INTO conversations (id, project_id, title, mode, source_conversation_id, created_at, updated_at, archived_at) " +
            "VALUES (?, ?, ?, 'plan', NULL, ?, ?, NULL)",
          )
          .run(DEFAULT_CONVERSATION_ID, this.projectId, "默认对话", ts, ts);
      }
    }
    if (this.hasMessageConversationIdColumn()) {
      this.db
        .prepare("UPDATE messages SET conversation_id = ? WHERE conversation_id IS NULL")
        .run(DEFAULT_CONVERSATION_ID);
    }
  }

  private synthesizeDefaultConversation(roleId?: string): ConversationRecord {
    const msgRow = this.db
      .prepare("SELECT COUNT(*) AS cnt, MIN(created_at) AS min_at, MAX(created_at) AS max_at FROM messages" +
        (roleId ? " WHERE " + VISIBLE_MESSAGE : ""))
      .get(...(roleId ? [roleId] : [])) as { cnt?: number; min_at?: string | null; max_at?: string | null } | undefined;
    const wsRow = this.db
      .prepare("SELECT created_at FROM workspace LIMIT 1")
      .get() as { created_at?: string } | undefined;
    const fallbackTs = wsRow?.created_at ?? now();
    return {
      id: DEFAULT_CONVERSATION_ID,
      projectId: this.projectId,
      title: "默认对话",
      mode: "plan",
      sourceConversationId: null,
      messageCount: Number(msgRow?.cnt ?? 0),
      createdAt: String(msgRow?.min_at ?? fallbackTs),
      updatedAt: String(msgRow?.max_at ?? fallbackTs),
      archivedAt: null,
    };
  }

  private countMessagesForConversation(conversationId: string): number {
    if (this.hasMessageConversationIdColumn()) {
      const row = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ? OR (? = 'default' AND conversation_id IS NULL)",
        )
        .get(conversationId, conversationId) as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    }
    if (conversationId === DEFAULT_CONVERSATION_ID) {
      const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM messages").get() as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    }
    return 0;
  }

  private mapConversationRow(row: Record<string, unknown>, messageCount?: number): ConversationRecord {
    const id = String(row.id);
    const modeRaw = String(row.mode ?? "plan");
    const mode: ConversationMode = modeRaw === "build" ? "build" : "plan";
    return {
      id,
      projectId: String(row.project_id),
      title: String(row.title),
      mode,
      sourceConversationId:
        typeof row.source_conversation_id === "string" && row.source_conversation_id.length > 0
          ? row.source_conversation_id
          : null,
      messageCount: messageCount ?? this.countMessagesForConversation(id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      archivedAt: typeof row.archived_at === "string" ? row.archived_at : null,
    };
  }

  listConversations(roleId?: string): ConversationRecord[] {
    if (!this.hasTable("conversations")) {
      return [this.synthesizeDefaultConversation(roleId)];
    }
    const rows = this.db
      .prepare(
        "SELECT id, project_id, title, mode, source_conversation_id, created_at, updated_at, archived_at " +
        "FROM conversations WHERE project_id = ? AND archived_at IS NULL " +
        "ORDER BY updated_at DESC, created_at DESC, id ASC",
      )
      .all(this.projectId) as Array<Record<string, unknown>>;
    if (rows.length === 0) {
      return [this.synthesizeDefaultConversation(roleId)];
    }
    // Aggregate once even on older databases without a conversation index.
    // The read-only legacy format may omit conversation_id entirely.
    const key = this.hasMessageConversationIdColumn() ? "COALESCE(conversation_id, 'default')" : "'default'";
    const counts = this.db.prepare(
      "SELECT " + key + " AS conversation, COUNT(*) AS cnt FROM messages" +
      (roleId ? " WHERE " + VISIBLE_MESSAGE : "") + " GROUP BY conversation",
    ).all(...(roleId ? [roleId] : []));
    const byConversation = new Map(counts.map(row => [String(row.conversation), Number(row.cnt)]));
    const visibility = roleId && this.handoffVisibility(roleId);
    return rows.map(row => {
      const conversation = this.mapConversationRow(row, byConversation.get(String(row.id)) ?? 0);
      if (visibility) conversation.title = visibility.title(conversation.id, conversation.title);
      return conversation;
    });
  }

  private handoffVisibility(roleId?: string): HandoffVisibility {
    const key = this.hasMessageConversationIdColumn() ? "COALESCE(conversation_id, 'default')" : "'default'";
    const hidden = this.db.prepare(
      "SELECT " + key + " AS conversation, body, " +
      (this.hasMessageMentionsColumn() ? "mentions, " : "") +
      "EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_handoffs') AS has_handoffs, " +
      "EXISTS(SELECT 1 FROM pragma_table_info('conversation_handoffs') WHERE name='target_message_id') AS has_target " +
      "FROM messages WHERE rowid IN (SELECT MIN(rowid) FROM messages " +
      "WHERE LOWER(TRIM(author)) IN ('owner','user') GROUP BY " + key + ") AND NOT " +
      (roleId ? VISIBLE_MESSAGE : "(audience = '')"),
    ).all(...(roleId ? [roleId] : []));
    const roots = new Map<string, Set<string>>();
    for (const row of hidden) {
      const titles = hiddenTitles(String(row.body), !!row.mentions && row.mentions !== "[]");
      if (titles.size) roots.set(String(row.conversation), titles);
    }
    return new HandoffVisibility(this.db, this.projectId, roots,
      !!hidden[0]?.has_handoffs && this.hasMessageConversationIdColumn(), !!hidden[0]?.has_target);
  }

  // An empty target audience means a public result. Such a result must not
  // carry a private automatic title, even if every current member can see it.
  protectHandoffHeaders<T extends Pick<Message, "id" | "body">>(messages: T[], roles: readonly string[]): T[] {
    if (!messages.some(m => m.body.includes("【来自「"))) return messages;
    const filters = roles.length ? [...new Set(roles)].map(role => this.handoffVisibility(role)) : [this.handoffVisibility()];
    return messages.map(message => ({
      ...message,
      body: filters.reduce((body, filter) => filter.body(message.id, body), message.body),
    }));
  }

  getConversation(id: string): ConversationRecord | null {
    if (!this.hasTable("conversations")) {
      return id === DEFAULT_CONVERSATION_ID ? this.synthesizeDefaultConversation() : null;
    }
    const row = this.db
      .prepare(
        "SELECT id, project_id, title, mode, source_conversation_id, created_at, updated_at, archived_at " +
        "FROM conversations WHERE id = ? AND project_id = ? AND archived_at IS NULL",
      )
      .get(id, this.projectId) as Record<string, unknown> | undefined;
    if (!row) {
      if (id === DEFAULT_CONVERSATION_ID && this.workspaceMode === "restored-read-only") {
        const anyRow = this.db
          .prepare("SELECT 1 FROM conversations WHERE project_id = ? LIMIT 1")
          .get(this.projectId);
        if (!anyRow) {
          return this.synthesizeDefaultConversation();
        }
      }
      return null;
    }
    return this.mapConversationRow(row);
  }

  createConversation(input?: {
    title?: string;
    mode?: ConversationMode;
    sourceConversationId?: string | null;
  }): ConversationRecord {
    this.assertWritable("createConversation");
    let title = "新对话";
    if (input?.title !== undefined) {
      if (typeof input.title !== "string") {
        throw new CollaborationError("invalid_input", "conversation title must be a string");
      }
      const trimmed = input.title.trim();
      if (trimmed.length > 120) {
        throw new CollaborationError("invalid_input", "conversation title must be at most 120 characters");
      }
      if (trimmed.length > 0) {
        title = trimmed;
      }
    }
    const mode: ConversationMode = input?.mode ?? "plan";
    if (mode !== "plan" && mode !== "build") {
      throw new CollaborationError("invalid_input", "conversation mode must be 'plan' or 'build'");
    }
    const sourceConversationId =
      typeof input?.sourceConversationId === "string" && input.sourceConversationId.trim().length > 0
        ? input.sourceConversationId.trim()
        : null;
    const id = randomUUID();
    const ts = now();
    this.db
      .prepare(
        "INSERT INTO conversations (id, project_id, title, mode, source_conversation_id, created_at, updated_at, archived_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
      )
      .run(id, this.projectId, title, mode, sourceConversationId, ts, ts);
    return this.getConversation(id)!;
  }

  updateConversation(
    id: string,
    input: { title?: string; mode?: ConversationMode },
  ): ConversationRecord {
    this.assertWritable("updateConversation");
    const hasTitle = input.title !== undefined;
    const hasMode = input.mode !== undefined;
    if (!hasTitle && !hasMode) {
      throw new CollaborationError("invalid_input", "at least one of title or mode must be provided");
    }
    let trimmedTitle: string | undefined;
    if (hasTitle) {
      if (typeof input.title !== "string") {
        throw new CollaborationError("invalid_input", "conversation title must be a string");
      }
      trimmedTitle = input.title.trim();
      if (trimmedTitle.length === 0) {
        throw new CollaborationError("invalid_input", "conversation title must not be empty");
      }
      if (trimmedTitle.length > 120) {
        throw new CollaborationError("invalid_input", "conversation title must be at most 120 characters");
      }
    }
    if (hasMode && input.mode !== "plan" && input.mode !== "build") {
      throw new CollaborationError("invalid_input", "conversation mode must be 'plan' or 'build'");
    }
    const existing = this.getConversation(id);
    if (!existing) {
      throw new CollaborationError("not_found", `conversation '${id}' not found`);
    }
    const ts = now();
    const sets: string[] = [];
    const params: Array<string> = [];
    if (trimmedTitle !== undefined) {
      sets.push("title = ?");
      params.push(trimmedTitle);
    }
    if (hasMode && input.mode) {
      sets.push("mode = ?");
      params.push(input.mode);
    }
    sets.push("updated_at = ?");
    params.push(ts, id, this.projectId);
    this.db
      .prepare(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ? AND project_id = ? AND archived_at IS NULL`)
      .run(...params);
    return this.getConversation(id)!;
  }

  renameConversation(id: string, title: string): ConversationRecord {
    this.assertWritable("renameConversation");
    return this.updateConversation(id, { title });
  }

  deleteConversation(id: string): { deleted: boolean; conversationId: string; fallbackConversationId: string } {
    this.assertWritable("deleteConversation");
    const existing = this.getConversation(id);
    if (!existing) {
      throw new CollaborationError("not_found", `conversation '${id}' not found`);
    }
    const ts = now();
    let fallbackConversationId: string;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("UPDATE conversations SET archived_at = ?, updated_at = ? WHERE id = ? AND project_id = ? AND archived_at IS NULL")
        .run(ts, ts, id, this.projectId);
      const remaining = this.db
        .prepare(
          "SELECT id FROM conversations WHERE project_id = ? AND archived_at IS NULL " +
          "ORDER BY updated_at DESC, created_at DESC, id ASC LIMIT 1",
        )
        .get(this.projectId) as { id?: string } | undefined;
      if (remaining?.id) {
        fallbackConversationId = remaining.id;
      } else {
        fallbackConversationId = randomUUID();
        this.db
          .prepare(
            "INSERT INTO conversations (id, project_id, title, mode, source_conversation_id, created_at, updated_at, archived_at) " +
            "VALUES (?, ?, ?, 'plan', NULL, ?, ?, NULL)",
          )
          .run(fallbackConversationId, this.projectId, "新对话", ts, ts);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    }
    return { deleted: true, conversationId: id, fallbackConversationId };
  }

  handoffConversation(input: ConversationHandoffInput): {
    handoff: ConversationHandoffRecord;
    targetConversation: ConversationRecord;
    message: Message;
  } {
    this.assertWritable("handoffConversation");
    const { requestId } = input;
    if (requestId !== undefined && (typeof requestId !== "string" || !requestId.trim() ||
        requestId.length > 256 || requestId.includes("\0") || requestId.startsWith("__pa_internal__:"))) {
      throw new CollaborationError("invalid_input", "invalid handoff requestId");
    }
    const key = requestId && "__pa_internal__:handoff:" + fingerprint(requestId);
    if (input.publicSelection !== undefined && (input.publicSelection !== true || input.taskId !== undefined)) {
      throw new CollaborationError("invalid_input", "请选择公开对话消息，或单独流转任务");
    }
    const print = key ? fingerprint({
      from: input.fromConversationId, to: input.toConversationId ?? null, task: input.taskId,
      title: input.targetTitle, content: input.content, mode: input.mode, sources: input.sourceMessageIds ?? [],
      ...(input.publicSelection && { publicSelection: true }),
    }) : "";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Reserve the key and commit the transfer in the same transaction. The
      // receipt references the existing record instead of duplicating content.
      const previous = this.requestResult(key, print, "handoff");
      if (previous !== undefined) {
        const result = this.replayHandoff(previous, input.fromConversationId);
        this.db.exec("COMMIT");
        return result;
      }
      const result = this.writeHandoff(input);
      this.remember(key, print, result.handoff.id);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private replayHandoff(id: unknown, fromConversationId: string) {
    const row = typeof id === "string" && this.db.prepare(
      "SELECT * FROM conversation_handoffs WHERE project_id = ? AND id = ? AND from_conversation_id = ?",
    ).get(this.projectId, id, fromConversationId);
    const targetConversation = row && this.getConversation(String(row.to_conversation_id));
    if (!row || !targetConversation || !row.target_message_id) {
      throw new CollaborationError("conflict", "流转已完成，但目标对话已不可用");
    }
    const handoff = this.mapHandoff(row);
    const message = this.getMessage(String(row.target_message_id));
    if (message.conversationId !== targetConversation.id) {
      throw new CollaborationError("conflict", "流转记录与目标对话不匹配");
    }
    return { handoff, targetConversation, message };
  }

  private writeHandoff(input: ConversationHandoffInput) {
    const fromConv = this.getConversation(input.fromConversationId);
    if (!fromConv) {
      throw new CollaborationError("not_found", `source conversation '${input.fromConversationId}' not found`);
    }
    if (typeof input.content !== "string" || input.content.trim().length === 0) {
      throw new CollaborationError("invalid_input", "handoff content must not be empty");
    }
    const trimmedContent = input.content.trim();
    if (input.mode !== undefined && input.mode !== "plan" && input.mode !== "build") {
      throw new CollaborationError("invalid_input", "handoff mode must be 'plan' or 'build'");
    }
    const sourceMessageIds = normalizeStringArray(input.sourceMessageIds, "sourceMessageIds", {
      allowEmpty: true,
      unique: true,
    });

    if (input.toConversationId?.trim() === fromConv.id) {
      throw new CollaborationError("invalid_input", "请选择另一个对话");
    }
    // Re-check at write time: while the user edits a digest, a public message
    // may have been bound to a task in another window. This also covers shared
    // sources that have no single task in the viewer's graph projection.
    const ambiguous = new Set<string>();
    const links = input.taskId !== undefined || (input.publicSelection && sourceMessageIds.length)
      ? conversationTaskLinks(this, undefined, { ambiguousReplies: ambiguous }).filter(link => link.conversationId === fromConv.id) : [];
    const bound = input.publicSelection ? new Set([...links.map(link => link.messageId), ...ambiguous]) : undefined;
    let audience: string[] = [];
    for (const id of sourceMessageIds) {
      const row = this.db.prepare("SELECT conversation_id, audience, author, body FROM messages WHERE id = ?").get(id);
      if (!row || (row.conversation_id ?? DEFAULT_CONVERSATION_ID) !== fromConv.id) {
        throw new CollaborationError("invalid_input", "来源消息不属于当前对话");
      }
      if (bound && (row.audience || bound.has(id) || !isHandoffText(String(row.author), String(row.body)))) {
        throw new CollaborationError("forbidden", "部分消息已不在可选范围内，请重新选择");
      }
      if (row.audience) {
        const allowed = String(row.audience).split(",");
        audience = audience.length ? audience.filter(role => allowed.includes(role)) : allowed;
        if (!audience.length) throw new CollaborationError("forbidden", "所选消息没有共同可见成员，请分开流转");
      }
    }
    if (input.taskId !== undefined) {
      const selected = links.filter(link => link.taskId === input.taskId);
      if (!selected.length) throw new CollaborationError("invalid_input", "所选任务不属于来源对话");
      const other = new Set(links.map(link => link.messageId));
      for (const link of selected) other.delete(link.messageId);
      if (sourceMessageIds.some(id => other.has(id) || ambiguous.has(id))) {
        throw new CollaborationError("invalid_input", "交接内容包含其他任务的消息，请分开流转");
      }
    }

    let targetConv: ConversationRecord;
    let mode: ConversationMode;
    const explicitTargetId =
      typeof input.toConversationId === "string" && input.toConversationId.trim().length > 0
        ? input.toConversationId.trim()
        : null;
    if (explicitTargetId) {
      const existingTarget = this.getConversation(explicitTargetId);
      if (!existingTarget) {
        throw new CollaborationError("not_found", `target conversation '${explicitTargetId}' not found`);
      }
      if (input.mode !== undefined && input.mode !== existingTarget.mode) {
        targetConv = this.updateConversation(existingTarget.id, { mode: input.mode });
      } else {
        targetConv = existingTarget;
      }
      mode = input.mode ?? targetConv.mode;
    } else {
      mode = input.mode ?? "build";
      const rawTitle = input.targetTitle?.trim() || `开发：${fromConv.title}`;
      const targetTitle = rawTitle.length > 120 ? rawTitle.slice(0, 120) : rawTitle;
      targetConv = this.createConversation({
        title: targetTitle,
        mode,
        sourceConversationId: fromConv.id,
      });
    }

    const handoffBody = `【来自「${fromConv.title}」的会话流转】\n\n${trimmedContent}`;
    const message = this.sendMessage({
      roleId: null,
      author: "owner",
      audience,
      body: handoffBody,
      conversationId: targetConv.id,
    });

    const handoffId = randomUUID();
    const ts = now();
    this.db
      .prepare(
        "INSERT INTO conversation_handoffs (id, project_id, from_conversation_id, to_conversation_id, title, content, mode, source_message_ids_json, task_id, target_message_id, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        handoffId,
        this.projectId,
        fromConv.id,
        targetConv.id,
        targetConv.title,
        trimmedContent,
        mode,
        JSON.stringify(sourceMessageIds),
        input.taskId ?? null,
        message.id,
        ts,
      );

    const handoff: ConversationHandoffRecord = {
      id: handoffId,
      projectId: this.projectId,
      fromConversationId: fromConv.id,
      toConversationId: targetConv.id,
      title: targetConv.title,
      content: trimmedContent,
      mode,
      sourceMessageIds,
      taskId: input.taskId,
      targetMessageId: message.id,
      createdAt: ts,
    };

    return {
      handoff,
      targetConversation: this.getConversation(targetConv.id) ?? targetConv,
      message,
    };
  }

  listConversationHandoffs(conversationId?: string, roleId?: string): ConversationHandoffRecord[] {
    if (!this.hasTable("conversation_handoffs")) {
      return [];
    }
    const rows = (
      conversationId
        ? this.db
            .prepare(
              "SELECT * " +
              "FROM conversation_handoffs WHERE project_id = ? AND (from_conversation_id = ? OR to_conversation_id = ?) " +
              "ORDER BY created_at DESC, id DESC",
            )
            .all(this.projectId, conversationId, conversationId)
        : this.db
            .prepare(
              "SELECT * " +
              "FROM conversation_handoffs WHERE project_id = ? ORDER BY created_at DESC, id DESC",
            )
            .all(this.projectId)
    ) as Array<Record<string, unknown>>;

    const visibility = (roleId && rows.length) ? this.handoffVisibility(roleId) : undefined;
    return rows.map(row => this.mapHandoff(row, visibility));
  }

  private mapHandoff(row: Record<string, unknown>, visibility?: HandoffVisibility): ConversationHandoffRecord {
    let sourceMessageIds: string[] = [];
    if (typeof row.source_message_ids_json === "string" && row.source_message_ids_json.trim().length > 0) {
      try {
        const parsed = JSON.parse(row.source_message_ids_json) as unknown;
        if (Array.isArray(parsed)) {
          sourceMessageIds = parsed.filter((item): item is string => typeof item === "string");
        }
      } catch {
        /* ignore malformed json */
      }
    }
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      fromConversationId: String(row.from_conversation_id),
      toConversationId: String(row.to_conversation_id),
      title: visibility?.title(String(row.to_conversation_id), String(row.title)) ?? String(row.title),
      content: visibility?.body(String(row.target_message_id), String(row.content)) ?? String(row.content),
      mode: String(row.mode) === "plan" ? "plan" : "build",
      sourceMessageIds,
      taskId: typeof row.task_id === "string" ? row.task_id : undefined,
      targetMessageId: typeof row.target_message_id === "string" ? row.target_message_id : undefined,
      createdAt: String(row.created_at),
    };
  }

  private readMessages(where: string, params: string[], sendReceipts?: Record<string, string>): Message[] {
    const hasMentions = this.hasMessageMentionsColumn();
    const hasConv = this.hasMessageConversationIdColumn();
    const selectCols = [
      "id",
      "role_id",
      ...(hasConv ? ["conversation_id"] : []),
      "author",
      "body",
      "audience",
      ...(sendReceipts ? ["request_id"] : []),
      ...(hasMentions ? ["mentions"] : []),
      ...this.sourceColumns(),
      "created_at",
    ].join(", ");
    const rows = this.db.prepare(
      "SELECT " + selectCols + " FROM messages" + where + " ORDER BY created_at, id",
    ).all(...params);
    if (!rows.length) return [];

    // An owner snapshot may arrive before the response to a send. Keep the
    // correlation separate from Message so it never enters chat or model text.
    if (sendReceipts) for (const row of rows) {
      if (row.author === "user" && row.role_id === null && !row.audience &&
          typeof row.request_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.request_id)) {
        sendReceipts[row.request_id] = String(row.id);
      }
    }

    // Load attachment metadata for just the visible IDs, without one SELECT
    // per message or a variable-length SQL parameter list.
    const attachments = this.db.prepare(
      "SELECT message_id, name, mime, object_sha FROM attachments " +
      "WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid",
    ).all(JSON.stringify(rows.map(row => row.id)));
    const byMessage = new Map<string, Message["attachments"]>();
    for (const item of attachments) {
      const id = String(item.message_id);
      const list = byMessage.get(id) ?? [];
      list.push({ name: attachmentName(String(item.name)), mime: String(item.mime), sha256: String(item.object_sha) });
      byMessage.set(id, list);
    }
    return rows.map(row => this.mapMessage(row, byMessage.get(String(row.id)) ?? []));
  }

  getMessage(id: string): Message {
    const [message] = this.readMessages(" WHERE id = ?", [id]);
    if (!message) throw new Error("message not found");
    return message;
  }

  private mapMessage(row: Record<string, unknown>, attachments: Message["attachments"]): Message {
    let parsedMentions: string[] = [];
    if (typeof row.mentions === "string" && row.mentions.trim().length > 0) {
      const parsed = JSON.parse(row.mentions) as unknown;
      if (Array.isArray(parsed)) {
        parsedMentions = parsed.filter((item): item is string => typeof item === "string");
      }
    }
    const conversationId =
      typeof row.conversation_id === "string" && row.conversation_id.length > 0
        ? row.conversation_id
        : DEFAULT_CONVERSATION_ID;
    const msg: Message = {
      audience: messageAudience(row.audience),
      id: String(row.id),
      roleId: typeof row.role_id === "string" && row.role_id.length > 0 ? row.role_id : null,
      conversationId,
      author: String(row.author),
      body: String(row.body),
      createdAt: String(row.created_at),
      mentions: parsedMentions,
      attachments,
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

  private messageScope(roleId?: string, conversationId?: string) {
    const clauses: string[] = [];
    const params: string[] = [];
    if (roleId) {
      clauses.push(VISIBLE_MESSAGE);
      params.push(roleId);
    }
    if (conversationId !== undefined) {
      if (this.hasMessageConversationIdColumn()) {
        clauses.push(conversationId === DEFAULT_CONVERSATION_ID
          ? "(conversation_id = ? OR conversation_id IS NULL)" : "conversation_id = ?");
        params.push(conversationId);
      } else if (conversationId !== DEFAULT_CONVERSATION_ID) {
        clauses.push("0");
      }
    }
    return { clauses, params };
  }

  // Match the ordering and audience of the reader's saved visible-message count.
  firstUnreadMessageId(conversationId: string, seen: number, roleId?: string): string | null {
    if (!Number.isSafeInteger(seen) || seen < 0 || seen > 2147483647) {
      throw new CollaborationError("invalid_input", "invalid seen count");
    }
    const { clauses, params } = this.messageScope(roleId, conversationId);
    const row = this.db.prepare("SELECT id FROM messages WHERE " + (clauses.join(" AND ") || "1") +
      " ORDER BY created_at, id LIMIT 1 OFFSET ?").get(...params, seen);
    return row ? String(row.id) : null;
  }

  listMessages(roleId?: string, conversationId?: string): Message[] {
    const { clauses, params } = this.messageScope(roleId, conversationId);
    const messages = this.readMessages(clauses.length ? " WHERE " + clauses.join(" AND ") : "", params);
    return roleId ? this.protectHandoffHeaders(messages, [roleId]) : messages;
  }

  // Seek within the eligible history before loading any message bodies or
  // attachments. A run of hidden or unrelated rows must not starve the page.
  priorChatMessages(trigger: Message, recipients: string[], scope: { ids: string[]; exclude: boolean }): Message[] {
    const { clauses, params } = this.messageScope(undefined, trigger.conversationId);
    clauses.push(recipients.length
      ? "(audience = '' OR NOT EXISTS (SELECT 1 FROM json_each(?) WHERE instr(','||audience||',', ','||value||',') = 0))"
      : "audience = ''");
    if (recipients.length) params.push(JSON.stringify(recipients));
    const anchor = this.db.prepare("SELECT created_at FROM messages WHERE id = ? AND " + clauses.join(" AND "))
      .get(trigger.id, ...params);
    if (!anchor) return [];
    clauses.push("(created_at, id) < (?, ?)");
    params.push(String(anchor.created_at), trigger.id);
    if (this.hasTable("agent_attempts") && this.sourceColumns().includes("agent_session_id")) {
      // The timeline keeps progress and interrupted replies for inspection.
      // They have no terminal task binding and must not become chat context.
      clauses.push("(agent_session_id IS NULL OR id IN (SELECT result_message_id FROM agent_attempts " +
        "WHERE project_id = ? AND state = 'succeeded' AND result_message_id IS NOT NULL))");
      params.push(this.projectId);
    }
    if (this.hasTable("context_deliveries")) {
      // An old reply can quote a title or message whose permission was
      // withdrawn. Do not feed it back into a fresh chat or quick change.
      clauses.push("id NOT IN (SELECT a.result_message_id FROM context_deliveries d " +
        "JOIN agent_attempts a ON a.project_id = d.project_id AND a.session_id = d.session_id " +
        "WHERE d.project_id = ? AND d.state = 'rebuild_required' AND d.rebuild_reason = 'visibility_revoked' " +
        "AND a.result_message_id IS NOT NULL)");
      params.push(this.projectId);
    }
    if (scope.ids.length || !scope.exclude) {
      clauses.push("id " + (scope.exclude ? "NOT " : "") + "IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(scope.ids));
    }
    const messages = this.readMessages(
      " WHERE id IN (SELECT id FROM messages WHERE " + clauses.join(" AND ") + " ORDER BY created_at DESC, id DESC LIMIT 12)",
      params,
    );
    return this.protectHandoffHeaders(messages, recipients);
  }

  // Group only matching metadata before the join. Even an old read-only
  // database without the attachment index scans the file list just once.
  // SQLite's single MIN aggregate picks the name on the first matching row.
  private searchFiles(needle: string) {
    if (!this.hasTable("attachments")) return { join: "", filename: "NULL", args: [] };
    return {
      join: " LEFT JOIN (SELECT message_id, pa_filename(name) AS filename, MIN(rowid) AS first_file" +
        " FROM attachments WHERE instr(pa_fold(pa_filename(name)), ?) > 0 GROUP BY message_id) AS files" +
        " ON files.message_id = messages.id",
      filename: "files.filename",
      args: [needle],
    };
  }

  searchMessageIds(conversationId: string, query: string, roleId?: string, messageIds?: string[]): string[] {
    if (messageIds?.length === 0 || !this.getConversation(conversationId)) return [];
    const { clauses, params } = this.messageScope(roleId, conversationId);
    if (messageIds) {
      clauses.push("id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(messageIds));
    }
    const needle = query.toLocaleLowerCase();
    const files = this.searchFiles(needle);
    // A search hit is also information. Match handoff headers against their
    // viewer-safe text, never against a hidden source title.
    const header = roleId ? "instr(body, '【来自「') > 0" : "0";
    clauses.push("(instr(pa_fold(body), ?) > 0 OR " + header + " OR " + files.filename + " IS NOT NULL)");
    const rows = this.db.prepare(
      "SELECT id, CASE WHEN " + header + " THEN body END AS handoff, " + files.filename + " AS attachment " +
      "FROM messages" + files.join + " WHERE " + clauses.join(" AND ") + " ORDER BY created_at, id",
    ).all(...files.args, ...params, needle);
    const visibility = roleId && rows.some(row => row.handoff) ? this.handoffVisibility(roleId) : undefined;
    return rows.filter(row => row.attachment || !row.handoff || !visibility ||
      visibility.body(String(row.id), String(row.handoff)).toLocaleLowerCase().includes(needle))
      .map(row => String(row.id));
  }

  // On demand only. Start a filtered outline from the newest visible prompt.
  // A cursor may be any visible message, including a reply before the first
  // prompt in the loaded window. Never expose attachment or session details.
  earlierQuestions(conversationId: string, before: string | undefined, roleId?: string, question?: string) {
    if (!before && !question) return null;
    const { clauses, params } = this.messageScope(roleId, conversationId);
    const scope = " FROM messages WHERE " + (clauses.join(" AND ") || "1");
    let filters = "";
    if (before) {
      const anchor = this.db.prepare("SELECT id, created_at" + scope + " AND id = ?").get(...params, before);
      if (!anchor) return null;
      filters += " AND (created_at, id) < (?, ?)";
      params.push(String(anchor.created_at), String(anchor.id));
    }
    const needle = question?.toLocaleLowerCase();
    if (needle) {
      filters += " AND instr(" + (needle === needle.toLocaleUpperCase() ? "body" : "pa_fold(body)") + ", ?) > 0";
      params.push(needle);
    }
    const rows = this.db.prepare(
      "SELECT id, body, audience" + scope +
      " AND role_id IS NULL AND lower(trim(author)) IN ('owner', 'user')" +
      (this.sourceColumns().includes("agent_session_id") ? " AND agent_session_id IS NULL" : "") +
      filters +
      " ORDER BY created_at DESC, id DESC",
    ).iterate(...params);
    let visibility: HandoffVisibility | undefined;
    const questions: Question[] = [];
    for (const row of rows) {
      let body = String(row.body);
      if (roleId && body.includes("【来自「")) {
        visibility ??= this.handoffVisibility(roleId);
        body = visibility.body(String(row.id), body);
      }
      // Filter again after excluding generated prompts, quoted material and
      // masked sources. A hit (including the more flag) is itself information.
      const label = needle ? searchSnippet(questionText(body), needle, true).replace(/\s+/g, " ") : questionLabel(body);
      if (!label) continue;
      if (questions.length === 24) return { questions: questions.reverse(), more: true };
      questions.push({ id: String(row.id), label, private: !!row.audience });
    }
    return { questions: questions.reverse(), more: false };
  }

  // Scan newest insertions first. A rowid cursor lets SQLite stop as soon
  // as the page is full without sorting bodies or reading file contents.
  searchProjectMessages(query: string, roleId?: string, before?: string) {
    const { clauses, params } = this.messageScope(roleId);
    const key = this.hasMessageConversationIdColumn() ? "COALESCE(conversation_id, 'default')" : "'default'";
    if (this.hasTable("conversations") &&
        (this.workspaceMode !== "restored-read-only" || this.db.prepare(
          "SELECT 1 FROM conversations WHERE project_id = ? LIMIT 1").get(this.projectId))) {
      clauses.push(key + " IN (SELECT id FROM conversations WHERE project_id = ? AND archived_at IS NULL)");
      params.push(this.projectId);
    } else {
      clauses.push(key + " = 'default'");
    }
    const scope = clauses.join(" AND ");
    if (before) {
      // A deleted, foreign or invisible cursor must not reveal a position.
      clauses.push("messages.rowid < (SELECT rowid FROM messages WHERE id = ? AND " + scope + ")");
      params.push(before, ...params);
    }
    const needle = query.toLocaleLowerCase();
    const body = needle === query.toLocaleUpperCase() ? "body" : "pa_fold(body)";
    const files = this.searchFiles(needle);
    clauses.push("(instr(" + body + ", ?) > 0 OR " + files.filename + " IS NOT NULL" +
      (roleId ? " OR instr(body, '【来自「') > 0" : "") + ")");
    const rows = this.db.prepare(
      "SELECT id, " + key + " AS conversation, body, " + files.filename + " AS attachment FROM messages" +
      files.join + " WHERE " + clauses.join(" AND ") + " ORDER BY messages.rowid DESC",
    ).iterate(...files.args, ...params, needle);
    const hits: { id: string; conversationId: string; snippet: string }[] = [];
    let visibility: HandoffVisibility | undefined;
    for (const row of rows) {
      const id = String(row.id);
      let text = String(row.body);
      if (roleId && text.includes("【来自「")) {
        visibility ??= this.handoffVisibility(roleId);
        text = visibility.body(id, text);
      }
      let snippet = searchSnippet(text, needle);
      const byFile = !snippet && row.attachment != null;
      if (byFile) snippet = searchSnippet(String(row.attachment), needle);
      if (!snippet) continue;
      if (hits.length === 8) return { hits, more: true };
      hits.push({ id, conversationId: String(row.conversation), snippet: byFile ? "附件 · " + snippet : snippet });
    }
    return { hits, more: false };
  }

  // The cursor is a visible message ID, never a client-supplied timestamp.
  // Resolve it in the exact same scope as the page. Hidden, wrong-thread and
  // deleted cursors all return null without exposing the anchor's position.
  listMessagePage(request: MessagePageRequest): MessagePage | null {
    const { limit, before, after, around, messageIds } = request;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new CollaborationError("invalid_input", "invalid message limit");
    }
    const { clauses, params } = this.messageScope(request.roleId, request.conversationId);
    if (messageIds) {
      clauses.push("id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(messageIds));
    }
    const scope = " FROM messages WHERE " + (clauses.join(" AND ") || "1");
    const cursor = before ?? after ?? around;
    const anchor = cursor === undefined ? undefined : this.db.prepare(
      "SELECT id, created_at" + scope + " AND id = ?",
    ).get(...params, cursor);
    if (cursor !== undefined && !anchor) return null;

    // Fetch one extra *key* in each requested direction to detect boundaries.
    // Body text, mention lists and attachment metadata are read only for the
    // final page. Stable tie-breaking also handles imports with equal dates.
    const seek = (forward: boolean) => {
      const bounds = anchor ? " AND (created_at, id) " + (forward ? ">" : "<") + " (?, ?)" : "";
      const order = forward ? " ORDER BY created_at, id" : " ORDER BY created_at DESC, id DESC";
      return this.db.prepare("SELECT id" + scope + bounds + order + " LIMIT ?")
        .all(...params, ...(anchor ? [String(anchor.created_at), String(anchor.id)] : []), limit + 1)
        .map(row => String(row.id));
    };
    const older = after === undefined ? seek(false) : [];
    const newer = after !== undefined || around !== undefined ? seek(true) : [];
    const slots = limit - (around !== undefined ? 1 : 0);
    const left = Math.min(older.length, Math.max(Math.ceil(slots / 2), slots - newer.length));
    const right = Math.min(newer.length, slots - left);
    const ids = older.slice(0, left).reverse();
    if (around !== undefined) ids.push(around);
    ids.push(...newer.slice(0, right));
    const sendReceipts = request.includeSendReceipts && !request.roleId ? {} : undefined;
    const messages = ids.length
      ? this.readMessages(" WHERE id IN (SELECT value FROM json_each(?))" +
        (request.roleId ? " AND " + VISIBLE_MESSAGE : ""),
        [JSON.stringify(ids), ...(request.roleId ? [request.roleId] : [])], sendReceipts)
      : [];
    return {
      ...(sendReceipts && Object.keys(sendReceipts).length ? { sendReceipts } : {}),
      messages: request.roleId ? this.protectHandoffHeaders(messages, [request.roleId]) : messages,
      messagePage: {
        hasMore: after !== undefined || older.length > left,
        hasNewer: before !== undefined || newer.length > right,
        before: ids[0],
        after: ids.at(-1),
      },
    };
  }

  getMessageAudience(id: string): string[] | null {
    const row = this.db.prepare("SELECT audience FROM messages WHERE id = ?").get(id) as
      { audience?: string } | undefined;
    if (!row) return null;
    return messageAudience(row.audience);
  }

  isMessageVisible(id: string, roleId?: string): boolean {
    const audience = this.getMessageAudience(id);
    if (audience === null) return false;
    if (!roleId) return true;
    return audience.length === 0 || audience.includes(roleId);
  }

  createDraftTask(
    title: string,
    requestId?: string,
    dependsOnTaskIds?: string[],
  ): { id: string; title: string; state: string; synthetic: true; dependsOnTaskIds: string[] } {
    this.assertWritable("createDraftTask");
    const depIds = normalizeDependsOnTaskIds(dependsOnTaskIds);
    const print = depIds.length === 0 ? fingerprint({ title }) : fingerprint({ title, dependsOnTaskIds: depIds });
    const previous = this.requestResult(requestId, print);
    if (previous) {
      const prev = previous as { id: string; title: string; state: string; synthetic: true; dependsOnTaskIds?: string[] };
      return { ...prev, dependsOnTaskIds: prev.dependsOnTaskIds ?? [] };
    }
    const id = randomUUID();
    const ts = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const depId of depIds) {
        if (depId === id) {
          throw new Error("task cannot depend on itself");
        }
        if (!this.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(depId)) {
          throw new Error(`dependency task '${depId}' not found in current project`);
        }
      }
      this.db.prepare(
        "INSERT INTO tasks (id, title, state, synthetic, created_at) VALUES (?, ?, 'draft', 1, ?)",
      ).run(id, title, ts);
      if (depIds.length > 0) {
        const insertDep = this.db.prepare(
          "INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)",
        );
        for (const depId of depIds) {
          insertDep.run(id, depId, ts);
        }
      }
      const result = { id, title, state: "draft", synthetic: true as const, dependsOnTaskIds: depIds };
      this.remember(requestId, print, result);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listTaskDependencies(): Array<{ taskId: string; dependsOnTaskId: string }> {
    const hasTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_dependencies'").get(),
    );
    if (!hasTable) return [];
    return (
      this.db
        .prepare("SELECT task_id, depends_on_task_id FROM task_dependencies ORDER BY depends_on_task_id, task_id")
        .all() as Array<Record<string, unknown>>
    ).map((row) => ({
      taskId: String(row.task_id),
      dependsOnTaskId: String(row.depends_on_task_id),
    }));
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

  private hasColumn(table: string, column: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    return cols.some((c) => c.name === column);
  }

  isSystemDiscussionTask(taskId: string): boolean {
    if (!this.hasColumn("tasks", "container_kind")) return false;
    const row = this.db
      .prepare("SELECT container_kind FROM tasks WHERE id = ?")
      .get(taskId) as { container_kind?: string } | undefined;
    return row?.container_kind === "system_project_discussion";
  }

  isSystemDiscussionRound(roundId: string): boolean {
    if (!this.hasColumn("rounds", "container_kind")) return false;
    const row = this.db
      .prepare("SELECT container_kind FROM rounds WHERE id = ?")
      .get(roundId) as { container_kind?: string } | undefined;
    return row?.container_kind === "system_project_discussion";
  }

  ensureSystemDiscussionTaskAndRound(): { taskId: string; roundId: string } {
    this.assertWritable("ensureSystemDiscussionTaskAndRound");
    const existingTask = this.db
      .prepare("SELECT id FROM tasks WHERE container_kind = 'system_project_discussion' ORDER BY created_at ASC, id ASC LIMIT 1")
      .get() as { id?: string } | undefined;
    let taskId = existingTask?.id;
    const ts = now();
    if (!taskId) {
      taskId = `sys-disc-task-${this.projectId}`;
      this.db
        .prepare(
          "INSERT OR IGNORE INTO tasks (id, title, state, synthetic, origin, container_kind, created_at) " +
            "VALUES (?, 'Project Discussion Environment', 'draft', 1, 'system', 'system_project_discussion', ?)",
        )
        .run(taskId, ts);
    }
    const existingRound = this.db
      .prepare("SELECT id FROM rounds WHERE task_id = ? AND container_kind = 'system_project_discussion' ORDER BY created_at ASC, id ASC LIMIT 1")
      .get(taskId) as { id?: string } | undefined;
    let roundId = existingRound?.id;
    if (!roundId) {
      roundId = `sys-disc-round-${this.projectId}`;
      this.db
        .prepare(
          "INSERT OR IGNORE INTO rounds (id, task_id, title, state, synthetic, origin, container_kind, created_at) " +
            "VALUES (?, ?, 'Project Discussion Session Scope', 'draft', 1, 'system', 'system_project_discussion', ?)",
        )
        .run(roundId, taskId, ts);
    }
    return { taskId, roundId };
  }

  listTasks(): Array<{ id: string; title: string; state: string; synthetic: boolean }> {
    const sql = this.hasColumn("tasks", "container_kind")
      ? "SELECT id, title, state, synthetic FROM tasks WHERE COALESCE(container_kind, 'standard') != 'system_project_discussion' ORDER BY created_at, id"
      : "SELECT id, title, state, synthetic FROM tasks ORDER BY created_at, id";
    return (this.db.prepare(sql)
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

function normalizeDependsOnTaskIds(raw?: string[]): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error("dependsOnTaskIds must be an array of task IDs");
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error("dependsOnTaskIds entries must be non-empty strings");
    }
    const trimmed = item.trim();
    if (seen.has(trimmed)) {
      throw new Error(`duplicate dependency task '${trimmed}'`);
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  normalized.sort();
  return normalized;
}
