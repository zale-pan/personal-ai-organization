import { createHash } from "node:crypto";
import type { RoleBackendId } from "../execution/role-backends.ts";

export interface RoleConfigSnapshot {
  roleId: string;
  backend: RoleBackendId;
  provider: string | null;
  model: string | null;
  effort: string | null;
  configVersion: number;
  fingerprint: string;
}

export interface DevelopmentPatchEvidence {
  generator: "deepseek-harness" | "agy" | "openai-api" | "deepseek-api";
  writer: "host";
  requestId: string;
  proposalSha256: string;
  files: Array<{ path: string; operation: "add" | "modify"; sha256: string; bytes: number }>;
}

export const MAX_CONTEXT_UTF8_BYTES = 49152;
export const MIN_DISCUSSION_TURNS = 1;
export const MAX_DISCUSSION_TURNS = 6;
export const DEFAULT_DISCUSSION_TURNS = 2;
export const DEFAULT_TURN_TIMEOUT_MS = 180_000;
export const DEFAULT_TOTAL_TIME_MS = 1_200_000;
export const MAX_TURN_TIMEOUT_MS = 600_000;
export const MAX_TOTAL_TIME_MS = 3_600_000;

export const COLLABORATION_TABLES = [
  "collaboration_config",
  "collaboration_discussions",
  "collaboration_steps",
  "collaboration_plans",
  "context_snapshots",
  "project_knowledge",
] as const;

export type CollaborationErrorCode =
  | "invalid_input"
  | "unknown_field"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "stale_revision"
  | "stale_version"
  | "not_reviewed"
  | "not_approved"
  | "read_only"
  | "busy";

export function statusForCollaborationError(code: CollaborationErrorCode): number {
  switch (code) {
    case "invalid_input":
    case "unknown_field":
      return 400;
    case "forbidden":
    case "read_only":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
    case "stale_revision":
    case "stale_version":
    case "not_reviewed":
    case "not_approved":
    case "busy":
      return 409;
  }
}

export class CollaborationError extends Error {
  readonly code: CollaborationErrorCode;
  readonly status: number;

  constructor(code: CollaborationErrorCode, message: string, status = statusForCollaborationError(code)) {
    super(message);
    this.name = "CollaborationError";
    this.code = code;
    this.status = status;
  }
}

export type RoleKind = "implementation" | "review" | "discussion";
export type AgentPurpose = "execute" | "planning";

export type ContainerKind = "standard" | "system_project_discussion";

export type MemberBindingStatus =
  | "unprepared"
  | "preparing"
  | "ready_without_session"
  | "connected"
  | "blocked"
  | "rebuild_required"
  | "unknown"
  | "closed";

export interface ProjectDiscussionScopeSummary {
  id: string;
  projectId: string;
  containerKind: "system_project_discussion";
  taskId: string;
  roundId: string;
  candidateId: string;
  status: "active" | "closed";
  createdAt: string;
  updatedAt: string;
}

export interface MemberRuntimeEntry {
  projectId: string;
  roleId: string;
  roleName: string;
  roleKind: RoleKind;
  backend: string;
  provider: string | null;
  model: string | null;
  effort: string | null;
  memberConfigVersion: number;
  memberConfigFingerprint: string | null;
  generation: number;
  discussionScopeId: string | null;
  discussionCandidateId: string | null;
  nativeSessionId: string | null;
  nativeThreadId: string | null;
  status: MemberBindingStatus;
  reason: string | null;
  revision: number;
  lastCheckedAt: string | null;
  updatedAt: string | null;
  availableActions: Array<"prepare" | "rebuild">;
  inFlight: boolean;
  hasUnknown: boolean;
}

export interface MemberRuntimeSnapshot {
  projectId: string;
  workspaceMode: "read-write" | "restored-read-only";
  configRevision: number;
  discussionScope: ProjectDiscussionScopeSummary | null;
  members: MemberRuntimeEntry[];
}

export type CollaborationStage =
  | "after_step_reservation"
  | "after_job_enqueue"
  | "after_job_terminal";

export type DevelopmentApplyStage = "after_file_commit";

export type DevelopmentClosureStage =
  | "permission_closed"
  | "summary_committed"
  | "references_released"
  | "complete";

export type DevelopmentClosureStatus = "pending" | "blocked" | "complete";

export interface DevelopmentClosureBlockedResource {
  resourceId: string;
  path: string;
  consumerId: string;
  reason: string;
  releaseCondition: string;
}

export interface DevelopmentClosureError {
  code: string;
  message: string;
}

export interface DevelopmentRoundClosure {
  status: DevelopmentClosureStatus;
  stage: DevelopmentClosureStage | null;
  revision: number;
  operationId: string | null;
  lastError: DevelopmentClosureError | null;
  summaryVersion: number | null;
  blockedResources: DevelopmentClosureBlockedResource[];
}

export interface DevelopmentClosureHookContext {
  roundId: string;
  operationId: string;
  taskId: string;
  candidateId: string;
}

export interface CollaborationHookContext {
  discussionId: string;
  stepId?: string;
  stepIndex?: number;
  roleId?: string;
  jobId?: string;
  status?: string;
}

export interface DevelopmentApplyHookContext {
  path: string;
  roundId?: string;
}

export interface CollaborationOptions {
  onStage?: (stage: CollaborationStage, context: CollaborationHookContext) => void | Promise<void>;
  onDevelopmentApplyStage?: (
    stage: DevelopmentApplyStage,
    context: DevelopmentApplyHookContext,
  ) => void | Promise<void>;
  onDevelopmentClosureStage?: (
    stage: Exclude<DevelopmentClosureStage, "complete">,
    context: DevelopmentClosureHookContext,
  ) => void | Promise<void>;
}

export type DevelopmentRoundState =
  | "frozen"
  | "dispatched"
  | "running"
  | "submitted"
  | "verifying"
  | "verified"
  | "failed"
  | "unknown"
  | "applying"
  | "apply_conflict"
  | "applied";

export interface DevelopmentCommandSpec {
  id?: string;
  argv: string[];
  cwd: string;
}

export interface DevelopmentCheckResult {
  id: string;
  argv: string[];
  cwd: string;
  resolvedCwd: string;
  candidateId: string;
  runtime: {
    nodeVersion: string;
    platform: string;
    arch: string;
  };
  environment: Record<string, string>;
  environmentFingerprint: string;
  fingerprint: string;
  startedAt: string;
  completedAt: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutPath: string;
  stderrPath: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutSha256: string;
  stderrSha256: string;
  deduplicated?: boolean;
}

export interface DevelopmentSubmittedFile {
  path: string;
  operation: "add" | "modify";
  sha256: string;
  bytes?: number;
}

export interface DevelopmentSubmissionReport {
  runId: string;
  manifestHash: string;
  files: DevelopmentSubmittedFile[];
  success: boolean;
  projectId?: string;
  summary?: string;
}

export interface DevelopmentConflictEntry {
  path: string;
  operation: "add" | "modify";
  reason: string;
}

export interface DevelopmentPatchBaselineEntry {
  path: string;
  operation: "add" | "modify";
  baseSha256: string | null;
  bytes: number | null;
}

export interface DevelopmentPatchBaseline {
  parentRoundId: string;
  parentManifestHash: string;
  parentSubmissionRunId: string | null;
  files: DevelopmentPatchBaselineEntry[];
}

export interface DevelopmentManifest {
  schemaVersion: 1;
  projectId: string;
  parentRoundId: string | null;
  planId: string;
  planVersion: number;
  planFingerprint: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  baselineSha256: string;
  patchBaseline?: DevelopmentPatchBaseline;
  configRevision: number;
  implementationRoleId: string;
  reviewRoleId: string;
  reviewRequestId: string;
  reviewResultMessageId: string;
  paths: Array<{ path: string; operation: "add" | "modify" }>;
  inputs: PlanInputEntry[];
  acceptance: PlanAcceptanceEntry[];
  commands: DevelopmentCommandSpec[];
  budget: PlanBudget;
}

export interface DevelopmentRoundRecord {
  id: string;
  projectId: string;
  parentRoundId: string | null;
  planId: string;
  version: number;
  planVersion: number;
  fingerprint: string;
  planFingerprint: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  revision: number;
  state: DevelopmentRoundState;
  writePermission: boolean;
  manifestHash: string;
  manifest: DevelopmentManifest;
  commands: DevelopmentCommandSpec[];
  jobId: string | null;
  jobState?: string | null;
  agentRequestId: string | null;
  reviewJobId: string | null;
  reviewSessionId: string | null;
  reviewResultMessageId?: string | null;
  reviewVerdict?: "approved" | "rejected" | "ambiguous" | null;
  implementationSessionId: string | null;
  submission: DevelopmentSubmissionReport | null;
  checks: DevelopmentCheckResult[];
  conflicts: DevelopmentConflictEntry[];
  appliedPaths: string[];
  summaryPath: string | null;
  failureReason: string | null;
  closure: DevelopmentRoundClosure;
  createdAt: string;
  updatedAt: string;
}

export interface CollaborationConfig {
  projectId: string;
  revision: number;
  implementationRoleId: string | null;
  reviewRoleId: string | null;
  discussionRoleId: string | null;
  backendConfigVersion: string;
  updatedAt: string;
}

export type DiscussionState =
  | "prepared"
  | "running"
  | "paused"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown"
  | "budget_exhausted";

export type StepState =
  | "reserved"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "interrupted_unknown"
  | "blocked";

export interface DiscussionStep {
  id: string;
  discussionId: string;
  projectId: string;
  stepIndex: number;
  roleId: string;
  roleKind: RoleKind;
  purpose: "planning";
  mode: "start" | "resume";
  requestId: string;
  agentRequestId: string | null;
  jobId: string | null;
  sessionId: string | null;
  contextSnapshotId: string | null;
  resultMessageId: string | null;
  state: StepState;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Discussion {
  recovery?: {
    action: "rebuild" | "verify" | "acknowledge" | "continue" | "settled" | "changed" | "unavailable" | "busy";
    resumeFailure?: "occupied" | "missing" | "unavailable";
    jobId?: string;
  };
  id: string;
  projectId: string;
  revision: number;
  requestId: string;
  triggerMessageId: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  participantRoleIds: string[];
  visibility: string[];
  maxTurns: number;
  reservedTurns: number;
  completedTurns: number;
  timeoutMs: number;
  totalTimeMs: number;
  elapsedMs?: number;
  state: DiscussionState;
  activeStepId: string | null;
  blockedReason: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  steps?: DiscussionStep[];
}

export type PlanState =
  | "draft"
  | "review_pending"
  | "awaiting_user"
  | "approved"
  | "rejected";

export type PlanPathOperation = "add" | "modify" | "delete";

export interface PlanPathEntry {
  path: string;
  operation: PlanPathOperation;
}

export interface PlanInputEntry {
  path: string;
  hash: string;
}

export interface PlanAcceptanceEntry {
  id: string;
  assertion: string;
}

export interface PlanBudget {
  maxTurns: number;
  timeoutMs: number;
  totalTimeMs: number;
}

export interface PlanVersion {
  reviewBrief?: string;
  sourceMessageId?: string | null;
  id: string;
  planId: string;
  projectId: string;
  version: number;
  revision: number;
  requestId: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  title: string;
  body: string;
  paths: PlanPathEntry[];
  inputs: PlanInputEntry[];
  acceptance: PlanAcceptanceEntry[];
  budget: PlanBudget;
  visibility: string[];
  state: PlanState;
  fingerprint: string;
  configRevision: number | null;
  reviewRequestId: string | null;
  reviewDiscussionId: string | null;
  reviewResultMessageId: string | null;
  decision: "approve" | "reject" | null;
  decisionReason: string | null;
  decisionRequestId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlanHandoff {
  planId: string;
  version: number;
  fingerprint: string;
  title: string;
  body: string;
  paths: PlanPathEntry[];
  inputs: PlanInputEntry[];
  acceptance: PlanAcceptanceEntry[];
  budget: PlanBudget;
  configRevision: number;
  reviewRequestId: string;
  reviewResultMessageId: string;
  decision: "approve";
  dispatchStatus: "not_dispatched";
}

export type ContextSourceKind =
  | "message"
  | "plan"
  | "knowledge"
  | "attachment"
  | "summary";

export interface ContextSourceRef {
  kind: ContextSourceKind;
  id: string;
  version: number;
  hash?: string;
}

export interface ContextCursor {
  createdAt: string;
  id: string;
}

export interface ContextSnapshot {
  id: string;
  projectId: string;
  roleId: string;
  taskId: string;
  roundId: string;
  text: string;
  bytes: number;
  sources: ContextSourceRef[];
  cursor: ContextCursor | null;
  truncated: boolean;
  omitted: number;
  inputHash: string;
  createdAt: string;
}

export type ContextDeliveryMode = "initial" | "delta" | "rebuild";

export type ContextDeliveryState =
  | "planned"
  | "in_flight"
  | "acknowledged"
  | "failed"
  | "unknown"
  | "rebuild_required";

export interface ContextDeliveryOmission {
  kind?: ContextSourceKind;
  id?: string;
  version?: number;
  reason: string;
  totalBytes?: number;
  deliveredBytes?: number;
}

export interface ContextDeliveryItem {
  id: string;
  deliveryId: string;
  kind: "message" | "plan" | "knowledge";
  sourceId: string;
  version: number;
  hash: string;
  effectiveStatus: string;
  changeType: "new" | "updated" | "continuation" | "invalidated" | "rebuilt";
  segmentStart: number;
  segmentEnd: number;
  totalBytes: number;
  complete: boolean;
  visibility: string[];
  createdAt: string;
}

export interface ContextDeliveryProjection {
  id: string;
  projectId: string;
  roleId: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  purpose: AgentPurpose;
  sessionId: string | null;
  threadId: string | null;
  generationId: string;
  backend: string;
  memberConfigVersion: number;
  memberConfigFingerprint: string | null;
  requestId: string;
  agentRequestId: string | null;
  attemptId: string | null;
  turnId: string | null;
  mode: ContextDeliveryMode;
  state: ContextDeliveryState;
  rebuildReason: string | null;
  contextBytes: number;
  promptBytes: number | null;
  payloadHash: string | null;
  sources: Array<{
    kind: "message" | "plan" | "knowledge";
    id: string;
    version: number;
    hash: string;
    effectiveStatus: string;
    changeType: ContextDeliveryItem["changeType"];
    segmentStart: number;
    segmentEnd: number;
    totalBytes: number;
    complete: boolean;
  }>;
  omissions: ContextDeliveryOmission[];
  createdAt: string;
  updatedAt: string;
  acknowledgedAt: string | null;
}

export interface PreparedContextDelivery extends ContextDeliveryProjection {
  contextText: string;
}

export type KnowledgeStatus = "draft" | "confirmed" | "invalidated";

export interface ProjectKnowledge {
  id: string;
  projectId: string;
  version: number;
  text: string;
  sourceRefs: ContextSourceRef[];
  visibility: string[];
  status: KnowledgeStatus;
  invalidatedReason: string | null;
  requestId: string;
  confirmRequestId: string | null;
  invalidateRequestId: string | null;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_PLAN_BUDGET: PlanBudget = {
  maxTurns: DEFAULT_DISCUSSION_TURNS,
  timeoutMs: DEFAULT_TURN_TIMEOUT_MS,
  totalTimeMs: DEFAULT_TOTAL_TIME_MS,
};

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function computePlanFingerprint(input: {
  planId: string;
  version: number;
  taskId: string;
  roundId: string;
  candidateId: string;
  title: string;
  body: string;
  paths: unknown;
  inputs: unknown;
  acceptance: unknown;
  budget: PlanBudget;
  visibility: string[];
}): string {
  return sha256Hex(
    canonicalJson({
      schema: "p3-plan-version-v1",
      planId: input.planId,
      version: input.version,
      taskId: input.taskId,
      roundId: input.roundId,
      candidateId: input.candidateId,
      title: input.title,
      body: input.body,
      paths: input.paths,
      inputs: input.inputs,
      acceptance: input.acceptance,
      budget: input.budget,
      visibility: input.visibility,
    }),
  );
}

export function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CollaborationError("invalid_input", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      throw new CollaborationError("unknown_field", `${label} contains unsupported field: ${key}`);
    }
  }
}

export function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CollaborationError("invalid_input", `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function optionalNonEmptyString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CollaborationError("invalid_input", `${field} must be null or a non-empty string`);
  }
  return value.trim();
}

export function normalizeStringArray(
  raw: unknown,
  field: string,
  options: { allowEmpty?: boolean; maxItems?: number; unique?: boolean } = {},
): string[] {
  const allowEmpty = options.allowEmpty ?? true;
  if (raw === undefined) {
    if (!allowEmpty) {
      throw new CollaborationError("invalid_input", `${field} must be a non-empty string array`);
    }
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new CollaborationError("invalid_input", `${field} must be an array of strings`);
  }
  if (options.maxItems !== undefined && raw.length > options.maxItems) {
    throw new CollaborationError("invalid_input", `${field} allows at most ${options.maxItems} entries`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new CollaborationError("invalid_input", `${field} entries must be non-empty strings`);
    }
    const normalized = item.trim();
    if (options.unique && seen.has(normalized)) {
      throw new CollaborationError("invalid_input", `${field} must not contain duplicate entries`);
    }
    seen.add(normalized);
    result.push(normalized);
  }
  if (!allowEmpty && result.length === 0) {
    throw new CollaborationError("invalid_input", `${field} must contain at least one entry`);
  }
  return result;
}

export function validateRelativeFilePath(raw: unknown, field: string): string {
  const entry = requireNonEmptyString(raw, field);
  if (entry.includes("\\") || entry.includes("\0")) {
    throw new CollaborationError("invalid_input", `invalid path in ${field}: ${entry}`);
  }
  if (entry.startsWith("/") || entry.endsWith("/") || /^[A-Za-z]:/.test(entry)) {
    throw new CollaborationError("invalid_input", `${field} must be a relative file path: ${entry}`);
  }
  if (entry.includes("*") || entry.includes("?")) {
    throw new CollaborationError("invalid_input", `${field} must not use wildcards: ${entry}`);
  }
  if (entry.includes("//")) {
    throw new CollaborationError("invalid_input", `${field} must be normalized: ${entry}`);
  }
  const segments = entry.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new CollaborationError("invalid_input", `${field} escapes or contains empty segment: ${entry}`);
  }
  return entry;
}

export function validatePlanPaths(raw: unknown): PlanPathEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CollaborationError("invalid_input", "paths must be a non-empty array of {path, operation}");
  }
  const seen = new Set<string>();
  return raw.map((item, idx) => {
    const obj = assertPlainObject(item, `paths[${idx}]`);
    assertAllowedKeys(obj, ["path", "operation"], `paths[${idx}]`);
    const path = validateRelativeFilePath(obj.path, `paths[${idx}].path`);
    const operation = requireNonEmptyString(obj.operation, `paths[${idx}].operation`);
    if (operation !== "add" && operation !== "modify" && operation !== "delete") {
      throw new CollaborationError("invalid_input", `paths[${idx}].operation must be add, modify, or delete`);
    }
    if (seen.has(path)) {
      throw new CollaborationError("invalid_input", `duplicate plan path: ${path}`);
    }
    seen.add(path);
    return { path, operation };
  });
}

export function validatePlanInputs(raw: unknown): PlanInputEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CollaborationError("invalid_input", "inputs must be a non-empty array of {path, hash}");
  }
  const seen = new Set<string>();
  return raw.map((item, idx) => {
    const obj = assertPlainObject(item, `inputs[${idx}]`);
    assertAllowedKeys(obj, ["path", "hash"], `inputs[${idx}]`);
    const path = validateRelativeFilePath(obj.path, `inputs[${idx}].path`);
    const hash = requireNonEmptyString(obj.hash, `inputs[${idx}].hash`);
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new CollaborationError("invalid_input", `inputs[${idx}].hash must be a 64-char lowercase sha256 hex`);
    }
    if (seen.has(path)) {
      throw new CollaborationError("invalid_input", `duplicate plan input path: ${path}`);
    }
    seen.add(path);
    return { path, hash };
  });
}

export function validatePlanAcceptance(raw: unknown): PlanAcceptanceEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CollaborationError("invalid_input", "acceptance must be a non-empty array of {id, assertion}");
  }
  const seen = new Set<string>();
  return raw.map((item, idx) => {
    const obj = assertPlainObject(item, `acceptance[${idx}]`);
    assertAllowedKeys(obj, ["id", "assertion"], `acceptance[${idx}]`);
    const id = requireNonEmptyString(obj.id, `acceptance[${idx}].id`);
    const assertion = requireNonEmptyString(obj.assertion, `acceptance[${idx}].assertion`);
    if (seen.has(id)) {
      throw new CollaborationError("invalid_input", `duplicate acceptance id: ${id}`);
    }
    seen.add(id);
    return { id, assertion };
  });
}

export function validateDiscussionMaxTurns(raw: unknown, fallback?: number): number {
  const value = raw === undefined ? fallback : raw;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_DISCUSSION_TURNS ||
    value > MAX_DISCUSSION_TURNS
  ) {
    throw new CollaborationError(
      "invalid_input",
      `maxTurns must be an integer between ${MIN_DISCUSSION_TURNS} and ${MAX_DISCUSSION_TURNS}`,
    );
  }
  return value;
}

export function validatePositiveInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
  fallback?: number,
): number {
  const value = raw === undefined ? fallback : raw;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new CollaborationError("invalid_input", `${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function validatePlanBudget(raw: unknown): PlanBudget {
  if (raw === undefined) {
    return { ...DEFAULT_PLAN_BUDGET };
  }
  const record = assertPlainObject(raw, "budget");
  assertAllowedKeys(record, ["maxTurns", "timeoutMs", "totalTimeMs"], "budget");
  const maxTurns = validateDiscussionMaxTurns(record.maxTurns, DEFAULT_PLAN_BUDGET.maxTurns);
  const timeoutMs = validatePositiveInt(
    record.timeoutMs,
    "budget.timeoutMs",
    1_000,
    MAX_TURN_TIMEOUT_MS,
    DEFAULT_PLAN_BUDGET.timeoutMs,
  );
  const totalTimeMs = validatePositiveInt(
    record.totalTimeMs,
    "budget.totalTimeMs",
    1_000,
    MAX_TOTAL_TIME_MS,
    DEFAULT_PLAN_BUDGET.totalTimeMs,
  );
  return { maxTurns, timeoutMs, totalTimeMs };
}

export function isVisibleToRole(visibility: readonly string[], roleId?: string): boolean {
  if (!roleId) return true;
  return visibility.length === 0 || visibility.includes(roleId);
}

export function isSourceVisibleToTargetScope(
  sourceVisibility: readonly string[],
  targetVisibility: readonly string[] | undefined,
  viewerRoleId: string,
): boolean {
  if (!isVisibleToRole(sourceVisibility, viewerRoleId)) {
    return false;
  }
  if (targetVisibility === undefined) {
    return true;
  }
  if (targetVisibility.length === 0) {
    // Public discussion/request cannot carry restricted role-private sources
    return sourceVisibility.length === 0;
  }
  if (sourceVisibility.length === 0) {
    return true;
  }
  return targetVisibility.every((roleId) => sourceVisibility.includes(roleId));
}

export function validateContextSourceRefs(raw: unknown, field = "sourceRefs"): ContextSourceRef[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CollaborationError("invalid_input", `${field} must be a non-empty array`);
  }
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    const obj = assertPlainObject(entry, `${field}[${index}]`);
    assertAllowedKeys(obj, ["kind", "id", "version", "hash"], `${field}[${index}]`);
    const kind = requireNonEmptyString(obj.kind, `${field}[${index}].kind`);
    if (
      kind !== "message" &&
      kind !== "plan" &&
      kind !== "knowledge" &&
      kind !== "attachment" &&
      kind !== "summary"
    ) {
      throw new CollaborationError("invalid_input", `unsupported sourceRef kind: ${kind}`);
    }
    const id = requireNonEmptyString(obj.id, `${field}[${index}].id`);
    const version = validatePositiveInt(obj.version, `${field}[${index}].version`, 1, Number.MAX_SAFE_INTEGER);
    let hash: string | undefined;
    if (obj.hash !== undefined) {
      const hashText = requireNonEmptyString(obj.hash, `${field}[${index}].hash`);
      if (!/^[0-9a-f]{64}$/.test(hashText)) {
        throw new CollaborationError("invalid_input", `${field}[${index}].hash must be a lowercase sha256 hex`);
      }
      hash = hashText;
    }
    const dedupe = `${kind}:${id}:${version}`;
    if (seen.has(dedupe)) {
      throw new CollaborationError("invalid_input", `duplicate sourceRef: ${dedupe}`);
    }
    seen.add(dedupe);
    return hash ? { kind, id, version, hash } : { kind, id, version };
  });
}
