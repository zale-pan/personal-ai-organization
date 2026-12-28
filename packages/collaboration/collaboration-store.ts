import { randomUUID } from "node:crypto";
import { discussionRecovery, reconcileRecoveredChat } from "./discussion-recovery.ts";
import type { ReviewDraft, ReviewFeedback, ReviewSource } from "../contracts/review.ts";
import { linkReviewSuccessor, reviewSuccessor } from "../memory/review-links.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveCodexConfigFromEnv } from "../execution/codex-backend.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION } from "../execution/codex-protocol.ts";
import { getCandidate, isSystemDiscussionContainer } from "../workspace/candidates.ts";
import { assertContained, type Role, type WorkspaceStore } from "../workspace/project-store.ts";
import {
  assertAllowedKeys,
  assertPlainObject,
  canonicalJson,
  COLLABORATION_TABLES,
  type CollaborationConfig,
  CollaborationError,
  computePlanFingerprint,
  DEFAULT_DISCUSSION_TURNS,
  DEFAULT_TOTAL_TIME_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  type Discussion,
  type DiscussionState,
  type DiscussionStep,
  isVisibleToRole,
  MAX_TOTAL_TIME_MS,
  MAX_TURN_TIMEOUT_MS,
  normalizeStringArray,
  optionalNonEmptyString,
  type PlanAcceptanceEntry,
  type PlanBudget,
  type PlanHandoff,
  type PlanInputEntry,
  type PlanPathEntry,
  type PlanVersion,
  requireNonEmptyString,
  sha256Hex,
  type StepState,
  validateDiscussionMaxTurns,
  validatePlanAcceptance,
  validatePlanBudget,
  validatePlanInputs,
  validatePlanPaths,
  validatePositiveInt,
} from "./contracts.ts";

export interface SetCollaborationConfigInput {
  expectedRevision: number;
  requestId: string;
  implementationRoleId: string | null;
  reviewRoleId: string | null;
  discussionRoleId?: string | null;
  backendConfigVersion?: string;
}

export interface CreateDiscussionInput {
  requestId: string;
  messageId: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  participantRoleIds: string[];
  visibility?: string[];
  maxTurns?: number;
  timeoutMs?: number;
  totalTimeMs?: number;
}

export interface CreatePlanInput {
  sourceMessageId?: string;
  requestId: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  title: string;
  body: string;
  paths: unknown;
  inputs: unknown;
  acceptance: unknown;
  budget?: unknown;
  visibility?: string[];
}

export interface CreatePlanVersionInput extends CreatePlanInput {
  expectedVersion: number;
}

export type CheckedReviewSource = ReviewSource & {
  verifyRecovery?: (candidateId: string, paths: PlanPathEntry[], inputs: PlanInputEntry[]) => void;
};

export function assertRecoveryScope(draft: ReviewDraft, paths: PlanPathEntry[], inputs: PlanInputEntry[]) {
  const scope = new Map(draft.paths.map(entry => [entry.path, entry.operation]));
  const required = new Set([...scope.keys(), ...draft.references]);
  if (paths.length !== scope.size || paths.some(entry => scope.get(entry.path) !== entry.operation) ||
      inputs.length !== required.size || inputs.some(entry => !required.has(entry.path))) {
    throw new CollaborationError("conflict", "按最新版重做需保留原方案的修改范围和参考文件。");
  }
}

export interface DecidePlanInput {
  requestId: string;
  version: number;
  fingerprint: string;
  expectedRevision: number;
  decision: "approve" | "reject";
  reason?: string | null;
  viewerRoleId?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function parseStoredPlanPaths(raw: unknown): PlanPathEntry[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.map((item) => {
    if (typeof item === "string") {
      return { path: item, operation: "modify" as const };
    }
    const obj = item as Record<string, unknown>;
    return {
      path: String(obj.path ?? ""),
      operation: (obj.operation === "add" || obj.operation === "delete" ? obj.operation : "modify") as PlanPathEntry["operation"],
    };
  });
}

function parseStoredPlanInputs(raw: unknown): PlanInputEntry[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.map((item) => {
    if (typeof item === "string") {
      return { path: item, hash: "" };
    }
    const obj = item as Record<string, unknown>;
    return {
      path: String(obj.path ?? ""),
      hash: String(obj.hash ?? ""),
    };
  });
}

function parseStoredPlanAcceptance(raw: unknown): PlanAcceptanceEntry[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.map((item, idx) => {
    if (typeof item === "string") {
      return { id: `legacy-${idx + 1}`, assertion: item };
    }
    const obj = item as Record<string, unknown>;
    return {
      id: String(obj.id ?? ""),
      assertion: String(obj.assertion ?? ""),
    };
  });
}

function defaultBackendConfigVersion(): string {
  const envCfg = resolveCodexConfigFromEnv();
  return envCfg ? `${CODEX_BACKEND_ID}@${CODEX_BACKEND_VERSION}:${envCfg.model}` : `${CODEX_BACKEND_ID}@${CODEX_BACKEND_VERSION}`;
}

function assertRoleSupportsCodex(role: Role): void {
  const effective = role.backend && role.backend !== "none" ? role.backend : role.agentConfig;
  if (
    effective !== "none" &&
    !effective.startsWith("codex") &&
    effective !== "deepseek-harness" &&
    effective !== "agy" &&
    effective !== "openai-api" &&
    effective !== "deepseek-api"
  ) {
    throw new CollaborationError(
      "invalid_input",
      `role '${role.id}' uses unsupported backend '${effective}' for collaboration`,
    );
  }
}

export interface FrozenDiscussionParticipantConfig {
  roleId: string;
  backend: string;
  provider: string | null;
  model: string | null;
  effort: string | null;
  configVersion: number;
  memberConfigFingerprint: string;
  memberGeneration?: number | null;
}

export type DiscussionWithFrozenConfigs = Discussion & {
  participantConfigs?: FrozenDiscussionParticipantConfig[];
};

function parseParticipantConfigs(raw: unknown): FrozenDiscussionParticipantConfig[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as FrozenDiscussionParticipantConfig[]) : [];
  } catch {
    return [];
  }
}

export class CollaborationStore {
  readonly workspace: WorkspaceStore;

  constructor(workspace: WorkspaceStore) {
    this.workspace = workspace;
  }

  hasTables(): boolean {
    const rows = this.workspace.db.prepare(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${COLLABORATION_TABLES.map(() => "?").join(", ")})`,
    ).all(...COLLABORATION_TABLES) as Array<{ name?: string }>;
    return rows.length === COLLABORATION_TABLES.length;
  }

  private assertWritable(action: string): void {
    if (this.workspace.workspaceMode === "restored-read-only") {
      throw new CollaborationError("read_only", `restored workspace is read-only (${action})`);
    }
    this.workspace.assertWritable(action);
  }

  withTx<T>(fn: () => T): T {
    const db = this.workspace.db as WorkspaceStore["db"] & { isTransaction?: boolean };
    const nested = Boolean(db.isTransaction);
    const sp = nested ? `pa_collab_${randomUUID().replace(/-/g, "")}` : null;
    if (sp) {
      db.exec(`SAVEPOINT ${sp}`);
    } else {
      db.exec("BEGIN IMMEDIATE");
    }
    try {
      const result = fn();
      if (sp) {
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } else {
        db.exec("COMMIT");
      }
      return result;
    } catch (error) {
      try {
        if (sp) {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          db.exec(`RELEASE SAVEPOINT ${sp}`);
        } else {
          db.exec("ROLLBACK");
        }
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  }

  readRequestRecord(scope: string, requestId: string, fingerprint: string): unknown | undefined {
    const key = `collab:${scope}:${requestId}`;
    const row = this.workspace.db.prepare("SELECT fingerprint, result FROM requests WHERE key = ?").get(key) as
      | { fingerprint?: string; result?: string }
      | undefined;
    if (!row) return undefined;
    if (row.fingerprint !== fingerprint) {
      throw new CollaborationError("conflict", `requestId '${requestId}' reused with different parameters`);
    }
    return JSON.parse(String(row.result)) as unknown;
  }

  writeRequestRecord(scope: string, requestId: string, fingerprint: string, result: unknown): void {
    const key = `collab:${scope}:${requestId}`;
    this.workspace.db
      .prepare("INSERT OR REPLACE INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
      .run(key, fingerprint, JSON.stringify(result));
  }

  getConfig(): CollaborationConfig {
    if (!this.hasTables()) {
      return {
        projectId: this.workspace.projectId,
        revision: 0,
        implementationRoleId: null,
        reviewRoleId: null,
        discussionRoleId: null,
        backendConfigVersion: defaultBackendConfigVersion(),
        updatedAt: "",
      };
    }
    const row = this.workspace.db.prepare(
      "SELECT * FROM collaboration_config WHERE project_id = ?",
    ).get(this.workspace.projectId) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        projectId: this.workspace.projectId,
        revision: 0,
        implementationRoleId: null,
        reviewRoleId: null,
        discussionRoleId: null,
        backendConfigVersion: defaultBackendConfigVersion(),
        updatedAt: "",
      };
    }
    return {
      projectId: String(row.project_id),
      revision: Number(row.revision),
      implementationRoleId: row.implementation_role_id === null ? null : String(row.implementation_role_id),
      reviewRoleId: row.review_role_id === null ? null : String(row.review_role_id),
      discussionRoleId: row.discussion_role_id === null ? null : String(row.discussion_role_id),
      backendConfigVersion: String(row.backend_config_version),
      updatedAt: String(row.updated_at),
    };
  }

  setConfig(input: SetCollaborationConfigInput): CollaborationConfig {
    this.assertWritable("CollaborationStore.setConfig");
    const requestId = requireNonEmptyString(input.requestId, "requestId");
    const expectedRevision = validatePositiveInt(input.expectedRevision, "expectedRevision", 0, Number.MAX_SAFE_INTEGER);
    const implementationRoleId = requireNonEmptyString(input.implementationRoleId, "implementationRoleId");
    const reviewRoleId = requireNonEmptyString(input.reviewRoleId, "reviewRoleId");
    const discussionRoleId = optionalNonEmptyString(input.discussionRoleId, "discussionRoleId");
    const backendConfigVersion =
      optionalNonEmptyString(input.backendConfigVersion, "backendConfigVersion") ?? defaultBackendConfigVersion();

    const selectedIds = [implementationRoleId, reviewRoleId, ...(discussionRoleId ? [discussionRoleId] : [])];
    if (new Set(selectedIds).size !== selectedIds.length) {
      throw new CollaborationError("invalid_input", "collaboration role combination must use distinct roleIds");
    }

    const implRole = this.workspace.getRole(implementationRoleId);
    if (!implRole) {
      throw new CollaborationError("invalid_input", `implementation role '${implementationRoleId}' not found in project`);
    }
    if (implRole.kind !== "implementation") {
      throw new CollaborationError("invalid_input", `role '${implementationRoleId}' must have kind 'implementation'`);
    }
    assertRoleSupportsCodex(implRole);

    const reviewRole = this.workspace.getRole(reviewRoleId);
    if (!reviewRole) {
      throw new CollaborationError("invalid_input", `review role '${reviewRoleId}' not found in project`);
    }
    if (reviewRole.kind !== "review") {
      throw new CollaborationError("invalid_input", `role '${reviewRoleId}' must have kind 'review'`);
    }
    assertRoleSupportsCodex(reviewRole);

    if (discussionRoleId) {
      const discRole = this.workspace.getRole(discussionRoleId);
      if (!discRole) {
        throw new CollaborationError("invalid_input", `discussion role '${discussionRoleId}' not found in project`);
      }
      if (discRole.kind !== "discussion") {
        throw new CollaborationError("invalid_input", `role '${discussionRoleId}' must have kind 'discussion'`);
      }
      assertRoleSupportsCodex(discRole);
    }

    const print = sha256Hex(
      canonicalJson({
        projectId: this.workspace.projectId,
        expectedRevision,
        implementationRoleId,
        reviewRoleId,
        discussionRoleId,
      }),
    );

    return this.withTx(() => {
      const prev = this.readRequestRecord("collab-config", requestId, print);
      if (prev) return prev as CollaborationConfig;

      const current = this.getConfig();
      if (current.revision !== expectedRevision) {
        throw new CollaborationError(
          "stale_revision",
          `collaboration config revision conflict: expected ${expectedRevision}, actual ${current.revision}`,
        );
      }

      const nextRevision = current.revision + 1;
      const updatedAt = nowIso();
      this.workspace.db.prepare(
        "INSERT INTO collaboration_config (project_id, revision, implementation_role_id, review_role_id, discussion_role_id, backend_config_version, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, implementation_role_id = excluded.implementation_role_id, " +
        "review_role_id = excluded.review_role_id, discussion_role_id = excluded.discussion_role_id, " +
        "backend_config_version = excluded.backend_config_version, updated_at = excluded.updated_at",
      ).run(
        this.workspace.projectId,
        nextRevision,
        implementationRoleId,
        reviewRoleId,
        discussionRoleId,
        backendConfigVersion,
        updatedAt,
      );

      const saved = this.getConfig();
      this.writeRequestRecord("collab-config", requestId, print, saved);
      return saved;
    });
  }

  private rowToStep(row: Record<string, unknown>): DiscussionStep {
    return {
      id: String(row.id),
      discussionId: String(row.discussion_id),
      projectId: String(row.project_id),
      stepIndex: Number(row.step_index),
      roleId: String(row.role_id),
      roleKind: String(row.role_kind) as DiscussionStep["roleKind"],
      purpose: "planning",
      mode: String(row.mode) as DiscussionStep["mode"],
      requestId: String(row.request_id),
      agentRequestId: row.agent_request_id === null ? null : String(row.agent_request_id),
      jobId: row.job_id === null ? null : String(row.job_id),
      sessionId: row.session_id === null ? null : String(row.session_id),
      contextSnapshotId: row.context_snapshot_id === null ? null : String(row.context_snapshot_id),
      resultMessageId: row.result_message_id === null ? null : String(row.result_message_id),
      state: String(row.state) as StepState,
      errorMessage: row.error_message === null ? null : String(row.error_message),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private rowToDiscussion(row: Record<string, unknown>, includeSteps = true): Discussion {
    const discussion: Discussion = {
      id: String(row.id),
      projectId: String(row.project_id),
      revision: Number(row.revision),
      requestId: String(row.request_id),
      triggerMessageId: String(row.trigger_message_id),
      taskId: String(row.task_id),
      roundId: String(row.round_id),
      candidateId: String(row.candidate_id),
      participantRoleIds: parseJsonStringArray(row.participant_role_ids_json),
      visibility: parseJsonStringArray(row.visibility_json),
      maxTurns: Number(row.max_turns),
      reservedTurns: Number(row.reserved_turns),
      completedTurns: Number(row.completed_turns),
      timeoutMs: Number(row.timeout_ms),
      totalTimeMs: Number(row.total_time_ms),
      elapsedMs: Number(row.elapsed_ms ?? 0),
      state: String(row.state) as DiscussionState,
      activeStepId: row.active_step_id === null ? null : String(row.active_step_id),
      blockedReason: row.blocked_reason === null ? null : String(row.blocked_reason),
      lastError: row.last_error === null ? null : String(row.last_error),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at === null ? null : String(row.completed_at),
    };
    if (includeSteps) {
      discussion.steps = this.listSteps(discussion.id);
    }
    const frozenConfigs = parseParticipantConfigs(row.participant_configs_json);
    if (frozenConfigs.length > 0) {
      (discussion as DiscussionWithFrozenConfigs).participantConfigs = frozenConfigs;
    }
    if (includeSteps) {
      const recovery = discussionRecovery(this.workspace, discussion);
      if (recovery) discussion.recovery = recovery;
    }
    return discussion;
  }

  listSteps(discussionId: string): DiscussionStep[] {
    if (!this.hasTables()) return [];
    const rows = this.workspace.db.prepare(
      "SELECT * FROM collaboration_steps WHERE discussion_id = ? AND project_id = ? ORDER BY step_index ASC",
    ).all(discussionId, this.workspace.projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToStep(r));
  }

  getDiscussion(id: string, viewerRoleId?: string): Discussion {
    const row = this.workspace.db.prepare(
      "SELECT * FROM collaboration_discussions WHERE id = ? AND project_id = ?",
    ).get(id, this.workspace.projectId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new CollaborationError("not_found", `discussion '${id}' not found`);
    }
    const disc = this.rowToDiscussion(row, true);
    if (!isVisibleToRole(disc.visibility, viewerRoleId)) {
      throw new CollaborationError("forbidden", "discussion is not visible to this role");
    }
    return disc;
  }

  listDiscussions(viewerRoleId?: string): Discussion[] {
    if (!this.hasTables()) return [];
    const rows = this.workspace.db.prepare(
      "SELECT * FROM collaboration_discussions WHERE project_id = ? ORDER BY created_at ASC, id ASC",
    ).all(this.workspace.projectId) as Array<Record<string, unknown>>;
    return rows
      .map((r) => this.rowToDiscussion(r, true))
      .filter((d) => isVisibleToRole(d.visibility, viewerRoleId));
  }

  async createDiscussion(
    input: CreateDiscussionInput & { participantConfigs?: FrozenDiscussionParticipantConfig[] },
  ): Promise<Discussion> {
    this.assertWritable("CollaborationStore.createDiscussion");
    const requestId = requireNonEmptyString(input.requestId, "requestId");
    const messageId = requireNonEmptyString(input.messageId, "messageId");
    const taskId = requireNonEmptyString(input.taskId, "taskId");
    const roundId = requireNonEmptyString(input.roundId, "roundId");
    const candidateId = requireNonEmptyString(input.candidateId, "candidateId");
    const participantRoleIds = normalizeStringArray(input.participantRoleIds, "participantRoleIds", {
      allowEmpty: false,
      maxItems: 2,
      unique: true,
    });
    const visibility = normalizeStringArray(input.visibility, "visibility", {
      allowEmpty: true,
      unique: true,
    });
    const maxTurns = validateDiscussionMaxTurns(input.maxTurns, DEFAULT_DISCUSSION_TURNS);
    const timeoutMs = validatePositiveInt(
      input.timeoutMs,
      "timeoutMs",
      1_000,
      MAX_TURN_TIMEOUT_MS,
      DEFAULT_TURN_TIMEOUT_MS,
    );
    const totalTimeMs = validatePositiveInt(
      input.totalTimeMs,
      "totalTimeMs",
      1_000,
      MAX_TOTAL_TIME_MS,
      DEFAULT_TOTAL_TIME_MS,
    );

    const inputPrint = sha256Hex(
      canonicalJson({
        projectId: this.workspace.projectId,
        messageId,
        taskId,
        roundId,
        candidateId,
        participantRoleIds,
        visibility,
        maxTurns,
        timeoutMs,
        totalTimeMs,
      }),
    );

    const existingRow = this.workspace.db.prepare(
      "SELECT * FROM collaboration_discussions WHERE request_id = ?",
    ).get(requestId) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existing = this.rowToDiscussion(existingRow, true);
      const existingPrint = sha256Hex(
        canonicalJson({
          projectId: existing.projectId,
          messageId: existing.triggerMessageId,
          taskId: existing.taskId,
          roundId: existing.roundId,
          candidateId: existing.candidateId,
          participantRoleIds: existing.participantRoleIds,
          visibility: existing.visibility,
          maxTurns: existing.maxTurns,
          timeoutMs: existing.timeoutMs,
          totalTimeMs: existing.totalTimeMs,
        }),
      );
      if (existingPrint !== inputPrint) {
        throw new CollaborationError("conflict", "discussion requestId reused with different parameters");
      }
      return existing;
    }

    if (!this.workspace.hasTask(taskId) || !this.workspace.hasRound(taskId, roundId)) {
      throw new CollaborationError("not_found", `task/round not found: ${taskId}/${roundId}`);
    }
    const triggerAudience = this.workspace.getMessageAudience(messageId);
    if (triggerAudience === null) {
      throw new CollaborationError("not_found", `trigger message not found: ${messageId}`);
    }

    let candidate: Awaited<ReturnType<typeof getCandidate>>;
    try {
      candidate = await getCandidate(this.workspace, candidateId);
    } catch (err) {
      throw new CollaborationError(
        "invalid_input",
        `candidate '${candidateId}' is not valid: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (
      candidate.projectId !== this.workspace.projectId ||
      candidate.taskId !== taskId ||
      candidate.roundId !== roundId ||
      candidate.state !== "ready" ||
      candidate.materialsCleaned
    ) {
      throw new CollaborationError("conflict", `candidate '${candidateId}' is not ready for task/round`);
    }

    const config = this.getConfig();
    const configuredRoleIds = new Set(
      [config.implementationRoleId, config.reviewRoleId, config.discussionRoleId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    );
    if (configuredRoleIds.size < 2 || !config.implementationRoleId || !config.reviewRoleId) {
      throw new CollaborationError("conflict", "collaboration role combination must be configured before creating discussions");
    }

    for (const roleId of visibility) {
      if (!this.workspace.hasRole(roleId)) {
        throw new CollaborationError("invalid_input", `visibility role '${roleId}' does not exist`);
      }
    }

    for (const roleId of participantRoleIds) {
      const role = this.workspace.getRole(roleId);
      if (!role) {
        throw new CollaborationError("invalid_input", `participant role '${roleId}' not found`);
      }
      if (!configuredRoleIds.has(roleId)) {
        throw new CollaborationError("invalid_input", `participant role '${roleId}' is not in active collaboration config`);
      }
      assertRoleSupportsCodex(role);
      if (visibility.length > 0 && !visibility.includes(roleId)) {
        throw new CollaborationError(
          "invalid_input",
          `participant role '${roleId}' is excluded by discussion visibility`,
        );
      }
      if (triggerAudience.length > 0 && !triggerAudience.includes(roleId)) {
        throw new CollaborationError(
          "forbidden",
          `participant role '${roleId}' cannot read restricted trigger message`,
        );
      }
    }

    if (triggerAudience.length > 0 && visibility.length === 0) {
      throw new CollaborationError(
        "forbidden",
        "discussion visibility cannot widen restricted trigger message audience",
      );
    }
    if (triggerAudience.length > 0 && visibility.some((roleId) => !triggerAudience.includes(roleId))) {
      throw new CollaborationError(
        "forbidden",
        "discussion visibility must remain a subset of trigger message audience",
      );
    }

    const participantConfigs = Array.isArray(input.participantConfigs) ? input.participantConfigs : [];
    const id = randomUUID();
    const createdAt = nowIso();
    this.workspace.db.prepare(
      "INSERT INTO collaboration_discussions (" +
      "id, project_id, revision, request_id, trigger_message_id, task_id, round_id, candidate_id, " +
      "participant_role_ids_json, participant_configs_json, visibility_json, max_turns, reserved_turns, completed_turns, timeout_ms, total_time_ms, elapsed_ms, " +
      "state, active_step_id, blocked_reason, last_error, created_at, updated_at, completed_at" +
      ") VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, 'prepared', NULL, NULL, NULL, ?, ?, NULL)",
    ).run(
      id,
      this.workspace.projectId,
      requestId,
      messageId,
      taskId,
      roundId,
      candidateId,
      JSON.stringify(participantRoleIds),
      JSON.stringify(participantConfigs),
      JSON.stringify(visibility),
      maxTurns,
      timeoutMs,
      totalTimeMs,
      createdAt,
      createdAt,
    );
    return this.getDiscussion(id);
  }

  reconcileRecoveredJobs(jobId?: string): void {
    if (this.workspace.workspaceMode === "restored-read-only" || !this.hasTables()) return;
    this.withTx(() => {
      const rows = this.workspace.db.prepare(`
        SELECT DISTINCT d.id FROM collaboration_discussions d
          JOIN collaboration_steps s ON s.discussion_id=d.id AND s.project_id=d.project_id
        WHERE d.project_id=? AND d.state IN ('unknown','paused') AND s.job_id IS NOT NULL
          AND d.request_id='chat-mention-disc:' || d.trigger_message_id
          AND (? IS NULL OR s.job_id=?)
      `).all(this.workspace.projectId, jobId ?? null, jobId ?? null);
      for (const row of rows) {
        const discussion = this.getDiscussion(String(row.id));
        if (!jobId || discussion.steps?.at(-1)?.jobId === jobId) {
          reconcileRecoveredChat(this.workspace, discussion, nowIso());
        }
      }
    });
  }

  reconcileOnOpen(): void {
    if (this.workspace.workspaceMode === "restored-read-only" || !this.hasTables()) return;
    const timestamp = nowIso();

    this.withTx(() => {
      const runningRows = this.workspace.db.prepare(
        "SELECT * FROM collaboration_discussions WHERE project_id = ? AND state = 'running'",
      ).all(this.workspace.projectId) as Array<Record<string, unknown>>;

      for (const row of runningRows) {
        const discussion = this.rowToDiscussion(row, true);
        const activeStep = discussion.activeStepId
          ? discussion.steps?.find((s) => s.id === discussion.activeStepId)
          : undefined;

        if (!activeStep) {
          this.workspace.db.prepare(
            "UPDATE collaboration_discussions SET state = 'paused', updated_at = ?, last_error = COALESCE(last_error, ?) WHERE id = ?",
          ).run(timestamp, "discussion restarted while running", discussion.id);
          continue;
        }

        if (activeStep.state === "reserved" && activeStep.jobId === null) {
          // Committed reservation before job enqueue has no native side effect: preserve the reserved step for resume!
          this.workspace.db.prepare(
            "UPDATE collaboration_discussions SET state = 'paused', last_error = ?, updated_at = ? WHERE id = ?",
          ).run("interrupted after step reservation", timestamp, discussion.id);
          continue;
        }

        if (activeStep.jobId) {
          const jobRow = this.workspace.db.prepare(
            "SELECT state, unknown_reason FROM run_queue_jobs WHERE id = ? AND project_id = ?",
          ).get(activeStep.jobId, this.workspace.projectId) as { state?: string; unknown_reason?: string | null } | undefined;

          if (!jobRow || jobRow.state === "queued") {
            this.workspace.db.prepare(
              "UPDATE collaboration_discussions SET state = 'paused', last_error = ?, updated_at = ? WHERE id = ?",
            ).run("interrupted before queued step started", timestamp, discussion.id);
            continue;
          }

          if (jobRow.state === "starting" || jobRow.state === "running") {
            this.workspace.db.prepare(
              "UPDATE collaboration_steps SET state = 'interrupted_unknown', error_message = ?, updated_at = ? WHERE id = ?",
            ).run("active queue job interrupted during restart", timestamp, activeStep.id);
            this.workspace.db.prepare(
              "UPDATE collaboration_discussions SET state = 'unknown', active_step_id = NULL, last_error = ?, updated_at = ? WHERE id = ?",
            ).run("active step interrupted during restart", timestamp, discussion.id);
            continue;
          }

          const attemptRow = this.workspace.db.prepare(
            "SELECT session_id, result_message_id FROM agent_attempts WHERE job_id = ? AND project_id = ? ORDER BY attempt DESC LIMIT 1",
          ).get(activeStep.jobId, this.workspace.projectId) as
            | { session_id?: string; result_message_id?: string | null }
            | undefined;

          if (jobRow.state === "succeeded") {
            this.workspace.db.prepare(
              "UPDATE collaboration_steps SET state = 'succeeded', session_id = COALESCE(?, session_id), result_message_id = ?, updated_at = ? WHERE id = ?",
            ).run(
              attemptRow?.session_id ?? null,
              attemptRow?.result_message_id ?? null,
              timestamp,
              activeStep.id,
            );
            const nextCompleted = discussion.completedTurns + 1;
            const nextState: DiscussionState = nextCompleted >= discussion.maxTurns ? "completed" : "paused";
            this.workspace.db.prepare(
              "UPDATE collaboration_discussions SET completed_turns = ?, active_step_id = NULL, state = ?, completed_at = CASE WHEN ? = 'completed' THEN COALESCE(completed_at, ?) ELSE completed_at END, updated_at = ? WHERE id = ?",
            ).run(nextCompleted, nextState, nextState, timestamp, timestamp, discussion.id);
          } else {
            // The loop saves elapsed_ms before committing the discussion outcome.
            // A crash in between can leave its budget-triggered queue cancellation.
            const budgetCancelled = jobRow.state === "cancelled" &&
              (discussion.elapsedMs ?? 0) >= discussion.totalTimeMs;
            const error = budgetCancelled ? "total discussion time budget exceeded" : jobRow.unknown_reason;
            const mappedStepState: StepState =
              jobRow.state === "cancelled"
                ? (budgetCancelled ? "timed_out" : "cancelled")
                : jobRow.state === "timed_out"
                  ? "timed_out"
                  : jobRow.state === "interrupted_unknown"
                    ? "interrupted_unknown"
                    : "failed";
            const mappedDiscState: DiscussionState =
              jobRow.state === "cancelled"
                ? (budgetCancelled ? "budget_exhausted" : "cancelled")
                : jobRow.state === "interrupted_unknown"
                  ? "unknown"
                  : "failed";
            this.workspace.db.prepare(
              "UPDATE collaboration_steps SET state = ?, session_id = COALESCE(?, session_id), error_message = ?, updated_at = ? WHERE id = ?",
            ).run(
              mappedStepState,
              attemptRow?.session_id ?? null,
              error ?? `step ended with state ${String(jobRow.state)}`,
              timestamp,
              activeStep.id,
            );
            this.workspace.db.prepare(
              "UPDATE collaboration_discussions SET state = ?, active_step_id = NULL, last_error = ?, updated_at = ? WHERE id = ?",
            ).run(mappedDiscState, error ?? null, timestamp, discussion.id);
          }
        }
      }

      // If any review_pending plan references a finished or non-running review discussion, reconcile cleanly:
      const pendingPlans = this.workspace.db.prepare(
        "SELECT * FROM collaboration_plans WHERE project_id = ? AND state = 'review_pending'",
      ).all(this.workspace.projectId) as Array<Record<string, unknown>>;
      for (const pRow of pendingPlans) {
        const discId = pRow.review_discussion_id ? String(pRow.review_discussion_id) : null;
        if (!discId) continue;
        const discRow = this.workspace.db.prepare(
          "SELECT state FROM collaboration_discussions WHERE id = ?",
        ).get(discId) as { state?: string } | undefined;
        if (!discRow) continue;
        if (discRow.state === "completed") {
          const stepRow = this.workspace.db.prepare(
            "SELECT result_message_id FROM collaboration_steps WHERE discussion_id = ? AND state = 'succeeded' AND result_message_id IS NOT NULL ORDER BY step_index DESC LIMIT 1",
          ).get(discId) as { result_message_id?: string } | undefined;
          if (stepRow?.result_message_id) {
            this.finishPlanReview(String(pRow.plan_id), Number(pRow.version), String(stepRow.result_message_id), timestamp);
          }
        } else if (discRow.state === "failed" || discRow.state === "cancelled" || discRow.state === "budget_exhausted") {
          this.workspace.db.prepare(
            "UPDATE collaboration_plans SET state = 'draft', revision = revision + 1, updated_at = ? WHERE plan_id = ? AND version = ?",
          ).run(timestamp, String(pRow.plan_id), Number(pRow.version));
        }
      }
    });
    this.reconcileRecoveredJobs();
  }

  private rowToPlan(row: Record<string, unknown>): PlanVersion {
    const planId = String(row.plan_id);
    return {
      id: planId,
      sourceMessageId: row.source_message_id == null ? null : String(row.source_message_id),
      planId,
      projectId: String(row.project_id),
      version: Number(row.version),
      revision: Number(row.revision),
      requestId: String(row.request_id),
      taskId: String(row.task_id),
      roundId: String(row.round_id),
      candidateId: String(row.candidate_id),
      title: String(row.title),
      body: String(row.body),
      paths: parseStoredPlanPaths(row.paths_json),
      inputs: parseStoredPlanInputs(row.inputs_json),
      acceptance: parseStoredPlanAcceptance(row.acceptance_json),
      budget: JSON.parse(String(row.budget_json)) as PlanBudget,
      visibility: parseJsonStringArray(row.visibility_json),
      state: String(row.state) as PlanVersion["state"],
      fingerprint: String(row.fingerprint),
      configRevision: row.config_revision === null ? null : Number(row.config_revision),
      reviewRequestId: row.review_request_id === null ? null : String(row.review_request_id),
      reviewDiscussionId: row.review_discussion_id === null ? null : String(row.review_discussion_id),
      reviewResultMessageId: row.review_result_message_id === null ? null : String(row.review_result_message_id),
      decision: row.decision === null ? null : (String(row.decision) as "approve" | "reject"),
      decisionReason: row.decision_reason === null ? null : String(row.decision_reason),
      decisionRequestId: row.decision_request_id === null ? null : String(row.decision_request_id),
      decidedBy: row.decided_by === null ? null : String(row.decided_by),
      decidedAt: row.decided_at === null ? null : String(row.decided_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getPlan(planId: string, version?: number, viewerRoleId?: string): PlanVersion {
    const row = version !== undefined
      ? (this.workspace.db.prepare(
          "SELECT * FROM collaboration_plans WHERE plan_id = ? AND version = ? AND project_id = ?",
        ).get(planId, version, this.workspace.projectId) as Record<string, unknown> | undefined)
      : (this.workspace.db.prepare(
          "SELECT * FROM collaboration_plans WHERE plan_id = ? AND project_id = ? ORDER BY version DESC LIMIT 1",
        ).get(planId, this.workspace.projectId) as Record<string, unknown> | undefined);
    if (!row) {
      throw new CollaborationError("not_found", `plan '${planId}'${version !== undefined ? ` v${version}` : ""} not found`);
    }
    const plan = this.rowToPlan(row);
    if (!isVisibleToRole(plan.visibility, viewerRoleId)) {
      throw new CollaborationError("forbidden", "plan is not visible to this role");
    }
    return plan;
  }

  listPlans(viewerRoleId?: string, planId?: string): PlanVersion[] {
    if (!this.hasTables()) return [];
    const rows = planId
      ? (this.workspace.db.prepare(
          "SELECT * FROM collaboration_plans WHERE project_id = ? AND plan_id = ? ORDER BY version ASC",
        ).all(this.workspace.projectId, planId) as Array<Record<string, unknown>>)
      : (this.workspace.db.prepare(
          "SELECT * FROM collaboration_plans WHERE project_id = ? ORDER BY created_at ASC, plan_id ASC, version ASC",
        ).all(this.workspace.projectId) as Array<Record<string, unknown>>);
    return rows.map(r => this.rowToPlan(r)).filter(p => isVisibleToRole(p.visibility, viewerRoleId)).map(plan => {
      const id = plan.reviewResultMessageId;
      if (plan.state !== "awaiting_user" || !id || !this.workspace.isMessageVisible(id, viewerRoleId)) return plan;
      const brief = this.workspace.db.prepare("SELECT substr(body, 1, 4097) AS body FROM messages WHERE id = ?").get(id);
      const text = String(brief?.body ?? "");
      return { ...plan, reviewBrief: text.length > 4096 ? text.slice(0, 4096) + "…（完整意见见来源对话）" : text };
    });
  }

  verifyPlanBindingsCurrent(plan: PlanVersion): void {
    if (
      !Array.isArray(plan.paths) ||
      plan.paths.length === 0 ||
      !Array.isArray(plan.inputs) ||
      plan.inputs.length === 0 ||
      !Array.isArray(plan.acceptance) ||
      plan.acceptance.length === 0
    ) {
      throw new CollaborationError("conflict", "plan lacks structured paths, inputs, or acceptance bindings");
    }
    const candidateSourcePath = join(this.workspace.dataPath, "workspaces", plan.candidateId, "source");
    if (!existsSync(candidateSourcePath)) {
      throw new CollaborationError("conflict", `candidate '${plan.candidateId}' source directory is missing`);
    }
    for (const inp of plan.inputs) {
      if (!inp.path || !/^[0-9a-f]{64}$/.test(inp.hash)) {
        throw new CollaborationError("conflict", "plan input lacks cryptographic sha256 binding");
      }
      const abs = resolve(candidateSourcePath, inp.path);
      assertContained(candidateSourcePath, abs);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        throw new CollaborationError("conflict", `bound candidate input file '${inp.path}' is missing`);
      }
      const currentHash = sha256Hex(readFileSync(abs));
      if (currentHash !== inp.hash) {
        throw new CollaborationError(
          "conflict",
          `bound candidate input file '${inp.path}' hash changed since plan version was bound`,
        );
      }
    }
  }

  private async validatePlanPayload(input: CreatePlanInput) {
    const requestId = requireNonEmptyString(input.requestId, "requestId");
    const taskId = requireNonEmptyString(input.taskId, "taskId");
    const roundId = requireNonEmptyString(input.roundId, "roundId");
    const candidateId = requireNonEmptyString(input.candidateId, "candidateId");
    const title = requireNonEmptyString(input.title, "title");
    const body = requireNonEmptyString(input.body, "body");
    const paths = validatePlanPaths(input.paths);
    const inputs = validatePlanInputs(input.inputs);
    const acceptance = validatePlanAcceptance(input.acceptance);
    const budget = validatePlanBudget(input.budget);
    const visibility = normalizeStringArray(input.visibility, "visibility", { allowEmpty: true, unique: true });

    if (!this.workspace.hasTask(taskId) || !this.workspace.hasRound(taskId, roundId)) {
      throw new CollaborationError("not_found", `task/round not found: ${taskId}/${roundId}`);
    }
    for (const roleId of visibility) {
      if (!this.workspace.hasRole(roleId)) {
        throw new CollaborationError("invalid_input", `visibility role '${roleId}' does not exist`);
      }
    }
    const candidate = await getCandidate(this.workspace, candidateId).catch((err) => {
      throw new CollaborationError(
        "invalid_input",
        `candidate '${candidateId}' is not valid: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    if (candidate.projectId !== this.workspace.projectId || candidate.taskId !== taskId || candidate.roundId !== roundId) {
      throw new CollaborationError("invalid_input", `candidate '${candidateId}' does not belong to ${taskId}/${roundId}`);
    }
    for (const p of paths) {
      const abs = resolve(candidate.sourcePath, p.path);
      assertContained(candidate.sourcePath, abs);
      if (existsSync(abs) && statSync(abs).isDirectory()) {
        throw new CollaborationError("invalid_input", `plan path must not be a directory: ${p.path}`);
      }
      if ((p.operation === "modify" || p.operation === "delete") && (!existsSync(abs) || !statSync(abs).isFile())) {
        throw new CollaborationError("invalid_input", `plan target file for ${p.operation} does not exist: ${p.path}`);
      }
    }
    for (const inp of inputs) {
      const abs = resolve(candidate.sourcePath, inp.path);
      assertContained(candidate.sourcePath, abs);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        throw new CollaborationError("invalid_input", `plan input file does not exist in candidate: ${inp.path}`);
      }
      const actualHash = sha256Hex(readFileSync(abs));
      if (actualHash !== inp.hash) {
        throw new CollaborationError("invalid_input", `plan input hash mismatch for '${inp.path}'`);
      }
    }
    return { requestId, taskId, roundId, candidateId, title, body, paths, inputs, acceptance, budget, visibility };
  }

  // Both live completion and startup reconciliation call this inside their transaction.
  finishPlanReview(planId: string, version: number, resultId: string, timestamp: string): void {
    this.assertWritable("CollaborationStore.finishPlanReview");
    const plan = this.getPlan(planId, version);
    if (plan.state !== "review_pending") return;
    if (plan.sourceMessageId) {
      this.workspace.db.prepare(
        "UPDATE messages SET conversation_id = COALESCE((SELECT conversation_id FROM messages WHERE id = ?), conversation_id) WHERE id = ?",
      ).run(plan.sourceMessageId, resultId);
    }
    this.workspace.db.prepare(
      "UPDATE collaboration_plans SET state = 'awaiting_user', review_result_message_id = ?, revision = revision + 1, updated_at = ? " +
      "WHERE project_id = ? AND plan_id = ? AND version = ? AND state = 'review_pending'",
    ).run(resultId, timestamp, this.workspace.projectId, planId, version);
  }

  private checkPlanSource(id: string | null, visibility: string[]): void {
    if (!id) return;
    const source = this.workspace.db.prepare("SELECT audience FROM messages WHERE id = ?").get(id) as { audience: string } | undefined;
    if (!source) throw new CollaborationError("invalid_input", "找不到方案来源消息");
    const audience = source.audience.split(",").filter(Boolean);
    if (audience.length && (!visibility.length || visibility.some(role => !audience.includes(role)))) {
      throw new CollaborationError("forbidden", "方案不能扩大原消息的可见范围");
    }
  }

  // Always resolve a revision's origin from the saved handoff, never from
  // editable plan text or the latest batch on the same task.
  getReviewOrigin(planId: string): (ReviewSource & { candidateId: string; roundId: string; batch: ReviewFeedback }) | undefined {
    const store = this.workspace;
    if (!store.hasTable("review_successors")) return;
    const link = store.db.prepare(
      "SELECT kind,owner_id,request_id,digest FROM review_successors WHERE project_id=? AND plan_id=?",
    ).get(store.projectId, planId);
    if (!link) return;
    const sql = link.kind === "round"
      ? "SELECT candidate_id,round_id FROM development_rounds WHERE project_id=? AND id=?"
      : "SELECT candidate_id,round_id FROM direct_builds WHERE project_id=? AND id=?";
    const source = store.db.prepare(sql).get(store.projectId, link.owner_id);
    if (!source || (link.kind !== "round" && link.kind !== "direct")) {
      throw new CollaborationError("conflict", "未找到返修对应的原始审查记录");
    }
    const row = store.db.prepare(
      "SELECT payload FROM review_feedback WHERE project_id=? AND kind=? AND owner_id=? AND request_id=?",
    ).get(store.projectId, link.kind, link.owner_id, link.request_id);
    const batch: ReviewFeedback | undefined = row && JSON.parse(String(row.payload));
    const ref = batch?.draft.reviewSource;
    if (!batch || !ref || batch.digest !== link.digest || batch.requestId !== link.request_id ||
        ref.kind !== link.kind || ref.id !== link.owner_id || ref.digest !== link.digest || ref.requestId !== link.request_id) {
      throw new CollaborationError("conflict", "返修批次与原始审查记录不一致");
    }
    return {
      ...ref, batch,
      candidateId: String(source.candidate_id), roundId: String(source.round_id),
    };
  }

  async createPlan(input: CreatePlanInput, reviewSource?: CheckedReviewSource): Promise<PlanVersion> {
    this.assertWritable("CollaborationStore.createPlan");
    if (
      isSystemDiscussionContainer(this.workspace, {
        taskId: typeof input.taskId === "string" ? input.taskId : null,
        roundId: typeof input.roundId === "string" ? input.roundId : null,
        candidateId: typeof input.candidateId === "string" ? input.candidateId : null,
      })
    ) {
      throw new CollaborationError(
        "forbidden",
        "cannot create formal development plan inside system_project_discussion container",
      );
    }
    const v = await this.validatePlanPayload(input);

    const source = input.sourceMessageId === undefined ? null : requireNonEmptyString(input.sourceMessageId, "sourceMessageId");
    this.checkPlanSource(source, v.visibility);
    const existingRow = this.workspace.db.prepare(
      "SELECT * FROM collaboration_plans WHERE request_id = ?",
    ).get(v.requestId) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existing = this.rowToPlan(existingRow);
      const expectedFp = computePlanFingerprint({
        planId: existing.planId,
        version: 1,
        taskId: v.taskId,
        roundId: v.roundId,
        candidateId: v.candidateId,
        title: v.title,
        body: v.body,
        paths: v.paths,
        inputs: v.inputs,
        acceptance: v.acceptance,
        budget: v.budget,
        visibility: v.visibility,
      });
      if (existing.sourceMessageId !== source || existing.version !== 1 || existing.fingerprint !== expectedFp) {
        throw new CollaborationError("conflict", "plan create requestId reused with different content");
      }
      if (reviewSource) {
        const link = reviewSuccessor(this.workspace, reviewSource.kind, reviewSource.id);
        if (!link || link.plan_id !== existing.planId || link.request_id !== reviewSource.requestId ||
            link.digest !== reviewSource.digest) {
          throw new CollaborationError("conflict", "请求标识与原返修记录不匹配");
        }
      }
      return existing;
    }

    const planId = randomUUID();
    const version = 1;
    const planFingerprint = computePlanFingerprint({
      planId,
      version,
      taskId: v.taskId,
      roundId: v.roundId,
      candidateId: v.candidateId,
      title: v.title,
      body: v.body,
      paths: v.paths,
      inputs: v.inputs,
      acceptance: v.acceptance,
      budget: v.budget,
      visibility: v.visibility,
    });
    const timestamp = nowIso();
    this.withTx(() => {
      // Recheck after asynchronous candidate validation and before linking
      // the prior review. A failed check leaves the previous result intact.
      if (reviewSource?.recoveryToken) {
        if (!reviewSource.verifyRecovery) throw new CollaborationError("stale_version", "请刷新审查后重新生成方案。");
        reviewSource.verifyRecovery(v.candidateId, v.paths, v.inputs);
      }
      this.workspace.db.prepare(
        "INSERT INTO collaboration_plans (" +
        "plan_id, version, project_id, revision, request_id, task_id, round_id, candidate_id, " +
        "title, body, paths_json, inputs_json, acceptance_json, budget_json, visibility_json, " +
        "state, fingerprint, created_at, updated_at, source_message_id" +
        ") VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)",
      ).run(
        planId, version, this.workspace.projectId, v.requestId, v.taskId, v.roundId, v.candidateId,
        v.title, v.body, JSON.stringify(v.paths), JSON.stringify(v.inputs), JSON.stringify(v.acceptance),
        JSON.stringify(v.budget), JSON.stringify(v.visibility), planFingerprint, timestamp, timestamp, source,
      );
      if (reviewSource) linkReviewSuccessor(this.workspace, reviewSource, planId);
    });
    return this.getPlan(planId, version);
  }

  async createPlanVersion(planId: string, input: CreatePlanVersionInput): Promise<PlanVersion> {
    this.assertWritable("CollaborationStore.createPlanVersion");
    const targetPlanId = requireNonEmptyString(planId, "planId");
    const expectedVersion = validatePositiveInt(input.expectedVersion, "expectedVersion", 1, Number.MAX_SAFE_INTEGER);
    const v = await this.validatePlanPayload(input);

    return this.withTx(() => {
      const existingRow = this.workspace.db.prepare(
        "SELECT * FROM collaboration_plans WHERE request_id = ?",
      ).get(v.requestId) as Record<string, unknown> | undefined;
      if (existingRow) {
        const existing = this.rowToPlan(existingRow);
        const expectedFp = computePlanFingerprint({
          planId: targetPlanId,
          version: expectedVersion + 1,
          taskId: v.taskId,
          roundId: v.roundId,
          candidateId: v.candidateId,
          title: v.title,
          body: v.body,
          paths: v.paths,
          inputs: v.inputs,
          acceptance: v.acceptance,
          budget: v.budget,
          visibility: v.visibility,
        });
        if (
          existing.planId !== targetPlanId ||
          existing.version !== expectedVersion + 1 ||
          existing.fingerprint !== expectedFp
        ) {
          throw new CollaborationError("conflict", "plan version requestId reused with different parameters");
        }
        return existing;
      }

      const latest = this.getPlan(targetPlanId);
      if (latest.version !== expectedVersion) {
        throw new CollaborationError(
          "stale_version",
          `plan version conflict: expected ${expectedVersion}, actual ${latest.version}`,
        );
      }
      this.checkPlanSource(latest.sourceMessageId ?? null, v.visibility);
      const origin = this.getReviewOrigin(targetPlanId);
      if (origin) {
        if (v.taskId !== latest.taskId || v.roundId === origin.roundId || v.candidateId === origin.candidateId) {
          throw new CollaborationError("conflict", "返修方案需留在原任务，且不能复用上一轮候选");
        }
        if (origin.recoveryToken) {
          assertRecoveryScope(origin.batch.draft, v.paths, v.inputs);
          const hashes = new Map(latest.inputs.map(entry => [entry.path, entry.hash]));
          if (v.candidateId !== latest.candidateId || v.roundId !== latest.roundId ||
              v.inputs.some(entry => hashes.get(entry.path) !== entry.hash)) {
            throw new CollaborationError("conflict", "更新重做方案需保留已核对的项目副本。");
          }
        }
        if (latest.visibility.length && (!v.visibility.length || v.visibility.some(id => !latest.visibility.includes(id)))) {
          throw new CollaborationError("forbidden", "更新返修方案不能扩大批注的可见范围");
        }
      }
      const nextVersion = latest.version + 1;
      const planFingerprint = computePlanFingerprint({
        planId: targetPlanId,
        version: nextVersion,
        taskId: v.taskId,
        roundId: v.roundId,
        candidateId: v.candidateId,
        title: v.title,
        body: v.body,
        paths: v.paths,
        inputs: v.inputs,
        acceptance: v.acceptance,
        budget: v.budget,
        visibility: v.visibility,
      });
      const timestamp = nowIso();
      this.workspace.db.prepare(
        "INSERT INTO collaboration_plans (" +
        "plan_id, version, project_id, revision, request_id, task_id, round_id, candidate_id, " +
        "title, body, paths_json, inputs_json, acceptance_json, budget_json, visibility_json, " +
        "state, fingerprint, created_at, updated_at, source_message_id" +
        ") VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)",
      ).run(
        targetPlanId,
        nextVersion,
        this.workspace.projectId,
        v.requestId,
        v.taskId,
        v.roundId,
        v.candidateId,
        v.title,
        v.body,
        JSON.stringify(v.paths),
        JSON.stringify(v.inputs),
        JSON.stringify(v.acceptance),
        JSON.stringify(v.budget),
        JSON.stringify(v.visibility),
        planFingerprint,
        timestamp,
        timestamp,
        latest.sourceMessageId ?? null,
      );
      return this.getPlan(targetPlanId, nextVersion);
    });
  }

  decidePlan(planId: string, input: DecidePlanInput, actor: "owner" | "watch" = "owner"): PlanVersion {
    if (input.viewerRoleId !== undefined && input.viewerRoleId !== "owner") {
      throw new CollaborationError("forbidden", "only the workspace owner can make plan decisions");
    }
    this.assertWritable("CollaborationStore.decidePlan");
    if (actor === "watch" && input.decision !== "approve") {
      throw new CollaborationError("forbidden", "值守助手不能驳回方案");
    }
    const targetPlanId = requireNonEmptyString(planId, "planId");
    const requestId = requireNonEmptyString(input.requestId, "requestId");
    const version = validatePositiveInt(input.version, "version", 1, Number.MAX_SAFE_INTEGER);
    const expectedRevision = validatePositiveInt(input.expectedRevision, "expectedRevision", 1, Number.MAX_SAFE_INTEGER);
    const fingerprint = requireNonEmptyString(input.fingerprint, "fingerprint");
    const reason = optionalNonEmptyString(input.reason, "reason");
    if (input.decision !== "approve" && input.decision !== "reject") {
      throw new CollaborationError("invalid_input", "decision must be 'approve' or 'reject'");
    }

    return this.withTx(() => {
      const byRequest = this.workspace.db.prepare(
        "SELECT * FROM collaboration_plans WHERE decision_request_id = ?",
      ).get(requestId) as Record<string, unknown> | undefined;
      if (byRequest) {
        const existing = this.rowToPlan(byRequest);
        if (
          existing.planId !== targetPlanId ||
          existing.version !== version ||
          existing.fingerprint !== fingerprint ||
          existing.decision !== input.decision ||
          existing.decisionReason !== reason ||
          existing.decidedBy !== actor
        ) {
          throw new CollaborationError("conflict", "decision requestId reused with different plan or decision");
        }
        return existing;
      }

      const current = this.getPlan(targetPlanId, version);
      if (current.fingerprint !== fingerprint) {
        throw new CollaborationError("stale_version", "plan fingerprint mismatch");
      }
      if (current.revision !== expectedRevision) {
        throw new CollaborationError(
          "stale_revision",
          `plan revision conflict: expected ${expectedRevision}, actual ${current.revision}`,
        );
      }
      // A draft can be retired without granting approval or creating a review receipt.
      if (current.state === "draft" && input.decision === "reject") {
        const at = nowIso();
        const result = this.workspace.db.prepare(
          "UPDATE collaboration_plans SET state = 'rejected', decision = 'reject', decision_reason = ?, " +
          "decision_request_id = ?, decided_by = 'owner', decided_at = ?, updated_at = ?, revision = revision + 1 " +
          "WHERE project_id = ? AND plan_id = ? AND version = ? AND revision = ? AND state = 'draft'",
        ).run(reason, requestId, at, at, this.workspace.projectId, targetPlanId, version, expectedRevision);
        if (result.changes !== 1) throw new CollaborationError("stale_revision", "draft changed before discard");
        return this.getPlan(targetPlanId, version);
      }
      if (
        current.state === "draft" ||
        current.state === "review_pending" ||
        !current.reviewRequestId ||
        !current.reviewResultMessageId ||
        !current.reviewDiscussionId
      ) {
        throw new CollaborationError("not_reviewed", "plan version has not completed dedicated review");
      }
      if (current.state !== "awaiting_user") {
        throw new CollaborationError("conflict", `plan version is already ${current.state}`);
      }

      // F04: Verify collaboration role configuration and actual candidate input hashes have not changed since review
      const currentConfig = this.getConfig();
      if (current.configRevision === null || currentConfig.revision !== current.configRevision) {
        throw new CollaborationError(
          "conflict",
          "collaboration role configuration changed since plan review; create or re-review plan version",
        );
      }
      this.verifyPlanBindingsCurrent(current);

      const stepRow = this.workspace.db.prepare(
        "SELECT role_id, purpose, agent_request_id, session_id FROM collaboration_steps " +
        "WHERE discussion_id = ? AND result_message_id = ? AND state = 'succeeded' AND project_id = ? LIMIT 1",
      ).get(current.reviewDiscussionId, current.reviewResultMessageId, this.workspace.projectId) as
        | { role_id?: string; purpose?: string; agent_request_id?: string | null; session_id?: string | null }
        | undefined;
      if (!stepRow || stepRow.purpose !== "planning" || stepRow.role_id !== currentConfig.reviewRoleId) {
        throw new CollaborationError("conflict", "plan review step provenance does not match active review role");
      }

      const nextState = input.decision === "approve" ? "approved" : "rejected";
      const timestamp = nowIso();
      const res = this.workspace.db.prepare(
        "UPDATE collaboration_plans SET state = ?, decision = ?, decision_reason = ?, decision_request_id = ?, " +
        "decided_by = ?, decided_at = ?, revision = revision + 1, updated_at = ? " +
        "WHERE plan_id = ? AND version = ? AND project_id = ? AND revision = ? AND state = 'awaiting_user'",
      ).run(
        nextState,
        input.decision,
        reason,
        requestId,
        actor,
        timestamp,
        timestamp,
        targetPlanId,
        version,
        this.workspace.projectId,
        expectedRevision,
      );
      if (Number(res.changes ?? 0) !== 1) {
        throw new CollaborationError("stale_revision", "plan decision lost concurrent CAS race");
      }
      return this.getPlan(targetPlanId, version);
    });
  }

  getPlanHandoff(planId: string, version?: number, viewerRoleId?: string): PlanHandoff {
    const plan = this.getPlan(planId, version, viewerRoleId);
    if (
      plan.state !== "approved" ||
      plan.decision !== "approve" ||
      plan.configRevision === null ||
      !plan.reviewRequestId ||
      !plan.reviewResultMessageId
    ) {
      throw new CollaborationError("not_approved", "plan version is not approved for execution handoff");
    }
    const currentConfig = this.getConfig();
    if (currentConfig.revision !== plan.configRevision) {
      throw new CollaborationError("conflict", "collaboration configuration changed after plan approval");
    }
    this.verifyPlanBindingsCurrent(plan);
    return {
      planId: plan.planId,
      version: plan.version,
      fingerprint: plan.fingerprint,
      title: plan.title,
      body: plan.body,
      paths: plan.paths,
      inputs: plan.inputs,
      acceptance: plan.acceptance,
      budget: plan.budget,
      configRevision: plan.configRevision,
      reviewRequestId: plan.reviewRequestId,
      reviewResultMessageId: plan.reviewResultMessageId,
      decision: "approve",
      dispatchStatus: "not_dispatched",
    };
  }
}

export function validateAllowedJsonBody(
  raw: unknown,
  allowedKeys: readonly string[],
  label: string,
): Record<string, unknown> {
  const obj = assertPlainObject(raw, label);
  assertAllowedKeys(obj, allowedKeys, label);
  return obj;
}
