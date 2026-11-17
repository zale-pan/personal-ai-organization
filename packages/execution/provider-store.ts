import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { ResourceStore } from "../memory/resource-store.ts";
import { getCandidate } from "../workspace/candidates.ts";
import type { Message, RoleKind, WorkspaceStore } from "../workspace/project-store.ts";
import { QueueError } from "./backend.ts";
import type {
  CodexApprovalDecision,
  CodexApprovalKind,
  EffectiveAgentPolicy,
  JsonRpcId,
} from "./codex-protocol.ts";

const ID_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const PROMPT_DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
export const MAX_AGENT_PROMPT_UTF8_BYTES = 65_536;

export interface CreateAgentRequestInput {
  requestId: string;
  taskId: string;
  roundId: string;
  roleId: string;
  candidateId: string;
  sessionId: string | null;
  prompt: string;
  model: string;
}

export interface AgentRequestRecord {
  id: string;
  projectId: string;
  requestId: string;
  taskId: string;
  roundId: string;
  roleId: string;
  candidateId: string;
  sessionId: string | null;
  prompt: string;
  model: string;
  effectivePolicy: EffectiveAgentPolicy;
  candidateBaselineHash: string;
  inputVersion: number;
  schemaVersion: number;
  inputHash: string;
  createdAt: string;
}

export interface AgentSessionRecord {
  id: string;
  projectId: string;
  roleId: string;
  candidateId: string;
  backend: string;
  backendVersion: string;
  threadId: string;
  model: string;
  policyKey: string;
  status: "active" | "closed" | "unavailable";
  nativeAvailable: boolean;
  createdAt: string;
}

export interface AgentAttemptRecord {
  id: string;
  projectId: string;
  jobId: string;
  runId: string;
  attempt: number;
  agentRequestId: string;
  sessionId: string;
  threadId: string;
  turnId: string | null;
  mode: "start" | "resume";
  state: "starting" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted_unknown";
  resultMessageId: string | null;
  lastItemId: string | null;
  unknownReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentApprovalRecord {
  id: string;
  projectId: string;
  roleId: string;
  sessionId: string;
  threadId: string;
  turnId: string;
  itemId: string;
  attempt: number;
  jobId: string;
  runId: string;
  providerRequestId: JsonRpcId;
  providerRequestIdType: "string" | "number";
  kind: CodexApprovalKind;
  payload: Record<string, unknown>;
  state: "pending" | "decided" | "expired";
  decision: CodexApprovalDecision | null;
  createdAt: string;
  decidedAt: string | null;
  expiredAt: string | null;
}

function now(): string {
  return new Date().toISOString();
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function assertBoundedIdString(value: unknown, label: string, maxLen = 256): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen) {
    throw new QueueError("INVALID_INPUT", `${label} must be a non-empty string up to ${maxLen} chars`);
  }
  if (ID_CONTROL_RE.test(value)) {
    throw new QueueError("INVALID_INPUT", `${label} contains disallowed control characters`);
  }
  return value;
}

export function assertValidPrompt(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new QueueError("INVALID_INPUT", "prompt must be a non-empty string");
  }
  if (PROMPT_DISALLOWED_CONTROL_RE.test(value)) {
    throw new QueueError("INVALID_INPUT", "prompt contains disallowed control characters");
  }
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes < 1 || bytes > MAX_AGENT_PROMPT_UTF8_BYTES) {
    throw new QueueError(
      "INVALID_INPUT",
      `prompt UTF-8 byte length (${bytes}) must be within 1..${MAX_AGENT_PROMPT_UTF8_BYTES}`,
    );
  }
  return value;
}

export function computeEffectivePolicy(roleKind: RoleKind, writableRoot: string): EffectiveAgentPolicy {
  if (roleKind === "implementation") {
    return {
      roleKind: "implementation",
      sandbox: "workspace-write",
      sandboxPolicyType: "workspaceWrite",
      writableRoot,
      networkAccess: false,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    };
  }
  return {
    roleKind,
    sandbox: "read-only",
    sandboxPolicyType: "readOnly",
    writableRoot,
    networkAccess: false,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  };
}

export function computePolicyKey(policy: EffectiveAgentPolicy): string {
  return `${policy.roleKind}:${policy.sandbox}:${policy.approvalPolicy}:${policy.approvalsReviewer}:${policy.networkAccess ? "net" : "nonet"}`;
}

export function computeAgentRequestInputHash(input: {
  schemaVersion: number;
  inputVersion: number;
  projectId: string;
  requestId: string;
  taskId: string;
  roundId: string;
  roleId: string;
  candidateId: string;
  sessionId: string | null;
  prompt: string;
  model: string;
  effectivePolicy: EffectiveAgentPolicy;
  candidateBaselineHash: string;
}): string {
  return sha256Text(
    stableJson({
      schemaVersion: input.schemaVersion,
      inputVersion: input.inputVersion,
      projectId: input.projectId,
      requestId: input.requestId,
      taskId: input.taskId,
      roundId: input.roundId,
      roleId: input.roleId,
      candidateId: input.candidateId,
      sessionId: input.sessionId,
      prompt: input.prompt,
      model: input.model,
      effectivePolicy: input.effectivePolicy,
      candidateBaselineHash: input.candidateBaselineHash,
    }),
  );
}

export class ProviderStore {
  readonly workspace: WorkspaceStore;

  constructor(workspace: WorkspaceStore) {
    this.workspace = workspace;
  }

  hasProviderTables(): boolean {
    const rows = this.workspace.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('agent_requests','agent_sessions','agent_attempts','agent_approvals')",
      )
      .all() as Array<{ name?: string }>;
    return rows.length === 4;
  }

  private withTx<T>(fn: () => T): T {
    const db = this.workspace.db as WorkspaceStore["db"] & { isTransaction?: boolean };
    const nested = Boolean(db.isTransaction);
    const sp = nested ? `pa_prov_${randomUUID().replace(/-/g, "")}` : null;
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

  private rowToRequest(row: Record<string, unknown>): AgentRequestRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      requestId: String(row.request_id),
      taskId: String(row.task_id),
      roundId: String(row.round_id),
      roleId: String(row.role_id),
      candidateId: String(row.candidate_id),
      sessionId: row.session_id === null ? null : String(row.session_id),
      prompt: String(row.prompt),
      model: String(row.model),
      effectivePolicy: JSON.parse(String(row.effective_policy)) as EffectiveAgentPolicy,
      candidateBaselineHash: String(row.candidate_baseline_hash),
      inputVersion: Number(row.input_version),
      schemaVersion: Number(row.schema_version),
      inputHash: String(row.input_hash),
      createdAt: String(row.created_at),
    };
  }

  private rowToSession(row: Record<string, unknown>): AgentSessionRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      roleId: String(row.role_id),
      candidateId: String(row.candidate_id),
      backend: String(row.backend),
      backendVersion: String(row.backend_version),
      threadId: String(row.thread_id),
      model: String(row.model),
      policyKey: String(row.policy_key),
      status: String(row.status) as AgentSessionRecord["status"],
      nativeAvailable: Number(row.native_available) === 1,
      createdAt: String(row.created_at),
    };
  }

  private rowToAttempt(row: Record<string, unknown>): AgentAttemptRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      jobId: String(row.job_id),
      runId: String(row.run_id),
      attempt: Number(row.attempt),
      agentRequestId: String(row.agent_request_id),
      sessionId: String(row.session_id),
      threadId: String(row.thread_id),
      turnId: row.turn_id === null ? null : String(row.turn_id),
      mode: String(row.mode) as "start" | "resume",
      state: String(row.state) as AgentAttemptRecord["state"],
      resultMessageId: row.result_message_id === null ? null : String(row.result_message_id),
      lastItemId: row.last_item_id === null ? null : String(row.last_item_id),
      unknownReason: row.unknown_reason === null ? null : String(row.unknown_reason),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private rowToApproval(row: Record<string, unknown>): AgentApprovalRecord {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      roleId: String(row.role_id),
      sessionId: String(row.session_id),
      threadId: String(row.thread_id),
      turnId: String(row.turn_id),
      itemId: String(row.item_id),
      attempt: Number(row.attempt),
      jobId: String(row.job_id),
      runId: String(row.run_id),
      providerRequestId: JSON.parse(String(row.provider_request_id_json)) as JsonRpcId,
      providerRequestIdType: String(row.provider_request_id_type) as "string" | "number",
      kind: String(row.kind) as CodexApprovalKind,
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      state: String(row.state) as AgentApprovalRecord["state"],
      decision: row.decision === null ? null : (String(row.decision) as CodexApprovalDecision),
      createdAt: String(row.created_at),
      decidedAt: row.decided_at === null ? null : String(row.decided_at),
      expiredAt: row.expired_at === null ? null : String(row.expired_at),
    };
  }

  async createAgentRequest(input: CreateAgentRequestInput): Promise<{ request: AgentRequestRecord; created: boolean }> {
    this.workspace.assertWritable("ProviderStore.createAgentRequest");
    const requestId = assertBoundedIdString(input.requestId, "requestId", 256);
    const taskId = assertBoundedIdString(input.taskId, "taskId", 256);
    const roundId = assertBoundedIdString(input.roundId, "roundId", 256);
    const roleId = assertBoundedIdString(input.roleId, "roleId", 256);
    const candidateId = assertBoundedIdString(input.candidateId, "candidateId", 256);
    if (input.sessionId !== null) {
      assertBoundedIdString(input.sessionId, "sessionId", 256);
    }
    const prompt = assertValidPrompt(input.prompt);
    const model = assertBoundedIdString(input.model, "model", 128);

    const role = this.workspace.getRole(roleId);
    if (!role) {
      throw new QueueError("INVALID_INPUT", `role '${roleId}' does not belong to current workspace`);
    }
    if (!this.workspace.hasTask(taskId) || !this.workspace.hasRound(taskId, roundId)) {
      throw new QueueError("INVALID_INPUT", `task '${taskId}' / round '${roundId}' do not belong to current workspace`);
    }

    const candidate = await getCandidate(this.workspace, candidateId);
    if (
      candidate.projectId !== this.workspace.projectId ||
      candidate.taskId !== taskId ||
      candidate.roundId !== roundId ||
      candidate.state !== "ready" ||
      candidate.materialsCleaned ||
      !existsSync(candidate.sourcePath) ||
      !existsSync(candidate.baselinePath)
    ) {
      throw new QueueError(
        "REQUEST_CONFLICT",
        `candidate '${candidateId}' is not ready or does not belong to task/round`,
      );
    }

    const candidateBaselineHash = sha256Text(readFileSync(candidate.baselinePath, "utf8"));
    const effectivePolicy = computeEffectivePolicy(role.kind, candidate.sourcePath);

    if (input.sessionId !== null) {
      const existingSession = this.getSession(input.sessionId);
      if (!existingSession) {
        throw new QueueError("NOT_FOUND", `agent session '${input.sessionId}' not found`);
      }
      if (existingSession.status === "closed" || !existingSession.nativeAvailable) {
        throw new QueueError(
          "REQUEST_CONFLICT",
          `agent session '${input.sessionId}' is ${existingSession.status === "closed" ? "closed" : "unavailable"} and cannot be resumed`,
        );
      }
      if (
        existingSession.projectId !== this.workspace.projectId ||
        existingSession.roleId !== roleId ||
        existingSession.candidateId !== candidateId ||
        existingSession.policyKey !== computePolicyKey(effectivePolicy)
      ) {
        throw new QueueError(
          "REQUEST_CONFLICT",
          `agent session '${input.sessionId}' is incompatible with requested role, candidate, workspace, or policy`,
        );
      }
    }

    const inputVersion = 1;
    const schemaVersion = 1;
    const inputHash = computeAgentRequestInputHash({
      schemaVersion,
      inputVersion,
      projectId: this.workspace.projectId,
      requestId,
      taskId,
      roundId,
      roleId,
      candidateId,
      sessionId: input.sessionId,
      prompt,
      model,
      effectivePolicy,
      candidateBaselineHash,
    });

    return this.withTx(() => {
      const existing = this.workspace.db
        .prepare("SELECT * FROM agent_requests WHERE request_id = ?")
        .get(requestId) as Record<string, unknown> | undefined;
      if (existing) {
        if (
          existing.project_id !== this.workspace.projectId ||
          existing.input_hash !== inputHash
        ) {
          throw new QueueError("REQUEST_CONFLICT", `agent request '${requestId}' reused with different content or policy`);
        }
        return { request: this.rowToRequest(existing), created: false };
      }

      const id = randomUUID();
      const createdAt = now();
      this.workspace.db
        .prepare(
          "INSERT INTO agent_requests (" +
            "id, project_id, request_id, task_id, round_id, role_id, candidate_id, session_id, " +
            "prompt, model, effective_policy, candidate_baseline_hash, input_version, schema_version, input_hash, created_at" +
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          this.workspace.projectId,
          requestId,
          taskId,
          roundId,
          roleId,
          candidateId,
          input.sessionId,
          prompt,
          model,
          JSON.stringify(effectivePolicy),
          candidateBaselineHash,
          inputVersion,
          schemaVersion,
          inputHash,
          createdAt,
        );
      const inserted = this.workspace.db
        .prepare("SELECT * FROM agent_requests WHERE id = ?")
        .get(id) as Record<string, unknown>;
      return { request: this.rowToRequest(inserted), created: true };
    });
  }

  getAgentRequest(id: string): AgentRequestRecord | null {
    if (!this.hasProviderTables()) return null;
    const row = this.workspace.db
      .prepare("SELECT * FROM agent_requests WHERE id = ? AND project_id = ?")
      .get(id, this.workspace.projectId) as Record<string, unknown> | undefined;
    return row ? this.rowToRequest(row) : null;
  }

  listAgentRequests(): AgentRequestRecord[] {
    if (!this.hasProviderTables()) return [];
    return (
      this.workspace.db
        .prepare("SELECT * FROM agent_requests WHERE project_id = ? ORDER BY created_at ASC, id ASC")
        .all(this.workspace.projectId) as Array<Record<string, unknown>>
    ).map((r) => this.rowToRequest(r));
  }

  async verifyAgentRequestForExecution(agentRequestId: string): Promise<{
    request: AgentRequestRecord;
    roleKind: RoleKind;
    candidateSourcePath: string;
    session: AgentSessionRecord | null;
  }> {
    const req = this.getAgentRequest(agentRequestId);
    if (!req) {
      throw new QueueError("NOT_FOUND", `agentRequestId '${agentRequestId}' not found`);
    }
    const role = this.workspace.getRole(req.roleId);
    if (!role) {
      throw new QueueError("IDENTITY_MISMATCH", `agent request '${agentRequestId}' role '${req.roleId}' is missing`);
    }
    if (!this.workspace.hasTask(req.taskId) || !this.workspace.hasRound(req.taskId, req.roundId)) {
      throw new QueueError("IDENTITY_MISMATCH", `agent request '${agentRequestId}' task/round is missing`);
    }
    const candidate = await getCandidate(this.workspace, req.candidateId);
    if (
      candidate.projectId !== this.workspace.projectId ||
      candidate.taskId !== req.taskId ||
      candidate.roundId !== req.roundId ||
      candidate.state !== "ready" ||
      candidate.materialsCleaned ||
      !existsSync(candidate.sourcePath) ||
      !existsSync(candidate.baselinePath)
    ) {
      throw new QueueError("RESOURCE_BUSY", `candidate '${req.candidateId}' is unavailable or cleaned`);
    }
    const candidateBaselineHash = sha256Text(readFileSync(candidate.baselinePath, "utf8"));
    const effectivePolicy = computeEffectivePolicy(role.kind, candidate.sourcePath);
    const recomputedHash = computeAgentRequestInputHash({
      schemaVersion: req.schemaVersion,
      inputVersion: req.inputVersion,
      projectId: req.projectId,
      requestId: req.requestId,
      taskId: req.taskId,
      roundId: req.roundId,
      roleId: req.roleId,
      candidateId: req.candidateId,
      sessionId: req.sessionId,
      prompt: req.prompt,
      model: req.model,
      effectivePolicy,
      candidateBaselineHash,
    });
    if (recomputedHash !== req.inputHash) {
      throw new QueueError("IDENTITY_MISMATCH", `agent request '${agentRequestId}' failed integrity verification`);
    }

    let session: AgentSessionRecord | null = null;
    if (req.sessionId !== null) {
      session = this.getSession(req.sessionId);
      if (!session) {
        throw new QueueError("NOT_FOUND", `agent session '${req.sessionId}' not found`);
      }
      if (
        session.projectId !== this.workspace.projectId ||
        session.roleId !== req.roleId ||
        session.candidateId !== req.candidateId ||
        session.status !== "active" ||
        !session.nativeAvailable ||
        session.policyKey !== computePolicyKey(effectivePolicy)
      ) {
        throw new QueueError(
          "REQUEST_CONFLICT",
          `agent session '${req.sessionId}' cannot be resumed (status=${session.status}, native=${session.nativeAvailable})`,
        );
      }
    }
    return {
      request: req,
      roleKind: role.kind,
      candidateSourcePath: candidate.sourcePath,
      session,
    };
  }

  getSession(id: string): AgentSessionRecord | null {
    if (!this.hasProviderTables()) return null;
    const row = this.workspace.db
      .prepare("SELECT * FROM agent_sessions WHERE id = ? AND project_id = ?")
      .get(id, this.workspace.projectId) as Record<string, unknown> | undefined;
    return row ? this.rowToSession(row) : null;
  }

  listSessions(roleId?: string): AgentSessionRecord[] {
    if (!this.hasProviderTables()) return [];
    const rows = roleId
      ? (this.workspace.db
          .prepare("SELECT * FROM agent_sessions WHERE project_id = ? AND role_id = ? ORDER BY created_at ASC, id ASC")
          .all(this.workspace.projectId, roleId) as Array<Record<string, unknown>>)
      : (this.workspace.db
          .prepare("SELECT * FROM agent_sessions WHERE project_id = ? ORDER BY created_at ASC, id ASC")
          .all(this.workspace.projectId) as Array<Record<string, unknown>>);
    return rows.map((row) => this.rowToSession(row));
  }

  createSession(input: {
    id?: string;
    roleId: string;
    taskId: string;
    roundId: string;
    candidateId: string;
    backend: string;
    backendVersion: string;
    threadId: string;
    model: string;
    effectivePolicy: EffectiveAgentPolicy;
  }): AgentSessionRecord {
    this.workspace.assertWritable("ProviderStore.createSession");
    const id = input.id ?? randomUUID();
    const createdAt = now();
    const policyKey = computePolicyKey(input.effectivePolicy);
    return this.withTx(() => {
      this.workspace.db
        .prepare(
          "INSERT INTO agent_sessions (" +
            "id, project_id, role_id, candidate_id, backend, backend_version, thread_id, model, policy_key, effective_policy, status, native_available, created_at" +
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?)",
        )
        .run(
          id,
          this.workspace.projectId,
          input.roleId,
          input.candidateId,
          input.backend,
          input.backendVersion,
          input.threadId,
          input.model,
          policyKey,
          JSON.stringify(input.effectivePolicy),
          createdAt,
        );
      this.retainCandidateForSession(id, input.candidateId, input.taskId, input.roundId);
      return this.getSession(id)!;
    });
  }

  private retainCandidateForSession(sessionId: string, candidateId: string, taskId: string, roundId: string): void {
    try {
      const store = new ResourceStore(this.workspace);
      const candRes = store.list().find((r) => r.kind === "candidate" && r.producerId === candidateId);
      if (candRes) {
        store.retain({
          projectId: this.workspace.projectId,
          resourceId: candRes.resourceId,
          operationId: `session:${sessionId}:retain`,
          consumer: {
            consumerId: `agent-session:${sessionId}`,
            taskId,
            roundId,
            reason: "Codex agent session thread retained for resume or audit",
            releaseCondition: "agent session explicitly closed or invalidated",
            nextTrigger: "on session close or native thread invalidation",
          },
        });
      }
    } catch {
      /* do not break session creation if candidate resource was not registered in synthetic unit fixtures */
    }
  }

  private releaseCandidateForSession(sessionId: string, candidateId: string, suffix: string): void {
    try {
      const store = new ResourceStore(this.workspace);
      const candRes = store.list().find((r) => r.kind === "candidate" && r.producerId === candidateId);
      if (
        candRes &&
        candRes.consumers.some((c) => c.consumerId === `agent-session:${sessionId}` && c.state === "active")
      ) {
        store.release({
          projectId: this.workspace.projectId,
          resourceId: candRes.resourceId,
          operationId: `session:${sessionId}:release:${suffix}`,
          consumerId: `agent-session:${sessionId}`,
        });
      }
    } catch {
      /* ignore */
    }
  }

  retainCandidateForTurn(runId: string, candidateId: string, taskId: string, roundId: string): void {
    try {
      const store = new ResourceStore(this.workspace);
      const candRes = store.list().find((r) => r.kind === "candidate" && r.producerId === candidateId);
      if (candRes) {
        store.retain({
          projectId: this.workspace.projectId,
          resourceId: candRes.resourceId,
          operationId: `turn:${runId}:retain`,
          consumer: {
            consumerId: `agent-turn:${runId}`,
            taskId,
            roundId,
            reason: "active or unknown Codex execution turn using candidate",
            releaseCondition: "turn finishes cleanly or unknown state is cleared",
            nextTrigger: "on turn completion or unknown exit verification",
          },
        });
      }
    } catch {
      /* ignore */
    }
  }

  releaseCandidateForTurn(runId: string, candidateId: string, suffix: string): void {
    try {
      const store = new ResourceStore(this.workspace);
      const candRes = store.list().find((r) => r.kind === "candidate" && r.producerId === candidateId);
      if (candRes && candRes.consumers.some((c) => c.consumerId === `agent-turn:${runId}` && c.state === "active")) {
        store.release({
          projectId: this.workspace.projectId,
          resourceId: candRes.resourceId,
          operationId: `turn:${runId}:release:${suffix}`,
          consumerId: `agent-turn:${runId}`,
        });
      }
    } catch {
      /* ignore */
    }
  }

  closeSession(sessionId: string): AgentSessionRecord {
    this.workspace.assertWritable("ProviderStore.closeSession");
    assertBoundedIdString(sessionId, "sessionId");
    const session = this.getSession(sessionId);
    if (!session) {
      throw new QueueError("NOT_FOUND", `agent session '${sessionId}' not found`);
    }
    const activeAttempt = this.workspace.db
      .prepare("SELECT id FROM agent_attempts WHERE project_id = ? AND session_id = ? AND state IN ('starting','running') LIMIT 1")
      .get(this.workspace.projectId, sessionId);
    if (activeAttempt) {
      throw new QueueError("RESOURCE_BUSY", `agent session '${sessionId}' has an active turn`);
    }
    const activeUnknown = this.workspace.db
      .prepare(
        "SELECT id FROM run_queue_jobs WHERE project_id = ? AND session_id = ? AND state = 'interrupted_unknown' AND unknown_live_cleared = 0 LIMIT 1",
      )
      .get(this.workspace.projectId, sessionId);
    if (activeUnknown) {
      throw new QueueError("RESOURCE_BUSY", `agent session '${sessionId}' has an uncleared unknown execution`);
    }
    const closedAt = now();
    this.withTx(() => {
      this.workspace.db
        .prepare("UPDATE agent_sessions SET status = 'closed', closed_at = COALESCE(closed_at, ?) WHERE id = ? AND project_id = ?")
        .run(closedAt, sessionId, this.workspace.projectId);
      this.releaseCandidateForSession(sessionId, session.candidateId, "close");
    });
    return this.getSession(sessionId)!;
  }

  markSessionUnavailable(sessionId: string): void {
    if (this.workspace.workspaceMode === "restored-read-only" || !this.hasProviderTables()) return;
    const session = this.getSession(sessionId);
    if (!session) return;
    this.withTx(() => {
      this.workspace.db
        .prepare("UPDATE agent_sessions SET status = 'unavailable', native_available = 0 WHERE id = ? AND project_id = ?")
        .run(sessionId, this.workspace.projectId);
      this.releaseCandidateForSession(sessionId, session.candidateId, "unavailable");
    });
  }

  recordAttemptStart(input: {
    jobId: string;
    runId: string;
    attempt: number;
    agentRequestId: string;
    sessionId: string;
    threadId: string;
    mode: "start" | "resume";
  }): AgentAttemptRecord {
    this.workspace.assertWritable("ProviderStore.recordAttemptStart");
    const ts = now();
    const id = `${input.jobId}:${input.attempt}`;
    this.withTx(() => {
      this.workspace.db
        .prepare(
          "INSERT INTO agent_attempts (" +
            "id, project_id, job_id, run_id, attempt, agent_request_id, session_id, thread_id, turn_id, mode, state, created_at, updated_at" +
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'running', ?, ?) " +
            "ON CONFLICT(job_id, attempt) DO UPDATE SET state = 'running', session_id = excluded.session_id, thread_id = excluded.thread_id, updated_at = excluded.updated_at",
        )
        .run(
          id,
          this.workspace.projectId,
          input.jobId,
          input.runId,
          input.attempt,
          input.agentRequestId,
          input.sessionId,
          input.threadId,
          input.mode,
          ts,
          ts,
        );
    });
    return this.getAttempt(input.jobId, input.attempt)!;
  }

  recordAttemptTurnId(jobId: string, attempt: number, turnId: string): void {
    this.workspace.assertWritable("ProviderStore.recordAttemptTurnId");
    this.workspace.db
      .prepare("UPDATE agent_attempts SET turn_id = ?, updated_at = ? WHERE job_id = ? AND attempt = ? AND project_id = ?")
      .run(turnId, now(), jobId, attempt, this.workspace.projectId);
  }

  recordAttemptTerminal(input: {
    jobId: string;
    attempt: number;
    state: AgentAttemptRecord["state"];
    resultMessageId?: string | null;
    lastItemId?: string | null;
    unknownReason?: string | null;
  }): void {
    if (this.workspace.workspaceMode === "restored-read-only" || !this.hasProviderTables()) return;
    const ts = now();
    this.withTx(() => {
      this.workspace.db
        .prepare(
          "UPDATE agent_attempts SET state = ?, result_message_id = COALESCE(?, result_message_id), " +
            "last_item_id = COALESCE(?, last_item_id), unknown_reason = COALESCE(?, unknown_reason), updated_at = ? " +
            "WHERE job_id = ? AND attempt = ? AND project_id = ?",
        )
        .run(
          input.state,
          input.resultMessageId ?? null,
          input.lastItemId ?? null,
          input.unknownReason ?? null,
          ts,
          input.jobId,
          input.attempt,
          this.workspace.projectId,
        );
      this.expirePendingApprovalsForAttempt(input.jobId, input.attempt);
    });
  }

  getAttempt(jobId: string, attempt: number): AgentAttemptRecord | null {
    if (!this.hasProviderTables()) return null;
    const row = this.workspace.db
      .prepare("SELECT * FROM agent_attempts WHERE job_id = ? AND attempt = ? AND project_id = ?")
      .get(jobId, attempt, this.workspace.projectId) as Record<string, unknown> | undefined;
    return row ? this.rowToAttempt(row) : null;
  }

  getAttemptByRunId(runId: string): AgentAttemptRecord | null {
    if (!this.hasProviderTables()) return null;
    const row = this.workspace.db
      .prepare("SELECT * FROM agent_attempts WHERE run_id = ? AND project_id = ?")
      .get(runId, this.workspace.projectId) as Record<string, unknown> | undefined;
    return row ? this.rowToAttempt(row) : null;
  }

  persistTurnAssistantMessage(input: {
    roleId: string;
    author: string;
    body: string;
    sessionId: string;
    turnId: string;
    itemId: string;
    attempt: number;
  }): Message {
    this.workspace.assertWritable("ProviderStore.persistTurnAssistantMessage");
    const requestId = `codex-msg:${this.workspace.projectId}:${input.sessionId}:${input.attempt}:${input.turnId}:${input.itemId}`;
    return this.workspace.sendMessage({
      roleId: input.roleId,
      author: input.author,
      body: input.body,
      audience: [],
      requestId,
      source: {
        sessionId: input.sessionId,
        turnId: input.turnId,
        itemId: input.itemId,
        attempt: input.attempt,
      },
    });
  }

  createApproval(input: {
    roleId: string;
    sessionId: string;
    threadId: string;
    turnId: string;
    itemId: string;
    attempt: number;
    jobId: string;
    runId: string;
    providerRequestId: JsonRpcId;
    kind: CodexApprovalKind;
    payload: Record<string, unknown>;
  }): AgentApprovalRecord {
    this.workspace.assertWritable("ProviderStore.createApproval");
    const id = randomUUID();
    const providerRequestIdJson = JSON.stringify(input.providerRequestId);
    const providerRequestIdType = typeof input.providerRequestId === "number" ? "number" : "string";
    const createdAt = now();
    return this.withTx(() => {
      this.workspace.db
        .prepare(
          "INSERT OR IGNORE INTO agent_approvals (" +
            "id, project_id, role_id, session_id, thread_id, turn_id, item_id, attempt, job_id, run_id, " +
            "provider_request_id_json, provider_request_id_type, kind, payload_json, state, created_at" +
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
        )
        .run(
          id,
          this.workspace.projectId,
          input.roleId,
          input.sessionId,
          input.threadId,
          input.turnId,
          input.itemId,
          input.attempt,
          input.jobId,
          input.runId,
          providerRequestIdJson,
          providerRequestIdType,
          input.kind,
          JSON.stringify(input.payload),
          createdAt,
        );
      const row = this.workspace.db
        .prepare(
          "SELECT * FROM agent_approvals WHERE attempt = ? AND thread_id = ? AND turn_id = ? AND item_id = ? AND provider_request_id_json = ? AND project_id = ?",
        )
        .get(input.attempt, input.threadId, input.turnId, input.itemId, providerRequestIdJson, this.workspace.projectId) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        throw new QueueError("IDENTITY_MISMATCH", "failed to persist agent approval");
      }
      return this.rowToApproval(row);
    });
  }

  getApproval(id: string): AgentApprovalRecord | null {
    if (!this.hasProviderTables()) return null;
    const row = this.workspace.db
      .prepare("SELECT * FROM agent_approvals WHERE id = ? AND project_id = ?")
      .get(id, this.workspace.projectId) as Record<string, unknown> | undefined;
    return row ? this.rowToApproval(row) : null;
  }

  listApprovals(stateFilter?: "pending" | "decided" | "expired"): AgentApprovalRecord[] {
    if (!this.hasProviderTables()) return [];
    const rows = stateFilter
      ? (this.workspace.db
          .prepare("SELECT * FROM agent_approvals WHERE project_id = ? AND state = ? ORDER BY created_at ASC, id ASC")
          .all(this.workspace.projectId, stateFilter) as Array<Record<string, unknown>>)
      : (this.workspace.db
          .prepare("SELECT * FROM agent_approvals WHERE project_id = ? ORDER BY created_at ASC, id ASC")
          .all(this.workspace.projectId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.rowToApproval(r));
  }

  expirePendingApprovalsForAttempt(jobId: string, attempt: number): void {
    if (this.workspace.workspaceMode === "restored-read-only" || !this.hasProviderTables()) return;
    const ts = now();
    this.workspace.db
      .prepare(
        "UPDATE agent_approvals SET state = 'expired', expired_at = COALESCE(expired_at, ?) " +
          "WHERE project_id = ? AND job_id = ? AND attempt = ? AND state = 'pending'",
      )
      .run(ts, this.workspace.projectId, jobId, attempt);
  }

  recordApprovalDecision(
    approvalId: string,
    input: {
      requestId: string;
      threadId: string;
      turnId: string;
      attempt: number;
      decision: CodexApprovalDecision;
    },
  ): { approval: AgentApprovalRecord; replay: boolean } {
    this.workspace.assertWritable("ProviderStore.recordApprovalDecision");
    assertBoundedIdString(approvalId, "approvalId");
    const requestId = assertBoundedIdString(input.requestId, "requestId");
    const threadId = assertBoundedIdString(input.threadId, "threadId");
    const turnId = assertBoundedIdString(input.turnId, "turnId");
    if (!Number.isSafeInteger(input.attempt) || input.attempt <= 0) {
      throw new QueueError("INVALID_INPUT", "attempt must be a positive safe integer");
    }
    if (input.decision !== "accept" && input.decision !== "decline" && input.decision !== "cancel") {
      throw new QueueError("INVALID_INPUT", "decision must be accept, decline, or cancel");
    }

    const fp = sha256Text(
      stableJson({
        projectId: this.workspace.projectId,
        approvalId,
        threadId,
        turnId,
        attempt: input.attempt,
        decision: input.decision,
      }),
    );

    return this.withTx(() => {
      const existingByReq = this.workspace.db
        .prepare("SELECT id, decision_fingerprint FROM agent_approvals WHERE decision_request_id = ?")
        .get(requestId) as { id?: string; decision_fingerprint?: string } | undefined;
      if (existingByReq) {
        if (existingByReq.id !== approvalId || existingByReq.decision_fingerprint !== fp) {
          throw new QueueError("REQUEST_CONFLICT", `decision requestId '${requestId}' reused for different approval or decision`);
        }
        return { approval: this.getApproval(approvalId)!, replay: true };
      }

      const approval = this.getApproval(approvalId);
      if (!approval) {
        throw new QueueError("NOT_FOUND", `approval '${approvalId}' not found`);
      }
      if (
        approval.threadId !== threadId ||
        approval.turnId !== turnId ||
        approval.attempt !== input.attempt
      ) {
        throw new QueueError("REQUEST_CONFLICT", `approval '${approvalId}' identity binding mismatch`);
      }
      if (approval.kind === "permissions" && input.decision === "accept") {
        throw new QueueError("INVALID_INPUT", "permission escalation requests cannot be accepted; decline or cancel only");
      }
      if (approval.state === "decided") {
        throw new QueueError("REQUEST_CONFLICT", `approval '${approvalId}' was already decided differently`);
      }
      if (approval.state === "expired") {
        throw new QueueError("REQUEST_CONFLICT", `approval '${approvalId}' has already expired`);
      }

      // Check active job/attempt is still running before applying a new decision
      const jobRow = this.workspace.db
        .prepare("SELECT state, attempt FROM run_queue_jobs WHERE id = ? AND project_id = ?")
        .get(approval.jobId, this.workspace.projectId) as { state?: string; attempt?: number } | undefined;
      if (!jobRow || !["starting", "running"].includes(String(jobRow.state)) || Number(jobRow.attempt) !== approval.attempt) {
        const ts = now();
        this.workspace.db
          .prepare("UPDATE agent_approvals SET state = 'expired', expired_at = COALESCE(expired_at, ?) WHERE id = ?")
          .run(ts, approvalId);
        throw new QueueError("REQUEST_CONFLICT", `approval '${approvalId}' is no longer backed by an active turn`);
      }

      const decidedAt = now();
      this.workspace.db
        .prepare(
          "UPDATE agent_approvals SET state = 'decided', decision = ?, decision_request_id = ?, " +
            "decision_fingerprint = ?, decided_at = ? WHERE id = ? AND state = 'pending'",
        )
        .run(input.decision, requestId, fp, decidedAt, approvalId);

      return { approval: this.getApproval(approvalId)!, replay: false };
    });
  }
}
