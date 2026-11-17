import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { assertContained, type WorkspaceStore } from "../workspace/project-store.ts";

export type ResourceErrorCode =
  | "INVALID_INPUT"
  | "PATH_UNSAFE"
  | "REQUEST_CONFLICT"
  | "IDENTITY_MISMATCH"
  | "NOT_FOUND"
  | "RESOURCE_BUSY"
  | "READ_ONLY_RESTORE";

export class ResourceError extends Error {
  readonly code: ResourceErrorCode;

  constructor(code: ResourceErrorCode, message: string) {
    super(message);
    this.name = "ResourceError";
    this.code = code;
  }
}

export type ResourceKind = "candidate" | "run" | "temporary";

export interface ConsumerInput {
  consumerId: string;
  taskId: string;
  roundId: string;
  reason: string;
  releaseCondition: string;
  nextTrigger: string;
}

export interface StoredConsumer extends ConsumerInput {
  state: "active" | "released";
  updatedAt: string;
}

export interface CleanedSummaryRef {
  projectId: string;
  taskId: string;
  roundId: string;
  version: number;
  path: string;
  contentHash: string;
}

export interface CleanedResourceMetadata {
  operationId: string;
  planId: string;
  cleanedAt: string;
  summaryBindings: CleanedSummaryRef[];
}

export interface ResourceRecord {
  resourceId: string;
  projectId: string;
  taskId: string;
  roundId: string;
  kind: ResourceKind;
  producerId: string;
  path: string;
  materialized: boolean;
  consumers: StoredConsumer[];
  createdAt: string;
  cleanupState?: "cleaned";
  cleaned?: CleanedResourceMetadata;
}

export interface RegisterResourceRequest {
  projectId: string;
  taskId: string;
  roundId: string;
  operationId: string;
  kind: ResourceKind;
  producerId: string;
  path: string;
  consumer: ConsumerInput;
}

export interface RetainResourceRequest {
  projectId: string;
  resourceId: string;
  operationId: string;
  consumer: ConsumerInput;
}

export interface ReleaseResourceRequest {
  projectId: string;
  resourceId: string;
  operationId: string;
  consumerId: string;
}

export interface RootIdentity {
  kind: "directory" | "file";
  dev: string;
  ino: string;
  birthtimeNs: string;
}

export interface StoredResourceRecord extends ResourceRecord {
  schemaVersion: 1;
  rootIdentity: RootIdentity | null;
}

interface StoredOpReceipt {
  schemaVersion: 1;
  opType: "register" | "retain" | "release";
  operationId: string;
  projectId: string;
  resourceId: string;
  fingerprint: string;
}

export const RESOURCE_KEY_PREFIX = "__pa_internal__:resource:";
export const RESOURCE_OP_KEY_PREFIX = "__pa_internal__:resource_op:";
export const CLEANUP_PLAN_KEY_PREFIX = "__pa_internal__:cleanup:plan:";
export const CLEANUP_PENDING_KEY_PREFIX = "__pa_internal__:cleanup:pending:";
export const CLEANUP_RESULT_KEY_PREFIX = "__pa_internal__:cleanup:result:";

const CANDIDATE_ID_KEY_PREFIX = "__pa_internal__:candidate_id:";
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_FORBIDDEN_CHAR_RE = /[<>:"/\\|?*]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const BUSY_BACKOFF_MS = [10, 20, 40, 80, 120];
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function now(): string {
  return new Date().toISOString();
}

export function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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

function assertAllowedKeys(
  obj: unknown,
  requiredKeys: readonly string[],
  label: string,
  optionalKeys: readonly string[] = [],
): asserts obj is Record<string, unknown> {
  if (!isPlainObject(obj)) {
    throw new ResourceError("INVALID_INPUT", `${label} must be a plain object`);
  }
  const actual = Object.keys(obj);
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  for (const key of actual) {
    if (!allowed.has(key)) {
      throw new ResourceError("INVALID_INPUT", `${label} contains unexpected key '${key}'`);
    }
  }
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new ResourceError("INVALID_INPUT", `${label} is missing required key '${key}'`);
    }
  }
}

export function assertBoundedString(
  value: unknown,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new ResourceError("INVALID_INPUT", `${field} must be a string`);
  }
  if (value.length === 0 || value.length > maxLength || value.trim().length === 0 || value.trim() !== value) {
    throw new ResourceError("INVALID_INPUT", `${field} must be a non-empty trimmed string up to ${maxLength} chars`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new ResourceError("INVALID_INPUT", `${field} contains control characters`);
  }
  return value;
}

export function assertWorkspaceValid(workspace: WorkspaceStore): void {
  if (!workspace || typeof workspace !== "object" || !workspace.db || typeof workspace.assertIntact !== "function") {
    throw new ResourceError("INVALID_INPUT", "invalid workspace store");
  }
  try {
    workspace.assertIntact();
  } catch (error) {
    throw new ResourceError(
      "IDENTITY_MISMATCH",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function assertTaskAndRoundOwned(workspace: WorkspaceStore, taskId: string, roundId: string, context: string): void {
  const taskRow = workspace.db
    .prepare("SELECT id FROM tasks WHERE id = ?")
    .get(taskId) as { id?: unknown } | undefined;
  if (!taskRow) {
    throw new ResourceError("IDENTITY_MISMATCH", `${context} task '${taskId}' does not belong to workspace`);
  }
  const roundRow = workspace.db
    .prepare("SELECT id FROM rounds WHERE id = ? AND task_id = ?")
    .get(roundId, taskId) as { id?: unknown } | undefined;
  if (!roundRow) {
    throw new ResourceError("IDENTITY_MISMATCH", `${context} round '${roundId}' does not belong to task '${taskId}'`);
  }
}

function parseConsumerInput(workspace: WorkspaceStore, raw: unknown): ConsumerInput {
  assertAllowedKeys(
    raw,
    ["consumerId", "taskId", "roundId", "reason", "releaseCondition", "nextTrigger"],
    "consumer",
    ["state", "updatedAt"],
  );
  if (raw.state !== undefined && raw.state !== "active" && raw.state !== "released") {
    throw new ResourceError("INVALID_INPUT", "consumer.state must be 'active' or 'released'");
  }
  if (raw.updatedAt !== undefined && typeof raw.updatedAt !== "string") {
    throw new ResourceError("INVALID_INPUT", "consumer.updatedAt must be a string");
  }
  const parsed: ConsumerInput = {
    consumerId: assertBoundedString(raw.consumerId, "consumer.consumerId", 128),
    taskId: assertBoundedString(raw.taskId, "consumer.taskId", 128),
    roundId: assertBoundedString(raw.roundId, "consumer.roundId", 128),
    reason: assertBoundedString(raw.reason, "consumer.reason", 1024),
    releaseCondition: assertBoundedString(raw.releaseCondition, "consumer.releaseCondition", 1024),
    nextTrigger: assertBoundedString(raw.nextTrigger, "consumer.nextTrigger", 1024),
  };
  assertTaskAndRoundOwned(workspace, parsed.taskId, parsed.roundId, "consumer");
  return parsed;
}

export function validateControlledPathSyntax(
  rawPath: unknown,
  kind: ResourceKind,
  producerId: string,
): string {
  if (typeof rawPath !== "string") {
    throw new ResourceError("INVALID_INPUT", "path must be a string");
  }
  if (rawPath.length === 0 || rawPath.trim().length === 0) {
    throw new ResourceError("INVALID_INPUT", "path must be a non-empty string");
  }
  if (rawPath.length > 260) {
    throw new ResourceError("PATH_UNSAFE", "path exceeds maximum relative length");
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new ResourceError("PATH_UNSAFE", "path contains control characters");
  }
  if (
    rawPath.includes("\\") ||
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    /^[a-zA-Z]:/.test(rawPath) ||
    rawPath.includes(":")
  ) {
    throw new ResourceError("PATH_UNSAFE", `unsafe path syntax '${rawPath}'`);
  }

  const segments = rawPath.split("/");
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      seg.trim() !== seg ||
      seg.endsWith(".") ||
      WINDOWS_FORBIDDEN_CHAR_RE.test(seg) ||
      WINDOWS_RESERVED_NAME_RE.test(seg)
    ) {
      throw new ResourceError("PATH_UNSAFE", `unsafe path segment in '${rawPath}'`);
    }
  }

  if (segments[0] !== ".personal-agent" || segments.length < 3) {
    throw new ResourceError("PATH_UNSAFE", `path '${rawPath}' is outside controlled resource roots`);
  }

  const bucket = segments[1];
  if (kind === "candidate") {
    if (bucket !== "workspaces" || segments.length !== 3) {
      throw new ResourceError("PATH_UNSAFE", `candidate path '${rawPath}' must be '.personal-agent/workspaces/<candidateId>'`);
    }
    if (segments[2] !== producerId) {
      throw new ResourceError("IDENTITY_MISMATCH", `candidate path '${rawPath}' disagrees with producerId '${producerId}'`);
    }
  } else if (kind === "run") {
    if (bucket !== "runs" || segments.length !== 3) {
      throw new ResourceError("PATH_UNSAFE", `run path '${rawPath}' must be '.personal-agent/runs/<runId>'`);
    }
    if (segments[2] !== producerId) {
      throw new ResourceError("IDENTITY_MISMATCH", `run path '${rawPath}' disagrees with producerId '${producerId}'`);
    }
  } else {
    if (bucket !== "runtime") {
      throw new ResourceError("PATH_UNSAFE", `temporary path '${rawPath}' must reside under '.personal-agent/runtime/'`);
    }
  }

  return segments.join("/");
}

export function inspectControlledPathSafety(
  workspaceRoot: string,
  normalizedPath: string,
): {
  workspaceReal: string;
  targetAbs: string;
  targetStat: fs.BigIntStats | null;
} {
  let workspaceReal: string;
  try {
    workspaceReal = fs.realpathSync.native(workspaceRoot);
  } catch (error) {
    throw new ResourceError("PATH_UNSAFE", `workspace root realpath failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const segments = normalizedPath.split("/");
  let currentAbs = workspaceRoot;
  let targetStat: fs.BigIntStats | null = null;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    currentAbs = join(currentAbs, seg);
    const isFinal = i === segments.length - 1;

    let st: fs.BigIntStats;
    try {
      st = fs.lstatSync(currentAbs, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        targetStat = null;
        return { workspaceReal, targetAbs: join(workspaceRoot, ...segments), targetStat };
      }
      throw new ResourceError("PATH_UNSAFE", `cannot inspect path '${normalizedPath}': ${code ?? String(error)}`);
    }

    if (st.isSymbolicLink()) {
      throw new ResourceError("PATH_UNSAFE", `path '${normalizedPath}' traverses a symbolic link or junction`);
    }

    let realCur: string;
    try {
      realCur = fs.realpathSync.native(currentAbs);
      assertContained(workspaceRoot, realCur);
    } catch (error) {
      throw new ResourceError(
        "PATH_UNSAFE",
        error instanceof Error ? error.message : String(error),
      );
    }

    const expectedPrefixReal = join(workspaceReal, ...segments.slice(0, i + 1));
    if (realCur !== expectedPrefixReal) {
      throw new ResourceError("PATH_UNSAFE", `path '${normalizedPath}' resolved to unexpected target or case alias`);
    }

    if (!isFinal && !st.isDirectory()) {
      throw new ResourceError("PATH_UNSAFE", `ancestor of '${normalizedPath}' is not a directory`);
    }
    if (isFinal) {
      if (!st.isDirectory() && !st.isFile()) {
        throw new ResourceError("PATH_UNSAFE", `target '${normalizedPath}' has unsupported filesystem type`);
      }
      targetStat = st;
    }
  }

  return { workspaceReal, targetAbs: currentAbs, targetStat };
}

export function captureRootIdentity(stat: fs.BigIntStats): RootIdentity {
  return {
    kind: stat.isDirectory() ? "directory" : "file",
    dev: String(stat.dev),
    ino: String(stat.ino),
    birthtimeNs: String(stat.birthtimeNs),
  };
}

export function sameRootIdentity(a: RootIdentity | null, b: RootIdentity | null): boolean {
  if (!a || !b) return false;
  return a.kind === b.kind && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function isExactCaseParentOrChild(a: string, b: string): boolean {
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function sameOrOverlappingCaseInsensitive(a: string, b: string): boolean {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al === bl || al.startsWith(`${bl}/`) || bl.startsWith(`${al}/`);
}

export function isResourceClaimedByPendingCleanup(
  workspace: WorkspaceStore,
  resourceId: string,
  resourcePath?: string,
): boolean {
  const rows = workspace.db
    .prepare("SELECT key, result FROM requests WHERE key LIKE ? ORDER BY key")
    .all(`${CLEANUP_PENDING_KEY_PREFIX}%`) as Array<{ key?: unknown; result?: unknown }>;

  for (const row of rows) {
    if (typeof row.result !== "string") {
      throw new ResourceError("IDENTITY_MISMATCH", `corrupt cleanup pending row '${String(row.key)}'`);
    }
    let pending: unknown;
    try {
      pending = JSON.parse(row.result);
    } catch {
      throw new ResourceError("IDENTITY_MISMATCH", `corrupt cleanup pending JSON '${String(row.key)}'`);
    }
    if (!isPlainObject(pending) || pending.projectId !== workspace.projectId || !Array.isArray(pending.targets)) {
      throw new ResourceError("IDENTITY_MISMATCH", `invalid cleanup pending payload '${String(row.key)}'`);
    }
    for (const target of pending.targets) {
      if (!isPlainObject(target) || typeof target.resourceId !== "string" || typeof target.path !== "string") {
        throw new ResourceError("IDENTITY_MISMATCH", `invalid cleanup pending target '${String(row.key)}'`);
      }
      if (resourceId && target.resourceId === resourceId) {
        return true;
      }
      if (Array.isArray(target.coveredResourceIds) && resourceId && target.coveredResourceIds.includes(resourceId)) {
        return true;
      }
      if (resourcePath && sameOrOverlappingCaseInsensitive(target.path, resourcePath)) {
        return true;
      }
    }
  }
  return false;
}

function assertProducerOwned(
  workspace: WorkspaceStore,
  kind: ResourceKind,
  producerId: string,
  taskId: string,
  roundId: string,
): void {
  if (kind === "candidate") {
    const row = workspace.db
      .prepare("SELECT result FROM requests WHERE key = ?")
      .get(`${CANDIDATE_ID_KEY_PREFIX}${producerId}`) as { result?: unknown } | undefined;
    if (!row || typeof row.result !== "string") {
      throw new ResourceError("IDENTITY_MISMATCH", `unknown candidate producer '${producerId}'`);
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.result) as Record<string, unknown>;
    } catch {
      throw new ResourceError("IDENTITY_MISMATCH", `corrupt candidate state for '${producerId}'`);
    }
    if (
      parsed.candidateId !== producerId ||
      parsed.projectId !== workspace.projectId ||
      parsed.taskId !== taskId ||
      parsed.roundId !== roundId
    ) {
      throw new ResourceError("IDENTITY_MISMATCH", `candidate '${producerId}' does not match project/task/round`);
    }
    return;
  }

  if (kind === "run") {
    const row = workspace.db
      .prepare("SELECT id, project_id, task_id, round_id FROM runs WHERE id = ?")
      .get(producerId) as { id?: unknown; project_id?: unknown; task_id?: unknown; round_id?: unknown } | undefined;
    if (
      !row ||
      row.id !== producerId ||
      row.project_id !== workspace.projectId ||
      row.task_id !== taskId ||
      row.round_id !== roundId
    ) {
      throw new ResourceError("IDENTITY_MISMATCH", `run '${producerId}' does not exist or match project/task/round`);
    }
  }
}

function parseRootIdentity(raw: unknown, materialized: boolean): RootIdentity | null {
  if (!materialized) {
    if (raw !== null) {
      throw new ResourceError("IDENTITY_MISMATCH", "unmaterialized resource has non-null root identity");
    }
    return null;
  }
  if (!isPlainObject(raw)) {
    throw new ResourceError("IDENTITY_MISMATCH", "materialized resource is missing root identity");
  }
  if (
    (raw.kind !== "directory" && raw.kind !== "file") ||
    typeof raw.dev !== "string" ||
    typeof raw.ino !== "string" ||
    typeof raw.birthtimeNs !== "string" ||
    raw.dev.length === 0 ||
    raw.ino.length === 0 ||
    raw.birthtimeNs.length === 0
  ) {
    throw new ResourceError("IDENTITY_MISMATCH", "corrupt root identity metadata");
  }
  return {
    kind: raw.kind,
    dev: raw.dev,
    ino: raw.ino,
    birthtimeNs: raw.birthtimeNs,
  };
}

function parseStoredResourceRow(
  row: { key?: unknown; fingerprint?: unknown; result?: unknown },
  workspace: WorkspaceStore,
  expectedResourceId?: string,
): StoredResourceRecord {
  const expectedProjectId = workspace.projectId;
  if (typeof row.key !== "string" || typeof row.result !== "string" || typeof row.fingerprint !== "string") {
    throw new ResourceError("IDENTITY_MISMATCH", "corrupt resource row column");
  }
  const keyId = row.key.slice(RESOURCE_KEY_PREFIX.length);
  let raw: unknown;
  try {
    raw = JSON.parse(row.result);
  } catch {
    throw new ResourceError("IDENTITY_MISMATCH", `corrupt resource JSON for '${keyId}'`);
  }
  if (!isPlainObject(raw)) {
    throw new ResourceError("IDENTITY_MISMATCH", `corrupt resource payload for '${keyId}'`);
  }
  if (raw.schemaVersion !== 1) {
    throw new ResourceError("IDENTITY_MISMATCH", `unsupported resource schemaVersion for '${keyId}'`);
  }

  const requiredKeys = [
    "schemaVersion",
    "resourceId",
    "projectId",
    "taskId",
    "roundId",
    "kind",
    "producerId",
    "path",
    "materialized",
    "consumers",
    "createdAt",
    "rootIdentity",
  ];
  for (const k of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(raw, k)) {
      throw new ResourceError("IDENTITY_MISMATCH", `resource '${keyId}' missing field '${k}'`);
    }
  }

  if (
    typeof raw.resourceId !== "string" ||
    raw.resourceId !== keyId ||
    (expectedResourceId !== undefined && raw.resourceId !== expectedResourceId) ||
    typeof raw.projectId !== "string" ||
    raw.projectId !== expectedProjectId ||
    typeof raw.taskId !== "string" ||
    raw.taskId.length === 0 ||
    typeof raw.roundId !== "string" ||
    raw.roundId.length === 0 ||
    (raw.kind !== "candidate" && raw.kind !== "run" && raw.kind !== "temporary") ||
    typeof raw.producerId !== "string" ||
    raw.producerId.length === 0 ||
    typeof raw.path !== "string" ||
    raw.path.length === 0 ||
    typeof raw.materialized !== "boolean" ||
    typeof raw.createdAt !== "string" ||
    raw.createdAt.length === 0 ||
    !Array.isArray(raw.consumers)
  ) {
    throw new ResourceError("IDENTITY_MISMATCH", `resource '${keyId}' failed strict structure validation`);
  }

  if (sha256Text(raw.path) !== row.fingerprint) {
    throw new ResourceError("IDENTITY_MISMATCH", `resource '${keyId}' path fingerprint mismatch`);
  }

  assertTaskAndRoundOwned(workspace, raw.taskId, raw.roundId, `resource '${keyId}'`);

  const rootIdentity = parseRootIdentity(raw.rootIdentity, raw.materialized);
  const consumers: StoredConsumer[] = [];
  const seenConsumers = new Set<string>();
  for (const item of raw.consumers) {
    if (!isPlainObject(item)) {
      throw new ResourceError("IDENTITY_MISMATCH", `resource '${keyId}' has invalid consumer entry`);
    }
    if (
      typeof item.consumerId !== "string" ||
      item.consumerId.length === 0 ||
      typeof item.taskId !== "string" ||
      item.taskId.length === 0 ||
      typeof item.roundId !== "string" ||
      item.roundId.length === 0 ||
      typeof item.reason !== "string" ||
      item.reason.length === 0 ||
      typeof item.releaseCondition !== "string" ||
      item.releaseCondition.length === 0 ||
      typeof item.nextTrigger !== "string" ||
      item.nextTrigger.length === 0 ||
      (item.state !== "active" && item.state !== "released") ||
      typeof item.updatedAt !== "string" ||
      item.updatedAt.length === 0 ||
      seenConsumers.has(item.consumerId)
    ) {
      throw new ResourceError("IDENTITY_MISMATCH", `resource '${keyId}' has corrupt consumer state`);
    }
    assertTaskAndRoundOwned(workspace, item.taskId, item.roundId, `consumer '${item.consumerId}'`);
    seenConsumers.add(item.consumerId);
    consumers.push({
      consumerId: item.consumerId,
      taskId: item.taskId,
      roundId: item.roundId,
      reason: item.reason,
      releaseCondition: item.releaseCondition,
      nextTrigger: item.nextTrigger,
      state: item.state,
      updatedAt: item.updatedAt,
    });
  }
  consumers.sort((a, b) => (a.consumerId < b.consumerId ? -1 : a.consumerId > b.consumerId ? 1 : 0));

  return {
    schemaVersion: 1,
    resourceId: raw.resourceId,
    projectId: raw.projectId,
    taskId: raw.taskId,
    roundId: raw.roundId,
    kind: raw.kind,
    producerId: raw.producerId,
    path: raw.path,
    materialized: raw.materialized,
    consumers,
    createdAt: raw.createdAt,
    rootIdentity,
    ...parseCleanupMetadata(workspace, raw.resourceId, raw.materialized, raw),
  };
}

function parseCleanupMetadata(
  workspace: WorkspaceStore,
  resourceId: string,
  materialized: boolean,
  raw: Record<string, unknown>,
): { cleanupState?: "cleaned"; cleaned?: CleanedResourceMetadata } {
  const hasState = Object.prototype.hasOwnProperty.call(raw, "cleanupState") && raw.cleanupState !== undefined;
  const hasCleaned = Object.prototype.hasOwnProperty.call(raw, "cleaned") && raw.cleaned !== undefined;
  if (!hasState && !hasCleaned) {
    return {};
  }
  if (raw.cleanupState !== "cleaned" || !isPlainObject(raw.cleaned)) {
    throw new ResourceError("IDENTITY_MISMATCH", `resource '${resourceId}' has invalid cleanupState metadata`);
  }
  if (materialized) {
    throw new ResourceError("IDENTITY_MISMATCH", `cleaned resource '${resourceId}' cannot remain marked materialized`);
  }
  const c = raw.cleaned;
  if (
    typeof c.operationId !== "string" ||
    c.operationId.length === 0 ||
    typeof c.planId !== "string" ||
    c.planId.length === 0 ||
    typeof c.cleanedAt !== "string" ||
    c.cleanedAt.length === 0 ||
    !Array.isArray(c.summaryBindings) ||
    c.summaryBindings.length === 0
  ) {
    throw new ResourceError("IDENTITY_MISMATCH", `cleaned resource '${resourceId}' has corrupt cleaned metadata`);
  }
  const summaryBindings: CleanedSummaryRef[] = [];
  for (const item of c.summaryBindings) {
    if (
      !isPlainObject(item) ||
      typeof item.projectId !== "string" ||
      item.projectId !== workspace.projectId ||
      typeof item.taskId !== "string" ||
      item.taskId.length === 0 ||
      typeof item.roundId !== "string" ||
      item.roundId.length === 0 ||
      typeof item.version !== "number" ||
      !Number.isInteger(item.version) ||
      item.version < 1 ||
      typeof item.path !== "string" ||
      item.path.length === 0 ||
      typeof item.contentHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.contentHash)
    ) {
      throw new ResourceError("IDENTITY_MISMATCH", `cleaned resource '${resourceId}' has invalid summaryBinding`);
    }
    assertTaskAndRoundOwned(workspace, item.taskId, item.roundId, `cleaned resource '${resourceId}' summaryBinding`);
    summaryBindings.push({
      projectId: item.projectId,
      taskId: item.taskId,
      roundId: item.roundId,
      version: item.version,
      path: item.path,
      contentHash: item.contentHash,
    });
  }

  const resultRow = workspace.db
    .prepare("SELECT result FROM requests WHERE key = ?")
    .get(`${CLEANUP_RESULT_KEY_PREFIX}${c.operationId}`) as { result?: unknown } | undefined;
  if (!resultRow || typeof resultRow.result !== "string") {
    throw new ResourceError(
      "IDENTITY_MISMATCH",
      `cleaned resource '${resourceId}' references missing cleanup result '${c.operationId}'`,
    );
  }
  let parsedResult: unknown;
  try {
    parsedResult = JSON.parse(resultRow.result);
  } catch {
    throw new ResourceError(
      "IDENTITY_MISMATCH",
      `cleanup result '${c.operationId}' for resource '${resourceId}' has corrupt JSON`,
    );
  }
  if (
    !isPlainObject(parsedResult) ||
    parsedResult.projectId !== workspace.projectId ||
    parsedResult.operationId !== c.operationId ||
    parsedResult.planId !== c.planId ||
    !Array.isArray(parsedResult.cleanedResourceIds) ||
    !parsedResult.cleanedResourceIds.includes(resourceId)
  ) {
    throw new ResourceError(
      "IDENTITY_MISMATCH",
      `cleaned resource '${resourceId}' does not match cleanup result '${c.operationId}'`,
    );
  }

  return {
    cleanupState: "cleaned",
    cleaned: {
      operationId: c.operationId,
      planId: c.planId,
      cleanedAt: c.cleanedAt,
      summaryBindings,
    },
  };
}

function parseOpReceiptRow(
  row: { key?: unknown; fingerprint?: unknown; result?: unknown },
  expectedProjectId: string,
  expectedOpId: string,
): StoredOpReceipt {
  if (typeof row.result !== "string" || typeof row.fingerprint !== "string") {
    throw new ResourceError("IDENTITY_MISMATCH", `corrupt operation receipt '${expectedOpId}'`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(row.result);
  } catch {
    throw new ResourceError("IDENTITY_MISMATCH", `corrupt operation receipt JSON '${expectedOpId}'`);
  }
  if (!isPlainObject(raw) || raw.schemaVersion !== 1) {
    throw new ResourceError("IDENTITY_MISMATCH", `invalid operation receipt schema '${expectedOpId}'`);
  }
  if (
    (raw.opType !== "register" && raw.opType !== "retain" && raw.opType !== "release") ||
    typeof raw.operationId !== "string" ||
    raw.operationId !== expectedOpId ||
    typeof raw.projectId !== "string" ||
    raw.projectId !== expectedProjectId ||
    typeof raw.resourceId !== "string" ||
    raw.resourceId.length === 0 ||
    typeof raw.fingerprint !== "string" ||
    raw.fingerprint !== row.fingerprint
  ) {
    throw new ResourceError("IDENTITY_MISMATCH", `corrupt operation receipt fields '${expectedOpId}'`);
  }
  return {
    schemaVersion: 1,
    opType: raw.opType,
    operationId: raw.operationId,
    projectId: raw.projectId,
    resourceId: raw.resourceId,
    fingerprint: raw.fingerprint,
  };
}

export function toPublicResource(record: StoredResourceRecord): ResourceRecord {
  const pub: ResourceRecord = {
    resourceId: record.resourceId,
    projectId: record.projectId,
    taskId: record.taskId,
    roundId: record.roundId,
    kind: record.kind,
    producerId: record.producerId,
    path: record.path,
    materialized: record.materialized,
    consumers: record.consumers.map((c) => ({ ...c })),
    createdAt: record.createdAt,
  };
  if (record.cleanupState === "cleaned" && record.cleaned) {
    pub.cleanupState = "cleaned";
    pub.cleaned = {
      operationId: record.cleaned.operationId,
      planId: record.cleaned.planId,
      cleanedAt: record.cleaned.cleanedAt,
      summaryBindings: record.cleaned.summaryBindings.map((b) => ({ ...b })),
    };
  }
  return pub;
}

export function readStoredResource(workspace: WorkspaceStore, resourceId: string): StoredResourceRecord {
  const row = workspace.db
    .prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?")
    .get(`${RESOURCE_KEY_PREFIX}${resourceId}`) as
    | { key?: unknown; fingerprint?: unknown; result?: unknown }
    | undefined;
  if (!row) {
    throw new ResourceError("NOT_FOUND", `unknown resource '${resourceId}'`);
  }
  return parseStoredResourceRow(row, workspace, resourceId);
}

export function readAllStoredResources(workspace: WorkspaceStore): StoredResourceRecord[] {
  const rows = workspace.db
    .prepare("SELECT key, fingerprint, result FROM requests WHERE key LIKE ? ORDER BY key")
    .all(`${RESOURCE_KEY_PREFIX}%`) as Array<{ key?: unknown; fingerprint?: unknown; result?: unknown }>;
  const records = rows.map((row) => parseStoredResourceRow(row, workspace));
  records.sort((a, b) => (a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0));
  return records;
}

function isBusyError(error: unknown): boolean {
  const err = error as { code?: unknown; errcode?: unknown; message?: unknown } | undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  const message = typeof err?.message === "string" ? err.message : "";
  return (
    code === "SQLITE_BUSY" ||
    code === "ERR_SQLITE_ERROR" && /database is locked|busy/i.test(message) ||
    /database is locked|SQLITE_BUSY/i.test(message)
  );
}

function runWriteTransaction<T>(workspace: WorkspaceStore, fn: () => T): T {
  const db = workspace.db as WorkspaceStore["db"] & { isTransaction?: boolean };
  const nested = Boolean(db.isTransaction);

  if (nested) {
    const sp = `pa_res_${randomUUID().replace(/-/g, "")}`;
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
        /* ignore rollback cleanup failure */
      }
      if (isBusyError(error)) {
        throw new ResourceError("RESOURCE_BUSY", "database busy during resource write");
      }
      throw error;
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
      if (isBusyError(error)) {
        if (attempt < BUSY_BACKOFF_MS.length) {
          Atomics.wait(sleepBuf, 0, 0, BUSY_BACKOFF_MS[attempt]);
          continue;
        }
        throw new ResourceError("RESOURCE_BUSY", "resource store transaction timed out waiting for database lock");
      }
      throw error;
    }
  }

  throw new ResourceError("RESOURCE_BUSY", "resource store transaction exceeded retries");
}

function upsertResourceRecord(workspace: WorkspaceStore, record: StoredResourceRecord): void {
  const sortedConsumers = [...record.consumers].sort((a, b) =>
    a.consumerId < b.consumerId ? -1 : a.consumerId > b.consumerId ? 1 : 0,
  );
  const stored: StoredResourceRecord = {
    ...record,
    consumers: sortedConsumers,
  };
  workspace.db
    .prepare(
      "INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result = excluded.result",
    )
    .run(
      `${RESOURCE_KEY_PREFIX}${stored.resourceId}`,
      sha256Text(stored.path),
      JSON.stringify(stored),
    );
}

function insertOpReceipt(workspace: WorkspaceStore, receipt: StoredOpReceipt): void {
  workspace.db
    .prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
    .run(
      `${RESOURCE_OP_KEY_PREFIX}${receipt.operationId}`,
      receipt.fingerprint,
      JSON.stringify(receipt),
    );
}

function consumersEqual(existing: StoredConsumer, incoming: ConsumerInput): boolean {
  return (
    existing.consumerId === incoming.consumerId &&
    existing.taskId === incoming.taskId &&
    existing.roundId === incoming.roundId &&
    existing.reason === incoming.reason &&
    existing.releaseCondition === incoming.releaseCondition &&
    existing.nextTrigger === incoming.nextTrigger
  );
}

export class ResourceStore {
  private readonly workspace: WorkspaceStore;

  constructor(workspace: WorkspaceStore) {
    if (!workspace || typeof workspace !== "object" || !workspace.db || typeof workspace.assertIntact !== "function") {
      throw new ResourceError("INVALID_INPUT", "ResourceStore requires a valid WorkspaceStore");
    }
    this.workspace = workspace;
  }

  register(input: RegisterResourceRequest): ResourceRecord {
    this.workspace.assertWritable("ResourceStore.register");
    assertAllowedKeys(
      input,
      ["projectId", "taskId", "roundId", "operationId", "kind", "producerId", "path", "consumer"],
      "register request",
    );
    const projectId = assertBoundedString(input.projectId, "projectId", 128);
    const taskId = assertBoundedString(input.taskId, "taskId", 128);
    const roundId = assertBoundedString(input.roundId, "roundId", 128);
    const operationId = assertBoundedString(input.operationId, "operationId", 128);
    if (input.kind !== "candidate" && input.kind !== "run" && input.kind !== "temporary") {
      throw new ResourceError("INVALID_INPUT", "kind must be 'candidate', 'run', or 'temporary'");
    }
    const producerId = assertBoundedString(input.producerId, "producerId", 128);
    const normalizedPath = validateControlledPathSyntax(input.path, input.kind, producerId);

    assertWorkspaceValid(this.workspace);
    if (projectId !== this.workspace.projectId) {
      throw new ResourceError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match workspace`);
    }
    assertTaskAndRoundOwned(this.workspace, taskId, roundId, "resource");
    const consumer = parseConsumerInput(this.workspace, input.consumer);
    assertProducerOwned(this.workspace, input.kind, producerId, taskId, roundId);
    const inspected = inspectControlledPathSafety(this.workspace.root, normalizedPath);

    const fingerprint = sha256Text(
      stableJson({
        opType: "register",
        projectId,
        taskId,
        roundId,
        kind: input.kind,
        producerId,
        path: normalizedPath,
        consumer,
      }),
    );

    return runWriteTransaction(this.workspace, () => {
      const opRow = this.workspace.db
        .prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?")
        .get(`${RESOURCE_OP_KEY_PREFIX}${operationId}`) as
        | { key?: unknown; fingerprint?: unknown; result?: unknown }
        | undefined;
      if (opRow) {
        const receipt = parseOpReceiptRow(opRow, this.workspace.projectId, operationId);
        if (receipt.opType !== "register" || receipt.fingerprint !== fingerprint) {
          throw new ResourceError("REQUEST_CONFLICT", `operationId '${operationId}' reused with different request`);
        }
        const existing = readStoredResource(this.workspace, receipt.resourceId);
        return toPublicResource(existing);
      }

      if (isResourceClaimedByPendingCleanup(this.workspace, "", normalizedPath)) {
        throw new ResourceError(
          "RESOURCE_BUSY",
          `path '${normalizedPath}' is currently claimed by an active cleanup operation`,
        );
      }

      const existingRecords = readAllStoredResources(this.workspace);
      for (const existing of existingRecords) {
        if (existing.path === normalizedPath) {
          throw new ResourceError("REQUEST_CONFLICT", `resource path '${normalizedPath}' is already registered`);
        }
        if (existing.path.toLowerCase() === normalizedPath.toLowerCase()) {
          throw new ResourceError("PATH_UNSAFE", `path '${normalizedPath}' collides case-insensitively with '${existing.path}'`);
        }
        if (sameOrOverlappingCaseInsensitive(existing.path, normalizedPath)) {
          const allowNestedTemporary =
            input.kind === "temporary" &&
            existing.kind === "temporary" &&
            existing.cleanupState !== "cleaned" &&
            existing.materialized &&
            inspected.targetStat !== null &&
            isExactCaseParentOrChild(existing.path, normalizedPath);
          if (!allowNestedTemporary) {
            throw new ResourceError("PATH_UNSAFE", `path '${normalizedPath}' overlaps existing resource '${existing.path}'`);
          }
        }
      }

      const resourceId = randomUUID();
      const timestamp = now();
      const materialized = inspected.targetStat !== null;
      const rootIdentity = inspected.targetStat ? captureRootIdentity(inspected.targetStat) : null;
      const stored: StoredResourceRecord = {
        schemaVersion: 1,
        resourceId,
        projectId,
        taskId,
        roundId,
        kind: input.kind,
        producerId,
        path: normalizedPath,
        materialized,
        consumers: [
          {
            ...consumer,
            state: "active",
            updatedAt: timestamp,
          },
        ],
        createdAt: timestamp,
        rootIdentity,
      };

      upsertResourceRecord(this.workspace, stored);
      insertOpReceipt(this.workspace, {
        schemaVersion: 1,
        opType: "register",
        operationId,
        projectId,
        resourceId,
        fingerprint,
      });

      return toPublicResource(stored);
    });
  }

  get(resourceId: string): ResourceRecord {
    const id = assertBoundedString(resourceId, "resourceId", 128);
    assertWorkspaceValid(this.workspace);
    return toPublicResource(readStoredResource(this.workspace, id));
  }

  list(): ResourceRecord[] {
    assertWorkspaceValid(this.workspace);
    return readAllStoredResources(this.workspace).map(toPublicResource);
  }

  retain(input: RetainResourceRequest): ResourceRecord {
    this.workspace.assertWritable("ResourceStore.retain");
    assertAllowedKeys(
      input,
      ["projectId", "resourceId", "operationId", "consumer"],
      "retain request",
    );
    const projectId = assertBoundedString(input.projectId, "projectId", 128);
    const resourceId = assertBoundedString(input.resourceId, "resourceId", 128);
    const operationId = assertBoundedString(input.operationId, "operationId", 128);

    assertWorkspaceValid(this.workspace);
    if (projectId !== this.workspace.projectId) {
      throw new ResourceError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match workspace`);
    }
    const consumer = parseConsumerInput(this.workspace, input.consumer);

    const fingerprint = sha256Text(
      stableJson({
        opType: "retain",
        projectId,
        resourceId,
        consumer,
      }),
    );

    return runWriteTransaction(this.workspace, () => {
      const opRow = this.workspace.db
        .prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?")
        .get(`${RESOURCE_OP_KEY_PREFIX}${operationId}`) as
        | { key?: unknown; fingerprint?: unknown; result?: unknown }
        | undefined;
      if (opRow) {
        const receipt = parseOpReceiptRow(opRow, this.workspace.projectId, operationId);
        if (receipt.opType !== "retain" || receipt.fingerprint !== fingerprint) {
          throw new ResourceError("REQUEST_CONFLICT", `operationId '${operationId}' reused with different request`);
        }
        return toPublicResource(readStoredResource(this.workspace, receipt.resourceId));
      }

      const record = readStoredResource(this.workspace, resourceId);
      if (isResourceClaimedByPendingCleanup(this.workspace, record.resourceId, record.path)) {
        throw new ResourceError("RESOURCE_BUSY", `resource '${resourceId}' is currently claimed by cleanup`);
      }
      if (record.cleanupState === "cleaned") {
        throw new ResourceError("REQUEST_CONFLICT", `resource '${resourceId}' has already been cleaned`);
      }
      const timestamp = now();
      const idx = record.consumers.findIndex((c) => c.consumerId === consumer.consumerId);
      if (idx >= 0) {
        if (!consumersEqual(record.consumers[idx], consumer)) {
          throw new ResourceError(
            "REQUEST_CONFLICT",
            `consumer '${consumer.consumerId}' already exists with different task/round or rationale`,
          );
        }
        record.consumers[idx] = {
          ...record.consumers[idx],
          state: "active",
          updatedAt: timestamp,
        };
      } else {
        record.consumers.push({
          ...consumer,
          state: "active",
          updatedAt: timestamp,
        });
      }

      upsertResourceRecord(this.workspace, record);
      insertOpReceipt(this.workspace, {
        schemaVersion: 1,
        opType: "retain",
        operationId,
        projectId,
        resourceId,
        fingerprint,
      });

      return toPublicResource(readStoredResource(this.workspace, resourceId));
    });
  }

  release(input: ReleaseResourceRequest): ResourceRecord {
    this.workspace.assertWritable("ResourceStore.release");
    assertAllowedKeys(
      input,
      ["projectId", "resourceId", "operationId", "consumerId"],
      "release request",
    );
    const projectId = assertBoundedString(input.projectId, "projectId", 128);
    const resourceId = assertBoundedString(input.resourceId, "resourceId", 128);
    const operationId = assertBoundedString(input.operationId, "operationId", 128);
    const consumerId = assertBoundedString(input.consumerId, "consumerId", 128);

    assertWorkspaceValid(this.workspace);
    if (projectId !== this.workspace.projectId) {
      throw new ResourceError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match workspace`);
    }

    const fingerprint = sha256Text(
      stableJson({
        opType: "release",
        projectId,
        resourceId,
        consumerId,
      }),
    );

    return runWriteTransaction(this.workspace, () => {
      const opRow = this.workspace.db
        .prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?")
        .get(`${RESOURCE_OP_KEY_PREFIX}${operationId}`) as
        | { key?: unknown; fingerprint?: unknown; result?: unknown }
        | undefined;
      if (opRow) {
        const receipt = parseOpReceiptRow(opRow, this.workspace.projectId, operationId);
        if (receipt.opType !== "release" || receipt.fingerprint !== fingerprint) {
          throw new ResourceError("REQUEST_CONFLICT", `operationId '${operationId}' reused with different request`);
        }
        return toPublicResource(readStoredResource(this.workspace, receipt.resourceId));
      }

      const record = readStoredResource(this.workspace, resourceId);
      if (isResourceClaimedByPendingCleanup(this.workspace, record.resourceId, record.path)) {
        throw new ResourceError("RESOURCE_BUSY", `resource '${resourceId}' is currently claimed by cleanup`);
      }
      const idx = record.consumers.findIndex((c) => c.consumerId === consumerId);
      if (idx < 0) {
        throw new ResourceError("NOT_FOUND", `consumer '${consumerId}' is not registered on resource '${resourceId}'`);
      }

      if (record.consumers[idx].state !== "released") {
        record.consumers[idx] = {
          ...record.consumers[idx],
          state: "released",
          updatedAt: now(),
        };
        upsertResourceRecord(this.workspace, record);
      }

      insertOpReceipt(this.workspace, {
        schemaVersion: 1,
        opType: "release",
        operationId,
        projectId,
        resourceId,
        fingerprint,
      });

      return toPublicResource(readStoredResource(this.workspace, resourceId));
    });
  }

  markMaterialized(resourceId: string): ResourceRecord {
    this.workspace.assertWritable("ResourceStore.markMaterialized");
    const id = assertBoundedString(resourceId, "resourceId", 128);
    assertWorkspaceValid(this.workspace);

    return runWriteTransaction(this.workspace, () => {
      const record = readStoredResource(this.workspace, id);
      if (isResourceClaimedByPendingCleanup(this.workspace, record.resourceId, record.path)) {
        throw new ResourceError("RESOURCE_BUSY", `resource '${id}' is currently claimed by cleanup`);
      }
      if (record.cleanupState === "cleaned") {
        throw new ResourceError("REQUEST_CONFLICT", `resource '${id}' has already been cleaned`);
      }
      const normalizedPath = validateControlledPathSyntax(record.path, record.kind, record.producerId);
      const inspected = inspectControlledPathSafety(this.workspace.root, normalizedPath);
      if (!inspected.targetStat) {
        throw new ResourceError("NOT_FOUND", `resource path '${record.path}' does not exist on disk`);
      }

      const currentIdentity = captureRootIdentity(inspected.targetStat);
      if (record.materialized) {
        if (!sameRootIdentity(record.rootIdentity, currentIdentity)) {
          throw new ResourceError("IDENTITY_MISMATCH", `resource '${record.resourceId}' root object was replaced`);
        }
        return toPublicResource(record);
      }

      record.materialized = true;
      record.rootIdentity = currentIdentity;
      upsertResourceRecord(this.workspace, record);
      return toPublicResource(record);
    });
  }
}

export function markResourceCleanedInTx(
  workspace: WorkspaceStore,
  resourceId: string,
  cleaned: CleanedResourceMetadata,
): StoredResourceRecord {
  const record = readStoredResource(workspace, resourceId);
  const updated: StoredResourceRecord = {
    ...record,
    materialized: false,
    rootIdentity: null,
    cleanupState: "cleaned",
    cleaned: {
      operationId: cleaned.operationId,
      planId: cleaned.planId,
      cleanedAt: cleaned.cleanedAt,
      summaryBindings: cleaned.summaryBindings.map((b) => ({ ...b })),
    },
  };
  upsertResourceRecord(workspace, updated);
  return updated;
}
