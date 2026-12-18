import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  COLLABORATION_TABLES,
  computePlanFingerprint,
  MAX_CONTEXT_UTF8_BYTES,
  type PlanBudget,
} from "../collaboration/contracts.ts";
import { WorkspaceBackupError, verifyBackup } from "./workspace-backup.ts";

export type WorkspaceRestoreErrorCode =
  | "INVALID_INPUT"
  | "PATH_UNSAFE"
  | "NOT_FOUND"
  | "IDENTITY_MISMATCH"
  | "REQUEST_CONFLICT"
  | "RESOURCE_BUSY"
  | "RECOVERY_REQUIRED"
  | "UNSUPPORTED"
  | "LIMIT_EXCEEDED";

export class WorkspaceRestoreError extends Error {
  readonly code: WorkspaceRestoreErrorCode;

  constructor(code: WorkspaceRestoreErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceRestoreError";
    this.code = code;
  }
}

export type RestoreStage = "payload_copied" | "state_rebound" | "published";
type InternalRestoreStage = "pending_claimed" | RestoreStage;

export interface RestoreRequest {
  operationId: string;
  backupPath: string;
  expectedProjectId: string;
  expectedManifestHash: string;
  targetRoot: string;
}

export interface RestoreCostReceipt {
  scope: "current-invocation";
  operation: "create" | "recover";
  projectId: string;
  operationId: string;
  restoreId: string;
  backupId: string;
  copiedBytes: number;
  hashedBytes: number;
  scannedFiles: number;
  elapsedMs: number;
  historicalScans: 0;
  wholeObjectStoreScans: 0;
}

export interface RestoreOptions {
  onStage?: (stage: RestoreStage) => void;
  onCost?: (receipt: RestoreCostReceipt) => void;
}

export interface RestoreResult {
  status: "complete";
  mode: "restored-read-only";
  restoreId: string;
  backupId: string;
  projectId: string;
  targetRoot: string;
  receiptPath: string;
  manifestHash: string;
  backupManifestHash: string;
  rebound: {
    workspaceRoot: string;
    resourcesRebound: number;
    candidatesVerified: number;
    leasesCleared: number;
  };
  counts: {
    logicalFiles: number;
    uniqueBlobs: number;
    payloadBytes: number;
  };
}

interface SourceIdentity {
  dev: string;
  ino: string;
  birthtimeNs: string;
}

interface ManifestFileEntry {
  path: string;
  bytes: number;
  sha256: string;
  blob: string;
}

interface BackupManifestDoc {
  schemaVersion: 1;
  formatVersion: 1;
  backupId: string;
  projectId: string;
  operationId: string;
  sourceRoot: string;
  database: { path: "state.sqlite"; bytes: number; sha256: string; userVersion: 2 };
  metadata: { path: "metadata.json"; bytes: number; sha256: string };
  files: ManifestFileEntry[];
  directories: string[];
  counts: { logicalFiles: number; uniqueBlobs: number; payloadBytes: number };
}

interface ReboundFileDigest {
  bytes: number;
  sha256: string;
}

interface ReboundDigests {
  backupDbSha256: string;
  stateSqlite: ReboundFileDigest;
  metadata: ReboundFileDigest;
  restoreJson: ReboundFileDigest;
}

interface PendingRestoreRecord {
  schemaVersion: 1;
  formatVersion: 1;
  stage: InternalRestoreStage;
  restoreId: string;
  backupId: string;
  projectId: string;
  operationId: string;
  requestFingerprint: string;
  backupPath: string;
  expectedManifestHash: string;
  sourceRoot: string;
  targetRoot: string;
  parentIdentity: SourceIdentity;
  stageIdentity: SourceIdentity | null;
  ownerPid: number;
  ownerToken: string;
  counts: { logicalFiles: number; uniqueBlobs: number; payloadBytes: number };
  rebound: {
    workspaceRoot: string;
    resourcesRebound: number;
    candidatesVerified: number;
    leasesCleared: number;
  } | null;
  reboundDigests: ReboundDigests | null;
  claimGeneration?: number;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface CostTracker {
  copiedBytes: number;
  hashedBytes: number;
  scannedFiles: number;
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_FORBIDDEN_CHAR_RE = /[<>:"/\\|?*]/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const MAX_JSON_BYTES = 1 * 1024 * 1024;
const MAX_SINGLE_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_PAYLOAD_BYTES = 64 * 1024 * 1024;

const RESOURCE_KEY_PREFIX = "__pa_internal__:resource:";
const CANDIDATE_ID_PREFIX = "__pa_internal__:candidate_id:";
const CANDIDATE_OP_PREFIX = "__pa_internal__:candidate_op:";
const LEASE_PROJECT_PREFIX = "__pa_internal__:lease_project:";
const LEASE_ID_PREFIX = "__pa_internal__:lease_id:";

const activeInProcessOwners = new Set<string>();
const activeInProcessClaimLocks = new Map<string, string>();

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isPendingOwnerAlive(pending: PendingRestoreRecord): boolean {
  if (!Number.isSafeInteger(pending.ownerPid) || pending.ownerPid <= 0 || !pending.ownerToken) {
    return false;
  }
  if (pending.ownerPid === process.pid) {
    return activeInProcessOwners.has(pending.ownerToken);
  }
  return isPidAlive(pending.ownerPid);
}

function writeExclusiveFile(targetPath: string, data: Buffer): void {
  const fd = fs.openSync(targetPath, "wx");
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

interface RecoveryClaimLock {
  release: () => void;
  cleanupIfNoPending: (pendingPath: string) => void;
}

function isSqliteBusyError(error: unknown): boolean {
  const errcode = (error as { errcode?: number })?.errcode;
  const message = (error as { message?: string })?.message ?? "";
  const primaryErr = typeof errcode === "number" ? errcode & 0xff : -1;
  return primaryErr === 5 || primaryErr === 6 || /database is locked|database table is locked|busy/i.test(message);
}

function isRecoveryLockAlive(claimDbPath: string): boolean {
  const lockKey = resolve(claimDbPath);
  if (activeInProcessClaimLocks.has(lockKey)) {
    return true;
  }
  if (!fs.existsSync(claimDbPath)) {
    return false;
  }
  let probeDb: DatabaseSync | null = null;
  try {
    probeDb = new DatabaseSync(claimDbPath);
    probeDb.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY");
    probeDb.exec("BEGIN EXCLUSIVE");
    probeDb.exec("ROLLBACK");
    return false;
  } catch (error) {
    if (isSqliteBusyError(error)) {
      return true;
    }
    throw error;
  } finally {
    if (probeDb) {
      try {
        probeDb.close();
      } catch {
        /* ignore probe close errors */
      }
    }
  }
}

function acquireRecoveryLock(claimDbPath: string, claimToken: string, operationId: string): RecoveryClaimLock {
  const lockKey = resolve(claimDbPath);
  if (activeInProcessClaimLocks.has(lockKey)) {
    throw new WorkspaceRestoreError(
      "RESOURCE_BUSY",
      `restore operation '${operationId}' recovery claim is already held in this process`,
    );
  }
  activeInProcessClaimLocks.set(lockKey, claimToken);

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(claimDbPath);
    db.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY");
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore failed open/lock close */
      }
      db = null;
    }
    if (activeInProcessClaimLocks.get(lockKey) === claimToken) {
      activeInProcessClaimLocks.delete(lockKey);
    }
    if (isSqliteBusyError(error)) {
      throw new WorkspaceRestoreError(
        "RESOURCE_BUSY",
        `restore operation '${operationId}' recovery claim is held by another process`,
      );
    }
    throw error;
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      db?.exec("ROLLBACK");
    } catch {
      /* ignore rollback errors */
    }
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
    db = null;
    // Ownership-bound release: only remove this handle's token entry.
    if (activeInProcessClaimLocks.get(lockKey) === claimToken) {
      activeInProcessClaimLocks.delete(lockKey);
    }
  };

  const cleanupIfNoPending = (pendingPath: string): void => {
    release();
    if (!fs.existsSync(pendingPath) && !activeInProcessClaimLocks.has(lockKey)) {
      try {
        fs.rmSync(claimDbPath, { force: true });
      } catch {
        /* ignore lock file cleanup errors */
      }
    }
  };

  return { release, cleanupIfNoPending };
}

function assertPendingStillOwned(
  pendingPath: string,
  expectedToken: string,
  expectedOperationId: string,
  expectedGeneration?: number,
): PendingRestoreRecord {
  if (!fs.existsSync(pendingPath)) {
    throw new WorkspaceRestoreError(
      "RESOURCE_BUSY",
      `pending restore record for '${expectedOperationId}' was removed by another owner`,
    );
  }
  const current = readPendingRecord(pendingPath);
  if (
    current.operationId !== expectedOperationId ||
    current.ownerPid !== process.pid ||
    current.ownerToken !== expectedToken ||
    (expectedGeneration !== undefined && current.claimGeneration !== expectedGeneration)
  ) {
    throw new WorkspaceRestoreError(
      "RESOURCE_BUSY",
      `pending restore ownership for '${expectedOperationId}' was lost to pid=${current.ownerPid}`,
    );
  }
  return current;
}

function now(): string {
  return new Date().toISOString();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertExactKeys(value: unknown, expectedKeys: readonly string[], label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new WorkspaceRestoreError("INVALID_INPUT", `${label} must be a plain object`);
  }
  const actual = Object.keys(value);
  for (const key of actual) {
    if (!expectedKeys.includes(key)) {
      throw new WorkspaceRestoreError("INVALID_INPUT", `${label} contains unexpected field '${key}'`);
    }
  }
  for (const key of expectedKeys) {
    if (!(key in value)) {
      throw new WorkspaceRestoreError("INVALID_INPUT", `${label} is missing required field '${key}'`);
    }
  }
  return value;
}

function assertStrictId(value: unknown, label: string): string {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    throw new WorkspaceRestoreError("INVALID_INPUT", `${label} must match ^[A-Za-z0-9_-]{1,128}$`);
  }
  return value;
}

function assertManifestHash(value: unknown): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    throw new WorkspaceRestoreError("INVALID_INPUT", "expectedManifestHash must be a 64-char lowercase hex sha256");
  }
  return value;
}

function assertAbsPathString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    throw new WorkspaceRestoreError("INVALID_INPUT", `${label} must be a non-empty path string`);
  }
  if (CONTROL_CHAR_RE.test(value) || value.trim() !== value) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", `${label} contains control characters or surrounding whitespace`);
  }
  if (!isAbsolute(value)) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", `${label} must be an absolute path`);
  }
  return value;
}

function sha256Bytes(bytes: Uint8Array, tracker?: CostTracker): string {
  if (tracker) {
    tracker.hashedBytes += bytes.length;
  }
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableSortJson(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableSortJson((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableSortJson(value));
}

function parseOptions(options: RestoreOptions | undefined): RestoreOptions {
  if (options === undefined) return {};
  if (!isPlainObject(options)) {
    throw new WorkspaceRestoreError("INVALID_INPUT", "options must be a plain object");
  }
  for (const key of Object.keys(options)) {
    if (key !== "onStage" && key !== "onCost") {
      throw new WorkspaceRestoreError("INVALID_INPUT", `unexpected option '${key}'`);
    }
  }
  if (options.onStage !== undefined && typeof options.onStage !== "function") {
    throw new WorkspaceRestoreError("INVALID_INPUT", "options.onStage must be a function");
  }
  if (options.onCost !== undefined && typeof options.onCost !== "function") {
    throw new WorkspaceRestoreError("INVALID_INPUT", "options.onCost must be a function");
  }
  return options;
}

function pathsOverlap(a: string, b: string): boolean {
  const normA = process.platform === "win32" ? resolve(a).toLowerCase() : resolve(a);
  const normB = process.platform === "win32" ? resolve(b).toLowerCase() : resolve(b);
  return (
    normA === normB ||
    normA.startsWith(`${normB}${sep}`) ||
    normB.startsWith(`${normA}${sep}`)
  );
}

function getIdentity(st: fs.Stats | fs.BigIntStats): SourceIdentity {
  const bigStat = st as fs.BigIntStats;
  const birth =
    typeof bigStat.birthtimeNs === "bigint"
      ? bigStat.birthtimeNs.toString()
      : String(Math.round(Number(st.birthtimeMs) * 1_000_000));
  return {
    dev: String(st.dev),
    ino: String(st.ino),
    birthtimeNs: birth,
  };
}

function getRootIdentity(dirPath: string): SourceIdentity {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(dirPath, { bigint: true });
  } catch (error) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `cannot stat '${dirPath}': ${String(error)}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", `'${dirPath}' is not a regular directory`);
  }
  return getIdentity(st);
}

function identitiesEqual(a: SourceIdentity | null, b: SourceIdentity | null): boolean {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs);
}

function assertAncestorsSafe(dirPath: string): void {
  const resolved = resolve(dirPath);
  const root = resolved.slice(0, resolved.length - resolved.replace(/^([a-zA-Z]:\\|\\|\/)/, "").length) || resolved;
  const parts = resolved.slice(root.length).split(/[\\/]/).filter(Boolean);
  let cursor = root;
  for (const part of parts) {
    cursor = join(cursor, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch (error) {
      throw new WorkspaceRestoreError("PATH_UNSAFE", `parent path '${cursor}' is inaccessible: ${String(error)}`);
    }
    if (st.isSymbolicLink()) {
      throw new WorkspaceRestoreError("PATH_UNSAFE", `parent path '${cursor}' uses a symlink or junction`);
    }
    if (!st.isDirectory()) {
      throw new WorkspaceRestoreError("PATH_UNSAFE", `parent path '${cursor}' is not a directory`);
    }
  }
}

function atomicWriteBytes(targetPath: string, bytes: Uint8Array): void {
  const tmp = `${targetPath}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw error;
  }
}

function readBoundedFile(
  filePath: string,
  maxBytes: number,
  label: string,
  errCode: WorkspaceRestoreErrorCode,
  tracker?: CostTracker,
): Buffer {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (error) {
    throw new WorkspaceRestoreError(errCode, `${label} is missing or inaccessible: ${String(error)}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", `${label} must be a regular file`);
  }
  if (st.size > maxBytes) {
    throw new WorkspaceRestoreError("LIMIT_EXCEEDED", `${label} exceeds ${maxBytes} bytes`);
  }
  const bytes = fs.readFileSync(filePath);
  if (tracker) {
    tracker.scannedFiles += 1;
  }
  return bytes;
}

function parseTargetLocation(rawTargetRoot: string): {
  parentReal: string;
  targetName: string;
  targetReal: string;
  parentIdentity: SourceIdentity;
} {
  const normalized = resolve(assertAbsPathString(rawTargetRoot, "targetRoot"));
  const parentRaw = dirname(normalized);
  const targetName = basename(normalized);
  if (
    !targetName ||
    targetName === "." ||
    targetName === ".." ||
    targetName.length > 128 ||
    WINDOWS_FORBIDDEN_CHAR_RE.test(targetName) ||
    WINDOWS_RESERVED_NAME_RE.test(targetName) ||
    targetName.endsWith(".") ||
    targetName.endsWith(" ")
  ) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", `targetRoot basename '${targetName}' is unsafe`);
  }
  if (
    parentRaw === normalized ||
    normalized.split(/[\\/]/).some((seg) => seg === ".personal-agent")
  ) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", "targetRoot cannot be drive root or inside .personal-agent");
  }
  if (!fs.existsSync(parentRaw)) {
    throw new WorkspaceRestoreError("NOT_FOUND", `target parent directory '${parentRaw}' does not exist`);
  }
  assertAncestorsSafe(parentRaw);
  const parentReal = fs.realpathSync.native(parentRaw);
  if (
    (process.platform === "win32" ? parentReal.toLowerCase() !== parentRaw.toLowerCase() : parentReal !== parentRaw)
  ) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", "targetRoot parent resolves through a reparse or symlink");
  }
  const parentIdentity = getRootIdentity(parentReal);
  const targetReal = join(parentReal, targetName);
  return { parentReal, targetName, targetReal, parentIdentity };
}

function verifyBackupSafe(
  backupPath: string,
  expectedProjectId: string,
  expectedManifestHash: string,
): { backupReal: string; manifest: BackupManifestDoc; backupId: string } {
  const absBackup = assertAbsPathString(backupPath, "backupPath");
  let verified;
  try {
    verified = verifyBackup({
      backupPath: absBackup,
      expectedProjectId,
      expectedManifestHash,
    });
  } catch (error) {
    if (error instanceof WorkspaceBackupError) {
      throw new WorkspaceRestoreError(error.code, error.message);
    }
    throw error;
  }
  const manifestBytes = readBoundedFile(verified.manifestPath, MAX_JSON_BYTES, "backup manifest.json", "IDENTITY_MISMATCH");
  let manifest: BackupManifestDoc;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8")) as BackupManifestDoc;
  } catch {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "backup manifest.json is corrupt");
  }
  return {
    backupReal: verified.backupPath,
    manifest,
    backupId: verified.backupId,
  };
}

function pendingKey(operationId: string): string {
  return sha256Text(`restore:${operationId}`).slice(0, 16);
}

function strictParseJson(text: string, label: string): unknown {
  let i = 0;
  const n = text.length;
  const skipWs = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i += 1;
      else break;
    }
  };
  const parseValue = (): unknown => {
    skipWs();
    if (i >= n) throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} unexpected end of JSON`);
    const ch = text[i];
    if (ch === "{") {
      i += 1;
      skipWs();
      const obj: Record<string, unknown> = {};
      if (text[i] === "}") { i += 1; return obj; }
      while (true) {
        skipWs();
        if (text[i] !== "\"") throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} expected string key`);
        const key = parseString();
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} contains duplicate JSON key '${key}'`);
        }
        skipWs();
        if (text[i] !== ":") throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} expected ':'`);
        i += 1;
        obj[key] = parseValue();
        skipWs();
        if (text[i] === "}") { i += 1; return obj; }
        if (text[i] !== ",") throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} expected ',' or '}'`);
        i += 1;
      }
    }
    if (ch === "[") {
      i += 1;
      skipWs();
      const arr: unknown[] = [];
      if (text[i] === "]") { i += 1; return arr; }
      while (true) {
        arr.push(parseValue());
        skipWs();
        if (text[i] === "]") { i += 1; return arr; }
        if (text[i] !== ",") throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} expected ',' or ']'`);
        i += 1;
      }
    }
    if (ch === "\"") return parseString();
    const start = i;
    while (i < n && !",]} \t\r\n".includes(text[i])) i += 1;
    const token = text.slice(start, i);
    try { return JSON.parse(token); } catch {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} invalid JSON token '${token}'`);
    }
  };
  const parseString = (): string => {
    const start = i;
    i += 1;
    while (i < n) {
      const c = text[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "\"") { i += 1; break; }
      i += 1;
    }
    try { return JSON.parse(text.slice(start, i)) as string; } catch {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} invalid JSON string`);
    }
  };
  const value = parseValue();
  skipWs();
  if (i !== n) throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `${label} trailing characters in JSON`);
  return value;
}

function isValidFileDigest(value: unknown): value is ReboundFileDigest {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.bytes === "number" &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0 &&
    typeof value.sha256 === "string" &&
    HASH_RE.test(value.sha256)
  );
}

function readPendingRecord(pendingPath: string): PendingRestoreRecord {
  const bytes = readBoundedFile(pendingPath, MAX_JSON_BYTES, "restore pending record", "IDENTITY_MISMATCH");
  const parsed = strictParseJson(bytes.toString("utf8"), "restore pending record");
  if (!isPlainObject(parsed)) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restore pending record is not an object");
  }
  const rec = parsed as unknown as PendingRestoreRecord;
  if (
    rec.schemaVersion !== 1 ||
    rec.formatVersion !== 1 ||
    !["pending_claimed", "payload_copied", "state_rebound", "published"].includes(rec.stage) ||
    typeof rec.restoreId !== "string" ||
    !ID_RE.test(rec.restoreId) ||
    typeof rec.backupId !== "string" ||
    !ID_RE.test(rec.backupId) ||
    typeof rec.projectId !== "string" ||
    !ID_RE.test(rec.projectId) ||
    typeof rec.operationId !== "string" ||
    !ID_RE.test(rec.operationId) ||
    typeof rec.requestFingerprint !== "string" ||
    !HASH_RE.test(rec.requestFingerprint) ||
    typeof rec.expectedManifestHash !== "string" ||
    !HASH_RE.test(rec.expectedManifestHash) ||
    typeof rec.targetRoot !== "string" ||
    typeof rec.ownerPid !== "number" ||
    !Number.isSafeInteger(rec.ownerPid) ||
    rec.ownerPid <= 0 ||
    typeof rec.ownerToken !== "string" ||
    !rec.ownerToken ||
    !isPlainObject(rec.parentIdentity)
  ) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restore pending record failed schema validation");
  }
  if (rec.stage !== "pending_claimed") {
    if (
      !isPlainObject(rec.stageIdentity) ||
      typeof rec.stageIdentity.dev !== "string" ||
      typeof rec.stageIdentity.ino !== "string" ||
      typeof rec.stageIdentity.birthtimeNs !== "string"
    ) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restore pending record missing stageIdentity");
    }
  } else if (rec.stageIdentity !== null && !isPlainObject(rec.stageIdentity)) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restore pending record has invalid stageIdentity");
  }
  if (rec.stage === "state_rebound" || rec.stage === "published") {
    if (
      !isPlainObject(rec.rebound) ||
      typeof rec.rebound.workspaceRoot !== "string" ||
      typeof rec.rebound.resourcesRebound !== "number" ||
      typeof rec.rebound.candidatesVerified !== "number" ||
      typeof rec.rebound.leasesCleared !== "number" ||
      typeof rec.completedAt !== "string" ||
      !rec.completedAt ||
      !isPlainObject(rec.reboundDigests) ||
      typeof rec.reboundDigests.backupDbSha256 !== "string" ||
      !HASH_RE.test(rec.reboundDigests.backupDbSha256) ||
      !isValidFileDigest(rec.reboundDigests.stateSqlite) ||
      !isValidFileDigest(rec.reboundDigests.metadata) ||
      !isValidFileDigest(rec.reboundDigests.restoreJson)
    ) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restore pending record missing rebound state or digests");
    }
  }
  return rec;
}

function buildRestoreRequestFingerprint(input: {
  expectedProjectId: string;
  expectedManifestHash: string;
  backupId: string;
  targetReal: string;
}): string {
  return sha256Text(
    stableJson({
      expectedProjectId: input.expectedProjectId,
      expectedManifestHash: input.expectedManifestHash,
      backupId: input.backupId,
      targetReal: process.platform === "win32" ? input.targetReal.toLowerCase() : input.targetReal,
    }),
  );
}

function checkExistingTarget(
  targetReal: string,
  operationId: string,
  projectId: string,
  backupId: string,
  manifestHash: string,
): RestoreResult | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(targetReal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return null;
    throw new WorkspaceRestoreError("PATH_UNSAFE", `cannot inspect targetRoot: ${String(error)}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", "targetRoot already exists as symlink or non-directory");
  }
  const restorePath = join(targetReal, ".personal-agent", "restore.json");
  const metaPath = join(targetReal, ".personal-agent", "metadata.json");
  if (!fs.existsSync(restorePath) || !fs.existsSync(metaPath)) {
    throw new WorkspaceRestoreError("REQUEST_CONFLICT", "targetRoot already exists and is not an idempotent restore");
  }
  try {
    const receipt = strictParseJson(
      readBoundedFile(restorePath, MAX_JSON_BYTES, "target restore.json", "IDENTITY_MISMATCH").toString("utf8"),
      "target restore.json",
    ) as Record<string, unknown>;
    const meta = strictParseJson(
      readBoundedFile(metaPath, MAX_JSON_BYTES, "target metadata.json", "IDENTITY_MISMATCH").toString("utf8"),
      "target metadata.json",
    ) as Record<string, unknown>;
    if (receipt.operationId !== operationId) {
      throw new WorkspaceRestoreError("REQUEST_CONFLICT", "targetRoot already belongs to a different restore operation");
    }
    if (
      receipt.formatVersion !== 1 ||
      receipt.mode !== "restored-read-only" ||
      receipt.projectId !== projectId ||
      receipt.backupId !== backupId ||
      receipt.backupManifestHash !== manifestHash ||
      receipt.targetRoot !== targetReal ||
      meta.workspaceMode !== "restored-read-only" ||
      meta.restoreId !== receipt.restoreId ||
      meta.root !== targetReal ||
      meta.projectId !== projectId
    ) {
      throw new WorkspaceRestoreError("REQUEST_CONFLICT", "operationId reused with different restore parameters");
    }
    const rebound = isPlainObject(receipt.rebound) ? receipt.rebound : {};
    return {
      status: "complete",
      mode: "restored-read-only",
      restoreId: String(receipt.restoreId),
      backupId: String(receipt.backupId),
      projectId,
      targetRoot: targetReal,
      receiptPath: restorePath,
      manifestHash,
      backupManifestHash: manifestHash,
      rebound: {
        workspaceRoot: targetReal,
        resourcesRebound: Number(rebound.resourcesRebound ?? 0),
        candidatesVerified: Number(rebound.candidatesVerified ?? 0),
        leasesCleared: Number(rebound.leasesCleared ?? 0),
      },
      counts: isPlainObject(receipt.counts)
        ? {
            logicalFiles: Number(receipt.counts.logicalFiles ?? 0),
            uniqueBlobs: Number(receipt.counts.uniqueBlobs ?? 0),
            payloadBytes: Number(receipt.counts.payloadBytes ?? 0),
          }
        : { logicalFiles: 0, uniqueBlobs: 0, payloadBytes: 0 },
    };
  } catch (error) {
    if (error instanceof WorkspaceRestoreError) throw error;
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `existing restore metadata at targetRoot is corrupt: ${String(error)}`);
  }
}

function checkOtherPendingConflicts(parentReal: string, targetReal: string, currentPendingFile: string): void {
  const entries = fs.readdirSync(parentReal);
  const normTarget = process.platform === "win32" ? targetReal.toLowerCase() : targetReal;
  for (const name of entries) {
    if (!name.startsWith(".pa-restore-") || !name.endsWith(".pending.json")) continue;
    const full = join(parentReal, name);
    if (full === currentPendingFile) continue;
    try {
      const other = JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>;
      const otherTarget = typeof other.targetRoot === "string"
        ? (process.platform === "win32" ? other.targetRoot.toLowerCase() : other.targetRoot)
        : "";
      if (otherTarget === normTarget) {
        throw new WorkspaceRestoreError("RESOURCE_BUSY", "another pending restore already targets this targetRoot");
      }
    } catch (error) {
      if (error instanceof WorkspaceRestoreError) throw error;
    }
  }
}

function copyPayloadsToStage(
  backupReal: string,
  manifest: BackupManifestDoc,
  stagePath: string,
  tracker: CostTracker,
): { origMeta: Record<string, unknown> } {
  const paDir = join(stagePath, ".personal-agent");
  fs.mkdirSync(join(paDir, "objects"), { recursive: true });

  for (const relDir of manifest.directories) {
    const parts = relDir.split("/");
    const absDir = join(stagePath, ...parts);
    fs.mkdirSync(absDir, { recursive: true });
  }

  const blobCache = new Map<string, Buffer>();
  let totalPayloadBytes = 0;

  for (const entry of manifest.files) {
    let bytes = blobCache.get(entry.sha256);
    if (!bytes) {
      const blobPath = join(backupReal, "objects", entry.sha256);
      bytes = readBoundedFile(blobPath, MAX_SINGLE_PAYLOAD_BYTES, `backup blob ${entry.sha256}`, "IDENTITY_MISMATCH", tracker);
      if (bytes.length !== entry.bytes || sha256Bytes(bytes, tracker) !== entry.sha256) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `backup blob '${entry.sha256}' content mismatch during restore`);
      }
      totalPayloadBytes += bytes.length;
      if (totalPayloadBytes > MAX_TOTAL_PAYLOAD_BYTES) {
        throw new WorkspaceRestoreError("LIMIT_EXCEEDED", "total restored payload exceeds 64 MiB limit");
      }
      blobCache.set(entry.sha256, bytes);
    }
    const targetFile = join(stagePath, ...entry.path.split("/"));
    fs.mkdirSync(dirname(targetFile), { recursive: true });
    atomicWriteBytes(targetFile, bytes);
    tracker.copiedBytes += bytes.length;
  }

  const dbSrc = join(backupReal, "state.sqlite");
  const dbBytes = readBoundedFile(dbSrc, MAX_DATABASE_BYTES, "backup state.sqlite", "IDENTITY_MISMATCH", tracker);
  if (dbBytes.length !== manifest.database.bytes || sha256Bytes(dbBytes, tracker) !== manifest.database.sha256) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "backup state.sqlite mismatch during restore");
  }
  atomicWriteBytes(join(paDir, "state.sqlite"), dbBytes);
  tracker.copiedBytes += dbBytes.length;

  const metaSrc = join(backupReal, "metadata.json");
  const metaBytes = readBoundedFile(metaSrc, MAX_JSON_BYTES, "backup metadata.json", "IDENTITY_MISMATCH", tracker);
  if (metaBytes.length !== manifest.metadata.bytes || sha256Bytes(metaBytes, tracker) !== manifest.metadata.sha256) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "backup metadata.json mismatch during restore");
  }
  const origMeta = JSON.parse(metaBytes.toString("utf8")) as Record<string, unknown>;
  atomicWriteBytes(join(paDir, "metadata.json"), metaBytes);
  tracker.copiedBytes += metaBytes.length;

  return { origMeta };
}

function captureDiskIdentity(st: fs.BigIntStats): {
  kind: "directory" | "file";
  dev: string;
  ino: string;
  birthtimeNs: string;
} {
  return {
    kind: st.isDirectory() ? "directory" : "file",
    ...getIdentity(st),
  };
}

function rebindStageState(input: {
  stagePath: string;
  targetReal: string;
  expectedProjectId: string;
  restoreId: string;
  backupId: string;
  backupDbSha256: string;
  manifestHash: string;
  operationId: string;
  sourceRoot: string;
  counts: { logicalFiles: number; uniqueBlobs: number; payloadBytes: number };
  tracker: CostTracker;
}): {
  rebound: {
    workspaceRoot: string;
    resourcesRebound: number;
    candidatesVerified: number;
    leasesCleared: number;
  };
  reboundDigests: ReboundDigests;
  completedAt: string;
} {
  const {
    stagePath,
    targetReal,
    expectedProjectId,
    restoreId,
    backupId,
    backupDbSha256,
    manifestHash,
    operationId,
    sourceRoot,
    counts,
    tracker,
  } = input;
  const paDir = join(stagePath, ".personal-agent");
  const origMetaBytes = readBoundedFile(join(paDir, "metadata.json"), MAX_JSON_BYTES, "stage metadata.json", "IDENTITY_MISMATCH", tracker);
  const origMeta = JSON.parse(origMetaBytes.toString("utf8")) as Record<string, unknown>;
  if (origMeta.projectId !== expectedProjectId || origMeta.schemaVersion !== 2 || origMeta.status !== "committed") {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "stage metadata.json disagrees with expected project");
  }

  const completedAt = now();
  let resourcesRebound = 0;
  let candidatesVerified = 0;
  let leasesCleared = 0;

  const dbPath = join(paDir, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = DELETE");
    const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    if ((verRow?.user_version ?? 0) !== 2) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "stage state.sqlite user_version is not 2");
    }
    const wsRow = db.prepare("SELECT id FROM workspace LIMIT 1").get() as { id?: string } | undefined;
    if (!wsRow || wsRow.id !== expectedProjectId) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "stage state.sqlite workspace id mismatch");
    }

    const queueTables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('run_queue_jobs', 'run_queue_attempts') ORDER BY name")
      .all() as Array<{ name?: string }>;
    if (queueTables.length === 1) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "stage state.sqlite has incomplete queue extension schema");
    }
    if (queueTables.length === 2) {
      const qRows = db.prepare(
        "SELECT id, project_id, state, acknowledged_request_id, unknown_live_cleared FROM run_queue_jobs",
      ).all() as Array<{
        id: string;
        project_id: string;
        state: string;
        acknowledged_request_id: string | null;
        unknown_live_cleared: number;
      }>;
      for (const qRow of qRows) {
        if (qRow.project_id !== expectedProjectId) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage queue job '${qRow.id}' project mismatch`);
        }
        if (qRow.state === "starting" || qRow.state === "running") {
          throw new WorkspaceRestoreError("RESOURCE_BUSY", `stage queue job '${qRow.id}' is non-quiescent (${qRow.state})`);
        }
        if (qRow.state === "interrupted_unknown" && (!qRow.acknowledged_request_id || Number(qRow.unknown_live_cleared) !== 1)) {
          throw new WorkspaceRestoreError(
            "RESOURCE_BUSY",
            `stage queue job '${qRow.id}' is interrupted_unknown without cleared acknowledgement`,
          );
        }
      }
    }

    const agentTables = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('agent_requests', 'agent_sessions', 'agent_attempts', 'agent_approvals') ORDER BY name",
      )
      .all() as Array<{ name?: string }>;
    if (agentTables.length > 0 && agentTables.length < 4) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "stage state.sqlite has incomplete agent provider extension schema");
    }
    if (agentTables.length === 4) {
      const attemptRows = db
        .prepare("SELECT id, project_id, state FROM agent_attempts")
        .all() as Array<{ id: string; project_id: string; state: string }>;
      for (const aa of attemptRows) {
        if (aa.project_id !== expectedProjectId) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage agent attempt '${aa.id}' project mismatch`);
        }
        if (aa.state === "starting" || aa.state === "running") {
          throw new WorkspaceRestoreError("RESOURCE_BUSY", `stage agent attempt '${aa.id}' is active`);
        }
      }
      const approvalRows = db
        .prepare("SELECT id, project_id, state FROM agent_approvals")
        .all() as Array<{ id: string; project_id: string; state: string }>;
      for (const ap of approvalRows) {
        if (ap.project_id !== expectedProjectId) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage agent approval '${ap.id}' project mismatch`);
        }
        if (ap.state === "pending") {
          throw new WorkspaceRestoreError("RESOURCE_BUSY", `stage agent approval '${ap.id}' is pending`);
        }
      }
    }

    const collabTables = db
      .prepare(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${COLLABORATION_TABLES.map(() => "?").join(", ")}) ORDER BY name`,
      )
      .all(...COLLABORATION_TABLES) as Array<{ name?: string }>;
    if (collabTables.length > 0 && collabTables.length < COLLABORATION_TABLES.length) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "stage state.sqlite has incomplete collaboration extension schema");
    }
    if (collabTables.length === COLLABORATION_TABLES.length) {
      const msgSet = new Set((db.prepare("SELECT id FROM messages").all() as Array<{ id: string }>).map((m) => m.id));
      const discRows = db.prepare("SELECT * FROM collaboration_discussions").all() as Array<Record<string, unknown>>;
      for (const d of discRows) {
        if (d.project_id !== expectedProjectId || !msgSet.has(String(d.trigger_message_id))) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage discussion '${String(d.id)}' integrity mismatch`);
        }
        if (d.state === "running") {
          throw new WorkspaceRestoreError("RESOURCE_BUSY", `stage discussion '${String(d.id)}' is active`);
        }
      }
      const stepRows = db.prepare("SELECT * FROM collaboration_steps").all() as Array<Record<string, unknown>>;
      for (const s of stepRows) {
        if (s.project_id !== expectedProjectId) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage step '${String(s.id)}' project mismatch`);
        }
        if (s.state === "running") {
          throw new WorkspaceRestoreError("RESOURCE_BUSY", `stage step '${String(s.id)}' is active`);
        }
        if (s.result_message_id !== null && !msgSet.has(String(s.result_message_id))) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage step '${String(s.id)}' missing result message`);
        }
      }
      const planRows = db.prepare("SELECT * FROM collaboration_plans").all() as Array<Record<string, unknown>>;
      for (const p of planRows) {
        if (p.project_id !== expectedProjectId) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage plan '${String(p.plan_id)}' project mismatch`);
        }
        if (p.state === "review_pending") {
          throw new WorkspaceRestoreError("RESOURCE_BUSY", `stage plan '${String(p.plan_id)}' review is pending`);
        }
        const expectedFp = computePlanFingerprint({
          planId: String(p.plan_id),
          version: Number(p.version),
          taskId: String(p.task_id),
          roundId: String(p.round_id),
          candidateId: String(p.candidate_id),
          title: String(p.title),
          body: String(p.body),
          paths: JSON.parse(String(p.paths_json)) as string[],
          inputs: JSON.parse(String(p.inputs_json)) as string[],
          acceptance: JSON.parse(String(p.acceptance_json)) as string[],
          budget: JSON.parse(String(p.budget_json)) as PlanBudget,
          visibility: JSON.parse(String(p.visibility_json)) as string[],
        });
        if (p.fingerprint !== expectedFp) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage plan '${String(p.plan_id)}' fingerprint mismatch`);
        }
      }
      const snapRows = db.prepare("SELECT id, project_id, text, bytes FROM context_snapshots").all() as Array<Record<string, unknown>>;
      for (const snap of snapRows) {
        const bytes = Number(snap.bytes);
        if (
          snap.project_id !== expectedProjectId ||
          bytes !== Buffer.byteLength(String(snap.text ?? ""), "utf8") ||
          bytes > MAX_CONTEXT_UTF8_BYTES
        ) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage snapshot '${String(snap.id)}' integrity mismatch`);
        }
      }
      const knRows = db.prepare("SELECT id, project_id FROM project_knowledge").all() as Array<{ id: string; project_id: string }>;
      for (const kn of knRows) {
        if (kn.project_id !== expectedProjectId) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage knowledge '${kn.id}' project mismatch`);
        }
      }
    }

    const hasDevRoundsTable = Boolean(
      db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'development_rounds'").get(),
    );
    if (hasDevRoundsTable) {
      const devRoundRows = db.prepare("SELECT id, project_id, state FROM development_rounds").all() as Array<{
        id: string;
        project_id: string;
        state: string;
      }>;
      for (const dr of devRoundRows) {
        if (dr.project_id !== expectedProjectId) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `stage development_round '${dr.id}' project mismatch`);
        }
        if (dr.state === "running" || dr.state === "verifying" || dr.state === "applying") {
          throw new WorkspaceRestoreError("RESOURCE_BUSY", `stage development_round '${dr.id}' is active`);
        }
      }
    }

    const internalRows = db
      .prepare("SELECT key, fingerprint, result FROM requests WHERE key LIKE '__pa_internal__:%' ORDER BY key")
      .all() as Array<{ key: string; fingerprint: string; result: string }>;

    db.exec("BEGIN IMMEDIATE");
    try {
      // Rebinding disk identities is private to this unpublished restore.
      // Preserve the snapshot's change counters for the full table comparison.
      const counters = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_changes'").get()
        ? db.prepare("SELECT revision, state_revision FROM workspace_changes WHERE id = 1").get()
        : undefined;
      const updateStmt = db.prepare("UPDATE requests SET fingerprint = ?, result = ? WHERE key = ?");

      const cleanedCandidateIds = new Set<string>();
      for (const row of internalRows) {
        if (!row.key.startsWith(RESOURCE_KEY_PREFIX)) continue;
        let p: Record<string, unknown>;
        try {
          p = JSON.parse(row.result) as Record<string, unknown>;
        } catch {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `corrupt internal row '${row.key}'`);
        }
        if (p.cleanupState === "cleaned" && p.kind === "candidate" && typeof p.producerId === "string") {
          cleanedCandidateIds.add(p.producerId);
        }
      }

      for (const row of internalRows) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(row.result) as Record<string, unknown>;
        } catch {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `corrupt internal row '${row.key}'`);
        }

        if (row.key.startsWith(RESOURCE_KEY_PREFIX)) {
          if (parsed.projectId !== expectedProjectId || typeof parsed.path !== "string") {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `resource '${row.key}' identity mismatch`);
          }
          if (parsed.cleanupState === "cleaned") {
            const cleanedAbs = join(stagePath, ...parsed.path.split("/"));
            if (fs.existsSync(cleanedAbs)) {
              throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `cleaned resource '${parsed.path}' unexpectedly exists during restore`);
            }
          } else if (parsed.materialized === true) {
            const relSegments = parsed.path.split("/");
            const targetObjPath = join(stagePath, ...relSegments);
            let objStat: fs.BigIntStats;
            try {
              objStat = fs.lstatSync(targetObjPath, { bigint: true });
            } catch (error) {
              throw new WorkspaceRestoreError(
                "IDENTITY_MISMATCH",
                `materialized resource '${parsed.path}' missing during restore rebind: ${String(error)}`,
              );
            }
            if (objStat.isSymbolicLink() || (!objStat.isDirectory() && !objStat.isFile())) {
              throw new WorkspaceRestoreError("PATH_UNSAFE", `materialized resource '${parsed.path}' is unsafe`);
            }
            const nextRecord = {
              ...parsed,
              rootIdentity: captureDiskIdentity(objStat),
            };
            updateStmt.run(sha256Text(parsed.path), JSON.stringify(nextRecord), row.key);
            resourcesRebound += 1;
          }
        } else if (row.key.startsWith(CANDIDATE_ID_PREFIX)) {
          const candidateId = String(parsed.candidateId ?? "");
          if (parsed.projectId !== expectedProjectId || !candidateId) {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `candidate '${row.key}' identity mismatch`);
          }
          if (cleanedCandidateIds.has(candidateId)) {
            const cleanedCandDir = join(stagePath, ".personal-agent", "workspaces", candidateId);
            if (fs.existsSync(cleanedCandDir)) {
              throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `cleaned candidate '${candidateId}' directory unexpectedly exists during restore`);
            }
            candidatesVerified += 1;
          } else {
            const candMetaPath = join(stagePath, ".personal-agent", "workspaces", candidateId, "metadata.json");
            const candBasePath = join(stagePath, ".personal-agent", "workspaces", candidateId, "baseline.json");
            const candMetaBytes = readBoundedFile(candMetaPath, MAX_JSON_BYTES, `candidate ${candidateId} metadata`, "IDENTITY_MISMATCH", tracker);
            const candBaseBytes = readBoundedFile(candBasePath, MAX_JSON_BYTES, `candidate ${candidateId} baseline`, "IDENTITY_MISMATCH", tracker);
            if (sha256Bytes(candMetaBytes, tracker) !== parsed.metadataSha256 || sha256Bytes(candBaseBytes, tracker) !== parsed.baselineSha256) {
              throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `candidate '${candidateId}' digest mismatch during rebind`);
            }
            candidatesVerified += 1;
          }
        } else if (row.key.startsWith(CANDIDATE_OP_PREFIX)) {
          if (parsed.projectId !== expectedProjectId) {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `candidate op '${row.key}' identity mismatch`);
          }
        } else if (row.key.startsWith(LEASE_PROJECT_PREFIX)) {
          if (parsed.heldLeaseId !== null) {
            updateStmt.run(
              row.fingerprint,
              JSON.stringify({ ...parsed, heldLeaseId: null }),
              row.key,
            );
            leasesCleared += 1;
          }
        } else if (row.key.startsWith(LEASE_ID_PREFIX)) {
          if (parsed.state === "held") {
            updateStmt.run(
              row.fingerprint,
              JSON.stringify({ ...parsed, state: "released", releasedAt: completedAt }),
              row.key,
            );
            leasesCleared += 1;
          }
        }
      }

      if (counters && (resourcesRebound || leasesCleared)) {
        db.prepare("UPDATE workspace_changes SET revision = ?, state_revision = ? WHERE id = 1")
          .run(counters.revision, counters.state_revision);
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
    db.close();
  }

  for (const sidecar of [".personal-agent/state.sqlite-wal", ".personal-agent/state.sqlite-shm"]) {
    const absSidecar = join(stagePath, ...sidecar.split("/"));
    if (fs.existsSync(absSidecar)) {
      fs.rmSync(absSidecar, { force: true });
    }
  }

  const nextMeta = {
    schemaVersion: 2,
    projectId: expectedProjectId,
    name: origMeta.name,
    root: targetReal,
    status: "committed",
    createdAt: origMeta.createdAt ?? completedAt,
    workspaceMode: "restored-read-only",
    restoreId,
  };
  const nextMetaBytes = Buffer.from(`${JSON.stringify(nextMeta, null, 2)}\n`, "utf8");
  atomicWriteBytes(join(paDir, "metadata.json"), nextMetaBytes);

  const rebound = {
    workspaceRoot: targetReal,
    resourcesRebound,
    candidatesVerified,
    leasesCleared,
  };

  const receipt = {
    formatVersion: 1,
    mode: "restored-read-only",
    restoreId,
    backupId,
    backupManifestHash: manifestHash,
    projectId: expectedProjectId,
    operationId,
    sourceRoot,
    targetRoot: targetReal,
    rebound,
    counts,
    completedAt,
  };
  const receiptBytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  atomicWriteBytes(join(paDir, "restore.json"), receiptBytes);

  const reboundDbBytes = readBoundedFile(dbPath, MAX_DATABASE_BYTES, "rebound stage state.sqlite", "IDENTITY_MISMATCH", tracker);
  const reboundDigests: ReboundDigests = {
    backupDbSha256,
    stateSqlite: {
      bytes: reboundDbBytes.length,
      sha256: sha256Bytes(reboundDbBytes, tracker),
    },
    metadata: {
      bytes: nextMetaBytes.length,
      sha256: sha256Bytes(nextMetaBytes, tracker),
    },
    restoreJson: {
      bytes: receiptBytes.length,
      sha256: sha256Bytes(receiptBytes, tracker),
    },
  };

  return { rebound, reboundDigests, completedAt };
}

function assertStageIntact(stagePath: string, expectedStageIdentity: SourceIdentity): void {
  if (!fs.existsSync(stagePath)) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restore stage directory is missing");
  }
  const actual = getRootIdentity(stagePath);
  if (!identitiesEqual(actual, expectedStageIdentity)) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restore stage directory identity changed");
  }
}

function assertRestoreReceiptMatch(
  rootDir: string,
  restoreId: string,
  expectedProjectId: string,
  backupId: string,
  manifestHash: string,
  operationId: string,
  targetReal: string,
): void {
  const restorePath = join(rootDir, ".personal-agent", "restore.json");
  const metaPath = join(rootDir, ".personal-agent", "metadata.json");
  const receipt = JSON.parse(readBoundedFile(restorePath, MAX_JSON_BYTES, "restore.json", "IDENTITY_MISMATCH").toString("utf8")) as Record<string, unknown>;
  const meta = JSON.parse(readBoundedFile(metaPath, MAX_JSON_BYTES, "metadata.json", "IDENTITY_MISMATCH").toString("utf8")) as Record<string, unknown>;
  if (
    receipt.formatVersion !== 1 ||
    receipt.mode !== "restored-read-only" ||
    receipt.restoreId !== restoreId ||
    receipt.projectId !== expectedProjectId ||
    receipt.backupId !== backupId ||
    receipt.backupManifestHash !== manifestHash ||
    receipt.operationId !== operationId ||
    receipt.targetRoot !== targetReal ||
    meta.workspaceMode !== "restored-read-only" ||
    meta.restoreId !== restoreId ||
    meta.projectId !== expectedProjectId ||
    meta.root !== targetReal
  ) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restored metadata or receipt disagrees with pending record");
  }
}

function canonicalDbValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return `__bytes__:${Buffer.from(value).toString("hex")}`;
  }
  return value;
}

function canonicalDbRow(row: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) {
    normalized[key] = canonicalDbValue(row[key]);
  }
  return stableJson(normalized);
}

function verifyReboundDatabaseSemantics(
  rootDir: string,
  backupReal: string,
  expectedProjectId: string,
  expectedTargetReal: string,
  expectedRebound: {
    workspaceRoot: string;
    resourcesRebound: number;
    candidatesVerified: number;
    leasesCleared: number;
  },
): void {
  if (expectedRebound.workspaceRoot !== expectedTargetReal) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "pending rebound workspaceRoot disagrees with targetRoot");
  }
  const backupDbPath = join(backupReal, "state.sqlite");
  const restoredDbPath = join(rootDir, ".personal-agent", "state.sqlite");
  let backupDb: DatabaseSync | null = null;
  let restoredDb: DatabaseSync | null = null;
  try {
    backupDb = new DatabaseSync(backupDbPath, { readOnly: true });
    restoredDb = new DatabaseSync(restoredDbPath, { readOnly: true });

    const verRow = restoredDb.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    if ((verRow?.user_version ?? 0) !== 2) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restored state.sqlite user_version is not 2");
    }

    const listTables = (db: DatabaseSync) =>
      (db
        .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string; sql: string | null }>)
        .map((row) => ({ name: row.name, sql: row.sql }));

    const backupTables = listTables(backupDb);
    const restoredTables = listTables(restoredDb);
    if (stableJson(backupTables) !== stableJson(restoredTables)) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restored state.sqlite table schema differs from backup");
    }

    for (const tbl of backupTables) {
      if (tbl.name === "requests") continue;
      const escaped = tbl.name.replace(/"/g, "\"\"");
      const bRows = (backupDb.prepare(`SELECT * FROM "${escaped}"`).all() as Record<string, unknown>[]).map(canonicalDbRow).sort();
      const rRows = (restoredDb.prepare(`SELECT * FROM "${escaped}"`).all() as Record<string, unknown>[]).map(canonicalDbRow).sort();
      if (bRows.length !== rRows.length || bRows.some((val, idx) => val !== rRows[idx])) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `restored database table '${tbl.name}' differs semantically from backup`);
      }
    }

    interface RequestRow {
      key: string;
      fingerprint: string;
      result: string;
      [column: string]: unknown;
    }
    const bReq = backupDb
      .prepare("SELECT * FROM requests ORDER BY key")
      .all() as unknown as RequestRow[];
    const rReq = restoredDb
      .prepare("SELECT * FROM requests ORDER BY key")
      .all() as unknown as RequestRow[];
    if (bReq.length !== rReq.length) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restored requests row count differs from backup");
    }

    let actualResourcesRebound = 0;
    let actualCandidatesVerified = 0;
    let actualLeasesCleared = 0;

    const restFields = (row: RequestRow) => {
      const copy: Record<string, unknown> = {};
      for (const k of Object.keys(row).sort()) {
        if (k === "fingerprint" || k === "result") continue;
        copy[k] = canonicalDbValue(row[k]);
      }
      return stableJson(copy);
    };

    for (let i = 0; i < bReq.length; i += 1) {
      const bRow = bReq[i];
      const rRow = rReq[i];
      if (bRow.key !== rRow.key || restFields(bRow) !== restFields(rRow)) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `restored request row '${bRow.key}' key or metadata differs`);
      }
      if (!bRow.key.startsWith("__pa_internal__:")) {
        if (bRow.fingerprint !== rRow.fingerprint || bRow.result !== rRow.result) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `restored request row '${bRow.key}' was modified`);
        }
        continue;
      }
      if (bRow.key.startsWith(RESOURCE_KEY_PREFIX)) {
        const bParsed = strictParseJson(bRow.result, `backup ${bRow.key}`);
        const rParsed = strictParseJson(rRow.result, `restored ${rRow.key}`);
        if (!isPlainObject(bParsed) || !isPlainObject(rParsed) || typeof bParsed.path !== "string") {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `invalid restored resource row '${bRow.key}'`);
        }
        if (bParsed.materialized === true) {
          const expectedFp = sha256Text(bParsed.path);
          if (rRow.fingerprint !== expectedFp || rParsed.projectId !== expectedProjectId || !isPlainObject(rParsed.rootIdentity)) {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `rebound resource '${bRow.key}' fingerprint or identity invalid`);
          }
          if (stableJson({ ...bParsed, rootIdentity: null }) !== stableJson({ ...rParsed, rootIdentity: null })) {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `rebound resource '${bRow.key}' fields modified beyond rootIdentity`);
          }
          const objPath = join(rootDir, ...bParsed.path.split("/"));
          let objStat: fs.BigIntStats;
          try {
            objStat = fs.lstatSync(objPath, { bigint: true });
          } catch {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `rebound resource '${bParsed.path}' missing on disk`);
          }
          if (objStat.isSymbolicLink() || (!objStat.isDirectory() && !objStat.isFile())) {
            throw new WorkspaceRestoreError("PATH_UNSAFE", `rebound resource '${bParsed.path}' is unsafe`);
          }
          if (stableJson(rParsed.rootIdentity) !== stableJson(captureDiskIdentity(objStat))) {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `rebound resource '${bParsed.path}' rootIdentity disagrees with disk`);
          }
          actualResourcesRebound += 1;
        } else if (bRow.fingerprint !== rRow.fingerprint || bRow.result !== rRow.result) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `non-materialized resource '${bRow.key}' was modified`);
        }
        continue;
      }
      if (bRow.key.startsWith(CANDIDATE_ID_PREFIX)) {
        if (bRow.fingerprint !== rRow.fingerprint || bRow.result !== rRow.result) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `candidate row '${bRow.key}' was modified`);
        }
        actualCandidatesVerified += 1;
        continue;
      }
      if (bRow.key.startsWith(LEASE_PROJECT_PREFIX)) {
        const bParsed = strictParseJson(bRow.result, `backup ${bRow.key}`);
        const rParsed = strictParseJson(rRow.result, `restored ${rRow.key}`);
        if (!isPlainObject(bParsed) || !isPlainObject(rParsed) || rRow.fingerprint !== bRow.fingerprint) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `lease project row '${bRow.key}' invalid`);
        }
        if (bParsed.heldLeaseId !== null) {
          if (rParsed.heldLeaseId !== null || stableJson({ ...bParsed, heldLeaseId: null }) !== stableJson(rParsed)) {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `lease project row '${bRow.key}' did not preserve fields`);
          }
          actualLeasesCleared += 1;
        } else if (bRow.result !== rRow.result) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `lease project row '${bRow.key}' was modified`);
        }
        continue;
      }
      if (bRow.key.startsWith(LEASE_ID_PREFIX)) {
        const bParsed = strictParseJson(bRow.result, `backup ${bRow.key}`);
        const rParsed = strictParseJson(rRow.result, `restored ${rRow.key}`);
        if (!isPlainObject(bParsed) || !isPlainObject(rParsed) || rRow.fingerprint !== bRow.fingerprint) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `lease row '${bRow.key}' invalid`);
        }
        if (bParsed.state === "held") {
          if (
            rParsed.state !== "released" ||
            typeof rParsed.releasedAt !== "string" ||
            !rParsed.releasedAt ||
            stableJson({ ...bParsed, state: "released", releasedAt: "" }) !== stableJson({ ...rParsed, releasedAt: "" })
          ) {
            throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `lease row '${bRow.key}' modified beyond held->released`);
          }
          actualLeasesCleared += 1;
        } else if (bRow.result !== rRow.result) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `lease row '${bRow.key}' was modified`);
        }
        continue;
      }
      if (bRow.fingerprint !== rRow.fingerprint || bRow.result !== rRow.result) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `internal row '${bRow.key}' was modified`);
      }
    }

    if (
      actualResourcesRebound !== expectedRebound.resourcesRebound ||
      actualCandidatesVerified !== expectedRebound.candidatesVerified ||
      actualLeasesCleared !== expectedRebound.leasesCleared
    ) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restored database rebound counts disagree with pending record");
    }
  } catch (error) {
    if (error instanceof WorkspaceRestoreError) throw error;
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `failed to verify restored state.sqlite: ${String(error)}`);
  } finally {
    try {
      restoredDb?.close();
    } catch {
      /* ignore close errors */
    }
    try {
      backupDb?.close();
    } catch {
      /* ignore close errors */
    }
  }
}

function addAncestorDirs(target: Set<string>, relPath: string): void {
  const parts = relPath.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    target.add(parts.slice(0, i).join("/"));
  }
}

function verifyRestoredContentIntegrity(input: {
  rootDir: string;
  backupReal: string;
  manifest: BackupManifestDoc;
  stage: RestoreStage;
  pending: PendingRestoreRecord;
  expectedTargetReal: string;
  tracker: CostTracker;
}): void {
  const { rootDir, backupReal, manifest, stage, pending, expectedTargetReal, tracker } = input;
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (error) {
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `restored directory is missing: ${String(error)}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", "restored directory is a symlink or non-directory");
  }

  const expectedDirs = new Set<string>([".personal-agent", ".personal-agent/objects"]);
  for (const relDir of manifest.directories) {
    expectedDirs.add(relDir);
    addAncestorDirs(expectedDirs, `${relDir}/_`);
  }

  const expectedFiles = new Map<string, { bytes: number; sha256: string; maxBytes: number }>();
  for (const entry of manifest.files) {
    expectedFiles.set(entry.path, {
      bytes: entry.bytes,
      sha256: entry.sha256,
      maxBytes: MAX_SINGLE_PAYLOAD_BYTES,
    });
    addAncestorDirs(expectedDirs, entry.path);
  }

  if (stage === "payload_copied") {
    expectedFiles.set(".personal-agent/state.sqlite", {
      bytes: manifest.database.bytes,
      sha256: manifest.database.sha256,
      maxBytes: MAX_DATABASE_BYTES,
    });
    expectedFiles.set(".personal-agent/metadata.json", {
      bytes: manifest.metadata.bytes,
      sha256: manifest.metadata.sha256,
      maxBytes: MAX_JSON_BYTES,
    });
  } else {
    if (!pending.reboundDigests || !pending.rebound || !pending.completedAt) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `pending restore at stage '${stage}' lacks rebound digests`);
    }
    if (pending.reboundDigests.backupDbSha256 !== manifest.database.sha256) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "pending backupDbSha256 disagrees with verified manifest");
    }
    expectedFiles.set(".personal-agent/state.sqlite", {
      ...pending.reboundDigests.stateSqlite,
      maxBytes: MAX_DATABASE_BYTES,
    });
    expectedFiles.set(".personal-agent/metadata.json", {
      ...pending.reboundDigests.metadata,
      maxBytes: MAX_JSON_BYTES,
    });
    expectedFiles.set(".personal-agent/restore.json", {
      ...pending.reboundDigests.restoreJson,
      maxBytes: MAX_JSON_BYTES,
    });
  }

  const seenFiles = new Set<string>();
  let walkedDirs = 0;
  let walkedFiles = 0;

  const walk = (absDir: string, relPrefix: string): void => {
    const names = fs.readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (names.length > 2000) {
      throw new WorkspaceRestoreError("LIMIT_EXCEEDED", `restored directory '${relPrefix || "."}' exceeds entry bound`);
    }
    for (const name of names) {
      const childRel = relPrefix ? `${relPrefix}/${name}` : name;
      const childAbs = join(absDir, name);
      const st = fs.lstatSync(childAbs);
      if (st.isSymbolicLink()) {
        throw new WorkspaceRestoreError("PATH_UNSAFE", `restored entry '${childRel}' is a symlink or junction`);
      }
      if (st.isDirectory()) {
        walkedDirs += 1;
        if (walkedDirs > 2000) {
          throw new WorkspaceRestoreError("LIMIT_EXCEEDED", "restored directory count exceeds bound");
        }
        if (!expectedDirs.has(childRel)) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `unexpected directory '${childRel}' in restored tree`);
        }
        walk(childAbs, childRel);
      } else if (st.isFile()) {
        walkedFiles += 1;
        if (walkedFiles > 4000) {
          throw new WorkspaceRestoreError("LIMIT_EXCEEDED", "restored file count exceeds bound");
        }
        const spec = expectedFiles.get(childRel);
        if (!spec) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `unexpected file '${childRel}' in restored tree`);
        }
        const bytes = readBoundedFile(childAbs, spec.maxBytes, `restored file '${childRel}'`, "IDENTITY_MISMATCH", tracker);
        const actualSha = sha256Bytes(bytes, tracker);
        if (bytes.length !== spec.bytes || actualSha !== spec.sha256) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `restored file '${childRel}' content digest mismatch`);
        }
        seenFiles.add(childRel);
      } else {
        throw new WorkspaceRestoreError("PATH_UNSAFE", `restored entry '${childRel}' has unsupported file type`);
      }
    }
  };

  walk(rootDir, "");
  if (seenFiles.size !== expectedFiles.size) {
    for (const reqPath of expectedFiles.keys()) {
      if (!seenFiles.has(reqPath)) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", `missing restored file '${reqPath}'`);
      }
    }
    throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restored tree is missing expected files");
  }

  if (stage === "state_rebound" || stage === "published") {
    assertRestoreReceiptMatch(
      rootDir,
      pending.restoreId,
      pending.projectId,
      pending.backupId,
      pending.expectedManifestHash,
      pending.operationId,
      expectedTargetReal,
    );
    const receipt = strictParseJson(
      readBoundedFile(join(rootDir, ".personal-agent", "restore.json"), MAX_JSON_BYTES, "restore.json", "IDENTITY_MISMATCH").toString("utf8"),
      "restore.json",
    ) as Record<string, unknown>;
    if (
      receipt.sourceRoot !== manifest.sourceRoot ||
      receipt.completedAt !== pending.completedAt ||
      stableJson(receipt.rebound) !== stableJson(pending.rebound) ||
      stableJson(receipt.counts) !== stableJson(manifest.counts)
    ) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "restore.json receipt contents disagree with pending record");
    }
    verifyReboundDatabaseSemantics(rootDir, backupReal, pending.projectId, expectedTargetReal, pending.rebound!);
  }
}

function makeCostReceipt(
  operation: "create" | "recover",
  projectId: string,
  operationId: string,
  restoreId: string,
  backupId: string,
  tracker: CostTracker,
  startedMs: number,
): RestoreCostReceipt {
  return {
    scope: "current-invocation",
    operation,
    projectId,
    operationId,
    restoreId,
    backupId,
    copiedBytes: tracker.copiedBytes,
    hashedBytes: tracker.hashedBytes,
    scannedFiles: tracker.scannedFiles,
    elapsedMs: Math.max(0, Date.now() - startedMs),
    historicalScans: 0,
    wholeObjectStoreScans: 0,
  };
}

function buildResult(pending: PendingRestoreRecord): RestoreResult {
  return {
    status: "complete",
    mode: "restored-read-only",
    restoreId: pending.restoreId,
    backupId: pending.backupId,
    projectId: pending.projectId,
    targetRoot: pending.targetRoot,
    receiptPath: join(pending.targetRoot, ".personal-agent", "restore.json"),
    manifestHash: pending.expectedManifestHash,
    backupManifestHash: pending.expectedManifestHash,
    rebound: pending.rebound ?? {
      workspaceRoot: pending.targetRoot,
      resourcesRebound: 0,
      candidatesVerified: 0,
      leasesCleared: 0,
    },
    counts: pending.counts,
  };
}

export function restoreBackup(request: RestoreRequest, options?: RestoreOptions): RestoreResult {
  const startedMs = Date.now();
  const parsed = assertExactKeys(
    request,
    ["operationId", "backupPath", "expectedProjectId", "expectedManifestHash", "targetRoot"],
    "restore request",
  );
  const operationId = assertStrictId(parsed.operationId, "operationId");
  const expectedProjectId = assertStrictId(parsed.expectedProjectId, "expectedProjectId");
  const expectedManifestHash = assertManifestHash(parsed.expectedManifestHash);
  const parsedOptions = parseOptions(options);

  const targetLoc = parseTargetLocation(parsed.targetRoot as string);
  const { backupReal, manifest, backupId } = verifyBackupSafe(
    parsed.backupPath as string,
    expectedProjectId,
    expectedManifestHash,
  );

  if (pathsOverlap(targetLoc.targetReal, backupReal)) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", "targetRoot cannot overlap backupPath");
  }
  if (manifest.sourceRoot && pathsOverlap(targetLoc.targetReal, manifest.sourceRoot)) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", "targetRoot cannot overlap backup sourceRoot");
  }

  const tracker: CostTracker = { copiedBytes: 0, hashedBytes: 0, scannedFiles: 0 };
  const requestFingerprint = buildRestoreRequestFingerprint({
    expectedProjectId,
    expectedManifestHash,
    backupId,
    targetReal: targetLoc.targetReal,
  });

  const keyHash = pendingKey(operationId);
  const pendingPath = join(targetLoc.parentReal, `.pa-restore-${keyHash}.pending.json`);
  const claimLockPath = join(targetLoc.parentReal, `.pa-restore-${keyHash}.claim.sqlite`);
  const stagePath = join(targetLoc.parentReal, `.pa-restore-${keyHash}.stage`);

  if (fs.existsSync(pendingPath)) {
    const existingPending = readPendingRecord(pendingPath);
    if (
      existingPending.projectId !== expectedProjectId ||
      existingPending.operationId !== operationId ||
      existingPending.requestFingerprint !== requestFingerprint
    ) {
      throw new WorkspaceRestoreError("REQUEST_CONFLICT", `operationId '${operationId}' conflicts with existing pending restore`);
    }
    if (isPendingOwnerAlive(existingPending) || isRecoveryLockAlive(claimLockPath)) {
      throw new WorkspaceRestoreError("RESOURCE_BUSY", `restore operation '${operationId}' is already in progress`);
    }
    throw new WorkspaceRestoreError(
      "RECOVERY_REQUIRED",
      `restore operation '${operationId}' was interrupted at stage '${existingPending.stage}' and requires recoverRestore`,
    );
  }
  if (isRecoveryLockAlive(claimLockPath)) {
    throw new WorkspaceRestoreError("RESOURCE_BUSY", `restore operation '${operationId}' is already in progress`);
  }

  const idempotent = checkExistingTarget(
    targetLoc.targetReal,
    operationId,
    expectedProjectId,
    backupId,
    expectedManifestHash,
  );
  if (idempotent) {
    const cost = makeCostReceipt("create", expectedProjectId, operationId, idempotent.restoreId, backupId, tracker, startedMs);
    parsedOptions.onCost?.(cost);
    return idempotent;
  }

  checkOtherPendingConflicts(targetLoc.parentReal, targetLoc.targetReal, pendingPath);

  if (fs.existsSync(stagePath)) {
    throw new WorkspaceRestoreError("RECOVERY_REQUIRED", `leftover restore stage exists for '${operationId}'`);
  }

  const restoreId = `rst-${randomUUID()}`;
  const ownerToken = randomUUID();
  const createdAt = now();
  activeInProcessOwners.add(ownerToken);
  let claimLock: RecoveryClaimLock | null = null;

  try {
    claimLock = acquireRecoveryLock(claimLockPath, ownerToken, operationId);
    let pending: PendingRestoreRecord = {
      schemaVersion: 1,
      formatVersion: 1,
      stage: "pending_claimed",
      restoreId,
      backupId,
      projectId: expectedProjectId,
      operationId,
      requestFingerprint,
      backupPath: backupReal,
      expectedManifestHash,
      sourceRoot: manifest.sourceRoot,
      targetRoot: targetLoc.targetReal,
      parentIdentity: targetLoc.parentIdentity,
      stageIdentity: null,
      ownerPid: process.pid,
      ownerToken,
      counts: { ...manifest.counts },
      rebound: null,
      reboundDigests: null,
      claimGeneration: 1,
      completedAt: null,
      createdAt,
      updatedAt: createdAt,
    };
    try {
      writeExclusiveFile(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST" && fs.existsSync(pendingPath)) {
        const raced = readPendingRecord(pendingPath);
        if (
          raced.projectId !== expectedProjectId ||
          raced.operationId !== operationId ||
          raced.requestFingerprint !== requestFingerprint
        ) {
          throw new WorkspaceRestoreError("REQUEST_CONFLICT", `operationId '${operationId}' conflicts with existing pending restore`);
        }
        if (isPendingOwnerAlive(raced)) {
          throw new WorkspaceRestoreError("RESOURCE_BUSY", `restore operation '${operationId}' is already in progress`);
        }
        throw new WorkspaceRestoreError("RECOVERY_REQUIRED", `restore operation '${operationId}' requires recoverRestore`);
      }
      throw error;
    }

    fs.mkdirSync(stagePath, { recursive: false });
    const stageIdentity = getRootIdentity(stagePath);
    assertPendingStillOwned(pendingPath, ownerToken, operationId);
    pending = {
      ...pending,
      stageIdentity,
      updatedAt: now(),
    };
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));

    copyPayloadsToStage(backupReal, manifest, stagePath, tracker);
    assertStageIntact(stagePath, stageIdentity);
    assertPendingStillOwned(pendingPath, ownerToken, operationId);
    pending = {
      ...pending,
      stage: "payload_copied",
      updatedAt: now(),
    };
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));
    parsedOptions.onStage?.("payload_copied");

    assertStageIntact(stagePath, stageIdentity);
    assertPendingStillOwned(pendingPath, ownerToken, operationId);
    const { rebound, reboundDigests, completedAt } = rebindStageState({
      stagePath,
      targetReal: targetLoc.targetReal,
      expectedProjectId,
      restoreId,
      backupId,
      backupDbSha256: manifest.database.sha256,
      manifestHash: expectedManifestHash,
      operationId,
      sourceRoot: manifest.sourceRoot,
      counts: manifest.counts,
      tracker,
    });
    assertStageIntact(stagePath, stageIdentity);
    assertPendingStillOwned(pendingPath, ownerToken, operationId);
    pending = {
      ...pending,
      stage: "state_rebound",
      rebound,
      reboundDigests,
      completedAt,
      updatedAt: now(),
    };
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));
    parsedOptions.onStage?.("state_rebound");

    assertPendingStillOwned(pendingPath, ownerToken, operationId);
    assertStageIntact(stagePath, stageIdentity);
    verifyRestoredContentIntegrity({
      rootDir: stagePath,
      backupReal,
      manifest,
      stage: "state_rebound",
      pending,
      expectedTargetReal: targetLoc.targetReal,
      tracker,
    });
    if (!identitiesEqual(getRootIdentity(targetLoc.parentReal), targetLoc.parentIdentity)) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "target parent directory identity changed before publish");
    }
    if (fs.existsSync(targetLoc.targetReal)) {
      throw new WorkspaceRestoreError("REQUEST_CONFLICT", "targetRoot appeared concurrently before publish");
    }
    fs.renameSync(stagePath, targetLoc.targetReal);
    if (!identitiesEqual(getRootIdentity(targetLoc.targetReal), stageIdentity)) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "published restore directory identity disagrees with stage");
    }

    assertPendingStillOwned(pendingPath, ownerToken, operationId);
    pending = {
      ...pending,
      stage: "published",
      updatedAt: now(),
    };
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));
    parsedOptions.onStage?.("published");

    assertPendingStillOwned(pendingPath, ownerToken, operationId);
    verifyRestoredContentIntegrity({
      rootDir: targetLoc.targetReal,
      backupReal,
      manifest,
      stage: "published",
      pending,
      expectedTargetReal: targetLoc.targetReal,
      tracker,
    });
    fs.unlinkSync(pendingPath);
    const cost = makeCostReceipt("create", expectedProjectId, operationId, restoreId, backupId, tracker, startedMs);
    parsedOptions.onCost?.(cost);
    return buildResult(pending);
  } finally {
    claimLock?.cleanupIfNoPending(pendingPath);
    activeInProcessOwners.delete(ownerToken);
  }
}

export function recoverRestore(request: RestoreRequest, options?: RestoreOptions): RestoreResult {
  const startedMs = Date.now();
  const parsed = assertExactKeys(
    request,
    ["operationId", "backupPath", "expectedProjectId", "expectedManifestHash", "targetRoot"],
    "recoverRestore request",
  );
  const operationId = assertStrictId(parsed.operationId, "operationId");
  const expectedProjectId = assertStrictId(parsed.expectedProjectId, "expectedProjectId");
  const expectedManifestHash = assertManifestHash(parsed.expectedManifestHash);
  const parsedOptions = parseOptions(options);

  const targetLoc = parseTargetLocation(parsed.targetRoot as string);
  const { backupReal, manifest, backupId } = verifyBackupSafe(
    parsed.backupPath as string,
    expectedProjectId,
    expectedManifestHash,
  );

  if (pathsOverlap(targetLoc.targetReal, backupReal)) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", "targetRoot cannot overlap backupPath");
  }
  if (manifest.sourceRoot && pathsOverlap(targetLoc.targetReal, manifest.sourceRoot)) {
    throw new WorkspaceRestoreError("PATH_UNSAFE", "targetRoot cannot overlap backup sourceRoot");
  }

  const tracker: CostTracker = { copiedBytes: 0, hashedBytes: 0, scannedFiles: 0 };
  const requestFingerprint = buildRestoreRequestFingerprint({
    expectedProjectId,
    expectedManifestHash,
    backupId,
    targetReal: targetLoc.targetReal,
  });

  const keyHash = pendingKey(operationId);
  const pendingPath = join(targetLoc.parentReal, `.pa-restore-${keyHash}.pending.json`);
  const claimLockPath = join(targetLoc.parentReal, `.pa-restore-${keyHash}.claim.sqlite`);
  const stagePath = join(targetLoc.parentReal, `.pa-restore-${keyHash}.stage`);

  if (!fs.existsSync(pendingPath)) {
    const completed = checkExistingTarget(
      targetLoc.targetReal,
      operationId,
      expectedProjectId,
      backupId,
      expectedManifestHash,
    );
    if (completed) {
      const cost = makeCostReceipt("recover", expectedProjectId, operationId, completed.restoreId, backupId, tracker, startedMs);
      parsedOptions.onCost?.(cost);
      return completed;
    }
    if (isRecoveryLockAlive(claimLockPath)) {
      throw new WorkspaceRestoreError("RESOURCE_BUSY", `restore operation '${operationId}' is currently held by an active caller`);
    }
    throw new WorkspaceRestoreError("NOT_FOUND", `no pending or completed restore found for operationId '${operationId}'`);
  }

  const claimToken = randomUUID();
  activeInProcessOwners.add(claimToken);
  let claimLock: RecoveryClaimLock | null = null;
  try {
    claimLock = acquireRecoveryLock(claimLockPath, claimToken, operationId);

    if (!fs.existsSync(pendingPath)) {
      const completed = checkExistingTarget(
        targetLoc.targetReal,
        operationId,
        expectedProjectId,
        backupId,
        expectedManifestHash,
      );
      if (completed) {
        const cost = makeCostReceipt("recover", expectedProjectId, operationId, completed.restoreId, backupId, tracker, startedMs);
        parsedOptions.onCost?.(cost);
        return completed;
      }
      throw new WorkspaceRestoreError("NOT_FOUND", `no pending or completed restore found for operationId '${operationId}'`);
    }

    let pending = readPendingRecord(pendingPath);
    if (
      pending.projectId !== expectedProjectId ||
      pending.operationId !== operationId ||
      pending.backupId !== backupId ||
      pending.expectedManifestHash !== expectedManifestHash ||
      pending.requestFingerprint !== requestFingerprint
    ) {
      throw new WorkspaceRestoreError("REQUEST_CONFLICT", `recoverRestore parameters disagree with pending operation '${operationId}'`);
    }
    if (!identitiesEqual(targetLoc.parentIdentity, pending.parentIdentity)) {
      throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "target parent directory identity disagrees with pending restore");
    }
    if (isPendingOwnerAlive(pending)) {
      throw new WorkspaceRestoreError("RESOURCE_BUSY", `restore operation '${operationId}' is currently held by an active caller`);
    }

    // Validate stage/target/content/db preconditions BEFORE rewriting pendingPath so
    // rejected recovery attempts leave on-disk state completely untouched.
    if (pending.stage === "published") {
      if (!fs.existsSync(targetLoc.targetReal) || !identitiesEqual(getRootIdentity(targetLoc.targetReal), pending.stageIdentity)) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "published restore target missing or identity changed");
      }
      verifyRestoredContentIntegrity({
        rootDir: targetLoc.targetReal,
        backupReal,
        manifest,
        stage: "published",
        pending,
        expectedTargetReal: targetLoc.targetReal,
        tracker,
      });
    } else if (pending.stage === "state_rebound") {
      if (fs.existsSync(targetLoc.targetReal)) {
        if (!identitiesEqual(getRootIdentity(targetLoc.targetReal), pending.stageIdentity)) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "targetRoot exists and disagrees with pending stageIdentity");
        }
        verifyRestoredContentIntegrity({
          rootDir: targetLoc.targetReal,
          backupReal,
          manifest,
          stage: "state_rebound",
          pending,
          expectedTargetReal: targetLoc.targetReal,
          tracker,
        });
      } else {
        assertStageIntact(stagePath, pending.stageIdentity!);
        verifyRestoredContentIntegrity({
          rootDir: stagePath,
          backupReal,
          manifest,
          stage: "state_rebound",
          pending,
          expectedTargetReal: targetLoc.targetReal,
          tracker,
        });
      }
    } else if (pending.stage === "payload_copied") {
      if (fs.existsSync(targetLoc.targetReal)) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "targetRoot exists unexpectedly before state_rebound");
      }
      assertStageIntact(stagePath, pending.stageIdentity!);
      verifyRestoredContentIntegrity({
        rootDir: stagePath,
        backupReal,
        manifest,
        stage: "payload_copied",
        pending,
        expectedTargetReal: targetLoc.targetReal,
        tracker,
      });
    } else if (pending.stage === "pending_claimed") {
      if (fs.existsSync(targetLoc.targetReal)) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "targetRoot exists unexpectedly during pending_claimed");
      }
      if (fs.existsSync(stagePath)) {
        if (!pending.stageIdentity) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "leftover restore stage missing recorded stageIdentity");
        }
        assertStageIntact(stagePath, pending.stageIdentity);
      }
    }

    const nextGeneration =
      (typeof pending.claimGeneration === "number" && Number.isSafeInteger(pending.claimGeneration) && pending.claimGeneration >= 0
        ? pending.claimGeneration
        : 0) + 1;
    pending = {
      ...pending,
      ownerPid: process.pid,
      ownerToken: claimToken,
      claimGeneration: nextGeneration,
      updatedAt: now(),
    };
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));

    if (pending.stage === "published") {
      if (!fs.existsSync(targetLoc.targetReal) || !identitiesEqual(getRootIdentity(targetLoc.targetReal), pending.stageIdentity)) {
        throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "published restore target missing or identity changed");
      }
      assertPendingStillOwned(pendingPath, claimToken, operationId, nextGeneration);
      verifyRestoredContentIntegrity({
        rootDir: targetLoc.targetReal,
        backupReal,
        manifest,
        stage: "published",
        pending,
        expectedTargetReal: targetLoc.targetReal,
        tracker,
      });
      fs.unlinkSync(pendingPath);
      const cost = makeCostReceipt("recover", expectedProjectId, operationId, pending.restoreId, backupId, tracker, startedMs);
      parsedOptions.onCost?.(cost);
      return buildResult(pending);
    }

    if (pending.stage === "pending_claimed") {
      if (!fs.existsSync(stagePath)) {
        fs.mkdirSync(stagePath, { recursive: false });
        assertPendingStillOwned(pendingPath, claimToken, operationId, nextGeneration);
        pending = {
          ...pending,
          stageIdentity: getRootIdentity(stagePath),
        };
      } else {
        assertStageIntact(stagePath, pending.stageIdentity!);
      }
      copyPayloadsToStage(backupReal, manifest, stagePath, tracker);
      assertStageIntact(stagePath, pending.stageIdentity!);
      assertPendingStillOwned(pendingPath, claimToken, operationId, nextGeneration);
      pending = {
        ...pending,
        stage: "payload_copied",
        updatedAt: now(),
      };
      atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));
      parsedOptions.onStage?.("payload_copied");
    }

    if (pending.stage === "payload_copied") {
      assertStageIntact(stagePath, pending.stageIdentity!);
      assertPendingStillOwned(pendingPath, claimToken, operationId, nextGeneration);
      verifyRestoredContentIntegrity({
        rootDir: stagePath,
        backupReal,
        manifest,
        stage: "payload_copied",
        pending,
        expectedTargetReal: targetLoc.targetReal,
        tracker,
      });
      const { rebound, reboundDigests, completedAt } = rebindStageState({
        stagePath,
        targetReal: targetLoc.targetReal,
        expectedProjectId,
        restoreId: pending.restoreId,
        backupId,
        backupDbSha256: manifest.database.sha256,
        manifestHash: expectedManifestHash,
        operationId,
        sourceRoot: manifest.sourceRoot,
        counts: manifest.counts,
        tracker,
      });
      assertStageIntact(stagePath, pending.stageIdentity!);
      assertPendingStillOwned(pendingPath, claimToken, operationId, nextGeneration);
      pending = {
        ...pending,
        stage: "state_rebound",
        rebound,
        reboundDigests,
        completedAt,
        updatedAt: now(),
      };
      atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));
      parsedOptions.onStage?.("state_rebound");
    }

    if (pending.stage === "state_rebound") {
      if (fs.existsSync(targetLoc.targetReal)) {
        if (!identitiesEqual(getRootIdentity(targetLoc.targetReal), pending.stageIdentity)) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "targetRoot exists and disagrees with pending stageIdentity");
        }
        verifyRestoredContentIntegrity({
          rootDir: targetLoc.targetReal,
          backupReal,
          manifest,
          stage: "state_rebound",
          pending,
          expectedTargetReal: targetLoc.targetReal,
          tracker,
        });
      } else {
        assertStageIntact(stagePath, pending.stageIdentity!);
        verifyRestoredContentIntegrity({
          rootDir: stagePath,
          backupReal,
          manifest,
          stage: "state_rebound",
          pending,
          expectedTargetReal: targetLoc.targetReal,
          tracker,
        });
        fs.renameSync(stagePath, targetLoc.targetReal);
        if (!identitiesEqual(getRootIdentity(targetLoc.targetReal), pending.stageIdentity)) {
          throw new WorkspaceRestoreError("IDENTITY_MISMATCH", "published restore target identity disagrees with stage");
        }
      }
      assertPendingStillOwned(pendingPath, claimToken, operationId, nextGeneration);
      pending = {
        ...pending,
        stage: "published",
        updatedAt: now(),
      };
      atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(pending, null, 2)}\n`, "utf8"));
      parsedOptions.onStage?.("published");
    }

    assertPendingStillOwned(pendingPath, claimToken, operationId, nextGeneration);
    verifyRestoredContentIntegrity({
      rootDir: targetLoc.targetReal,
      backupReal,
      manifest,
      stage: "published",
      pending,
      expectedTargetReal: targetLoc.targetReal,
      tracker,
    });
    fs.unlinkSync(pendingPath);
    const cost = makeCostReceipt("recover", expectedProjectId, operationId, pending.restoreId, backupId, tracker, startedMs);
    parsedOptions.onCost?.(cost);
    return buildResult(pending);
  } finally {
    claimLock?.cleanupIfNoPending(pendingPath);
    activeInProcessOwners.delete(claimToken);
  }
}
