import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertContained, type WorkspaceStore } from "../workspace/project-store.ts";
import { inspectProjectLeaseStrict } from "../workspace/write-lease.ts";
import {
  assertBoundedString,
  assertWorkspaceValid,
  captureRootIdentity,
  CLEANUP_PENDING_KEY_PREFIX,
  CLEANUP_PLAN_KEY_PREFIX,
  CLEANUP_RESULT_KEY_PREFIX,
  inspectControlledPathSafety,
  markResourceCleanedInTx,
  readAllStoredResources,
  readStoredResource,
  ResourceError,
  ResourceStore,
  sameRootIdentity,
  sha256Text,
  toPublicResource,
  validateControlledPathSyntax,
  type CleanedSummaryRef,
  type ResourceRecord,
  type RootIdentity,
  type StoredResourceRecord,
} from "./resource-store.ts";
import {
  parseCanonicalSummaryPayload,
  RoundSummaryError,
  RoundSummaryStore,
  upsertSpaceCleanupChangesSection,
  type SummaryResultOutcome,
} from "./round-summary.ts";
import { inspectStorage, type StorageSnapshot } from "./storage-preview.ts";

export type SpaceManagerErrorCode =
  | "INVALID_INPUT"
  | "PATH_UNSAFE"
  | "NOT_FOUND"
  | "IDENTITY_MISMATCH"
  | "REQUEST_CONFLICT"
  | "STALE_VERSION"
  | "RESOURCE_BUSY"
  | "RECOVERY_REQUIRED"
  | "READ_ONLY_RESTORE"
  | "CLOSURE_REQUIRED"
  | "PLAN_STALE";

export class SpaceManagerError extends Error {
  readonly code: SpaceManagerErrorCode;

  constructor(code: SpaceManagerErrorCode, message: string) {
    super(message);
    this.name = "SpaceManagerError";
    this.code = code;
  }
}

export type SpaceCleanupStage =
  | "claim_persisted"
  | "target_quarantined"
  | "target_removed"
  | "result_persisted"
  | "summary_replaced";

export interface RoundLifecycleSnapshot {
  projectId: string;
  taskId: string;
  roundId: string;
  version: number;
  verdict: SummaryResultOutcome;
  permission: "closed" | "active" | "suspended" | "unknown";
  adoption: "applied" | "discarded" | "not_applicable" | "pending" | "unknown";
  summary: {
    roundId?: string;
    version: number;
    path: string;
    contentHash: string;
  };
  activeInputs: Array<string | { resourceId?: string; path?: string }>;
  unresolvedPins: Array<string | { resourceId?: string; path?: string }>;
  releasableConsumerIds: string[];
}

export interface LifecycleProvider {
  readRound(q: {
    projectId: string;
    taskId: string;
    roundId: string;
  }): RoundLifecycleSnapshot | null | Promise<RoundLifecycleSnapshot | null>;
}

export interface SpaceManagerOptions {
  lifecycle?: LifecycleProvider;
  onStage?: (
    stage: SpaceCleanupStage,
    detail: { operationId: string; planId?: string; resourceId?: string },
  ) => void | Promise<void>;
}

export interface ReleaseConsumerRequest {
  projectId: string;
  operationId: string;
  resourceId: string;
  consumerId: string;
  expectedLifecycleVersion: number;
}

export interface PlanCleanupRequest {
  projectId: string;
  operationId: string;
  resourceIds: string[];
}

export interface ExecuteCleanupRequest {
  projectId: string;
  operationId: string;
  planId: string;
  expectedPlanHash: string;
  confirmed: boolean;
}

export interface CleanupPlanTarget {
  resourceId: string;
  path: string;
  kind: ResourceRecord["kind"];
  producerId: string;
  taskId: string;
  roundId: string;
  logicalBytes: number;
  coveredResourceIds: string[];
  rootIdentity: RootIdentity | null;
  treeHash: string;
}

export interface CleanupBlockedTarget {
  resourceId: string;
  path: string;
  reasons: string[];
}

export interface CleanupSummaryBinding {
  projectId: string;
  taskId: string;
  roundId: string;
  baseVersion: number;
  basePath: string;
  baseContentHash: string;
  lifecycleVersion: number;
}

export interface CleanupPlanResult {
  planId: string;
  planHash: string;
  projectId: string;
  operationId: string;
  status: "ready" | "blocked";
  targets: CleanupPlanTarget[];
  blocked: CleanupBlockedTarget[];
  summaryBindings: CleanupSummaryBinding[];
  cost: {
    logicalReclaimableBytes: number;
    allocatedReclaimableBytes: null;
    targetCount: number;
    coveredResourceCount: number;
  };
  createdAt: string;
}

export interface RemainingCleanupTarget {
  resourceId: string;
  path: string;
  reasons: string[];
  nextTrigger: string;
  code: string;
  message: string;
}

export interface CleanupExecutionResult {
  status: "cleaned" | "partial" | "blocked";
  operationId: string;
  planId: string;
  projectId: string;
  cleanedResourceIds: string[];
  remaining: RemainingCleanupTarget[];
  summaryBindings: CleanedSummaryRef[];
  cost: {
    logicalDeletedBytes: number;
    allocatedDeletedBytes: null;
  };
}

export interface SpaceOperationSummary {
  operationId: string;
  planId: string;
  projectId: string;
  expectedPlanHash: string;
  status: "pending" | "cleaned" | "partial" | "blocked";
  recoverable: boolean;
  cleanedResourceIds: string[];
  remaining: RemainingCleanupTarget[];
  summaryBindings: CleanedSummaryRef[];
  updatedAt: string;
}

interface StoredPlanRecord extends CleanupPlanResult {
  schemaVersion: 1;
  requestFingerprint: string;
}

interface ApprovedTreeEntry {
  rel: string;
  kind: "f" | "d";
  size: number;
  ino: string;
  mtimeNs: string;
}

interface DeletionProgressRecord {
  active: boolean;
  intentRel: string | null;
  deletedRels: string[];
}

interface StoredPendingTarget {
  resourceId: string;
  path: string;
  kind: ResourceRecord["kind"];
  producerId: string;
  taskId: string;
  roundId: string;
  logicalBytes: number;
  coveredResourceIds: string[];
  rootIdentity: RootIdentity | null;
  treeHash: string;
  quarantineRel: string;
  stage: "claimed" | "quarantined" | "removed";
  approvedEntries: ApprovedTreeEntry[];
  deletionProgress: DeletionProgressRecord;
}

interface StoredPendingCleanup {
  schemaVersion: 1;
  operationId: string;
  planId: string;
  planHash: string;
  projectId: string;
  requestFingerprint: string;
  quarantineRootRel: string;
  targets: StoredPendingTarget[];
  summaryBindings: CleanupSummaryBinding[];
  resyncedSummaryVersions: Record<string, number>;
  cleanedResourceIds: string[];
  remaining: RemainingCleanupTarget[];
  startedAt: string;
  updatedAt: string;
}

interface StoredCleanupResult {
  schemaVersion: 1;
  operationId: string;
  planId: string;
  planHash: string;
  projectId: string;
  status: "cleaned" | "partial" | "blocked";
  cleanedResourceIds: string[];
  remaining: RemainingCleanupTarget[];
  summaryBindings: CleanedSummaryRef[];
  cost: {
    logicalDeletedBytes: number;
    allocatedDeletedBytes: null;
  };
  completedAt: string;
}

const VALID_SPACE_CODES = new Set<string>([
  "INVALID_INPUT",
  "PATH_UNSAFE",
  "NOT_FOUND",
  "IDENTITY_MISMATCH",
  "REQUEST_CONFLICT",
  "STALE_VERSION",
  "RESOURCE_BUSY",
  "RECOVERY_REQUIRED",
  "READ_ONLY_RESTORE",
  "CLOSURE_REQUIRED",
  "PLAN_STALE",
]);

const BUSY_BACKOFF_MS = [10, 20, 40, 80, 120];
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const activeInProcessCleanupLocks = new Map<string, string>();
const LOCK_DB_FILENAME = ".cleanup-claim.sqlite";
const QUARANTINE_DIR_NAME = ".cleanup-quarantine";
const BUSY_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "EMFILE", "ENFILE"]);

function now(): string {
  return new Date().toISOString();
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertExactKeys(
  obj: unknown,
  requiredKeys: readonly string[],
  label: string,
): asserts obj is Record<string, unknown> {
  if (!isPlainObject(obj)) {
    throw new SpaceManagerError("INVALID_INPUT", `${label} must be a plain object`);
  }
  const allowed = new Set(requiredKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new SpaceManagerError("INVALID_INPUT", `unexpected field '${key}' in ${label}`);
    }
  }
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new SpaceManagerError("INVALID_INPUT", `missing field '${key}' in ${label}`);
    }
  }
}

function assertStrictId(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new SpaceManagerError("INVALID_INPUT", `${field} must be a string`);
  }
  const s = assertBoundedString(value, field, 128);
  if (s.includes("/") || s.includes("\\") || s.includes("..") || /^[A-Za-z]:/.test(s)) {
    throw new SpaceManagerError("PATH_UNSAFE", `${field} contains unsafe path characters`);
  }
  return s;
}

function normalizeError(error: unknown): SpaceManagerError {
  if (error instanceof SpaceManagerError) {
    return error;
  }
  if (error instanceof ResourceError || error instanceof RoundSummaryError) {
    return new SpaceManagerError(error.code as SpaceManagerErrorCode, error.message);
  }
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof code === "string") {
    if (VALID_SPACE_CODES.has(code)) {
      return new SpaceManagerError(code as SpaceManagerErrorCode, message);
    }
    if (code === "LEASE_HELD" || code === "LEASE_MISMATCH") {
      return new SpaceManagerError("RESOURCE_BUSY", message);
    }
    if (code === "INCOMPLETE" || code === "SOURCE_CHANGED") {
      return new SpaceManagerError("REQUEST_CONFLICT", message);
    }
    if (code === "SQLITE_BUSY" || (code === "ERR_SQLITE_ERROR" && /database is locked|busy/i.test(message))) {
      return new SpaceManagerError("RESOURCE_BUSY", message);
    }
  }
  return new SpaceManagerError("INVALID_INPUT", message);
}

function isBusySqliteError(error: unknown): boolean {
  const err = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  const message = typeof err?.message === "string" ? err.message : "";
  return (
    code === "SQLITE_BUSY" ||
    (code === "ERR_SQLITE_ERROR" && /database is locked|busy/i.test(message)) ||
    /database is locked|SQLITE_BUSY/i.test(message)
  );
}

function runWriteTransaction<T>(workspace: WorkspaceStore, fn: () => T): T {
  const db = workspace.db as WorkspaceStore["db"] & { isTransaction?: boolean };
  const nested = Boolean(db.isTransaction);
  if (nested) {
    const sp = `pa_sp_${randomUUID().replace(/-/g, "")}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        /* ignore rollback failure */
      }
      if (isBusySqliteError(error)) {
        throw new SpaceManagerError("RESOURCE_BUSY", "database busy during cleanup operation");
      }
      throw normalizeError(error);
    }
  }

  for (let attempt = 0; attempt <= BUSY_BACKOFF_MS.length; attempt += 1) {
    let begun = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      begun = true;
      const result = fn();
      db.exec("COMMIT");
      begun = false;
      return result;
    } catch (error) {
      if (begun) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* already rolled back */
        }
      }
      if (isBusySqliteError(error)) {
        if (attempt < BUSY_BACKOFF_MS.length) {
          Atomics.wait(sleepBuf, 0, 0, BUSY_BACKOFF_MS[attempt]);
          continue;
        }
        throw new SpaceManagerError("RESOURCE_BUSY", "cleanup transaction timed out waiting for database lock");
      }
      throw normalizeError(error);
    }
  }

  throw new SpaceManagerError("RESOURCE_BUSY", "cleanup transaction exceeded busy retries");
}

function upsertInternalJson(workspace: WorkspaceStore, key: string, fingerprint: string, value: unknown): void {
  workspace.db
    .prepare(
      "INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result = excluded.result",
    )
    .run(key, fingerprint, JSON.stringify(value));
}

function readInternalRow(workspace: WorkspaceStore, key: string): { key: string; fingerprint: string; result: string } | null {
  const row = workspace.db
    .prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?")
    .get(key) as { key?: unknown; fingerprint?: unknown; result?: unknown } | undefined;
  if (!row) return null;
  if (typeof row.key !== "string" || typeof row.fingerprint !== "string" || typeof row.result !== "string") {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `corrupt internal cleanup row '${key}'`);
  }
  return { key: row.key, fingerprint: row.fingerprint, result: row.result };
}

function parseJsonStrict(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `${label} has corrupt JSON`);
  }
  if (!isPlainObject(parsed)) {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `${label} must be a JSON object`);
  }
  return parsed;
}

function parsePlanRecord(workspace: WorkspaceStore, row: { key: string; fingerprint: string; result: string }): StoredPlanRecord {
  const raw = parseJsonStrict(row.result, `cleanup plan '${row.key}'`);
  const keyPlanId = row.key.slice(CLEANUP_PLAN_KEY_PREFIX.length);
  if (
    raw.schemaVersion !== 1 ||
    raw.planId !== keyPlanId ||
    raw.projectId !== workspace.projectId ||
    typeof raw.planHash !== "string" ||
    raw.planHash !== row.fingerprint ||
    typeof raw.operationId !== "string" ||
    raw.operationId.length === 0 ||
    (raw.status !== "ready" && raw.status !== "blocked") ||
    !Array.isArray(raw.targets) ||
    !Array.isArray(raw.blocked) ||
    !Array.isArray(raw.summaryBindings) ||
    !isPlainObject(raw.cost)
  ) {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup plan '${keyPlanId}' failed strict validation`);
  }
  return raw as unknown as StoredPlanRecord;
}

const HEX64_RE = /^[a-f0-9]{64}$/;
const UINT_STR_RE = /^[0-9]+$/;

function computeCleanupResultFingerprint(result: StoredCleanupResult): string {
  return sha256Text(
    stableJson({
      schemaVersion: result.schemaVersion,
      operationId: result.operationId,
      planId: result.planId,
      planHash: result.planHash,
      projectId: result.projectId,
      status: result.status,
      cleanedResourceIds: result.cleanedResourceIds,
      remaining: result.remaining,
      summaryBindings: result.summaryBindings,
      cost: result.cost,
      completedAt: result.completedAt,
    }),
  );
}

function parsePendingRecord(workspace: WorkspaceStore, row: { key: string; fingerprint: string; result: string }): StoredPendingCleanup {
  const raw = parseJsonStrict(row.result, `cleanup pending '${row.key}'`);
  const keyOpId = row.key.slice(CLEANUP_PENDING_KEY_PREFIX.length);
  if (
    raw.schemaVersion !== 1 ||
    raw.operationId !== keyOpId ||
    raw.projectId !== workspace.projectId ||
    typeof raw.planId !== "string" ||
    raw.planId.length === 0 ||
    typeof raw.planHash !== "string" ||
    !HEX64_RE.test(raw.planHash) ||
    typeof raw.quarantineRootRel !== "string" ||
    !raw.quarantineRootRel.startsWith(`${QUARANTINE_DIR_NAME}/`) ||
    !Array.isArray(raw.targets) ||
    !Array.isArray(raw.summaryBindings) ||
    !isPlainObject(raw.resyncedSummaryVersions) ||
    !Array.isArray(raw.cleanedResourceIds) ||
    !Array.isArray(raw.remaining)
  ) {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup pending '${keyOpId}' failed strict validation`);
  }
  for (const t of raw.targets) {
    if (
      !isPlainObject(t) ||
      typeof t.resourceId !== "string" ||
      typeof t.path !== "string" ||
      typeof t.quarantineRel !== "string" ||
      !t.quarantineRel.startsWith(`${raw.quarantineRootRel}/`) ||
      (t.stage !== "claimed" && t.stage !== "quarantined" && t.stage !== "removed") ||
      typeof t.treeHash !== "string" ||
      !HEX64_RE.test(t.treeHash) ||
      !isPlainObject(t.rootIdentity) ||
      !Array.isArray(t.approvedEntries) ||
      t.approvedEntries.length === 0 ||
      !isPlainObject(t.deletionProgress) ||
      typeof t.deletionProgress.active !== "boolean" ||
      (t.deletionProgress.intentRel !== null && typeof t.deletionProgress.intentRel !== "string") ||
      !Array.isArray(t.deletionProgress.deletedRels)
    ) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup pending '${keyOpId}' target entry failed strict validation`);
    }
    const approvedRelSet = new Set<string>();
    for (const entry of t.approvedEntries) {
      if (
        !isPlainObject(entry) ||
        typeof entry.rel !== "string" ||
        entry.rel.length === 0 ||
        (entry.kind !== "f" && entry.kind !== "d") ||
        typeof entry.size !== "number" ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        typeof entry.ino !== "string" ||
        !UINT_STR_RE.test(entry.ino) ||
        typeof entry.mtimeNs !== "string" ||
        !UINT_STR_RE.test(entry.mtimeNs) ||
        approvedRelSet.has(entry.rel)
      ) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup pending '${keyOpId}' approved entry failed strict validation`);
      }
      approvedRelSet.add(entry.rel);
    }
    if (!approvedRelSet.has(".")) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup pending '${keyOpId}' approved entries must include '.'`);
    }
    const deletedSet = new Set<string>();
    for (const rel of t.deletionProgress.deletedRels) {
      if (typeof rel !== "string" || !approvedRelSet.has(rel) || deletedSet.has(rel)) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup pending '${keyOpId}' deletion progress failed strict validation`);
      }
      deletedSet.add(rel);
    }
    if (deletedSet.has(".") && t.approvedEntries.some((entry) => entry.rel !== "." && !deletedSet.has(entry.rel))) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup pending '${keyOpId}' deletion progress recorded root deletion with incomplete children`);
    }
    if (
      t.deletionProgress.intentRel !== null &&
      (!approvedRelSet.has(t.deletionProgress.intentRel) || deletedSet.has(t.deletionProgress.intentRel))
    ) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup pending '${keyOpId}' deletion intent failed strict validation`);
    }
    if (!t.deletionProgress.active && (t.deletionProgress.intentRel !== null || deletedSet.size > 0)) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup pending '${keyOpId}' inactive deletion progress must be empty`);
    }
  }
  return raw as unknown as StoredPendingCleanup;
}

function parseResultRecord(workspace: WorkspaceStore, row: { key: string; fingerprint: string; result: string }): StoredCleanupResult {
  const raw = parseJsonStrict(row.result, `cleanup result '${row.key}'`);
  const keyOpId = row.key.slice(CLEANUP_RESULT_KEY_PREFIX.length);
  if (
    raw.schemaVersion !== 1 ||
    raw.operationId !== keyOpId ||
    raw.projectId !== workspace.projectId ||
    typeof raw.planId !== "string" ||
    raw.planId.length === 0 ||
    typeof raw.planHash !== "string" ||
    !HEX64_RE.test(raw.planHash) ||
    (raw.status !== "cleaned" && raw.status !== "partial" && raw.status !== "blocked") ||
    !Array.isArray(raw.cleanedResourceIds) ||
    !Array.isArray(raw.remaining) ||
    !Array.isArray(raw.summaryBindings) ||
    !isPlainObject(raw.cost)
  ) {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup result '${keyOpId}' failed strict validation`);
  }
  const typed = raw as unknown as StoredCleanupResult;
  if (computeCleanupResultFingerprint(typed) !== row.fingerprint) {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `cleanup result '${keyOpId}' fingerprint mismatch`);
  }
  return typed;
}

function listAllCleanupPlans(workspace: WorkspaceStore): StoredPlanRecord[] {
  const rows = workspace.db
    .prepare("SELECT key, fingerprint, result FROM requests WHERE key LIKE ? ORDER BY key")
    .all(`${CLEANUP_PLAN_KEY_PREFIX}%`) as Array<{ key: string; fingerprint: string; result: string }>;
  return rows.map((row) => parsePlanRecord(workspace, row));
}

function listAllPendingCleanups(workspace: WorkspaceStore): StoredPendingCleanup[] {
  const rows = workspace.db
    .prepare("SELECT key, fingerprint, result FROM requests WHERE key LIKE ? ORDER BY key")
    .all(`${CLEANUP_PENDING_KEY_PREFIX}%`) as Array<{ key: string; fingerprint: string; result: string }>;
  return rows.map((row) => parsePendingRecord(workspace, row));
}

function listAllCleanupResults(workspace: WorkspaceStore): StoredCleanupResult[] {
  const rows = workspace.db
    .prepare("SELECT key, fingerprint, result FROM requests WHERE key LIKE ? ORDER BY key")
    .all(`${CLEANUP_RESULT_KEY_PREFIX}%`) as Array<{ key: string; fingerprint: string; result: string }>;
  return rows.map((row) => parseResultRecord(workspace, row));
}

function sameResourcePathOrChild(parentPath: string, candidatePath: string): boolean {
  return candidatePath === parentPath || candidatePath.startsWith(`${parentPath}/`);
}

function isSafeSummaryRelativePath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0") || /^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  const segs = relPath.split("/");
  return segs.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function normalizeMatchPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function validateLifecycleSnapshot(
  raw: RoundLifecycleSnapshot | null | undefined,
  expected: { projectId: string; taskId: string; roundId: string },
): RoundLifecycleSnapshot {
  if (!raw || !isPlainObject(raw)) {
    throw new SpaceManagerError("CLOSURE_REQUIRED", `round '${expected.roundId}' lifecycle state is unavailable`);
  }
  if (
    raw.projectId !== expected.projectId ||
    raw.taskId !== expected.taskId ||
    raw.roundId !== expected.roundId ||
    typeof raw.version !== "number" ||
    !Number.isSafeInteger(raw.version) ||
    raw.version < 1 ||
    (raw.verdict !== "verified" && raw.verdict !== "failed" && raw.verdict !== "unknown") ||
    (raw.permission !== "closed" &&
      raw.permission !== "active" &&
      raw.permission !== "suspended" &&
      raw.permission !== "unknown") ||
    (raw.adoption !== "applied" &&
      raw.adoption !== "discarded" &&
      raw.adoption !== "not_applicable" &&
      raw.adoption !== "pending" &&
      raw.adoption !== "unknown") ||
    !isPlainObject(raw.summary) ||
    (raw.summary.roundId !== undefined &&
      (typeof raw.summary.roundId !== "string" ||
        raw.summary.roundId.trim().length === 0 ||
        raw.summary.roundId.length > 128 ||
        raw.summary.roundId.includes("/") ||
        raw.summary.roundId.includes("\\") ||
        raw.summary.roundId.includes("..") ||
        /^[A-Za-z]:/.test(raw.summary.roundId) ||
        raw.summary.roundId.includes("\0"))) ||
    typeof raw.summary.version !== "number" ||
    !Number.isSafeInteger(raw.summary.version) ||
    raw.summary.version < 1 ||
    typeof raw.summary.path !== "string" ||
    !isSafeSummaryRelativePath(raw.summary.path) ||
    typeof raw.summary.contentHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(raw.summary.contentHash) ||
    !Array.isArray(raw.activeInputs) ||
    !Array.isArray(raw.unresolvedPins) ||
    !Array.isArray(raw.releasableConsumerIds)
  ) {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `round '${expected.roundId}' lifecycle snapshot is invalid`);
  }
  return raw;
}

function refMatchesResource(
  entry: unknown,
  resourceId: string,
  resourcePath: string,
): boolean {
  const normRes = normalizeMatchPath(resourcePath);
  if (typeof entry === "string") {
    if (entry === resourceId || entry === resourcePath) return true;
    const normEntry = normalizeMatchPath(entry);
    return Boolean(normEntry) && (sameResourcePathOrChild(normEntry, normRes) || sameResourcePathOrChild(normRes, normEntry));
  }
  if (isPlainObject(entry)) {
    if (entry.resourceId === resourceId) return true;
    if (typeof entry.path === "string") {
      if (entry.path === resourcePath) return true;
      const normEntry = normalizeMatchPath(entry.path);
      return Boolean(normEntry) && (sameResourcePathOrChild(normEntry, normRes) || sameResourcePathOrChild(normRes, normEntry));
    }
  }
  return false;
}

function closureReasons(item: ResourceRecord, snap: RoundLifecycleSnapshot): string[] {
  const reasons: string[] = [];
  if (snap.permission !== "closed" || snap.verdict === "unknown") reasons.push("CLOSURE_REQUIRED");
  if (snap.adoption === "pending" || snap.adoption === "unknown") {
    reasons.push(item.kind === "candidate" ? "UNAPPLIED_CANDIDATE" : "CLOSURE_REQUIRED");
  } else if (item.kind === "candidate" && snap.adoption !== "applied" && snap.adoption !== "discarded") {
    reasons.push("UNAPPLIED_CANDIDATE");
  }
  const refers = (entry: unknown) => refMatchesResource(entry, item.resourceId, item.path);
  if (snap.activeInputs.some(refers)) reasons.push("ACTIVE_INPUT");
  if (snap.unresolvedPins.some(refers)) reasons.push("UNRESOLVED_PIN");
  return reasons;
}

function inspectPathSafetyOrThrow(workspaceRoot: string, relPath: string, kind: ResourceRecord["kind"], producerId: string) {
  const normalizedPath = validateControlledPathSyntax(relPath, kind, producerId);
  return {
    normalizedPath,
    safety: inspectControlledPathSafety(workspaceRoot, normalizedPath),
  };
}

function collectTreeMetadataSafely(
  absPath: string,
  relPrefix: string,
  seenFiles: Map<string, number>,
  digestLines: string[],
  approvedEntries: ApprovedTreeEntry[],
  entryRel: string,
): number {
  const stat = fs.lstatSync(absPath, { bigint: true });
  if (stat.isSymbolicLink()) {
    throw new SpaceManagerError("PATH_UNSAFE", `path '${relPrefix}' is a symbolic link`);
  }
  if (fs.realpathSync.native(absPath) !== resolve(absPath)) {
    throw new SpaceManagerError("PATH_UNSAFE", `path '${relPrefix}' traverses a reparse point`);
  }
  if (stat.isFile()) {
    const size = Number(stat.size);
    if (!seenFiles.has(relPrefix)) {
      seenFiles.set(relPrefix, size);
    }
    const ino = stat.ino.toString();
    const mtimeNs = stat.mtimeNs.toString();
    digestLines.push(`f:${relPrefix}:${size}:${ino}:${mtimeNs}`);
    approvedEntries.push({ rel: entryRel, kind: "f", size, ino, mtimeNs });
    return size;
  }
  if (!stat.isDirectory()) {
    throw new SpaceManagerError("PATH_UNSAFE", `path '${relPrefix}' is an unsupported filesystem object`);
  }
  const dirIno = stat.ino.toString();
  digestLines.push(`d:${relPrefix}:${dirIno}`);
  let total = 0;
  const entries = fs.readdirSync(absPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new SpaceManagerError("PATH_UNSAFE", `child '${relPrefix}/${entry.name}' is a symbolic link`);
    }
    const childAbs = join(absPath, entry.name);
    const childRel = `${relPrefix}/${entry.name}`;
    const childEntryRel = entryRel === "." ? entry.name : `${entryRel}/${entry.name}`;
    total += collectTreeMetadataSafely(childAbs, childRel, seenFiles, digestLines, approvedEntries, childEntryRel);
  }
  approvedEntries.push({ rel: entryRel, kind: "d", size: 0, ino: dirIno, mtimeNs: "0" });
  return total;
}

function measureTreeSafely(
  absPath: string,
  relPrefix: string,
  seenFiles: Map<string, number>,
): { logicalBytes: number; treeHash: string; approvedEntries: ApprovedTreeEntry[] } {
  const digestLines: string[] = [];
  const approvedEntries: ApprovedTreeEntry[] = [];
  const logicalBytes = collectTreeMetadataSafely(absPath, relPrefix, seenFiles, digestLines, approvedEntries, ".");
  return {
    logicalBytes,
    treeHash: sha256Text(digestLines.join("\n")),
    approvedEntries,
  };
}

function assertDataDirSafe(workspace: WorkspaceStore): void {
  const dataStat = fs.lstatSync(workspace.dataPath);
  if (dataStat.isSymbolicLink() || fs.realpathSync.native(workspace.dataPath) !== resolve(workspace.dataPath)) {
    throw new SpaceManagerError("PATH_UNSAFE", ".personal-agent directory uses a symlink or reparse point");
  }
}

function resolveContainedDataSubpath(workspace: WorkspaceStore, relFromDataDir: string): string {
  assertDataDirSafe(workspace);
  const full = resolve(workspace.dataPath, relFromDataDir);
  assertContained(workspace.dataPath, full);
  return full;
}

function assertQuarantineDirEntrySafe(dirAbs: string, label: string): void {
  if (!fs.existsSync(dirAbs)) {
    return;
  }
  const st = fs.lstatSync(dirAbs);
  if (st.isSymbolicLink() || fs.realpathSync.native(dirAbs) !== resolve(dirAbs)) {
    throw new SpaceManagerError("PATH_UNSAFE", `${label} uses a symlink or reparse point`);
  }
  if (!st.isDirectory()) {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `${label} must be a directory`);
  }
}

function assertQuarantineOperationSafe(
  workspace: WorkspaceStore,
  quarantineRootRel: string,
  expectedTargetRels: string[],
): string {
  const qBase = resolveContainedDataSubpath(workspace, QUARANTINE_DIR_NAME);
  assertQuarantineDirEntrySafe(qBase, QUARANTINE_DIR_NAME);
  const qOpDir = resolveContainedDataSubpath(workspace, quarantineRootRel);
  assertQuarantineDirEntrySafe(qOpDir, quarantineRootRel);
  if (fs.existsSync(qOpDir)) {
    const allowedNames = new Set(expectedTargetRels.map((rel) => basename(rel)));
    for (const entry of fs.readdirSync(qOpDir)) {
      if (!allowedNames.has(entry)) {
        throw new SpaceManagerError(
          "IDENTITY_MISMATCH",
          `unexpected foreign entry '${entry}' inside quarantine directory '${quarantineRootRel}'`,
        );
      }
    }
  }
  return qOpDir;
}

function collectQuarantinedLiveEntries(
  absPath: string,
  entryRel: string,
  liveMap: Map<string, { kind: "f" | "d"; size: number; ino: string; mtimeNs: string }>,
): void {
  const stat = fs.lstatSync(absPath, { bigint: true });
  if (stat.isSymbolicLink()) {
    throw new SpaceManagerError("PATH_UNSAFE", `quarantine entry '${entryRel}' is a symbolic link`);
  }
  if (fs.realpathSync.native(absPath) !== resolve(absPath)) {
    throw new SpaceManagerError("PATH_UNSAFE", `quarantine entry '${entryRel}' traverses a reparse point`);
  }
  if (stat.isFile()) {
    liveMap.set(entryRel, {
      kind: "f",
      size: Number(stat.size),
      ino: stat.ino.toString(),
      mtimeNs: stat.mtimeNs.toString(),
    });
    return;
  }
  if (!stat.isDirectory()) {
    throw new SpaceManagerError("PATH_UNSAFE", `quarantine entry '${entryRel}' is an unsupported filesystem object`);
  }
  liveMap.set(entryRel, {
    kind: "d",
    size: 0,
    ino: stat.ino.toString(),
    mtimeNs: "0",
  });
  const entries = fs.readdirSync(absPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new SpaceManagerError("PATH_UNSAFE", `quarantine child '${entryRel}/${entry.name}' is a symbolic link`);
    }
    const childAbs = join(absPath, entry.name);
    const childRel = entryRel === "." ? entry.name : `${entryRel}/${entry.name}`;
    collectQuarantinedLiveEntries(childAbs, childRel, liveMap);
  }
}

function isRootTreeFullyDeleted(target: StoredPendingTarget): boolean {
  const progress = target.deletionProgress;
  if (!progress.active || progress.intentRel !== null) {
    return false;
  }
  const deletedSet = new Set(progress.deletedRels);
  return (
    target.approvedEntries.some((entry) => entry.rel === ".") &&
    deletedSet.has(".") &&
    target.approvedEntries.every((entry) => deletedSet.has(entry.rel))
  );
}

function verifyQuarantinedTargetTree(
  qTargetAbs: string,
  qExists: boolean,
  target: StoredPendingTarget,
  normalizedPath: string,
): void {
  const progress = target.deletionProgress;
  const deletedSet = new Set(progress.deletedRels);
  if (!qExists) {
    const hasRoot = target.approvedEntries.some((e) => e.rel === ".");
    const allChildrenDeleted =
      hasRoot && target.approvedEntries.every((e) => e.rel === "." || deletedSet.has(e.rel));
    if ((progress.active && progress.intentRel === "." && allChildrenDeleted) || isRootTreeFullyDeleted(target)) {
      return;
    }
    throw new SpaceManagerError(
      "IDENTITY_MISMATCH",
      `quarantined target '${target.quarantineRel}' is missing before removal; missing is not treated as cleaned`,
    );
  }

  const qStat = fs.lstatSync(qTargetAbs, { bigint: true });
  if (!sameRootIdentity(target.rootIdentity, captureRootIdentity(qStat))) {
    throw new SpaceManagerError("IDENTITY_MISMATCH", `quarantined target '${target.resourceId}' root identity changed`);
  }

  if (!progress.active) {
    const liveMap = new Map<string, { kind: "f" | "d"; size: number; ino: string; mtimeNs: string }>();
    collectQuarantinedLiveEntries(qTargetAbs, ".", liveMap);
    for (const entry of target.approvedEntries) {
      if (!liveMap.has(entry.rel)) {
        throw new SpaceManagerError(
          "IDENTITY_MISMATCH",
          `quarantined entry '${entry.rel}' for '${target.resourceId}' is missing before removal; missing is not treated as cleaned`,
        );
      }
    }
    const measured = measureTreeSafely(qTargetAbs, normalizedPath, new Map());
    if (measured.treeHash !== target.treeHash) {
      throw new SpaceManagerError(
        "PLAN_STALE",
        `quarantined target '${target.resourceId}' file set changed before removal`,
      );
    }
    return;
  }

  const approvedMap = new Map<string, ApprovedTreeEntry>(target.approvedEntries.map((e) => [e.rel, e]));
  const liveMap = new Map<string, { kind: "f" | "d"; size: number; ino: string; mtimeNs: string }>();
  collectQuarantinedLiveEntries(qTargetAbs, ".", liveMap);

  for (const [rel, live] of liveMap.entries()) {
    const approved = approvedMap.get(rel);
    if (!approved) {
      throw new SpaceManagerError(
        "PLAN_STALE",
        `unexpected entry '${rel}' appeared in quarantined target '${target.resourceId}'`,
      );
    }
    if (deletedSet.has(rel)) {
      throw new SpaceManagerError(
        "IDENTITY_MISMATCH",
        `previously deleted entry '${rel}' reappeared in quarantined target '${target.resourceId}'`,
      );
    }
    if (
      live.kind !== approved.kind ||
      live.ino !== approved.ino ||
      (approved.kind === "f" && (live.size !== approved.size || live.mtimeNs !== approved.mtimeNs))
    ) {
      throw new SpaceManagerError(
        "PLAN_STALE",
        `quarantined entry '${rel}' for '${target.resourceId}' changed before removal`,
      );
    }
  }

  for (const entry of target.approvedEntries) {
    if (deletedSet.has(entry.rel) || entry.rel === progress.intentRel) {
      continue;
    }
    if (!liveMap.has(entry.rel)) {
      throw new SpaceManagerError(
        "IDENTITY_MISMATCH",
        `quarantined entry '${entry.rel}' for '${target.resourceId}' is missing without durable deletion progress; missing is not treated as cleaned`,
      );
    }
  }
}

function removeQuarantinedTree(
  targetAbs: string,
  target: StoredPendingTarget,
  savePending: () => void,
): void {
  const deletedSet = new Set(target.deletionProgress.deletedRels);
  const hasRoot = target.approvedEntries.some((e) => e.rel === ".");
  const allChildrenDeleted =
    hasRoot && target.approvedEntries.every((e) => e.rel === "." || deletedSet.has(e.rel));

  let rootExists = true;
  let rootSt: fs.Stats | null = null;
  try {
    rootSt = fs.lstatSync(targetAbs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      rootExists = false;
    } else {
      throw error;
    }
  }

  if (!rootExists) {
    if (target.deletionProgress.active && target.deletionProgress.intentRel === "." && allChildrenDeleted) {
      deletedSet.add(".");
      target.deletionProgress.deletedRels.push(".");
      target.deletionProgress.intentRel = null;
      savePending();
      return;
    }
    if (isRootTreeFullyDeleted(target)) {
      return;
    }
    throw new SpaceManagerError("IDENTITY_MISMATCH", "quarantined target is missing before removal");
  }

  if (deletedSet.has(".")) {
    throw new SpaceManagerError(
      "IDENTITY_MISMATCH",
      `previously deleted entry '.' reappeared in quarantined target '${target.resourceId}'`,
    );
  }

  if (rootSt!.isSymbolicLink() || fs.realpathSync.native(targetAbs) !== resolve(targetAbs)) {
    throw new SpaceManagerError("PATH_UNSAFE", "quarantine target is a symbolic link or reparse point");
  }

  for (const entry of target.approvedEntries) {
    if (deletedSet.has(entry.rel)) {
      continue;
    }
    const entryAbs = entry.rel === "." ? targetAbs : join(targetAbs, entry.rel);
    const resumingIntent = target.deletionProgress.active && target.deletionProgress.intentRel === entry.rel;
    if (!resumingIntent) {
      target.deletionProgress.active = true;
      target.deletionProgress.intentRel = entry.rel;
      savePending();
    }

    let alreadyGone = false;
    try {
      const st = fs.lstatSync(entryAbs, { bigint: true });
      if (st.isSymbolicLink() || fs.realpathSync.native(entryAbs) !== resolve(entryAbs)) {
        throw new SpaceManagerError("PATH_UNSAFE", `quarantine entry '${entry.rel}' is a symbolic link or reparse point`);
      }
      if (entry.kind === "f") {
        if (!st.isFile() || Number(st.size) !== entry.size || st.ino.toString() !== entry.ino || st.mtimeNs.toString() !== entry.mtimeNs) {
          throw new SpaceManagerError("PLAN_STALE", `quarantined file '${entry.rel}' changed before removal`);
        }
        fs.unlinkSync(entryAbs);
      } else {
        if (!st.isDirectory() || st.ino.toString() !== entry.ino) {
          throw new SpaceManagerError("PLAN_STALE", `quarantined directory '${entry.rel}' changed before removal`);
        }
        fs.rmdirSync(entryAbs);
      }
    } catch (error) {
      const errCode = (error as NodeJS.ErrnoException)?.code;
      if (errCode === "ENOENT" && resumingIntent) {
        alreadyGone = true;
      } else if (errCode === "ENOENT") {
        throw new SpaceManagerError(
          "IDENTITY_MISMATCH",
          `quarantined entry '${entry.rel}' disappeared without durable deletion progress`,
        );
      } else {
        throw error;
      }
    }

    if (alreadyGone || !fs.existsSync(entryAbs)) {
      deletedSet.add(entry.rel);
      target.deletionProgress.deletedRels.push(entry.rel);
      target.deletionProgress.intentRel = null;
      savePending();
    }
  }
}

function removeEmptyQuarantineDirs(workspace: WorkspaceStore, quarantineRootRel: string): void {
  try {
    const qBase = resolveContainedDataSubpath(workspace, QUARANTINE_DIR_NAME);
    const qOp = resolveContainedDataSubpath(workspace, quarantineRootRel);
    if (fs.existsSync(qOp) && fs.readdirSync(qOp).length === 0) {
      fs.rmdirSync(qOp);
    }
    if (fs.existsSync(qBase) && fs.readdirSync(qBase).length === 0) {
      fs.rmdirSync(qBase);
    }
  } catch {
    /* keep if another concurrent directory or busy */
  }
}

function makeCleanupSummaryOpPrefix(operationId: string, roundId: string): string {
  return `sc-${sha256Text(`${operationId}\0${roundId}`).slice(0, 24)}-`;
}

function buildCleanupSummaryBlock(params: {
  operationId: string;
  planId: string;
  planHash: string;
  cleanedAt: string;
  cleanedResourceIds: string[];
  cleanedPaths: string[];
  logicalDeletedBytes: number;
  remaining: RemainingCleanupTarget[];
}): string {
  const lines = [
    `operationId: ${params.operationId}`,
    `planId: ${params.planId}`,
    `planHash: ${params.planHash}`,
    `cleanedAt: ${params.cleanedAt}`,
    `logicalDeletedBytes: ${params.logicalDeletedBytes}`,
    `cleanedResourceIds: ${params.cleanedResourceIds.join(", ") || "none"}`,
    `cleanedPaths: ${params.cleanedPaths.join(", ") || "none"}`,
    `remainingCount: ${params.remaining.length}`,
  ];
  return lines.join("\n");
}

function toExecutionResult(stored: StoredCleanupResult): CleanupExecutionResult {
  return {
    status: stored.status,
    operationId: stored.operationId,
    planId: stored.planId,
    projectId: stored.projectId,
    cleanedResourceIds: [...stored.cleanedResourceIds],
    remaining: stored.remaining.map((r) => ({ ...r })),
    summaryBindings: stored.summaryBindings.map((b) => ({ ...b })),
    cost: {
      logicalDeletedBytes: stored.cost.logicalDeletedBytes,
      allocatedDeletedBytes: null,
    },
  };
}

export class SpaceManager {
  private readonly workspace: WorkspaceStore;
  private readonly options: SpaceManagerOptions;

  constructor(workspace: WorkspaceStore, options: SpaceManagerOptions = {}) {
    if (!workspace || typeof workspace !== "object" || !workspace.db || typeof workspace.assertIntact !== "function") {
      throw new SpaceManagerError("INVALID_INPUT", "SpaceManager requires a valid WorkspaceStore");
    }
    this.workspace = workspace;
    this.options = options;
  }

  private async emitStage(
    stage: SpaceCleanupStage,
    detail: { operationId: string; planId?: string; resourceId?: string },
  ): Promise<void> {
    if (this.options.onStage) {
      await this.options.onStage(stage, detail);
    }
  }

  private acquireExclusiveClaimLock(): () => void {
    this.workspace.assertWritable("SpaceManager.cleanup");
    assertDataDirSafe(this.workspace);
    const lockAbs = resolveContainedDataSubpath(this.workspace, LOCK_DB_FILENAME);
    const lockKey = process.platform === "win32" ? lockAbs.toLowerCase() : lockAbs;
    const claimToken = randomUUID();

    if (activeInProcessCleanupLocks.has(lockKey)) {
      throw new SpaceManagerError("RESOURCE_BUSY", "cleanup claim lock is already held in this process");
    }
    if (fs.existsSync(lockAbs)) {
      const st = fs.lstatSync(lockAbs);
      if (st.isSymbolicLink() || !st.isFile() || fs.realpathSync.native(lockAbs) !== lockAbs) {
        throw new SpaceManagerError("PATH_UNSAFE", "cleanup claim lock file is unsafe");
      }
    }

    activeInProcessCleanupLocks.set(lockKey, claimToken);
    let lockDb: DatabaseSync | null = null;
    try {
      lockDb = new DatabaseSync(lockAbs);
      lockDb.exec("PRAGMA journal_mode = MEMORY;");
      lockDb.exec("PRAGMA busy_timeout = 0;");
      lockDb.exec("BEGIN EXCLUSIVE;");
    } catch (error) {
      if (lockDb) {
        try {
          lockDb.close();
        } catch {
          /* ignore close error */
        }
      }
      if (activeInProcessCleanupLocks.get(lockKey) === claimToken) {
        activeInProcessCleanupLocks.delete(lockKey);
      }
      if (isBusySqliteError(error)) {
        throw new SpaceManagerError("RESOURCE_BUSY", "cleanup claim lock is held by another worker");
      }
      throw normalizeError(error);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        try {
          lockDb?.exec("ROLLBACK;");
        } catch {
          /* ignore */
        }
        try {
          lockDb?.close();
        } catch {
          /* ignore */
        }
      } finally {
        if (activeInProcessCleanupLocks.get(lockKey) === claimToken) {
          activeInProcessCleanupLocks.delete(lockKey);
        }
        try {
          const pendingCountRow = this.workspace.db
            .prepare("SELECT count(*) AS cnt FROM requests WHERE key LIKE ?")
            .get(`${CLEANUP_PENDING_KEY_PREFIX}%`) as { cnt?: unknown } | undefined;
          const pendingCount = Number(pendingCountRow?.cnt ?? 0);
          if (pendingCount === 0 && !activeInProcessCleanupLocks.has(lockKey) && fs.existsSync(lockAbs)) {
            fs.rmSync(lockAbs, { force: true });
          }
        } catch {
          /* another holder owns it or busy */
        }
      }
    };
  }

  listOperations(): SpaceOperationSummary[] {
    try {
      assertWorkspaceValid(this.workspace);
      const results = listAllCleanupResults(this.workspace);
      const pendings = listAllPendingCleanups(this.workspace);
      const opMap = new Map<string, SpaceOperationSummary>();
      for (const r of results) {
        opMap.set(r.operationId, {
          operationId: r.operationId,
          planId: r.planId,
          projectId: r.projectId,
          expectedPlanHash: r.planHash,
          status: r.status,
          recoverable: false,
          cleanedResourceIds: [...r.cleanedResourceIds],
          remaining: r.remaining.map((rem) => ({ ...rem })),
          summaryBindings: r.summaryBindings.map((b) => ({ ...b })),
          updatedAt: r.completedAt,
        });
      }
      for (const p of pendings) {
        opMap.set(p.operationId, {
          operationId: p.operationId,
          planId: p.planId,
          projectId: p.projectId,
          expectedPlanHash: p.planHash,
          status: p.cleanedResourceIds.length > 0 && p.remaining.length > 0
            ? "partial"
            : p.remaining.length > 0
              ? "blocked"
              : "pending",
          recoverable: true,
          cleanedResourceIds: [...p.cleanedResourceIds],
          remaining: p.remaining.map((rem) => ({ ...rem })),
          summaryBindings: p.summaryBindings.map((b) => ({
            projectId: b.projectId,
            taskId: b.taskId,
            roundId: b.roundId,
            version: p.resyncedSummaryVersions[b.roundId] ?? b.baseVersion,
            path: b.basePath,
            contentHash: b.baseContentHash,
          })),
          updatedAt: p.updatedAt,
        });
      }
      return Array.from(opMap.values()).sort((a, b) =>
        a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0,
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async inspect(): Promise<StorageSnapshot & {
    operations: SpaceOperationSummary[];
    roundVersions?: Record<string, number>;
    cleanupCandidateIds: string[];
  }> {
    try {
      assertWorkspaceValid(this.workspace);
      const snapshot = inspectStorage(this.workspace);
      const operations = this.listOperations();

      const roundVersions: Record<string, number> = {};
      const verified = new Map<string, RoundLifecycleSnapshot>();
      if (this.options.lifecycle) {
        const verify = this.createRoundVerifier(new RoundSummaryStore(this.workspace), snap => {
          roundVersions[snap.roundId] = snap.version;
        });
        const roundPairs = new Map<string, { taskId: string; roundId: string }>();
        for (const entry of snapshot.entries) {
          for (const c of entry.consumers) {
            if (!roundPairs.has(c.roundId)) {
              roundPairs.set(c.roundId, { taskId: c.taskId, roundId: c.roundId });
            }
          }
          if (!roundPairs.has(entry.roundId)) {
            roundPairs.set(entry.roundId, { taskId: entry.taskId, roundId: entry.roundId });
          }
        }
        for (const pair of roundPairs.values()) {
          try {
            const round = await verify(pair.taskId, pair.roundId);
            verified.set(pair.roundId, round.snapshot);
          } catch {
            // Missing or stale evidence must never count towards the estimate.
          }
        }
      }

      // This read-only estimate never releases references or creates a plan.
      // Release, plan and execute still revalidate independently at click time.
      const pending = listAllPendingCleanups(this.workspace).flatMap(p => p.targets);
      const eligible = new Set<string>();
      const retained = new Set<string>();
      for (const item of snapshot.entries) {
        if (item.presence === "cleaned") continue;
        const owner = verified.get(item.roundId);
        const ready = this.workspace.workspaceMode === "read-write" && item.presence === "present" && item.materialized &&
          owner?.taskId === item.taskId && !closureReasons(item, owner).length &&
          item.reasons.every(r => ["CONSUMERS_ACTIVE", "UNAPPLIED_CANDIDATE", "CLOSURE_REQUIRED", "DELETE_AUTHORIZATION_REQUIRED"].includes(r)) &&
          item.consumers.every(consumer => {
            if (consumer.state !== "active") return true;
            const round = verified.get(consumer.roundId);
            return round?.taskId === consumer.taskId && round.releasableConsumerIds.includes(consumer.consumerId) &&
              !closureReasons(item, round).length;
          }) &&
          !pending.some(t => sameResourcePathOrChild(t.path, item.path) || sameResourcePathOrChild(item.path, t.path));
        if (ready) eligible.add(item.resourceId);
        else {
          // Cleaning a directory also removes its descendants.
          const parts = item.path.split("/");
          while (parts.length) {
            retained.add(parts.join("/"));
            parts.pop();
          }
        }
      }
      return {
        ...snapshot,
        operations,
        cleanupCandidateIds: snapshot.entries.filter(e => eligible.has(e.resourceId) && !retained.has(e.path))
          .map(e => e.resourceId),
        ...(Object.keys(roundVersions).length > 0 ? { roundVersions } : {}),
      };
    } catch (error) {
      throw normalizeError(error);
    }
  }

  getOperation(operationId: string): SpaceOperationSummary {
    try {
      const validOpId = assertStrictId(operationId, "operationId");
      assertWorkspaceValid(this.workspace);
      const pendingRow = readInternalRow(this.workspace, `${CLEANUP_PENDING_KEY_PREFIX}${validOpId}`);
      if (pendingRow) {
        const p = parsePendingRecord(this.workspace, pendingRow);
        return {
          operationId: p.operationId,
          planId: p.planId,
          projectId: p.projectId,
          expectedPlanHash: p.planHash,
          status: p.cleanedResourceIds.length > 0 && p.remaining.length > 0
            ? "partial"
            : p.remaining.length > 0
              ? "blocked"
              : "pending",
          recoverable: true,
          cleanedResourceIds: [...p.cleanedResourceIds],
          remaining: p.remaining.map((rem) => ({ ...rem })),
          summaryBindings: p.summaryBindings.map((b) => ({
            projectId: b.projectId,
            taskId: b.taskId,
            roundId: b.roundId,
            version: p.resyncedSummaryVersions[b.roundId] ?? b.baseVersion,
            path: b.basePath,
            contentHash: b.baseContentHash,
          })),
          updatedAt: p.updatedAt,
        };
      }
      const resultRow = readInternalRow(this.workspace, `${CLEANUP_RESULT_KEY_PREFIX}${validOpId}`);
      if (resultRow) {
        const r = parseResultRecord(this.workspace, resultRow);
        return {
          operationId: r.operationId,
          planId: r.planId,
          projectId: r.projectId,
          expectedPlanHash: r.planHash,
          status: r.status,
          recoverable: false,
          cleanedResourceIds: [...r.cleanedResourceIds],
          remaining: r.remaining.map((rem) => ({ ...rem })),
          summaryBindings: r.summaryBindings.map((b) => ({ ...b })),
          updatedAt: r.completedAt,
        };
      }
      throw new SpaceManagerError("NOT_FOUND", `cleanup operation '${validOpId}' does not exist`);
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async release(input: ReleaseConsumerRequest): Promise<ResourceRecord> {
    try {
      this.workspace.assertWritable("SpaceManager.release");
      assertExactKeys(
        input,
        ["projectId", "operationId", "resourceId", "consumerId", "expectedLifecycleVersion"],
        "SpaceManager.release request",
      );
      const projectId = assertStrictId(input.projectId, "projectId");
      const operationId = assertStrictId(input.operationId, "operationId");
      const resourceId = assertStrictId(input.resourceId, "resourceId");
      const consumerId = assertStrictId(input.consumerId, "consumerId");
      if (
        typeof input.expectedLifecycleVersion !== "number" ||
        !Number.isSafeInteger(input.expectedLifecycleVersion) ||
        input.expectedLifecycleVersion < 1
      ) {
        throw new SpaceManagerError("INVALID_INPUT", "expectedLifecycleVersion must be a positive integer");
      }
      const expectedLifecycleVersion = input.expectedLifecycleVersion;

      assertWorkspaceValid(this.workspace);
      if (projectId !== this.workspace.projectId) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match workspace`);
      }
      if (!this.options.lifecycle) {
        throw new SpaceManagerError("CLOSURE_REQUIRED", "lifecycle provider is required to verify consumer release");
      }

      const existingOpRow = readInternalRow(this.workspace, `__pa_internal__:resource_op:${operationId}`);
      if (existingOpRow) {
        const resStore = new ResourceStore(this.workspace);
        return resStore.release({ projectId, resourceId, operationId, consumerId });
      }

      const record = readStoredResource(this.workspace, resourceId);
      const consumer = record.consumers.find((c) => c.consumerId === consumerId);
      if (!consumer) {
        throw new SpaceManagerError("NOT_FOUND", `consumer '${consumerId}' is not registered on resource '${resourceId}'`);
      }
      if (record.cleanupState === "cleaned") {
        throw new SpaceManagerError("REQUEST_CONFLICT", `resource '${resourceId}' has already been cleaned`);
      }

      const snapshotRaw = await this.options.lifecycle.readRound({
        projectId,
        taskId: consumer.taskId,
        roundId: consumer.roundId,
      });
      const snapshot = validateLifecycleSnapshot(snapshotRaw, {
        projectId,
        taskId: consumer.taskId,
        roundId: consumer.roundId,
      });
      if (snapshot.summary.roundId !== undefined && snapshot.summary.roundId !== consumer.roundId) {
        const verifiedSummaryRoundId = this.resolveVerifiedSummaryRoundId(snapshot, {
          projectId,
          taskId: consumer.taskId,
          roundId: consumer.roundId,
        });
        const summaryStore = new RoundSummaryStore(this.workspace);
        let actualSummary: ReturnType<RoundSummaryStore["getSummary"]>;
        try {
          actualSummary = summaryStore.getSummary(verifiedSummaryRoundId);
        } catch (error) {
          if (error instanceof RoundSummaryError && error.code === "NOT_FOUND") {
            throw new SpaceManagerError("CLOSURE_REQUIRED", `summary does not exist for round '${verifiedSummaryRoundId}'`);
          }
          throw error;
        }
        if (actualSummary.locator.projectId !== projectId || actualSummary.locator.taskId !== consumer.taskId) {
          throw new SpaceManagerError("IDENTITY_MISMATCH", `summary identity mismatch for round '${consumer.roundId}'`);
        }
        if (snapshot.summary.version !== actualSummary.locator.version) {
          throw new SpaceManagerError(
            "STALE_VERSION",
            `lifecycle summary version ${snapshot.summary.version} disagrees with stored summary version ${actualSummary.locator.version}`,
          );
        }
        if (
          snapshot.summary.path !== actualSummary.locator.path ||
          snapshot.summary.contentHash !== actualSummary.locator.contentHash
        ) {
          throw new SpaceManagerError("IDENTITY_MISMATCH", `lifecycle summary binding disagrees with stored summary for round '${consumer.roundId}'`);
        }
      }
      if (snapshot.version !== expectedLifecycleVersion) {
        throw new SpaceManagerError(
          "STALE_VERSION",
          `expected lifecycle version ${expectedLifecycleVersion}, got ${snapshot.version}`,
        );
      }
      if (snapshot.permission !== "closed" || snapshot.verdict === "unknown") {
        throw new SpaceManagerError(
          "CLOSURE_REQUIRED",
          `round '${consumer.roundId}' is not cleanly closed for consumer release`,
        );
      }
      if (snapshot.activeInputs.some((entry) => refMatchesResource(entry, record.resourceId, record.path))) {
        throw new SpaceManagerError(
          "CLOSURE_REQUIRED",
          `resource '${record.resourceId}' is still referenced by round '${consumer.roundId}' activeInputs`,
        );
      }
      if (snapshot.unresolvedPins.some((entry) => refMatchesResource(entry, record.resourceId, record.path))) {
        throw new SpaceManagerError(
          "CLOSURE_REQUIRED",
          `resource '${record.resourceId}' still has unresolvedPins in round '${consumer.roundId}'`,
        );
      }
      if (!snapshot.releasableConsumerIds.includes(consumerId)) {
        throw new SpaceManagerError(
          "CLOSURE_REQUIRED",
          `consumer '${consumerId}' is not releasable in round '${consumer.roundId}'`,
        );
      }

      return new ResourceStore(this.workspace).release({
        projectId,
        resourceId,
        operationId,
        consumerId,
      });
    } catch (error) {
      throw normalizeError(error);
    }
  }

  private resolveVerifiedSummaryRoundId(
    snapshot: RoundLifecycleSnapshot,
    expected: { projectId: string; taskId: string; roundId: string },
  ): string {
    const requestedSummaryRoundId = snapshot.summary.roundId;
    if (requestedSummaryRoundId === undefined || requestedSummaryRoundId === expected.roundId) {
      return expected.roundId;
    }
    const tableRow = this.workspace.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'development_rounds'")
      .get() as { name?: unknown } | undefined;
    if (!tableRow) {
      throw new SpaceManagerError(
        "IDENTITY_MISMATCH",
        `round '${expected.roundId}' cannot map summary identity '${requestedSummaryRoundId}' without development_rounds metadata`,
      );
    }
    const matches = this.workspace.db
      .prepare(
        "SELECT id, project_id, task_id, round_id FROM development_rounds WHERE round_id = ? AND task_id = ? AND project_id = ? LIMIT 2",
      )
      .all(expected.roundId, expected.taskId, expected.projectId) as Array<{
      id?: unknown;
      project_id?: unknown;
      task_id?: unknown;
      round_id?: unknown;
    }>;
    if (matches.length !== 1) {
      throw new SpaceManagerError(
        "IDENTITY_MISMATCH",
        matches.length === 0
          ? `forged or unmapped summary roundId '${requestedSummaryRoundId}' for round '${expected.roundId}'`
          : `ambiguous development round mapping for logical round '${expected.roundId}'`,
      );
    }
    const match = matches[0];
    if (
      match.id !== requestedSummaryRoundId ||
      match.project_id !== expected.projectId ||
      match.task_id !== expected.taskId ||
      match.round_id !== expected.roundId
    ) {
      throw new SpaceManagerError(
        "IDENTITY_MISMATCH",
        `summary roundId '${requestedSummaryRoundId}' does not match verified development round '${String(match.id)}' for logical round '${expected.roundId}'`,
      );
    }
    return requestedSummaryRoundId;
  }

  private createRoundVerifier(summaryStore: RoundSummaryStore, onSnapshot?: (snapshot: RoundLifecycleSnapshot) => void) {
    const roundCache = new Map<string, {
      snapshot: RoundLifecycleSnapshot;
      summary: ReturnType<RoundSummaryStore["getSummary"]>;
    }>();

    return async (taskId: string, roundId: string) => {
      const cacheKey = `${taskId}\0${roundId}`;
      const hit = roundCache.get(cacheKey);
      if (hit) return hit;

      if (!this.options.lifecycle) {
        throw new SpaceManagerError("CLOSURE_REQUIRED", "lifecycle provider is required");
      }

      const rawSnapshot = await this.options.lifecycle.readRound({
        projectId: this.workspace.projectId,
        taskId,
        roundId,
      });
      if (!rawSnapshot) {
        throw new SpaceManagerError("CLOSURE_REQUIRED", `round '${roundId}' lifecycle state is missing`);
      }
      const snapshot = validateLifecycleSnapshot(rawSnapshot, {
        projectId: this.workspace.projectId,
        taskId,
        roundId,
      });
      onSnapshot?.(snapshot);
      const summaryRoundId = this.resolveVerifiedSummaryRoundId(snapshot, {
        projectId: this.workspace.projectId,
        taskId,
        roundId,
      });

      let actualSummary: ReturnType<RoundSummaryStore["getSummary"]>;
      try {
        actualSummary = summaryStore.getSummary(summaryRoundId);
      } catch (error) {
        if (error instanceof RoundSummaryError && error.code === "NOT_FOUND") {
          throw new SpaceManagerError("CLOSURE_REQUIRED", `summary does not exist for round '${summaryRoundId}'`);
        }
        throw error;
      }
      if (actualSummary.locator.projectId !== this.workspace.projectId || actualSummary.locator.taskId !== taskId) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `summary taskId mismatch for round '${roundId}'`);
      }
      if (actualSummary.locator.roundId !== summaryRoundId) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `summary roundId mismatch for round '${roundId}'`);
      }
      if (snapshot.summary.version !== actualSummary.locator.version) {
        throw new SpaceManagerError(
          "STALE_VERSION",
          `lifecycle summary version ${snapshot.summary.version} disagrees with stored summary version ${actualSummary.locator.version}`,
        );
      }
      if (
        snapshot.summary.path !== actualSummary.locator.path ||
        snapshot.summary.contentHash !== actualSummary.locator.contentHash
      ) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `lifecycle summary binding disagrees with stored summary for round '${roundId}'`);
      }

      const entry = { snapshot, summary: actualSummary };
      roundCache.set(cacheKey, entry);
      return entry;
    };
  }

  private async evaluateGroupClosureReasons(
    groupRecords: StoredResourceRecord[],
    primaryResourceId: string,
    hasLiveTargetStat: boolean,
    leaseInfo: { corrupt: boolean; candidateId: string | null },
    readVerifiedRound: (taskId: string, roundId: string) => Promise<{
      snapshot: RoundLifecycleSnapshot;
      summary: ReturnType<RoundSummaryStore["getSummary"]>;
    }>,
    onVerifiedItem?: (
      item: StoredResourceRecord,
      roundData: {
        snapshot: RoundLifecycleSnapshot;
        summary: ReturnType<RoundSummaryStore["getSummary"]>;
      },
    ) => void,
  ): Promise<string[]> {
    const reasons: string[] = [];
    for (const item of groupRecords) {
      const isChild = item.resourceId !== primaryResourceId;
      if (isChild && item.cleanupState === "cleaned") {
        continue;
      }
      if (isChild && !hasLiveTargetStat) {
        reasons.push("RESOURCE_MISSING");
      }
      const activeConsumers = item.consumers.filter((c) => c.state === "active");
      if (activeConsumers.length > 0) {
        reasons.push("CONSUMERS_ACTIVE");
      }
      if (item.kind === "candidate") {
        const row = this.workspace.db
          .prepare("SELECT result FROM requests WHERE key = ?")
          .get(`__pa_internal__:candidate_id:${item.producerId}`) as { result?: unknown } | undefined;
        if (!row || typeof row.result !== "string") {
          throw new SpaceManagerError("IDENTITY_MISMATCH", `candidate '${item.producerId}' missing state`);
        }
        const cand = parseJsonStrict(row.result, `candidate '${item.producerId}'`);
        if (cand.projectId !== this.workspace.projectId || cand.candidateId !== item.producerId) {
          throw new SpaceManagerError("IDENTITY_MISMATCH", `candidate '${item.producerId}' identity mismatch`);
        }
        if (leaseInfo.candidateId === item.producerId) {
          reasons.push("HELD_LEASE");
        }
      } else if (item.kind === "run") {
        const runRow = this.workspace.db
          .prepare("SELECT state FROM runs WHERE id = ? AND project_id = ?")
          .get(item.producerId, this.workspace.projectId) as { state?: unknown } | undefined;
        if (!runRow || typeof runRow.state !== "string") {
          throw new SpaceManagerError("IDENTITY_MISMATCH", `run '${item.producerId}' missing metadata`);
        }
        if (runRow.state === "created" || runRow.state === "starting" || runRow.state === "running") {
          reasons.push("ACTIVE_RUN");
        } else if (runRow.state === "interrupted_unknown") {
          reasons.push("UNKNOWN_RUN");
        }
      }

      const roundData = await readVerifiedRound(item.taskId, item.roundId);
      reasons.push(...closureReasons(item, roundData.snapshot));
      if (onVerifiedItem) {
        onVerifiedItem(item, roundData);
      }
    }
    return reasons;
  }

  private async evaluateTargetReadiness(
    records: StoredResourceRecord[],
    allResources: StoredResourceRecord[],
    leaseInfo: { corrupt: boolean; candidateId: string | null },
    seenFiles: Map<string, number>,
  ): Promise<{
    targets: CleanupPlanTarget[];
    blocked: CleanupBlockedTarget[];
    summaryBindings: CleanupSummaryBinding[];
  }> {
    if (!this.options.lifecycle) {
      throw new SpaceManagerError("CLOSURE_REQUIRED", "lifecycle provider is required to plan cleanup");
    }
    if (leaseInfo.corrupt) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", "corrupt workspace write lease metadata");
    }

    const summaryStore = new RoundSummaryStore(this.workspace);
    const readVerifiedRound = this.createRoundVerifier(summaryStore);

    const targets: CleanupPlanTarget[] = [];
    const blocked: CleanupBlockedTarget[] = [];
    const bindingMap = new Map<string, CleanupSummaryBinding>();

    const sortedRecords = [...records].sort((a, b) =>
      a.path.length !== b.path.length ? a.path.length - b.path.length : a.resourceId < b.resourceId ? -1 : 1,
    );
    const coveredBySelected = new Set<string>();

    for (const record of sortedRecords) {
      if (coveredBySelected.has(record.resourceId)) {
        continue;
      }

      const coveredChildren = allResources.filter(
        (other) => other.resourceId !== record.resourceId && sameResourcePathOrChild(record.path, other.path),
      );
      const groupRecords = [record, ...coveredChildren];
      const reasons: string[] = [];

      const { normalizedPath, safety } = inspectPathSafetyOrThrow(
        this.workspace.root,
        record.path,
        record.kind,
        record.producerId,
      );

      let measuredBytes = 0;
      let measuredTreeHash = "";
      if (record.cleanupState === "cleaned") {
        reasons.push("ALREADY_CLEANED");
      } else if (!safety.targetStat) {
        reasons.push("RESOURCE_MISSING");
      } else if (!record.materialized) {
        reasons.push("STATE_UNKNOWN");
      } else {
        const currentIdentity = captureRootIdentity(safety.targetStat);
        if (!sameRootIdentity(record.rootIdentity, currentIdentity)) {
          throw new SpaceManagerError("IDENTITY_MISMATCH", `resource '${record.resourceId}' root identity changed`);
        }
        const treeInfo = measureTreeSafely(safety.targetAbs, normalizedPath, seenFiles);
        measuredBytes = treeInfo.logicalBytes;
        measuredTreeHash = treeInfo.treeHash;
      }

      const closureReasons = await this.evaluateGroupClosureReasons(
        groupRecords,
        record.resourceId,
        Boolean(safety.targetStat),
        leaseInfo,
        readVerifiedRound,
        (item, roundData) => {
          const summaryRoundId = roundData.summary.locator.roundId;
          if (!bindingMap.has(summaryRoundId)) {
            bindingMap.set(summaryRoundId, {
              projectId: this.workspace.projectId,
              taskId: item.taskId,
              roundId: summaryRoundId,
              baseVersion: roundData.summary.locator.version,
              basePath: roundData.summary.locator.path,
              baseContentHash: roundData.summary.locator.contentHash,
              lifecycleVersion: roundData.snapshot.version,
            });
          }
        },
      );
      reasons.push(...closureReasons);

      const uniqueReasons = Array.from(new Set(reasons));
      for (const child of coveredChildren) {
        if (sortedRecords.some((s) => s.resourceId === child.resourceId)) {
          coveredBySelected.add(child.resourceId);
        }
      }

      if (uniqueReasons.length > 0) {
        blocked.push({
          resourceId: record.resourceId,
          path: record.path,
          reasons: uniqueReasons,
        });
      } else {
        targets.push({
          resourceId: record.resourceId,
          path: record.path,
          kind: record.kind,
          producerId: record.producerId,
          taskId: record.taskId,
          roundId: record.roundId,
          logicalBytes: measuredBytes,
          coveredResourceIds: groupRecords.filter((g) => g.cleanupState !== "cleaned").map((g) => g.resourceId),
          rootIdentity: record.rootIdentity,
          treeHash: measuredTreeHash,
        });
      }
    }

    return {
      targets,
      blocked,
      summaryBindings: Array.from(bindingMap.values()).sort((a, b) => (a.roundId < b.roundId ? -1 : 1)),
    };
  }

  private async verifyPendingBeforeRecovery(pending: StoredPendingCleanup): Promise<void> {
    assertQuarantineOperationSafe(
      this.workspace,
      pending.quarantineRootRel,
      pending.targets.map((t) => t.quarantineRel),
    );

    const uncompleted = pending.targets.filter((t) => t.stage !== "removed");
    if (uncompleted.length === 0) {
      return;
    }

    const leaseInfo = inspectProjectLeaseStrict(this.workspace);
    if (leaseInfo.corrupt) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", "corrupt workspace write lease metadata");
    }

    const allResources = readAllStoredResources(this.workspace);
    const summaryStore = new RoundSummaryStore(this.workspace);
    const readVerifiedRound = this.createRoundVerifier(summaryStore);

    for (const target of uncompleted) {
      const record = readStoredResource(this.workspace, target.resourceId);
      if (record.path !== target.path || record.kind !== target.kind || record.producerId !== target.producerId) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `target '${target.resourceId}' metadata drifted from pending plan`);
      }
      if (record.cleanupState === "cleaned") {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `uncompleted target '${target.resourceId}' is unexpectedly marked cleaned`);
      }
      if (!record.materialized) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `uncompleted target '${target.resourceId}' is no longer materialized`);
      }

      const coveredChildren = allResources.filter(
        (other) => other.resourceId !== record.resourceId && sameResourcePathOrChild(record.path, other.path),
      );
      const coveredSet = new Set(target.coveredResourceIds);
      for (const child of coveredChildren) {
        if (child.cleanupState !== "cleaned" && !coveredSet.has(child.resourceId)) {
          throw new SpaceManagerError(
            "PLAN_STALE",
            `new child resource '${child.resourceId}' appeared under '${target.path}' after plan`,
          );
        }
      }

      const { normalizedPath, safety } = inspectPathSafetyOrThrow(
        this.workspace.root,
        target.path,
        target.kind,
        target.producerId,
      );
      const qTargetAbs = resolveContainedDataSubpath(this.workspace, target.quarantineRel);
      const qExists = fs.existsSync(qTargetAbs);
      if (qExists) {
        const qLinkCheck = fs.lstatSync(qTargetAbs);
        if (qLinkCheck.isSymbolicLink() || fs.realpathSync.native(qTargetAbs) !== resolve(qTargetAbs)) {
          throw new SpaceManagerError("PATH_UNSAFE", `quarantine target '${target.quarantineRel}' is a symbolic link or reparse point`);
        }
      }

      if (target.stage === "claimed") {
        if (safety.targetStat && qExists) {
          throw new SpaceManagerError(
            "IDENTITY_MISMATCH",
            `both live target '${target.path}' and quarantine target '${target.quarantineRel}' exist during claimed recovery`,
          );
        }
        if (!safety.targetStat && !qExists) {
          throw new SpaceManagerError(
            "IDENTITY_MISMATCH",
            `target '${normalizedPath}' disappeared before quarantine; missing is not treated as cleaned`,
          );
        }
        const inspectAbs = qExists ? qTargetAbs : safety.targetAbs;
        const inspectStat = qExists ? fs.lstatSync(qTargetAbs, { bigint: true }) : safety.targetStat!;
        if (!sameRootIdentity(target.rootIdentity, captureRootIdentity(inspectStat))) {
          throw new SpaceManagerError("IDENTITY_MISMATCH", `target '${target.resourceId}' root identity changed before quarantine`);
        }
        const measured = measureTreeSafely(inspectAbs, normalizedPath, new Map());
        if (measured.treeHash !== target.treeHash) {
          throw new SpaceManagerError(
            "PLAN_STALE",
            `target '${target.resourceId}' file set changed after claim`,
          );
        }
      } else if (target.stage === "quarantined") {
        verifyQuarantinedTargetTree(qTargetAbs, qExists, target, normalizedPath);
      }

      const reasons = await this.evaluateGroupClosureReasons(
        [record, ...coveredChildren],
        record.resourceId,
        true,
        leaseInfo,
        readVerifiedRound,
        (item, roundData) => {
          const summaryRoundId = roundData.summary.locator.roundId;
          const baseBinding = pending.summaryBindings.find((b) => b.roundId === summaryRoundId);
          if (!baseBinding) {
            throw new SpaceManagerError("IDENTITY_MISMATCH", `missing summary binding for round '${summaryRoundId}' in pending operation`);
          }
          if (roundData.summary.locator.version !== baseBinding.baseVersion) {
            throw new SpaceManagerError(
              "STALE_VERSION",
              `summary version changed for round '${summaryRoundId}' before uncompleted deletion finished`,
            );
          }
          if (
            roundData.summary.locator.path !== baseBinding.basePath ||
            roundData.summary.locator.contentHash !== baseBinding.baseContentHash
          ) {
            throw new SpaceManagerError(
              "IDENTITY_MISMATCH",
              `summary content changed for round '${summaryRoundId}' before uncompleted deletion finished`,
            );
          }
        },
      );

      if (reasons.length > 0) {
        const uniqueReasons = Array.from(new Set(reasons));
        const hasClosureReason = uniqueReasons.some(
          (r) => r === "CLOSURE_REQUIRED" || r === "UNAPPLIED_CANDIDATE",
        );
        throw new SpaceManagerError(
          hasClosureReason ? "CLOSURE_REQUIRED" : "PLAN_STALE",
          `recovery blocked for '${target.resourceId}': ${uniqueReasons.join(", ")}`,
        );
      }
    }
  }

  async plan(input: PlanCleanupRequest): Promise<CleanupPlanResult> {
    try {
      this.workspace.assertWritable("SpaceManager.plan");
      assertExactKeys(input, ["projectId", "operationId", "resourceIds"], "SpaceManager.plan request");
      const projectId = assertStrictId(input.projectId, "projectId");
      const operationId = assertStrictId(input.operationId, "operationId");
      if (!Array.isArray(input.resourceIds) || input.resourceIds.length === 0 || input.resourceIds.length > 100) {
        throw new SpaceManagerError("INVALID_INPUT", "resourceIds must contain between 1 and 100 entries");
      }
      const resourceIds: string[] = [];
      const seenIds = new Set<string>();
      for (let i = 0; i < input.resourceIds.length; i += 1) {
        const id = assertStrictId(input.resourceIds[i], `resourceIds[${i}]`);
        if (seenIds.has(id)) {
          throw new SpaceManagerError("INVALID_INPUT", `duplicate resourceId '${id}'`);
        }
        seenIds.add(id);
        resourceIds.push(id);
      }

      assertWorkspaceValid(this.workspace);
      if (projectId !== this.workspace.projectId) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match workspace`);
      }

      const requestFingerprint = sha256Text(
        stableJson({
          projectId,
          operationId,
          resourceIds,
        }),
      );

      const existingPlan = listAllCleanupPlans(this.workspace).find((p) => p.operationId === operationId);
      if (existingPlan) {
        if (existingPlan.requestFingerprint !== requestFingerprint) {
          throw new SpaceManagerError("REQUEST_CONFLICT", `plan operationId '${operationId}' reused with different request`);
        }
        const { schemaVersion: _sv, requestFingerprint: _rf, ...pubPlan } = existingPlan;
        return pubPlan;
      }

      const records = resourceIds.map((id) => readStoredResource(this.workspace, id));
      const allResources = readAllStoredResources(this.workspace);
      const leaseInfo = inspectProjectLeaseStrict(this.workspace);

      const pendings = listAllPendingCleanups(this.workspace);
      for (const p of pendings) {
        for (const r of records) {
          if (p.targets.some((t) => t.resourceId === r.resourceId || sameResourcePathOrChild(t.path, r.path) || sameResourcePathOrChild(r.path, t.path))) {
            throw new SpaceManagerError("RESOURCE_BUSY", `resource '${r.resourceId}' is currently claimed by cleanup '${p.operationId}'`);
          }
        }
      }

      const seenFiles = new Map<string, number>();
      const evaluated = await this.evaluateTargetReadiness(records, allResources, leaseInfo, seenFiles);

      let logicalReclaimableBytes = 0;
      for (const size of seenFiles.values()) {
        logicalReclaimableBytes += size;
      }
      if (evaluated.blocked.length > 0) {
        logicalReclaimableBytes = evaluated.targets.reduce((acc, t) => acc + t.logicalBytes, 0);
      }
      const coveredCount = evaluated.targets.reduce((acc, t) => acc + t.coveredResourceIds.length, 0);

      const planId = randomUUID();
      const createdAt = now();
      const status: "ready" | "blocked" = evaluated.blocked.length === 0 ? "ready" : "blocked";
      const planHashPayload = {
        planId,
        projectId,
        operationId,
        status,
        targets: evaluated.targets,
        blocked: evaluated.blocked,
        summaryBindings: evaluated.summaryBindings,
        cost: {
          logicalReclaimableBytes,
          allocatedReclaimableBytes: null as null,
          targetCount: evaluated.targets.length,
          coveredResourceCount: coveredCount,
        },
        createdAt,
      };
      const planHash = sha256Text(stableJson(planHashPayload));
      const storedPlan: StoredPlanRecord = {
        schemaVersion: 1,
        requestFingerprint,
        planHash,
        ...planHashPayload,
      };

      runWriteTransaction(this.workspace, () => {
        upsertInternalJson(this.workspace, `${CLEANUP_PLAN_KEY_PREFIX}${planId}`, planHash, storedPlan);
      });

      return {
        planHash,
        ...planHashPayload,
      };
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async execute(input: ExecuteCleanupRequest): Promise<CleanupExecutionResult> {
    this.workspace.assertWritable("SpaceManager.execute");
    assertExactKeys(
      input,
      ["projectId", "operationId", "planId", "expectedPlanHash", "confirmed"],
      "SpaceManager.execute request",
    );
    const projectId = assertStrictId(input.projectId, "projectId");
    const operationId = assertStrictId(input.operationId, "operationId");
    const planId = assertStrictId(input.planId, "planId");
    const expectedPlanHash = assertBoundedString(input.expectedPlanHash, "expectedPlanHash", 128);
    if (typeof input.confirmed !== "boolean") {
      throw new SpaceManagerError("INVALID_INPUT", "confirmed must be a boolean");
    }
    if (!input.confirmed) {
      throw new SpaceManagerError("CLOSURE_REQUIRED", "explicit user confirmation is required before cleanup");
    }

    assertWorkspaceValid(this.workspace);
    if (projectId !== this.workspace.projectId) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match workspace`);
    }
    if (!this.options.lifecycle) {
      throw new SpaceManagerError("CLOSURE_REQUIRED", "lifecycle provider is required to execute cleanup");
    }

    const releaseLock = this.acquireExclusiveClaimLock();
    try {
      const existingResultRow = readInternalRow(this.workspace, `${CLEANUP_RESULT_KEY_PREFIX}${operationId}`);
      const existingPendingRow = readInternalRow(this.workspace, `${CLEANUP_PENDING_KEY_PREFIX}${operationId}`);
      if (existingPendingRow) {
        parsePendingRecord(this.workspace, existingPendingRow);
        throw new SpaceManagerError(
          "RECOVERY_REQUIRED",
          `cleanup operation '${operationId}' was interrupted and requires recover()`,
        );
      }
      if (existingResultRow) {
        const storedRes = parseResultRecord(this.workspace, existingResultRow);
        if (storedRes.planId !== planId || storedRes.planHash !== expectedPlanHash) {
          throw new SpaceManagerError("REQUEST_CONFLICT", `operationId '${operationId}' reused with different plan`);
        }
        if (storedRes.status !== "cleaned") {
          throw new SpaceManagerError(
            "RECOVERY_REQUIRED",
            `cleanup operation '${operationId}' is in status '${storedRes.status}' and requires recover()`,
          );
        }
        return toExecutionResult(storedRes);
      }

      const planRow = readInternalRow(this.workspace, `${CLEANUP_PLAN_KEY_PREFIX}${planId}`);
      if (!planRow) {
        throw new SpaceManagerError("NOT_FOUND", `cleanup plan '${planId}' does not exist`);
      }
      const plan = parsePlanRecord(this.workspace, planRow);
      if (plan.operationId !== operationId) {
        throw new SpaceManagerError("REQUEST_CONFLICT", `plan '${planId}' belongs to operation '${plan.operationId}', not '${operationId}'`);
      }
      if (plan.planHash !== expectedPlanHash) {
        throw new SpaceManagerError("PLAN_STALE", `plan '${planId}' hash does not match expectedPlanHash`);
      }
      if (plan.status !== "ready" || plan.blocked.length > 0 || plan.targets.length === 0) {
        throw new SpaceManagerError("CLOSURE_REQUIRED", `plan '${planId}' is blocked and cannot execute`);
      }

      const targetRecords = plan.targets.map((t) => readStoredResource(this.workspace, t.resourceId));
      const allResources = readAllStoredResources(this.workspace);
      const leaseInfo = inspectProjectLeaseStrict(this.workspace);
      if (leaseInfo.corrupt) {
        throw new SpaceManagerError("IDENTITY_MISMATCH", "corrupt workspace write lease metadata");
      }

      const existingPendings = listAllPendingCleanups(this.workspace);
      if (existingPendings.length > 0) {
        throw new SpaceManagerError(
          "RECOVERY_REQUIRED",
          `another cleanup operation '${existingPendings[0].operationId}' is pending recovery`,
        );
      }

      const liveSeenFiles = new Map<string, number>();
      const reEvaluated = await this.evaluateTargetReadiness(targetRecords, allResources, leaseInfo, liveSeenFiles);
      if (reEvaluated.blocked.length > 0) {
        throw new SpaceManagerError(
          "PLAN_STALE",
          `resource readiness changed since plan '${planId}': ${reEvaluated.blocked.map((b) => b.reasons.join(",")).join("; ")}`,
        );
      }
      for (const planTarget of plan.targets) {
        const liveTarget = reEvaluated.targets.find((lt) => lt.resourceId === planTarget.resourceId);
        if (!liveTarget || liveTarget.treeHash !== planTarget.treeHash) {
          throw new SpaceManagerError(
            "PLAN_STALE",
            `target '${planTarget.resourceId}' directory tree changed since plan '${planId}'`,
          );
        }
      }

      for (const baseBinding of plan.summaryBindings) {
        const liveBinding = reEvaluated.summaryBindings.find((b) => b.roundId === baseBinding.roundId);
        if (!liveBinding || liveBinding.baseVersion !== baseBinding.baseVersion) {
          throw new SpaceManagerError(
            "STALE_VERSION",
            `summary version changed for round '${baseBinding.roundId}' before execution`,
          );
        }
        if (liveBinding.baseContentHash !== baseBinding.baseContentHash) {
          throw new SpaceManagerError(
            "IDENTITY_MISMATCH",
            `summary content changed for round '${baseBinding.roundId}' without version increment`,
          );
        }
      }

      const quarantineRootRel = `${QUARANTINE_DIR_NAME}/${sha256Text(operationId).slice(0, 24)}`;
      const pendingTargets: StoredPendingTarget[] = plan.targets.map((t) => {
        const { normalizedPath, safety } = inspectPathSafetyOrThrow(
          this.workspace.root,
          t.path,
          t.kind,
          t.producerId,
        );
        if (!safety.targetStat) {
          throw new SpaceManagerError("PLAN_STALE", `target '${t.resourceId}' disappeared before claim`);
        }
        const measured = measureTreeSafely(safety.targetAbs, normalizedPath, new Map());
        if (measured.treeHash !== t.treeHash) {
          throw new SpaceManagerError("PLAN_STALE", `target '${t.resourceId}' directory tree changed before claim`);
        }
        return {
          ...t,
          quarantineRel: `${quarantineRootRel}/${sha256Text(t.resourceId).slice(0, 24)}`,
          stage: "claimed",
          approvedEntries: measured.approvedEntries,
          deletionProgress: {
            active: false,
            intentRel: null,
            deletedRels: [],
          },
        };
      });

      const timestamp = now();
      const pending: StoredPendingCleanup = {
        schemaVersion: 1,
        operationId,
        planId,
        planHash: plan.planHash,
        projectId,
        requestFingerprint: sha256Text(stableJson({ projectId, operationId, planId, expectedPlanHash })),
        quarantineRootRel,
        targets: pendingTargets,
        summaryBindings: plan.summaryBindings,
        resyncedSummaryVersions: {},
        cleanedResourceIds: [],
        remaining: [],
        startedAt: timestamp,
        updatedAt: timestamp,
      };

      runWriteTransaction(this.workspace, () => {
        upsertInternalJson(this.workspace, `${CLEANUP_PENDING_KEY_PREFIX}${operationId}`, pending.requestFingerprint, pending);
      });
      await this.emitStage("claim_persisted", { operationId, planId });

      return await this.driveCleanupExecution(pending);
    } catch (error) {
      throw normalizeError(error);
    } finally {
      releaseLock();
    }
  }

  async recover(input: ExecuteCleanupRequest): Promise<CleanupExecutionResult> {
    this.workspace.assertWritable("SpaceManager.recover");
    assertExactKeys(
      input,
      ["projectId", "operationId", "planId", "expectedPlanHash", "confirmed"],
      "SpaceManager.recover request",
    );
    const projectId = assertStrictId(input.projectId, "projectId");
    const operationId = assertStrictId(input.operationId, "operationId");
    const planId = assertStrictId(input.planId, "planId");
    const expectedPlanHash = assertBoundedString(input.expectedPlanHash, "expectedPlanHash", 128);
    if (typeof input.confirmed !== "boolean") {
      throw new SpaceManagerError("INVALID_INPUT", "confirmed must be a boolean");
    }
    if (!input.confirmed) {
      throw new SpaceManagerError("CLOSURE_REQUIRED", "explicit user confirmation is required to recover cleanup");
    }

    assertWorkspaceValid(this.workspace);
    if (projectId !== this.workspace.projectId) {
      throw new SpaceManagerError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match workspace`);
    }
    if (!this.options.lifecycle) {
      throw new SpaceManagerError("CLOSURE_REQUIRED", "lifecycle provider is required to recover cleanup");
    }

    const releaseLock = this.acquireExclusiveClaimLock();
    try {
      const pendingRow = readInternalRow(this.workspace, `${CLEANUP_PENDING_KEY_PREFIX}${operationId}`);
      const resultRow = readInternalRow(this.workspace, `${CLEANUP_RESULT_KEY_PREFIX}${operationId}`);

      if (!pendingRow) {
        if (!resultRow) {
          throw new SpaceManagerError("NOT_FOUND", `no pending or completed cleanup operation '${operationId}'`);
        }
        const storedRes = parseResultRecord(this.workspace, resultRow);
        if (storedRes.planId !== planId || storedRes.planHash !== expectedPlanHash) {
          throw new SpaceManagerError("REQUEST_CONFLICT", `operationId '${operationId}' does not match plan`);
        }
        if (storedRes.status !== "cleaned") {
          throw new SpaceManagerError(
            "IDENTITY_MISMATCH",
            `cleanup operation '${operationId}' has non-terminal result status '${storedRes.status}' without pending state`,
          );
        }
        return toExecutionResult(storedRes);
      }

      const pending = parsePendingRecord(this.workspace, pendingRow);
      if (pending.planId !== planId || pending.planHash !== expectedPlanHash) {
        throw new SpaceManagerError("REQUEST_CONFLICT", `pending operation '${operationId}' does not match plan`);
      }

      await this.verifyPendingBeforeRecovery(pending);
      return await this.driveCleanupExecution(pending);
    } catch (error) {
      throw normalizeError(error);
    } finally {
      releaseLock();
    }
  }

  private async driveCleanupExecution(pending: StoredPendingCleanup): Promise<CleanupExecutionResult> {
    const savePending = () => {
      pending.updatedAt = now();
      runWriteTransaction(this.workspace, () => {
        upsertInternalJson(
          this.workspace,
          `${CLEANUP_PENDING_KEY_PREFIX}${pending.operationId}`,
          pending.requestFingerprint,
          pending,
        );
      });
    };

    const qOpDir = assertQuarantineOperationSafe(
      this.workspace,
      pending.quarantineRootRel,
      pending.targets.map((t) => t.quarantineRel),
    );
    fs.mkdirSync(qOpDir, { recursive: true });

    const remainingMap = new Map<string, RemainingCleanupTarget>();
    const cleanedPrimaryIds: string[] = [];

    for (const target of pending.targets) {
      if (target.stage === "removed") {
        cleanedPrimaryIds.push(target.resourceId);
        continue;
      }

      const { normalizedPath, safety } = inspectPathSafetyOrThrow(
        this.workspace.root,
        target.path,
        target.kind,
        target.producerId,
      );
      const qTargetAbs = resolveContainedDataSubpath(this.workspace, target.quarantineRel);

      if (target.stage === "claimed") {
        if (fs.existsSync(qTargetAbs)) {
          if (safety.targetStat) {
            throw new SpaceManagerError(
              "IDENTITY_MISMATCH",
              `both live target '${target.path}' and quarantine path '${target.quarantineRel}' exist`,
            );
          }
          const qStat = fs.lstatSync(qTargetAbs, { bigint: true });
          if (qStat.isSymbolicLink() || fs.realpathSync.native(qTargetAbs) !== resolve(qTargetAbs)) {
            throw new SpaceManagerError("PATH_UNSAFE", `quarantine target '${target.quarantineRel}' is a symbolic link`);
          }
          if (!sameRootIdentity(target.rootIdentity, captureRootIdentity(qStat))) {
            throw new SpaceManagerError("IDENTITY_MISMATCH", `quarantined target '${target.resourceId}' root identity changed`);
          }
          const measured = measureTreeSafely(qTargetAbs, normalizedPath, new Map());
          if (measured.treeHash !== target.treeHash) {
            throw new SpaceManagerError("PLAN_STALE", `quarantined target '${target.resourceId}' file set changed`);
          }
          target.stage = "quarantined";
          savePending();
        } else if (!safety.targetStat) {
          throw new SpaceManagerError(
            "IDENTITY_MISMATCH",
            `target '${normalizedPath}' disappeared unexpectedly before quarantine`,
          );
        } else {
          const liveIdentity = captureRootIdentity(safety.targetStat);
          if (!sameRootIdentity(target.rootIdentity, liveIdentity)) {
            throw new SpaceManagerError("IDENTITY_MISMATCH", `target '${target.resourceId}' root identity changed before quarantine`);
          }
          try {
            fs.renameSync(safety.targetAbs, qTargetAbs);
            target.stage = "quarantined";
            savePending();
            await this.emitStage("target_quarantined", {
              operationId: pending.operationId,
              planId: pending.planId,
              resourceId: target.resourceId,
            });
          } catch (error) {
            const errCode = (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN";
            if (BUSY_FS_CODES.has(errCode)) {
              remainingMap.set(target.resourceId, {
                resourceId: target.resourceId,
                path: target.path,
                reasons: ["RESOURCE_BUSY"],
                nextTrigger: "release file lock or permissions and retry recover()",
                code: "RESOURCE_BUSY",
                message: `target '${target.path}' is locked or denied (${errCode})`,
              });
              continue;
            }
            throw normalizeError(error);
          }
        }
      }

      if (target.stage === "quarantined") {
        try {
          removeQuarantinedTree(qTargetAbs, target, savePending);
          target.stage = "removed";
          savePending();
          await this.emitStage("target_removed", {
            operationId: pending.operationId,
            planId: pending.planId,
            resourceId: target.resourceId,
          });
          cleanedPrimaryIds.push(target.resourceId);
        } catch (error) {
          const errCode = (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN";
          if (BUSY_FS_CODES.has(errCode)) {
            if (target.deletionProgress.intentRel !== null) {
              const intentAbs =
                target.deletionProgress.intentRel === "."
                  ? qTargetAbs
                  : join(qTargetAbs, target.deletionProgress.intentRel);
              if (fs.existsSync(intentAbs)) {
                target.deletionProgress.intentRel = null;
                savePending();
              }
            }
            remainingMap.set(target.resourceId, {
              resourceId: target.resourceId,
              path: target.path,
              reasons: ["RESOURCE_BUSY"],
              nextTrigger: "release file lock or permissions and retry recover()",
              code: "RESOURCE_BUSY",
              message: `quarantined target '${target.path}' could not be removed yet (${errCode})`,
            });
            continue;
          }
          throw normalizeError(error);
        }
      }
    }

    const remainingList = Array.from(remainingMap.values());
    const cleanedCoveredIdsSet = new Set<string>();
    const cleanedPaths: string[] = [];
    let logicalDeletedBytes = 0;

    for (const target of pending.targets) {
      if (target.stage === "removed") {
        cleanedPaths.push(target.path);
        logicalDeletedBytes += target.logicalBytes;
        for (const cid of target.coveredResourceIds) {
          cleanedCoveredIdsSet.add(cid);
        }
      }
    }

    pending.cleanedResourceIds = Array.from(cleanedCoveredIdsSet).sort();
    pending.remaining = remainingList;
    savePending();

    const completedAt = now();
    const prelimStatus: StoredCleanupResult["status"] =
      remainingList.length === 0
        ? "cleaned"
        : pending.cleanedResourceIds.length > 0
          ? "partial"
          : "blocked";

    const initialBindings: CleanedSummaryRef[] = pending.summaryBindings.map((b) => ({
      projectId: b.projectId,
      taskId: b.taskId,
      roundId: b.roundId,
      version: pending.resyncedSummaryVersions[b.roundId] ?? b.baseVersion,
      path: b.basePath,
      contentHash: b.baseContentHash,
    }));

    const prelimResult: StoredCleanupResult = {
      schemaVersion: 1,
      operationId: pending.operationId,
      planId: pending.planId,
      planHash: pending.planHash,
      projectId: pending.projectId,
      status: prelimStatus,
      cleanedResourceIds: pending.cleanedResourceIds,
      remaining: remainingList,
      summaryBindings: initialBindings,
      cost: {
        logicalDeletedBytes,
        allocatedDeletedBytes: null,
      },
      completedAt,
    };

    runWriteTransaction(this.workspace, () => {
      upsertInternalJson(
        this.workspace,
        `${CLEANUP_RESULT_KEY_PREFIX}${pending.operationId}`,
        computeCleanupResultFingerprint(prelimResult),
        prelimResult,
      );
      if (pending.cleanedResourceIds.length > 0) {
        const cleanedAt = now();
        for (const cid of pending.cleanedResourceIds) {
          markResourceCleanedInTx(this.workspace, cid, {
            operationId: pending.operationId,
            planId: pending.planId,
            cleanedAt,
            summaryBindings: initialBindings,
          });
        }
      }
    });
    await this.emitStage("result_persisted", {
      operationId: pending.operationId,
      planId: pending.planId,
    });

    if (remainingList.length > 0) {
      return toExecutionResult(prelimResult);
    }

    const summaryStore = new RoundSummaryStore(this.workspace);
    const updatedSummaryRefs: CleanedSummaryRef[] = [];

    for (const binding of pending.summaryBindings) {
      const roundId = binding.roundId;
      const summaryPrefix = makeCleanupSummaryOpPrefix(pending.operationId, roundId);
      const summaryPendingRow = readInternalRow(this.workspace, `__pa_internal__:summary:pending:${roundId}`);
      if (summaryPendingRow) {
        const pendingObj = parseJsonStrict(summaryPendingRow.result, `summary pending '${roundId}'`);
        const pendingOp = typeof pendingObj.operationId === "string" ? pendingObj.operationId : "";
        if (pendingOp.startsWith(summaryPrefix)) {
          const recovered = summaryStore.recoverSummary({
            projectId: this.workspace.projectId,
            roundId,
            operationId: pendingOp,
          });
          updatedSummaryRefs.push({
            projectId: recovered.locator.projectId,
            taskId: recovered.locator.taskId,
            roundId: recovered.locator.roundId,
            version: recovered.locator.version,
            path: recovered.locator.path,
            contentHash: recovered.locator.contentHash,
          });
          continue;
        }
      }

      const currentSummary = summaryStore.getSummary(roundId);
      const expectedVersion = pending.resyncedSummaryVersions[roundId] ?? binding.baseVersion;

      if (currentSummary.locator.lastOperationId.startsWith(summaryPrefix)) {
        updatedSummaryRefs.push({
          projectId: currentSummary.locator.projectId,
          taskId: currentSummary.locator.taskId,
          roundId: currentSummary.locator.roundId,
          version: currentSummary.locator.version,
          path: currentSummary.locator.path,
          contentHash: currentSummary.locator.contentHash,
        });
        continue;
      }

      if (currentSummary.locator.version !== expectedVersion) {
        pending.resyncedSummaryVersions[roundId] = currentSummary.locator.version;
        savePending();
        throw new SpaceManagerError(
          "STALE_VERSION",
          `summary for round '${roundId}' advanced externally from version ${expectedVersion} to ${currentSummary.locator.version}; retry recover() to re-bind CAS`,
        );
      }

      const parsedPayload = parseCanonicalSummaryPayload(currentSummary.markdown, {
        projectId: currentSummary.locator.projectId,
        taskId: currentSummary.locator.taskId,
        roundId: currentSummary.locator.roundId,
        version: currentSummary.locator.version,
        result: currentSummary.locator.result,
      });

      const sectionBody = buildCleanupSummaryBlock({
        operationId: pending.operationId,
        planId: pending.planId,
        planHash: pending.planHash,
        cleanedAt: completedAt,
        cleanedResourceIds: pending.cleanedResourceIds,
        cleanedPaths,
        logicalDeletedBytes,
        remaining: remainingList,
      });

      const nextChanges = upsertSpaceCleanupChangesSection(parsedPayload.changes, sectionBody);
      const summaryOpId = `${summaryPrefix}v${currentSummary.locator.version}`;

      const written = summaryStore.writeSummary({
        projectId: currentSummary.locator.projectId,
        taskId: currentSummary.locator.taskId,
        roundId: currentSummary.locator.roundId,
        operationId: summaryOpId,
        expectedVersion: currentSummary.locator.version,
        summary: {
          result: parsedPayload.result,
          changes: nextChanges,
          validation: parsedPayload.validation,
          importantDefects: parsedPayload.importantDefects,
          remaining: parsedPayload.remaining,
          limitations: parsedPayload.limitations,
        },
      });

      updatedSummaryRefs.push({
        projectId: written.locator.projectId,
        taskId: written.locator.taskId,
        roundId: written.locator.roundId,
        version: written.locator.version,
        path: written.locator.path,
        contentHash: written.locator.contentHash,
      });
    }

    const finalResult: StoredCleanupResult = {
      schemaVersion: 1,
      operationId: pending.operationId,
      planId: pending.planId,
      planHash: pending.planHash,
      projectId: pending.projectId,
      status: "cleaned",
      cleanedResourceIds: pending.cleanedResourceIds,
      remaining: [],
      summaryBindings: updatedSummaryRefs,
      cost: {
        logicalDeletedBytes,
        allocatedDeletedBytes: null,
      },
      completedAt: now(),
    };

    runWriteTransaction(this.workspace, () => {
      upsertInternalJson(
        this.workspace,
        `${CLEANUP_RESULT_KEY_PREFIX}${pending.operationId}`,
        computeCleanupResultFingerprint(finalResult),
        finalResult,
      );
      const cleanedAt = finalResult.completedAt;
      for (const cid of pending.cleanedResourceIds) {
        markResourceCleanedInTx(this.workspace, cid, {
          operationId: pending.operationId,
          planId: pending.planId,
          cleanedAt,
          summaryBindings: updatedSummaryRefs,
        });
      }
      this.workspace.db
        .prepare("DELETE FROM requests WHERE key = ?")
        .run(`${CLEANUP_PENDING_KEY_PREFIX}${pending.operationId}`);
      this.workspace.db
        .prepare("DELETE FROM requests WHERE key = ?")
        .run(`${CLEANUP_PLAN_KEY_PREFIX}${pending.planId}`);
    });

    await this.emitStage("summary_replaced", {
      operationId: pending.operationId,
      planId: pending.planId,
    });

    removeEmptyQuarantineDirs(this.workspace, pending.quarantineRootRel);
    return toExecutionResult(finalResult);
  }
}
