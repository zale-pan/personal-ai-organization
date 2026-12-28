import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ResourceStore } from "../memory/resource-store.ts";
import { WorkspaceStore } from "../workspace/project-store.ts";
import { ProviderStore } from "./provider-store.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION } from "./codex-protocol.ts";
import { ModelApiBackend } from "./model-api-backend.ts";
import {
  assertValidBackendRegistry,
  beginWindowsPreStartJobMonitor,
  computeCommandBindingFingerprint,
  computeQueueInputHash,
  createLocalDiagnosticBackend,
  inspectQueueJobLiveStatus,
  INTERNAL_PREPARE_COMMAND,
  MAX_STREAM_BYTES,
  pidAlive,
  prepareInjectedCommandSpec,
  QueueError,
  sha256Text,
  validateCommandRecordShape,
  waitAndInspectQueueJobLiveStatus,
  type Backend,
  type BackendContext,
  type BackendHandle,
  type BackendResult,
  type BoundJobPinRecord,
  type CommandBindingInput,
  type InternalCommandPreparableBackend,
  type QueueInput,
  type QueueJob,
  type QueueOptions,
  type QueueStage,
  type QueueState,
} from "./backend.ts";

const TERMINAL_STATES = new Set<QueueState>([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted_unknown",
]);
const NON_UNKNOWN_TERMINAL = new Set<QueueState>([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const VALID_INPUT_KEYS = new Set(["taskId", "roundId", "backend", "backendVersion", "requestId", "agentRequestId"]);
const VALID_ACK_KEYS = new Set(["requestId", "allowNewExecution"]);

interface ActiveEntry {
  jobId: string;
  driven: boolean;
  attempt: number;
  ownerToken: string;
  runId: string;
  handle: BackendHandle;
  windowsJobPinned: boolean;
  finishPromise: Promise<void>;
  closing: boolean;
  settled: boolean;
}

interface UnknownHandleEntry {
  jobId: string;
  attempt: number;
  ownerToken: string;
  runId: string;
  handle: BackendHandle;
}

function now(): string {
  return new Date().toISOString();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertBoundedString(value: unknown, label: string, maxLen = 256): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen) {
    throw new QueueError("INVALID_INPUT", `${label} must be a non-empty string`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new QueueError("INVALID_INPUT", `${label} contains control characters`);
  }
  return value;
}

function atomicJson(path: string, value: unknown): void {
  const tmp = `${path}.pending.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

export class RunQueue {
  readonly workspace: WorkspaceStore;
  private readonly backends: Map<string, Backend>;
  private readonly onStage?: (stage: QueueStage, job: QueueJob) => void | Promise<void>;
  private readonly active = new Map<string, ActiveEntry>();
  private readonly unknownHandles = new Map<string, UnknownHandleEntry>();
  private readonly jobLocks = new Map<string, Promise<unknown>>();
  // An automatic start belongs only to a fresh @mention in this process.
  // Never infer it from a persisted request ID, a recovered job or its backend.
  private readonly chatStarts = new Map<string, () => boolean>();
  private readonly drivers = new Map<string, () => boolean>();
  private startingChatId?: string;
  private chatWake?: NodeJS.Timeout;
  private startingChat = Promise.resolve();
  private chatsStopped = false;
  private closed = false;

  constructor(workspace: unknown, options?: Partial<QueueOptions>) {
    if (!(workspace instanceof WorkspaceStore)) {
      throw new QueueError("INVALID_INPUT", "workspace must be a WorkspaceStore instance");
    }
    if (options !== undefined && !isPlainObject(options)) {
      throw new QueueError("INVALID_INPUT", "queue options must be an object");
    }
    if (options?.onStage !== undefined && typeof options.onStage !== "function") {
      throw new QueueError("INVALID_INPUT", "onStage option must be a function");
    }
    const configuredBackends =
      options?.backends !== undefined
        ? options.backends
        : [createLocalDiagnosticBackend(workspace.root)];
    if (!Array.isArray(configuredBackends)) {
      throw new QueueError("INVALID_INPUT", "backends option must be an array");
    }
    this.workspace = workspace;
    this.backends = assertValidBackendRegistry(configuredBackends);
    this.onStage = options?.onStage;
  }

  registerBackend(backend: Backend): void {
    this.backends.set(`${backend.id}\0${backend.version}`, backend);
  }

  private withTx<T>(fn: () => T): T {
    const db = this.workspace.db as WorkspaceStore["db"] & { isTransaction?: boolean };
    const nested = Boolean(db.isTransaction);
    const sp = nested ? `pa_q_${randomUUID().replace(/-/g, "")}` : null;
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

  private withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.jobLocks.get(jobId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const cleanup = next.finally(() => {
      if (this.jobLocks.get(jobId) === cleanup) {
        this.jobLocks.delete(jobId);
      }
    });
    this.jobLocks.set(jobId, cleanup);
    return next;
  }

  private rowToJob(row: Record<string, unknown>): QueueJob {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      taskId: String(row.task_id),
      roundId: String(row.round_id),
      backend: String(row.backend),
      backendVersion: String(row.backend_version),
      requestId: String(row.request_id),
      agentRequestId: row.agent_request_id === null || row.agent_request_id === undefined ? null : String(row.agent_request_id),
      state: row.state as QueueState,
      sequence: Number(row.sequence),
      attempt: Number(row.attempt),
      runId: row.run_id === null ? null : String(row.run_id),
      ownerToken: row.owner_token === null ? null : String(row.owner_token),
      ...(row.state === "interrupted_unknown" ? { unknownLiveCleared: row.unknown_live_cleared === 1 } : {}),
      lastSequence: Number(row.last_sequence),
      inputHash: String(row.input_hash),
    };
  }

  private hasQueueTables(): boolean {
    return this.workspace.hasTable("run_queue_jobs") && this.workspace.hasTable("run_queue_attempts");
  }

  private getJobRow(id: string): Record<string, unknown> {
    if (!this.hasQueueTables()) {
      throw new QueueError("NOT_FOUND", `queue job '${id}' not found`);
    }
    const row = this.workspace.db.prepare(
      "SELECT * FROM run_queue_jobs WHERE id = ? AND project_id = ?",
    ).get(id, this.workspace.projectId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new QueueError("NOT_FOUND", `queue job '${id}' not found`);
    }
    return row;
  }

  list(): QueueJob[] {
    if (!this.hasQueueTables()) {
      return [];
    }
    const rows = this.workspace.db.prepare(
      "SELECT * FROM run_queue_jobs WHERE project_id = ? ORDER BY sequence ASC, id ASC",
    ).all(this.workspace.projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.rowToJob(row));
  }

  get(id: string): QueueJob {
    assertBoundedString(id, "job id");
    return this.rowToJob(this.getJobRow(id));
  }

  attempts(id: string): Array<{ attempt: number; ownerToken: string; runId: string; state: string }> {
    assertBoundedString(id, "job id");
    this.getJobRow(id);
    const rows = this.workspace.db.prepare(
      "SELECT attempt, owner_token, run_id, state FROM run_queue_attempts " +
      "WHERE job_id = ? AND project_id = ? ORDER BY attempt ASC",
    ).all(id, this.workspace.projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      attempt: Number(row.attempt),
      ownerToken: String(row.owner_token),
      runId: String(row.run_id),
      state: String(row.state),
    }));
  }

  isUnknownAcknowledged(id: string): boolean {
    if (!this.hasQueueTables()) return false;
    const row = this.workspace.db.prepare(
      "SELECT acknowledged_request_id FROM run_queue_jobs WHERE id = ? AND project_id = ?",
    ).get(id, this.workspace.projectId) as { acknowledged_request_id?: string | null } | undefined;
    return Boolean(row?.acknowledged_request_id);
  }

  submitResult(input: QueueInput): { job: QueueJob; created: boolean } {
    this.workspace.assertWritable("RunQueue.submit");
    if (!isPlainObject(input)) {
      throw new QueueError("INVALID_INPUT", "queue submit input must be an object");
    }
    for (const key of Object.keys(input)) {
      if (!VALID_INPUT_KEYS.has(key)) {
        throw new QueueError("INVALID_INPUT", `unexpected queue input field '${key}'`);
      }
    }
    const taskId = assertBoundedString(input.taskId, "taskId");
    const roundId = assertBoundedString(input.roundId, "roundId");
    const backend = assertBoundedString(input.backend, "backend");
    const backendVersion = assertBoundedString(input.backendVersion, "backendVersion");
    const requestId = assertBoundedString(input.requestId, "requestId");
    let agentRequestId: string | null = null;
    if (input.agentRequestId !== undefined && input.agentRequestId !== null) {
      agentRequestId = assertBoundedString(input.agentRequestId, "agentRequestId");
    }
    const isAgentBackend =
      backend === "codex-app-server" ||
      backend === "deepseek-harness" ||
      backend === "agy" ||
      backend === "openai-api" ||
      backend === "deepseek-api";
    if (isAgentBackend && agentRequestId === null) {
      throw new QueueError("INVALID_INPUT", `agentRequestId is required for ${backend} backend`);
    }
    if (!isAgentBackend && agentRequestId !== null) {
      throw new QueueError("INVALID_INPUT", `agentRequestId is not supported for backend '${backend}'`);
    }

    const task = this.workspace.db.prepare("SELECT id FROM tasks WHERE id = ?").get(taskId);
    if (!task) {
      throw new QueueError("INVALID_INPUT", `task '${taskId}' does not belong to workspace`);
    }
    const round = this.workspace.db.prepare("SELECT id FROM rounds WHERE id = ? AND task_id = ?")
      .get(roundId, taskId);
    if (!round) {
      throw new QueueError("INVALID_INPUT", `round '${roundId}' does not belong to task '${taskId}'`);
    }

    let agentRequestInputHash: string | undefined;
    if (agentRequestId !== null) {
      const agentReq = new ProviderStore(this.workspace).getAgentRequest(agentRequestId);
      if (!agentReq) {
        throw new QueueError("NOT_FOUND", `agentRequestId '${agentRequestId}' not found`);
      }
      if (agentReq.taskId !== taskId || agentReq.roundId !== roundId) {
        throw new QueueError(
          "REQUEST_CONFLICT",
          `agentRequestId '${agentRequestId}' does not match task '${taskId}' / round '${roundId}'`,
        );
      }
      agentRequestInputHash = agentReq.inputHash;
    }

    const inputHash = computeQueueInputHash({
      projectId: this.workspace.projectId,
      taskId,
      roundId,
      backend,
      backendVersion,
      agentRequestId,
      agentRequestInputHash,
    });

    return this.withTx(() => {
      const existing = this.workspace.db.prepare(
        "SELECT * FROM run_queue_jobs WHERE request_id = ?",
      ).get(requestId) as Record<string, unknown> | undefined;
      if (existing) {
        const existingAgentReqId = existing.agent_request_id === null || existing.agent_request_id === undefined
          ? null
          : String(existing.agent_request_id);
        if (
          existing.project_id !== this.workspace.projectId ||
          existing.input_hash !== inputHash ||
          existing.task_id !== taskId ||
          existing.round_id !== roundId ||
          existing.backend !== backend ||
          existing.backend_version !== backendVersion ||
          existingAgentReqId !== agentRequestId
        ) {
          throw new QueueError("REQUEST_CONFLICT", `requestId '${requestId}' reused with different input`);
        }
        return { job: this.rowToJob(existing), created: false };
      }

      const backendImpl = this.backends.get(`${backend}\0${backendVersion}`);
      if (!backendImpl) {
        throw new QueueError("UNSUPPORTED_BACKEND", `unsupported backend '${backend}@${backendVersion}'`);
      }

      const maxRow = this.workspace.db.prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM run_queue_jobs WHERE project_id = ?",
      ).get(this.workspace.projectId) as { max_seq?: number } | undefined;
      const sequence = Number(maxRow?.max_seq ?? 0) + 1;
      const id = randomUUID();
      const createdAt = now();

      this.workspace.db.prepare(
        "INSERT INTO run_queue_jobs (" +
        "id, project_id, sequence, task_id, round_id, backend, backend_version, request_id, agent_request_id, input_hash, " +
        "state, attempt, run_id, owner_token, last_sequence, stage, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, NULL, 0, NULL, ?, ?)",
      ).run(
        id,
        this.workspace.projectId,
        sequence,
        taskId,
        roundId,
        backend,
        backendVersion,
        requestId,
        agentRequestId,
        inputHash,
        createdAt,
        createdAt,
      );

      new ResourceStore(this.workspace).register({
        projectId: this.workspace.projectId,
        taskId,
        roundId,
        operationId: `queue:${id}:register`,
        kind: "temporary",
        producerId: id,
        path: `.personal-agent/runtime/queue-${id}`,
        consumer: {
          consumerId: `queue:${id}`,
          taskId,
          roundId,
          reason: "queued job pending execution",
          releaseCondition: "queued job cancelled before start or completed",
          nextTrigger: "on queue execution or closure",
        },
      });

      const created = this.getJobRow(id);
      return { job: this.rowToJob(created), created: true };
    });
  }

  submit(input: QueueInput): QueueJob {
    return this.submitResult(input).job;
  }

  submitModelChat(input: QueueInput, authorized: () => boolean): QueueJob {
    if (this.closed || this.chatsStopped) throw new QueueError("RESOURCE_BUSY", "queue is closing");
    const request = input.agentRequestId && new ProviderStore(this.workspace).getAgentRequest(input.agentRequestId);
    if (!request || request.backend !== input.backend || !["openai-api", "deepseek-api"].includes(input.backend) ||
        request.purpose !== "planning" || request.effectivePolicy.sandboxPolicyType !== "readOnly" ||
        !this.workspace.isSystemDiscussionTask(input.taskId)) {
      throw new QueueError("INVALID_INPUT", "only read-only Model API project discussions can start automatically");
    }
    const { job, created } = this.submitResult(input);
    if (created) {
      this.chatStarts.set(job.id, authorized);
      this.wakeChat();
    }
    return job;
  }

  private wakeChat(delay = 0): void {
    if (this.closed || this.chatsStopped || !this.chatStarts.size) return;
    if (this.chatWake) {
      if (delay) return;
      clearTimeout(this.chatWake);
    }
    this.chatWake = setTimeout(() => {
      this.chatWake = undefined;
      this.startingChat = this.startingChat.then(async () => {
        if (this.closed || this.chatsStopped || !this.workspace.db.isOpen) return;
        for (const id of this.chatStarts.keys()) {
          if (this.get(id).state !== "queued") {
            this.chatStarts.delete(id);
            continue;
          }
          // Never call unqualified startNext: a manual FIFO head must remain queued.
          this.startingChatId = id;
          try { await this.startNext(id); }
          finally { this.startingChatId = undefined; }
          break;
        }
      }).catch((error: unknown) => {
        if (!(error instanceof QueueError && error.code === "RESOURCE_BUSY")) {
          // An unknown effect or failed start requires explicit intervention.
          this.chatStarts.clear();
        }
      });
    }, delay);
    if (delay) this.chatWake.unref();
  }

  stopAutomaticChats(): void {
    this.chatsStopped = true;
    if (this.chatWake) clearTimeout(this.chatWake);
    this.chatWake = undefined;
    this.chatStarts.clear();
  }

  // A fresh, explicitly submitted agent job may wait for earlier live drivers
  // on this queue. Never drain the database, revive a prior attempt, or claim
  // any other job. Manual heads and unknown effects keep the normal gates.
  async startDriven(id: string, active: () => boolean, onRegistered?: () => Promise<void>): Promise<QueueJob | null> {
    if (this.closed || this.chatsStopped || !this.workspace.db.isOpen || this.drivers.has(id)) return null;
    const initial = this.get(id);
    if (!initial.agentRequestId || initial.state !== "queued" || initial.attempt !== 0) return null;
    let registered = false;
    const allowed = () => registered && !this.closed && !this.chatsStopped && this.workspace.db.isOpen && active();
    this.drivers.set(id, allowed);
    try {
      if (onRegistered) await onRegistered();
      registered = true;
      while (allowed()) {
        const job = this.get(id);
        if (job.state !== "queued" || job.attempt !== 0) return job;
        const head = this.workspace.db.prepare(
          "SELECT id FROM run_queue_jobs WHERE project_id = ? AND state IN ('queued','starting','running') " +
          "ORDER BY sequence, id LIMIT 1",
        ).get(this.workspace.projectId);
        const first = String(head?.id);
        if (first === id || !(this.drivers.has(first) || this.active.get(first)?.driven ||
            this.chatStarts.has(first) || this.startingChatId === first)) {
          return await this.startNext(id);
        }
        // The head may run for minutes. Limit synchronous database checks
        // while queued. The claim and spawn gates both re-check authority.
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      return null;
    } finally {
      this.drivers.delete(id);
    }
  }

  async startNext(expectedJobId?: string, source?: "manual"): Promise<QueueJob | null> {
    this.workspace.assertWritable("RunQueue.startNext");
    if (expectedJobId !== undefined) assertBoundedString(expectedJobId, "expectedJobId");
    if (this.closed) {
      throw new QueueError("RESOURCE_BUSY", "queue instance is closed");
    }

    const expectedChat = expectedJobId !== undefined && this.chatStarts.has(expectedJobId);
    // Probe any unknown handles retained by this instance before asserting occupancy
    for (const entry of [...this.unknownHandles.values()]) {
      try {
        const probe = await entry.handle.probe();
        if (!probe.running && probe.identityConfirmed) {
          this.workspace.db.prepare(
            "UPDATE run_queue_jobs SET unknown_live_cleared = 1, updated_at = ? " +
            "WHERE id = ? AND attempt = ? AND owner_token = ? AND state = 'interrupted_unknown'",
          ).run(now(), entry.jobId, entry.attempt, entry.ownerToken);
          const clearedRow = this.getJobRow(entry.jobId);
          this.releaseUnknownAgentTurnConsumer(clearedRow, "probe-clear");
          this.unknownHandles.delete(entry.jobId);
        }
      } catch {
        /* keep conservative protection if probe fails */
      }
    }

    if (this.closed || !this.workspace.db.isOpen || (expectedChat && !this.chatStarts.has(expectedJobId))) return null;
    const claimed = this.withTx(() => {
      if (!this.hasQueueTables()) {
        return null;
      }

      const activeJob = this.workspace.db.prepare(
        "SELECT id, state FROM run_queue_jobs WHERE project_id = ? AND state IN ('starting','running') LIMIT 1",
      ).get(this.workspace.projectId) as { id: string; state: string } | undefined;
      if (activeJob) {
        // Another queue instance has no local terminal notification.
        if (expectedChat && !this.active.has(activeJob.id)) this.wakeChat(1000);
        throw new QueueError("RESOURCE_BUSY", `queue job '${activeJob.id}' is currently ${activeJob.state}`);
      }

      const activeRun = this.workspace.db.prepare(
        "SELECT id, state FROM runs WHERE project_id = ? AND state IN ('created','starting','running') LIMIT 1",
      ).get(this.workspace.projectId) as { id?: string; state?: string } | undefined;
      if (activeRun) {
        // A legacy diagnostic run also completes outside this queue.
        if (expectedChat) this.wakeChat(1000);
        throw new QueueError("RESOURCE_BUSY", `run '${activeRun.id}' is currently ${activeRun.state}`);
      }

      const unknownJobs = this.workspace.db.prepare(
        "SELECT id, project_id, run_id, attempt, owner_token, session_id, owner_pid, stage, unknown_live_cleared, acknowledged_request_id " +
        "FROM run_queue_jobs WHERE project_id = ? AND state = 'interrupted_unknown' ORDER BY sequence ASC",
      ).all(this.workspace.projectId) as Array<{
        id: string;
        project_id: string;
        run_id: string | null;
        attempt: number;
        owner_token: string | null;
        session_id: string | null;
        owner_pid: number | null;
        stage: string | null;
        unknown_live_cleared: number;
        acknowledged_request_id: string | null;
      }>;
      for (const unk of unknownJobs) {
        if (!unk.acknowledged_request_id) {
          throw new QueueError("UNKNOWN_EFFECT", `unacknowledged unknown queue job '${unk.id}' blocks execution`);
        }
        const liveHandle = this.unknownHandles.get(unk.id);
        if (liveHandle) {
          throw new QueueError("RESOURCE_BUSY", `acknowledged unknown job '${unk.id}' may still have an active process`);
        }
        if (unk.unknown_live_cleared !== 1) {
          throw new QueueError(
            "RESOURCE_BUSY",
            `acknowledged unknown job '${unk.id}' has not been cleared after OS process exit`,
          );
        }
        const liveStatus = inspectQueueJobLiveStatus(this.workspace.dataPath, unk, { ignoreSelfOwnerPid: true });
        if (liveStatus.ownerAlive || liveStatus.osChildOrDescendantLive) {
          throw new QueueError("RESOURCE_BUSY", `acknowledged unknown job '${unk.id}' owner or child process is still active`);
        }
      }

      const unackLegacyRun = this.workspace.db.prepare(
        "SELECT id FROM runs WHERE project_id = ? AND state = 'interrupted_unknown' AND acknowledged_by_run_id IS NULL LIMIT 1",
      ).get(this.workspace.projectId) as { id?: string } | undefined;
      if (unackLegacyRun) {
        throw new QueueError("UNKNOWN_EFFECT", `unacknowledged unknown run '${unackLegacyRun.id}' blocks execution`);
      }

      const nextRow = this.workspace.db.prepare(
        "SELECT * FROM run_queue_jobs WHERE project_id = ? AND state = 'queued' ORDER BY sequence ASC, id ASC LIMIT 1",
      ).get(this.workspace.projectId) as Record<string, unknown> | undefined;
      if (!nextRow) {
        return null;
      }
      if (expectedJobId !== undefined && String(nextRow.id) !== expectedJobId) {
        return null;
      }

      const jobId = String(nextRow.id);
      const driver = this.drivers.get(jobId);
      if (source === "manual" && (driver || this.chatStarts.has(jobId))) {
        throw new QueueError("RESOURCE_BUSY", "此项正在自动排队，无需手动启动。");
      }
      if (driver && (Number(nextRow.attempt) !== 0 || !driver())) return null;
      const backendId = String(nextRow.backend);
      const backendVersion = String(nextRow.backend_version);
      const backendImpl = this.backends.get(`${backendId}\0${backendVersion}`);
      if (!backendImpl) {
        throw new QueueError("UNSUPPORTED_BACKEND", `unsupported backend '${backendId}@${backendVersion}'`);
      }

      const attempt = Number(nextRow.attempt) + 1;
      const ownerToken = randomUUID();
      const runId = randomUUID();
      const startedAt = now();

      const updateRes = this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET state = 'starting', attempt = ?, run_id = ?, owner_token = ?, " +
        "owner_pid = ?, owner_started_at = ?, stage = 'after_claim', session_id = NULL, last_sequence = 0, updated_at = ? " +
        "WHERE id = ? AND state = 'queued'",
      ).run(attempt, runId, ownerToken, process.pid, startedAt, startedAt, jobId);
      if (Number(updateRes.changes) !== 1) {
        throw new QueueError("RESOURCE_BUSY", `queue job '${jobId}' claim lost race`);
      }

      this.workspace.db.prepare(
        "INSERT INTO run_queue_attempts (" +
        "id, job_id, project_id, attempt, owner_token, run_id, state, stage, owner_pid, owner_started_at, started_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, 'starting', 'after_claim', ?, ?, ?)",
      ).run(`${jobId}:${attempt}`, jobId, this.workspace.projectId, attempt, ownerToken, runId, process.pid, startedAt, startedAt);

      return {
        job: this.rowToJob(this.getJobRow(jobId)),
        driver,
        backendImpl,
        attempt,
        ownerToken,
        runId,
        startedAt,
      };
    });

    if (!claimed) {
      return null;
    }

    const { job, backendImpl, attempt, ownerToken, runId, startedAt } = claimed;
    const chatAuthorized = this.chatStarts.get(job.id);
    this.chatStarts.delete(job.id);
    await this.onStage?.("after_claim", { ...job });

    // Prepare before_spawn durable intent, Run row, command.json, and materialized Run resource
    const artifactRoot = join(this.workspace.dataPath, "runs", runId);
    const backendContext: BackendContext = {
      projectId: job.projectId,
      taskId: job.taskId,
      roundId: job.roundId,
      jobId: job.id,
      runId,
      attempt,
      ownerToken,
      artifactRoot,
      agentRequestId: job.agentRequestId,
    };
    const preparer = (backendImpl as InternalCommandPreparableBackend)[INTERNAL_PREPARE_COMMAND];
    const preparedSpec = typeof preparer === "function" ? preparer(backendContext) : prepareInjectedCommandSpec();
    const commandBinding: CommandBindingInput = {
      projectId: job.projectId,
      taskId: job.taskId,
      roundId: job.roundId,
      jobId: job.id,
      runId,
      attempt,
      ownerToken,
      backend: job.backend,
      backendVersion: job.backendVersion,
      inputHash: job.inputHash,
      kind: preparedSpec.kind,
      argv: preparedSpec.argv === null ? null : [...preparedSpec.argv],
      cwd: preparedSpec.cwd,
      environment: { ...preparedSpec.environment },
      environmentFingerprint: preparedSpec.environmentFingerprint,
    };
    const cmdFingerprint = computeCommandBindingFingerprint(commandBinding);

    mkdirSync(artifactRoot, { recursive: true });
    atomicJson(join(artifactRoot, "command.json"), {
      schemaVersion: 1,
      ...commandBinding,
      cmdFingerprint,
      startedAt,
    });

    const beforeSpawnJob = this.withTx(() => {
      const current = this.getJobRow(job.id);
      if (
        current.state !== "starting" ||
        current.attempt !== attempt ||
        current.owner_token !== ownerToken
      ) {
        return null;
      }

      this.workspace.db.prepare(
        "INSERT INTO runs (" +
        "id, project_id, task_id, round_id, backend, state, attempt, request_id, request_fingerprint, " +
        "owner_pid, owner_started_at, created_at, started_at, command_path, result_path" +
        ") VALUES (?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        runId,
        job.projectId,
        job.taskId,
        job.roundId,
        job.backend,
        attempt,
        `queue:${job.id}:attempt:${attempt}`,
        cmdFingerprint,
        process.pid,
        startedAt,
        startedAt,
        startedAt,
        `runs/${runId}/command.json`,
        `runs/${runId}/result.json`,
      );

      const runResource = new ResourceStore(this.workspace).register({
        projectId: job.projectId,
        taskId: job.taskId,
        roundId: job.roundId,
        operationId: `run:${runId}:register`,
        kind: "run",
        producerId: runId,
        path: `.personal-agent/runs/${runId}`,
        consumer: {
          consumerId: `run:${runId}`,
          taskId: job.taskId,
          roundId: job.roundId,
          reason: "execution run artifacts retained for diagnostics and unknown-state safety",
          releaseCondition: "run reviewed and explicitly closed",
          nextTrigger: "on run audit or cleanup closure",
        },
      });

      const updateTs = now();
      this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET stage = 'before_spawn', updated_at = ? WHERE id = ? AND attempt = ? AND owner_token = ?",
      ).run(updateTs, job.id, attempt, ownerToken);
      this.workspace.db.prepare(
        "UPDATE run_queue_attempts SET stage = 'before_spawn', cmd_fingerprint = ? WHERE job_id = ? AND attempt = ?",
      ).run(cmdFingerprint, job.id, attempt);

      return {
        job: this.rowToJob(this.getJobRow(job.id)),
        resourceId: runResource.resourceId,
      };
    });

    if (!beforeSpawnJob) {
      return this.get(job.id);
    }

    new ResourceStore(this.workspace).markMaterialized(beforeSpawnJob.resourceId);
    await this.onStage?.("before_spawn", { ...beforeSpawnJob.job });

    // Re-check right before spawning backend
    const preSpawn = this.getJobRow(job.id);
    if (
      preSpawn.state !== "starting" ||
      preSpawn.attempt !== attempt ||
      preSpawn.owner_token !== ownerToken
    ) {
      return this.rowToJob(preSpawn);
    }

    const rejectBeforeSpawn = async (endReason: string, cancelled = false) => {
      const session = "pre-spawn-rejected";
      this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET session_id = ? WHERE id = ? AND attempt = ? AND owner_token = ?",
      ).run(session, job.id, attempt, ownerToken);
      await this.finalizeHandleResult(job.id, attempt, ownerToken, runId, session, cmdFingerprint,
        { state: cancelled ? "cancelled" : "failed", exitCode: cancelled ? null : 1, endReason });
      return this.get(job.id);
    };
    let readOnlyChat: BackendContext | undefined;
    if (job.agentRequestId) {
      try {
        const { request } = await new ProviderStore(this.workspace).verifyAgentRequestForExecution(job.agentRequestId);
        if (process.platform === "win32" && chatAuthorized && preparedSpec.kind === "injected-backend") {
          readOnlyChat = ModelApiBackend.readOnlyChatContext(backendImpl, this.workspace, backendContext, request);
        }
      } catch (err) {
        return rejectBeforeSpawn(err instanceof Error ? err.message : String(err));
      }
    }

    const preStartMonitor = readOnlyChat ? undefined : await beginWindowsPreStartJobMonitor({
      artifactRoot,
      projectId: job.projectId,
      jobId: job.id,
      runId,
      attempt,
      ownerToken,
      jobStartedAt: startedAt,
    });
    let handle: BackendHandle;
    let pinRecord: BoundJobPinRecord | null = null;
    try {
      const authorized = chatAuthorized ?? claimed.driver;
      if (authorized) {
        const current = this.getJobRow(job.id);
        if (current.state !== "starting" || current.attempt !== attempt || current.owner_token !== ownerToken) {
          await preStartMonitor?.abort();
          return this.rowToJob(current);
        }
        if (this.closed || this.chatsStopped || !authorized()) {
          await preStartMonitor?.abort();
          return rejectBeforeSpawn("项目已关闭、成员配置已变化或不再有权读取消息，请核对后重新发送。", true);
        }
      }
      handle = preStartMonitor
        ? await preStartMonitor.runWithSpawnCapture(() => backendImpl.start(backendContext))
        : await backendImpl.start(readOnlyChat!);
      void handle.finished.catch(() => undefined);
      const childPid = typeof handle.pid === "number" && Number.isInteger(handle.pid) && handle.pid > 0 ? handle.pid : null;
      if (!preStartMonitor && childPid !== null) {
        await handle.cancel();
        throw new QueueError("IDENTITY_MISMATCH", "read-only discussion unexpectedly started a process");
      }
      if (preStartMonitor && childPid !== null && process.platform === "win32") {
        pinRecord = await preStartMonitor.commit({ childPid, sessionId: handle.sessionId });
      } else {
        await preStartMonitor?.abort();
      }
    } catch (err) {
      await preStartMonitor?.abort();
      throw err;
    }
    const childPid = typeof handle.pid === "number" && Number.isInteger(handle.pid) && handle.pid > 0 ? handle.pid : null;
    if (pinRecord !== null) {
      atomicJson(join(artifactRoot, "job-pin.json"), pinRecord);
    }

    atomicJson(join(artifactRoot, "owner.json"), {
      schemaVersion: 1,
      projectId: job.projectId,
      pid: process.pid,
      ownerPid: process.pid,
      childPid,
      hasOsChild: childPid !== null,
      sessionId: handle.sessionId,
      jobId: job.id,
      runId,
      attempt,
      ownerToken,
      startedAt,
    });

    const afterSpawnJob = this.withTx(() => {
      const current = this.getJobRow(job.id);
      if (
        current.state !== "starting" ||
        current.attempt !== attempt ||
        current.owner_token !== ownerToken
      ) {
        return null;
      }
      const ts = now();
      this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET state = 'running', stage = 'after_spawn', session_id = ?, updated_at = ? " +
        "WHERE id = ? AND attempt = ? AND owner_token = ?",
      ).run(handle.sessionId, ts, job.id, attempt, ownerToken);
      this.workspace.db.prepare(
        "UPDATE run_queue_attempts SET state = 'running', stage = 'after_spawn', session_id = ? " +
        "WHERE job_id = ? AND attempt = ?",
      ).run(handle.sessionId, job.id, attempt);
      this.workspace.db.prepare("UPDATE runs SET state = 'running' WHERE id = ?").run(runId);
      return this.rowToJob(this.getJobRow(job.id));
    });

    if (!afterSpawnJob) {
      void handle.cancel().catch(() => undefined);
      return this.get(job.id);
    }

    const entry: ActiveEntry = {
      jobId: job.id,
      driven: !!(chatAuthorized || claimed.driver),
      attempt,
      ownerToken,
      runId,
      handle,
      windowsJobPinned: pinRecord?.pinned === true,
      closing: false,
      settled: false,
      finishPromise: Promise.resolve(),
    };
    entry.finishPromise = handle.finished
      .then((result) =>
        this.withJobLock(job.id, async () => {
          if (entry.settled) return;
          entry.settled = true;
          await this.finalizeHandleResult(job.id, attempt, ownerToken, runId, handle.sessionId, cmdFingerprint, result);
        }))
      .catch(() =>
        this.withJobLock(job.id, async () => {
          if (entry.settled) return;
          entry.settled = true;
          await this.finalizeHandleResult(job.id, attempt, ownerToken, runId, handle.sessionId, cmdFingerprint, {
            state: "interrupted_unknown",
            exitCode: null,
            endReason: "backend finished rejected",
          });
        }))
      .catch(() => undefined);
    this.active.set(job.id, entry);

    await this.onStage?.("after_spawn", { ...afterSpawnJob });

    if (this.closed) {
      await this.cancelOwnedEntry(entry);
    }

    return this.get(job.id);
  }

  private async finalizeHandleResult(
    jobId: string,
    attempt: number,
    ownerToken: string,
    runId: string,
    sessionId: string,
    cmdFingerprint: string,
    result: BackendResult,
  ): Promise<void> {
    const activeEntry = this.active.get(jobId);
    const sameEntry = activeEntry?.attempt === attempt && activeEntry.ownerToken === ownerToken && activeEntry.runId === runId;
    const ownedJob = () => this.workspace.db.isOpen ? this.workspace.db.prepare(
      "SELECT * FROM run_queue_jobs WHERE id = ? AND project_id = ? AND attempt = ? AND owner_token = ? " +
      "AND run_id = ? AND state IN ('starting', 'running')",
    ).get(jobId, this.workspace.projectId, attempt, ownerToken, runId) : undefined;
    let current = ownedJob();
    if (current && sameEntry && activeEntry.windowsJobPinned && result.state !== "interrupted_unknown") {
      // The helper writes job-state.json and job-empty.json after the child
      // exits. Allow its bounded drain before a terminal job unlocks backup.
      await waitAndInspectQueueJobLiveStatus(this.workspace.dataPath, current, { ignoreSelfOwnerPid: true });
      current = ownedJob();
    }
    if (!current) {
      if (sameEntry) this.active.delete(jobId);
      return;
    }

    if (result.state === "interrupted_unknown") {
      if (sameEntry) {
        this.active.delete(jobId);
        this.unknownHandles.set(jobId, {
          jobId,
          attempt,
          ownerToken,
          runId,
          handle: activeEntry.handle,
        });
      }
      this.markUnknownInDb(jobId, attempt, ownerToken, runId, result.endReason || "unknown execution state", false);
      return;
    }

    if (sameEntry) {
      this.active.delete(jobId);
    }

    const artifactRoot = join(this.workspace.dataPath, "runs", runId);
    const endedAt = now();
    const readStream = (name: "stdout" | "stderr") => {
      const binPath = join(artifactRoot, `${name}.bin`);
      if (!existsSync(binPath)) {
        return { bytes: 0, sha256: null as string | null, truncated: false };
      }
      const raw = readFileSync(binPath);
      return {
        bytes: raw.length,
        sha256: createHash("sha256").update(raw).digest("hex"),
        truncated: raw.length >= MAX_STREAM_BYTES,
      };
    };
    const stdout = readStream("stdout");
    const stderr = readStream("stderr");
    const logTruncated = stdout.truncated || stderr.truncated;

    const receipt = {
      schemaVersion: 1,
      projectId: String(current.project_id),
      taskId: String(current.task_id),
      roundId: String(current.round_id),
      jobId,
      runId,
      attempt,
      ownerToken,
      sessionId,
      backend: String(current.backend),
      backendVersion: String(current.backend_version),
      inputHash: String(current.input_hash),
      cmdFingerprint,
      state: result.state,
      exitCode: result.exitCode,
      endReason: result.endReason,
      endedAt,
      stdoutBytes: stdout.bytes,
      stderrBytes: stderr.bytes,
      stdoutSha256: stdout.sha256,
      stderrSha256: stderr.sha256,
      logTruncated,
    };

    atomicJson(join(artifactRoot, "result.json"), receipt);

    const afterReceiptJob = this.withTx(() => {
      const row = this.getJobRow(jobId);
      if (
        row.attempt !== attempt ||
        row.owner_token !== ownerToken ||
        !["starting", "running"].includes(String(row.state))
      ) {
        return null;
      }
      this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET stage = 'after_receipt', updated_at = ? WHERE id = ? AND attempt = ? AND owner_token = ?",
      ).run(endedAt, jobId, attempt, ownerToken);
      this.workspace.db.prepare(
        "UPDATE run_queue_attempts SET stage = 'after_receipt' WHERE job_id = ? AND attempt = ?",
      ).run(jobId, attempt);
      return this.rowToJob(this.getJobRow(jobId));
    });

    if (!afterReceiptJob) return;

    await this.onStage?.("after_receipt", { ...afterReceiptJob });
    if (!this.workspace.db.isOpen) return;

    this.commitTerminalState({
      jobId,
      projectId: afterReceiptJob.projectId,
      attempt,
      ownerToken,
      runId,
      state: result.state,
      endedAt,
      exitCode: result.exitCode,
      endReason: result.endReason,
      stdoutBytes: stdout.bytes,
      stderrBytes: stderr.bytes,
      stdoutSha256: stdout.sha256,
      stderrSha256: stderr.sha256,
      logTruncated,
    });
  }

  private commitTerminalState(input: {
    jobId: string;
    projectId: string;
    attempt: number;
    ownerToken: string;
    runId: string;
    state: QueueState;
    endedAt: string;
    exitCode: number | null;
    endReason: string;
    stdoutBytes: number;
    stderrBytes: number;
    stdoutSha256: string | null;
    stderrSha256: string | null;
    logTruncated: boolean;
  }): void {
    this.withTx(() => {
      const row = this.getJobRow(input.jobId);
      if (
        row.attempt !== input.attempt ||
        row.owner_token !== input.ownerToken ||
        TERMINAL_STATES.has(row.state as QueueState)
      ) {
        return;
      }
      this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET state = ?, stage = 'terminal', updated_at = ? " +
        "WHERE id = ? AND attempt = ? AND owner_token = ?",
      ).run(input.state, input.endedAt, input.jobId, input.attempt, input.ownerToken);
      this.workspace.db.prepare(
        "UPDATE run_queue_attempts SET state = ?, stage = 'terminal', ended_at = ?, exit_code = ?, end_reason = ? " +
        "WHERE job_id = ? AND attempt = ?",
      ).run(input.state, input.endedAt, input.exitCode, input.endReason, input.jobId, input.attempt);
      this.workspace.db.prepare(
        "UPDATE runs SET state = ?, ended_at = ?, exit_code = ?, end_reason = ?, " +
        "stdout_bytes = ?, stderr_bytes = ?, stdout_sha256 = ?, stderr_sha256 = ?, log_truncated = ? " +
        "WHERE id = ?",
      ).run(
        input.state,
        input.endedAt,
        input.exitCode,
        input.endReason,
        input.stdoutBytes,
        input.stderrBytes,
        input.stdoutSha256,
        input.stderrSha256,
      input.logTruncated ? 1 : 0,
      input.runId,
    );
    new ProviderStore(this.workspace).recordAttemptTerminal({
      jobId: input.jobId,
      attempt: input.attempt,
      state: input.state as "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted_unknown",
      unknownReason: input.state === "interrupted_unknown" ? input.endReason : null,
    });
    this.releasePendingQueueConsumer(input.jobId, `finish:${input.attempt}`);
    });
    this.wakeChat();
  }

  private markUnknownInDb(
    jobId: string,
    attempt: number,
    ownerToken: string,
    runId: string | null,
    reason: string,
    liveCleared: boolean,
  ): void {
    const ts = now();
    this.withTx(() => {
      const row = this.getJobRow(jobId);
      if (row.attempt !== attempt || row.owner_token !== ownerToken) return;
      this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET state = 'interrupted_unknown', unknown_reason = ?, unknown_live_cleared = ?, updated_at = ? " +
        "WHERE id = ? AND attempt = ? AND owner_token = ?",
      ).run(reason, liveCleared ? 1 : 0, ts, jobId, attempt, ownerToken);
      this.workspace.db.prepare(
        "UPDATE run_queue_attempts SET state = 'interrupted_unknown', end_reason = ? WHERE job_id = ? AND attempt = ?",
      ).run(reason, jobId, attempt);
      if (runId) {
        this.workspace.db.prepare(
          "UPDATE runs SET state = 'interrupted_unknown', ended_at = NULL, exit_code = NULL, end_reason = ? WHERE id = ?",
        ).run(reason, runId);
      }
      new ProviderStore(this.workspace).recordAttemptTerminal({
        jobId,
        attempt,
        state: "interrupted_unknown",
        unknownReason: reason,
      });
      if (liveCleared) {
        this.releaseUnknownAgentTurnConsumer(row, "mark-unknown-cleared");
      }
    });
  }

  private releaseUnknownAgentTurnConsumer(row: Record<string, unknown>, suffix: string): void {
    try {
      const agentReqId = typeof row.agent_request_id === "string" ? row.agent_request_id : null;
      const runId = typeof row.run_id === "string" ? row.run_id : null;
      if (!agentReqId || !runId) return;
      const store = new ProviderStore(this.workspace);
      const req = store.getAgentRequest(agentReqId);
      if (req) {
        store.releaseCandidateForTurn(runId, req.candidateId, suffix);
      }
    } catch {
      /* ignore cleanup consumer release edge cases */
    }
  }

  private releasePendingQueueConsumer(jobId: string, suffix: string): void {
    try {
      const stores = new ResourceStore(this.workspace);
      const resources = stores.list();
      const target = resources.find((r) => r.kind === "temporary" && r.producerId === jobId);
      if (target && target.consumers.some((c) => c.consumerId === `queue:${jobId}` && c.state === "active")) {
        stores.release({
          projectId: this.workspace.projectId,
          resourceId: target.resourceId,
          operationId: `queue:${jobId}:release:${suffix}`,
          consumerId: `queue:${jobId}`,
        });
      }
    } catch {
      /* do not fail terminal commit on consumer release edge cases */
    }
  }

  private verifyReceiptFile(
    jobRow: Record<string, unknown>,
    attemptRow: Record<string, unknown>,
  ): {
    state: QueueState;
    endedAt: string;
    exitCode: number | null;
    endReason: string;
    stdoutBytes: number;
    stderrBytes: number;
    stdoutSha256: string | null;
    stderrSha256: string | null;
    logTruncated: boolean;
  } | null {
    const runId = String(jobRow.run_id ?? "");
    if (!runId) return null;
    const artifactRoot = join(this.workspace.dataPath, "runs", runId);
    const resultPath = join(artifactRoot, "result.json");
    const cmdPath = join(artifactRoot, "command.json");
    if (!existsSync(resultPath) || !existsSync(cmdPath)) return null;
    try {
      const cmdRaw = JSON.parse(readFileSync(cmdPath, "utf8")) as unknown;
      const parsedCmd = validateCommandRecordShape(cmdRaw);
      if (!parsedCmd) return null;
      if (
        parsedCmd.projectId !== jobRow.project_id ||
        parsedCmd.taskId !== jobRow.task_id ||
        parsedCmd.roundId !== jobRow.round_id ||
        parsedCmd.jobId !== jobRow.id ||
        parsedCmd.runId !== runId ||
        parsedCmd.attempt !== jobRow.attempt ||
        parsedCmd.ownerToken !== jobRow.owner_token ||
        parsedCmd.backend !== jobRow.backend ||
        parsedCmd.backendVersion !== jobRow.backend_version ||
        parsedCmd.inputHash !== jobRow.input_hash ||
        parsedCmd.cmdFingerprint !== attemptRow.cmd_fingerprint
      ) {
        return null;
      }

      const rec = JSON.parse(readFileSync(resultPath, "utf8")) as unknown;
      if (!isPlainObject(rec)) return null;
      if (
        rec.schemaVersion !== 1 ||
        rec.projectId !== jobRow.project_id ||
        rec.taskId !== jobRow.task_id ||
        rec.roundId !== jobRow.round_id ||
        rec.jobId !== jobRow.id ||
        rec.runId !== runId ||
        rec.attempt !== jobRow.attempt ||
        rec.ownerToken !== jobRow.owner_token ||
        rec.sessionId !== jobRow.session_id ||
        rec.backend !== jobRow.backend ||
        rec.backendVersion !== jobRow.backend_version ||
        rec.inputHash !== jobRow.input_hash ||
        rec.cmdFingerprint !== attemptRow.cmd_fingerprint
      ) {
        return null;
      }

      const state = rec.state as QueueState;
      if (!NON_UNKNOWN_TERMINAL.has(state)) return null;
      const exitCode = rec.exitCode === null ? null : Number(rec.exitCode);
      if (rec.exitCode !== null && !Number.isInteger(rec.exitCode)) return null;
      if (state === "succeeded" && exitCode !== 0) return null;
      if (state === "failed" && exitCode !== null && (!Number.isInteger(exitCode) || exitCode === 0)) return null;
      if (typeof rec.endReason !== "string" || rec.endReason.length === 0) return null;
      if (typeof rec.endedAt !== "string") return null;
      const endedMs = Date.parse(rec.endedAt);
      const startedMs = Date.parse(String(attemptRow.started_at));
      if (!Number.isFinite(endedMs) || endedMs < startedMs) return null;
      if (typeof rec.logTruncated !== "boolean") return null;

      for (const stream of ["stdout", "stderr"] as const) {
        const bytes = rec[`${stream}Bytes`];
        const digest = rec[`${stream}Sha256`];
        if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return null;
        const binPath = join(artifactRoot, `${stream}.bin`);
        if (bytes === 0 && digest === null) {
          if (existsSync(binPath) && readFileSync(binPath).length !== 0) return null;
          continue;
        }
        if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return null;
        if (!existsSync(binPath)) return null;
        const raw = readFileSync(binPath);
        if (raw.length !== bytes) return null;
        if (createHash("sha256").update(raw).digest("hex") !== digest) return null;
      }

      return {
        state,
        endedAt: rec.endedAt,
        exitCode,
        endReason: rec.endReason,
        stdoutBytes: rec.stdoutBytes as number,
        stderrBytes: rec.stderrBytes as number,
        stdoutSha256: rec.stdoutSha256 as string | null,
        stderrSha256: rec.stderrSha256 as string | null,
        logTruncated: rec.logTruncated,
      };
    } catch {
      return null;
    }
  }

  // DevelopmentLoop fences an interrupted implementation on reopen by removing
  // the queue owner token and replacing the stage. Only the durable attempt may
  // restore this identity. Never requeue a fenced round or infer exit from NULL.
  private unstartedImplementation(id: string, closingRoundId?: string) {
    if (!this.workspace.hasTable("development_rounds")) return;
    const row = this.getJobRow(id);
    if (closingRoundId ? row.stage !== "before_spawn" || row.unknown_live_cleared !== 1 || !row.acknowledged_request_id :
        row.stage !== "terminal" || row.owner_token !== null || row.unknown_live_cleared !== 0) return;
    if (row.state !== "interrupted_unknown" || row.backend !== CODEX_BACKEND_ID || row.backend_version !== CODEX_BACKEND_VERSION ||
        typeof row.owner_pid !== "number" || !Number.isSafeInteger(row.owner_pid) || row.owner_pid <= 0 ||
        typeof row.run_id !== "string" || !/^[a-f0-9-]{36}$/.test(row.run_id) ||
        typeof row.owner_started_at !== "string" || !Number.isFinite(Date.parse(row.owner_started_at))) return;
    const evidence = this.workspace.db.prepare(`
      SELECT a.owner_token, a.cmd_fingerprint, d.id AS development_id, r.acknowledged_by_run_id FROM run_queue_jobs j
      JOIN run_queue_attempts a ON a.job_id=j.id AND a.project_id=j.project_id AND a.attempt=j.attempt
        AND a.run_id=j.run_id AND a.owner_pid=j.owner_pid AND a.owner_started_at=j.owner_started_at
        AND a.session_id IS NULL AND j.session_id IS NULL AND a.state=? AND a.stage='before_spawn'
      JOIN runs r ON r.id=j.run_id AND r.project_id=j.project_id AND r.task_id=j.task_id AND r.round_id=j.round_id
        AND r.attempt=j.attempt AND r.backend=j.backend AND r.state=a.state AND r.request_fingerprint=a.cmd_fingerprint
        AND r.owner_pid=j.owner_pid AND r.owner_started_at=j.owner_started_at AND r.request_id='queue:'||j.id||':attempt:'||j.attempt
      JOIN development_rounds d ON d.job_id=j.id AND d.project_id=j.project_id AND d.task_id=j.task_id
        AND d.round_id=j.round_id AND d.state='unknown' AND d.write_permission=0
      JOIN agent_requests ar ON ar.id=j.agent_request_id AND ar.project_id=j.project_id AND ar.task_id=j.task_id
        AND ar.round_id=j.round_id AND ar.backend=j.backend AND ar.purpose='execute' AND ar.candidate_id=d.candidate_id
      WHERE j.id=? AND j.project_id=? AND NOT EXISTS (
        SELECT 1 FROM agent_attempts WHERE job_id=j.id OR run_id=j.run_id OR agent_request_id=j.agent_request_id
      ) LIMIT 2`).all(closingRoundId ? "interrupted_unknown" : "starting", id, this.workspace.projectId);
    if (evidence.length !== 1) return;
    const { owner_token, cmd_fingerprint } = evidence[0];
    if (typeof owner_token !== "string" || !owner_token) return;
    if (closingRoundId && (evidence[0].development_id !== closingRoundId || row.owner_token !== owner_token ||
        evidence[0].acknowledged_by_run_id !== "queue-ack:" + row.acknowledged_request_id)) return;
    try {
      process.kill(row.owner_pid, 0);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
    }
    const root = join(this.workspace.dataPath, "runs", row.run_id);
    try {
      // This Codex adapter opens stdout.bin and stderr.bin before spawn.
      // Anything beyond the durable command makes the startup point uncertain.
      const files = readdirSync(root, { withFileTypes: true });
      if (files.length !== 1 || files[0].name !== "command.json" || !files[0].isFile()) return;
      const raw = JSON.parse(readFileSync(join(root, "command.json"), "utf8"));
      const cmd = validateCommandRecordShape(raw);
      if (!cmd || raw.startedAt !== row.owner_started_at || cmd.kind !== "os-process" ||
          cmd.projectId !== row.project_id || cmd.jobId !== id || cmd.taskId !== row.task_id ||
          cmd.roundId !== row.round_id || cmd.runId !== row.run_id || cmd.attempt !== row.attempt ||
          cmd.ownerToken !== owner_token || cmd.backend !== row.backend || cmd.backendVersion !== row.backend_version ||
          cmd.inputHash !== row.input_hash || cmd.cmdFingerprint !== cmd_fingerprint) return;
    } catch { return; }
    const live = inspectQueueJobLiveStatus(this.workspace.dataPath, { ...row, stage: "before_spawn", owner_token });
    if (!live.canClearUnknown) return;
    return { owner_token, attempt: Number(row.attempt), runId: row.run_id, reason: String(row.unknown_reason),
      acknowledgedRequestId: row.acknowledged_request_id };
  }

  confirmedBeforeSpawn(id: string, developmentRoundId: string): boolean {
    if (!developmentRoundId) return false;
    try { return !!this.unstartedImplementation(id, developmentRoundId); }
    catch { return false; }
  }

  private checkFencedImplementation(id: string): void {
    this.withTx(() => {
      const evidence = this.unstartedImplementation(id);
      if (!evidence) return;
      this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET owner_token=?, stage='before_spawn' WHERE id=? AND project_id=? AND owner_token IS NULL",
      ).run(evidence.owner_token, id, this.workspace.projectId);
      this.markUnknownInDb(id, evidence.attempt, evidence.owner_token, evidence.runId, evidence.reason, true);
      // An older UI could record consent before checking the process. Preserve
      // that exact decision when bringing the corresponding run into sync.
      if (evidence.acknowledgedRequestId) {
        this.workspace.db.prepare(
          "UPDATE runs SET acknowledged_by_run_id=? WHERE id=? AND state='interrupted_unknown' AND acknowledged_by_run_id IS NULL",
        ).run("queue-ack:" + evidence.acknowledgedRequestId, evidence.runId);
      }
    });
  }

  async recover(id: string): Promise<QueueJob> {
    this.workspace.assertWritable("RunQueue.recover");
    assertBoundedString(id, "job id");
    return this.withJobLock(id, async () => {
      const row = this.getJobRow(id);
      const state = String(row.state) as QueueState;

      if (state === "interrupted_unknown") {
        if (row.owner_token === null) {
          this.checkFencedImplementation(id);
          return this.get(id);
        }
        const unkEntry = this.unknownHandles.get(id);
        if (unkEntry && unkEntry.attempt === row.attempt && unkEntry.ownerToken === row.owner_token) {
          const probe = await unkEntry.handle.probe().catch(() => ({ running: true, identityConfirmed: false }));
          if (!probe.running && probe.identityConfirmed) {
            const live = await waitAndInspectQueueJobLiveStatus(this.workspace.dataPath, row, {
              ignoreSelfOwnerPid: true,
              persistOccupancy: true,
            });
            if (live.canClearUnknown) {
              this.withTx(() => {
                this.workspace.db.prepare(
                  "UPDATE run_queue_jobs SET unknown_live_cleared = 1, updated_at = ? " +
                  "WHERE id = ? AND attempt = ? AND owner_token = ?",
                ).run(now(), id, unkEntry.attempt, unkEntry.ownerToken);
              });
              this.releaseUnknownAgentTurnConsumer(row, "recover-clear");
              this.unknownHandles.delete(id);
            }
          }
        } else if (row.unknown_live_cleared !== 1) {
          const live = await waitAndInspectQueueJobLiveStatus(this.workspace.dataPath, row, { persistOccupancy: true });
          if (live.canClearUnknown) {
            this.withTx(() => {
              this.workspace.db.prepare(
                "UPDATE run_queue_jobs SET unknown_live_cleared = 1, updated_at = ? " +
                "WHERE id = ? AND attempt = ? AND owner_token = ? AND state = 'interrupted_unknown'",
              ).run(now(), id, Number(row.attempt ?? 0), typeof row.owner_token === "string" ? row.owner_token : "");
            });
            this.releaseUnknownAgentTurnConsumer(row, "recover-clear");
          }
        }
        return this.get(id);
      }

      if (state === "queued" || TERMINAL_STATES.has(state)) {
        return this.rowToJob(row);
      }

      // Active in this instance? Check handle probe first
      const activeEntry = this.active.get(id);
      if (activeEntry && activeEntry.attempt === row.attempt && activeEntry.ownerToken === row.owner_token) {
        const probe = await activeEntry.handle.probe().catch(() => ({ running: true, identityConfirmed: false }));
        if (probe.running) {
          return this.rowToJob(this.getJobRow(id));
        }
      }

      // Another live process owns it? Do not declare crashed
      const ownerPid = row.owner_pid as number | null;
      if (ownerPid !== null && ownerPid !== process.pid && pidAlive(ownerPid)) {
        return this.rowToJob(this.getJobRow(id));
      }

      const stage = row.stage === null ? null : String(row.stage);
      const attempt = Number(row.attempt);
      const ownerToken = String(row.owner_token ?? "");
      const runId = row.run_id === null ? null : String(row.run_id);

      if (stage === "after_claim") {
        const existingRun = runId
          ? this.workspace.db.prepare("SELECT id FROM runs WHERE id = ?").get(runId)
          : undefined;
        if (!existingRun) {
          this.withTx(() => {
            const fresh = this.getJobRow(id);
            if (fresh.attempt !== attempt || fresh.owner_token !== ownerToken) return;
            const ts = now();
            this.workspace.db.prepare(
              "UPDATE run_queue_jobs SET state = 'queued', run_id = NULL, owner_token = NULL, " +
              "owner_pid = NULL, owner_started_at = NULL, stage = NULL, session_id = NULL, last_sequence = 0, updated_at = ? " +
              "WHERE id = ? AND attempt = ? AND owner_token = ?",
            ).run(ts, id, attempt, ownerToken);
            this.workspace.db.prepare(
              "UPDATE run_queue_attempts SET state = 'rolled_back', ended_at = ?, end_reason = 'recovered after_claim without spawn' " +
              "WHERE job_id = ? AND attempt = ?",
            ).run(ts, id, attempt);
          });
          return this.get(id);
        }
      }

      if (stage === "after_receipt" && runId !== null) {
        const attemptRow = this.workspace.db.prepare(
          "SELECT * FROM run_queue_attempts WHERE job_id = ? AND attempt = ?",
        ).get(id, attempt) as Record<string, unknown> | undefined;
        const verified = attemptRow ? this.verifyReceiptFile(row, attemptRow) : null;
        if (verified) {
          this.commitTerminalState({
            jobId: id,
            projectId: String(row.project_id),
            attempt,
            ownerToken,
            runId,
            ...verified,
          });
          return this.get(id);
        }
        const receiptClear = await waitAndInspectQueueJobLiveStatus(this.workspace.dataPath, row, {
          ignoreSelfOwnerPid: true,
          persistOccupancy: true,
        });
        this.markUnknownInDb(
          id,
          attempt,
          ownerToken,
          runId,
          "receipt missing or tampered at recovery",
          receiptClear.canClearUnknown,
        );
        return this.get(id);
      }

      // Model API checkpoint recovery: only re-queue when next outbound request was definitely not sent
      const jobBackend = String(row.backend);
      const agentReqId = typeof row.agent_request_id === "string" ? row.agent_request_id : null;
      if (
        stage === "after_spawn" &&
        agentReqId &&
        (jobBackend === "openai-api" || jobBackend === "deepseek-api")
      ) {
        const cp = this.workspace.db
          .prepare("SELECT * FROM model_api_checkpoints WHERE agent_request_id = ? AND project_id = ? AND backend = ?")
          .get(agentReqId, String(row.project_id), jobBackend) as
          | {
              session_id: string;
              member_config_fingerprint: string | null;
              phase: string;
              tool_call_ids_json: string;
              args_digests_json: string;
            }
          | undefined;
        const reqRow = this.workspace.db
          .prepare("SELECT member_config_fingerprint FROM agent_requests WHERE id = ? AND project_id = ?")
          .get(agentReqId, String(row.project_id)) as { member_config_fingerprint?: string | null } | undefined;
        const toolRows = this.workspace.db
          .prepare("SELECT call_id, args_sha256 FROM model_api_tool_calls WHERE project_id = ? AND backend = ? AND agent_request_id = ? ORDER BY created_at ASC")
          .all(String(row.project_id), jobBackend, agentReqId) as Array<{ call_id: string; args_sha256: string }>;
        const idsMatch = cp?.tool_call_ids_json === JSON.stringify(toolRows.map((t) => t.call_id));
        const digestsMatch = cp?.args_digests_json === JSON.stringify(toolRows.map((t) => t.args_sha256));
        const fpMatch = (cp?.member_config_fingerprint ?? null) === (reqRow?.member_config_fingerprint ?? null);
        if (
          cp &&
          reqRow &&
          idsMatch &&
          digestsMatch &&
          fpMatch &&
          (cp.phase === "tools_completed" || cp.phase === "awaiting_dispatch")
        ) {
          this.withTx(() => {
            const fresh = this.getJobRow(id);
            if (fresh.attempt !== attempt || fresh.owner_token !== ownerToken) return;
            const ts = now();
            this.workspace.db.prepare(
              "UPDATE run_queue_jobs SET state = 'queued', run_id = NULL, owner_token = NULL, " +
              "owner_pid = NULL, owner_started_at = NULL, stage = NULL, updated_at = ? " +
              "WHERE id = ? AND attempt = ? AND owner_token = ?",
            ).run(ts, id, attempt, ownerToken);
            this.workspace.db.prepare(
              "UPDATE run_queue_attempts SET state = 'rolled_back', ended_at = ?, end_reason = 'recovered at model_api_checkpoints' " +
              "WHERE job_id = ? AND attempt = ?",
            ).run(ts, id, attempt);
            this.workspace.db.prepare(
              "UPDATE agent_attempts SET state = 'failed', unknown_reason = 'recovered before next outbound request', updated_at = ? " +
              "WHERE job_id = ? AND attempt = ? AND state IN ('starting','running')",
            ).run(ts, id, attempt);
            if (runId) {
              this.workspace.db.prepare(
                "UPDATE runs SET state = 'failed', ended_at = COALESCE(ended_at, ?), end_reason = 'recovered at model_api_checkpoints' " +
                "WHERE id = ? AND state IN ('created','starting','running','interrupted_unknown')",
              ).run(ts, runId);
            }
          });
          return this.get(id);
        }
      }

      // before_spawn / after_spawn without trusted receipt -> permanently interrupted_unknown
      const liveStatus = await waitAndInspectQueueJobLiveStatus(this.workspace.dataPath, row, {
        ignoreSelfOwnerPid: true,
        persistOccupancy: true,
      });
      this.markUnknownInDb(
        id,
        attempt,
        ownerToken,
        runId,
        `owner exited at ${stage ?? "unknown"} without trusted receipt`,
        liveStatus.canClearUnknown,
      );
      return this.get(id);
    });
  }

  acknowledgeUnknown(id: string, input: { requestId: string; allowNewExecution: true }): QueueJob {
    this.workspace.assertWritable("RunQueue.acknowledgeUnknown");
    assertBoundedString(id, "job id");
    if (!isPlainObject(input)) {
      throw new QueueError("INVALID_INPUT", "acknowledgement input must be an object");
    }
    for (const key of Object.keys(input)) {
      if (!VALID_ACK_KEYS.has(key)) {
        throw new QueueError("INVALID_INPUT", `unexpected acknowledgement field '${key}'`);
      }
    }
    const requestId = assertBoundedString(input.requestId, "requestId");
    if (input.allowNewExecution !== true) {
      throw new QueueError("INVALID_INPUT", "allowNewExecution must be strictly true");
    }

    const row = this.getJobRow(id);
    if (row.state !== "interrupted_unknown") {
      throw new QueueError("REQUEST_CONFLICT", `queue job '${id}' is in state '${String(row.state)}', not interrupted_unknown`);
    }
    const fingerprint = sha256Text(JSON.stringify({ jobId: id, allowNewExecution: true }));

    return this.withTx(() => {
      const existingByReq = this.workspace.db.prepare(
        "SELECT id, acknowledged_fingerprint FROM run_queue_jobs WHERE acknowledged_request_id = ?",
      ).get(requestId) as { id?: string; acknowledged_fingerprint?: string } | undefined;
      if (existingByReq) {
        if (existingByReq.id !== id || existingByReq.acknowledged_fingerprint !== fingerprint) {
          throw new QueueError("REQUEST_CONFLICT", `acknowledgement requestId '${requestId}' reused with different target or decision`);
        }
        return this.rowToJob(this.getJobRow(id));
      }

      const fresh = this.getJobRow(id);
      if (fresh.acknowledged_request_id) {
        if (fresh.acknowledged_request_id === requestId && fresh.acknowledged_fingerprint === fingerprint) {
          return this.rowToJob(fresh);
        }
        throw new QueueError("REQUEST_CONFLICT", `queue job '${id}' already acknowledged with a different requestId`);
      }

      const ackAt = now();
      this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET acknowledged_request_id = ?, acknowledged_fingerprint = ?, acknowledged_at = ?, updated_at = ? " +
        "WHERE id = ? AND state = 'interrupted_unknown'",
      ).run(requestId, fingerprint, ackAt, ackAt, id);

      if (fresh.run_id) {
        this.workspace.db.prepare(
          "UPDATE runs SET acknowledged_by_run_id = ? WHERE id = ? AND state = 'interrupted_unknown' AND acknowledged_by_run_id IS NULL",
        ).run(`queue-ack:${requestId}`, String(fresh.run_id));
      }
      return this.rowToJob(this.getJobRow(id));
    });
  }

  private async cancelOwnedEntry(entry: ActiveEntry): Promise<QueueJob> {
    if (entry.settled) {
      return this.get(entry.jobId);
    }
    let confirmed = false;
    try {
      const res = await entry.handle.cancel();
      confirmed = Boolean(res?.confirmed);
    } catch {
      confirmed = false;
    }

    if (!confirmed) {
      entry.settled = true;
      if (this.active.get(entry.jobId) === entry) {
        this.active.delete(entry.jobId);
      }
      this.unknownHandles.set(entry.jobId, {
        jobId: entry.jobId,
        attempt: entry.attempt,
        ownerToken: entry.ownerToken,
        runId: entry.runId,
        handle: entry.handle,
      });
      this.markUnknownInDb(entry.jobId, entry.attempt, entry.ownerToken, entry.runId, "unconfirmed cancellation", false);
      return this.get(entry.jobId);
    }

    const finishedResult = await Promise.race([
      entry.handle.finished.catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), 500)),
    ]);

    entry.settled = true;
    const afterWait = this.getJobRow(entry.jobId);
    if (["starting", "running"].includes(String(afterWait.state))) {
      const finalResult: BackendResult =
        finishedResult && finishedResult.state === "cancelled"
          ? finishedResult
          : { state: "cancelled", exitCode: null, endReason: "confirmed cancel" };
      await this.finalizeHandleResult(
        entry.jobId,
        entry.attempt,
        entry.ownerToken,
        entry.runId,
        entry.handle.sessionId,
        String(
          (this.workspace.db.prepare("SELECT cmd_fingerprint FROM run_queue_attempts WHERE job_id = ? AND attempt = ?")
            .get(entry.jobId, entry.attempt) as { cmd_fingerprint?: string } | undefined)?.cmd_fingerprint ?? "",
        ),
        finalResult,
      );
    }
    return this.get(entry.jobId);
  }

  async cancel(id: string): Promise<QueueJob> {
    this.workspace.assertWritable("RunQueue.cancel");
    assertBoundedString(id, "job id");
    return this.withJobLock(id, async () => {
      const row = this.getJobRow(id);
      const state = String(row.state) as QueueState;
      if (TERMINAL_STATES.has(state)) {
        return this.rowToJob(row);
      }
      if (state === "queued") {
        this.withTx(() => {
          const ts = now();
          this.workspace.db.prepare(
            "UPDATE run_queue_jobs SET state = 'cancelled', stage = 'terminal', updated_at = ? " +
            "WHERE id = ? AND state = 'queued'",
          ).run(ts, id);
          this.releasePendingQueueConsumer(id, "cancel-queued");
        });
        this.chatStarts.delete(id);
        this.wakeChat();
        return this.get(id);
      }

      const activeEntry = this.active.get(id);
      if (activeEntry && activeEntry.attempt === row.attempt && activeEntry.ownerToken === row.owner_token) {
        return this.cancelOwnedEntry(activeEntry);
      }

      const ownerPid = row.owner_pid as number | null;
      if (ownerPid !== null && ownerPid !== process.pid && pidAlive(ownerPid)) {
        throw new QueueError("RESOURCE_BUSY", `queue job '${id}' is owned by another active instance`);
      }

      const liveStatus = inspectQueueJobLiveStatus(this.workspace.dataPath, row, { persistOccupancy: true });
      this.markUnknownInDb(
        id,
        Number(row.attempt),
        String(row.owner_token ?? ""),
        row.run_id === null ? null : String(row.run_id),
        "cancellation requested for non-owned or dead-owner job",
        liveStatus.canClearUnknown,
      );
      return this.get(id);
    });
  }

  acceptEvent(
    id: string,
    event: {
      projectId: string;
      attempt: number;
      ownerToken: string;
      sequence: number;
      type: "progress";
      payload: { message: string };
    },
  ): boolean {
    if (this.workspace.workspaceMode === "restored-read-only" || !this.hasQueueTables()) {
      return false;
    }
    if (typeof id !== "string" || !id || !isPlainObject(event)) {
      return false;
    }
    if (
      event.type !== "progress" ||
      typeof event.projectId !== "string" ||
      event.projectId !== this.workspace.projectId ||
      !Number.isSafeInteger(event.attempt) ||
      event.attempt <= 0 ||
      typeof event.ownerToken !== "string" ||
      !event.ownerToken ||
      !Number.isSafeInteger(event.sequence) ||
      event.sequence <= 0 ||
      !isPlainObject(event.payload) ||
      typeof event.payload.message !== "string"
    ) {
      return false;
    }

    return this.withTx(() => {
      const row = this.workspace.db.prepare(
        "SELECT project_id, state, attempt, owner_token, last_sequence FROM run_queue_jobs WHERE id = ? AND project_id = ?",
      ).get(id, this.workspace.projectId) as Record<string, unknown> | undefined;
      if (!row) return false;
      if (row.project_id !== event.projectId) return false;
      if (row.state !== "starting" && row.state !== "running") return false;
      if (row.attempt !== event.attempt || row.owner_token !== event.ownerToken) return false;
      if (event.sequence <= Number(row.last_sequence)) return false;

      const updated = this.workspace.db.prepare(
        "UPDATE run_queue_jobs SET last_sequence = ?, updated_at = ? " +
        "WHERE id = ? AND attempt = ? AND owner_token = ? AND last_sequence < ? AND state IN ('starting','running')",
      ).run(event.sequence, now(), id, event.attempt, event.ownerToken, event.sequence);
      return Number(updated.changes) === 1;
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopAutomaticChats();
    await this.startingChat;
    const entries = [...this.active.values()];
    for (const entry of entries) {
      await this.withJobLock(entry.jobId, () => this.cancelOwnedEntry(entry)).catch(() => undefined);
    }
    this.unknownHandles.clear();
  }
}

export * from "./backend.ts";
