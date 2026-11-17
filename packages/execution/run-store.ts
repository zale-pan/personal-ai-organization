import { randomUUID, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isResourceClaimedByPendingCleanup,
  readAllStoredResources,
  ResourceError,
  ResourceStore,
  type CleanedResourceMetadata,
  type StoredResourceRecord,
} from "../memory/resource-store.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import { inspectQueueJobLiveStatus, pidAlive } from "./backend.ts";
import { ProviderStore, type AgentAttemptRecord } from "./provider-store.ts";

export type RunState = "created" | "starting" | "running" | "succeeded" | "failed" |
  "cancelled" | "timed_out" | "interrupted_unknown";

export interface RunRecord {
  id: string;
  projectId: string;
  taskId: string;
  roundId: string;
  backend: string;
  state: RunState;
  attempt: number;
  requestId: string;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  exitCode: number | null;
  endReason: string | null;
  stdoutBytes: number;
  stderrBytes: number;
  logTruncated: boolean;
  commandPath: string;
  resultPath: string;
  materialsCleaned?: true;
  cleanupNote?: string;
  cleanupSummaryBindings?: CleanedResourceMetadata["summaryBindings"];
  agent?: {
    requestId: string;
    sessionId: string;
    threadId: string;
    turnId: string | null;
    mode: "start" | "resume";
    state: AgentAttemptRecord["state"];
  };
}

export interface CreateRunInput {
  taskId: string;
  roundId: string;
  backend: string;
  requestId: string;
  acknowledgeUnknownRunId?: string;
}

const BACKEND = "local-diagnostic";
const TERMINAL = new Set<RunState>(["succeeded", "failed", "cancelled", "timed_out", "interrupted_unknown"]);

function now(): string {
  return new Date().toISOString();
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function shaFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export class RunStore {
  readonly workspace: WorkspaceStore;

  constructor(workspace: WorkspaceStore) {
    this.workspace = workspace;
    if (this.workspace.workspaceMode !== "restored-read-only") {
      this.recoverInterrupted();
    }
  }

  private readCleanedRunResourcesMap(): Map<string, StoredResourceRecord> {
    const map = new Map<string, StoredResourceRecord>();
    for (const r of readAllStoredResources(this.workspace)) {
      if (r.kind === "run") {
        map.set(r.producerId, r);
      }
    }
    return map;
  }

  private rowToRun(
    row: Record<string, unknown>,
    resource?: StoredResourceRecord,
    agentAttempt?: AgentAttemptRecord | null,
  ): RunRecord {
    const base: RunRecord = {
      id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id),
      roundId: String(row.round_id), backend: String(row.backend),
      state: row.state as RunState, attempt: Number(row.attempt),
      requestId: String(row.request_id), createdAt: String(row.created_at),
      startedAt: row.started_at === null ? null : String(row.started_at),
      endedAt: row.ended_at === null ? null : String(row.ended_at),
      exitCode: row.exit_code === null ? null : Number(row.exit_code),
      endReason: row.end_reason === null ? null : String(row.end_reason),
      stdoutBytes: Number(row.stdout_bytes), stderrBytes: Number(row.stderr_bytes),
      logTruncated: row.log_truncated === 1,
      commandPath: String(row.command_path), resultPath: String(row.result_path),
    };
    if (resource?.cleanupState === "cleaned") {
      base.materialsCleaned = true;
      base.cleanupNote = "原运行材料已清理";
      if (resource.cleaned) {
        base.cleanupSummaryBindings = resource.cleaned.summaryBindings.map((b) => ({ ...b }));
      }
    }
    if (agentAttempt) {
      base.agent = {
        requestId: agentAttempt.agentRequestId,
        sessionId: agentAttempt.sessionId,
        threadId: agentAttempt.threadId,
        turnId: agentAttempt.turnId,
        mode: agentAttempt.mode,
        state: agentAttempt.state,
      };
    }
    return base;
  }

  claim(id: string): boolean {
    this.workspace.assertWritable("RunStore.claim");
    const result = this.workspace.db.prepare(
      "UPDATE runs SET state = 'starting', started_at = ?, owner_pid = ?, owner_started_at = ? " +
      "WHERE id = ? AND state = 'created'",
    ).run(now(), process.pid, now(), id);
    return Number(result.changes) === 1;
  }

  get(id: string): RunRecord {
    const row = this.workspace.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as
      Record<string, unknown> | undefined;
    if (!row) throw new Error("run not found");
    const res = this.readCleanedRunResourcesMap().get(id);
    const attempt = new ProviderStore(this.workspace).getAttemptByRunId(id);
    return this.rowToRun(row, res, attempt);
  }

  list(): RunRecord[] {
    const resources = this.readCleanedRunResourcesMap();
    const provider = new ProviderStore(this.workspace);
    return (this.workspace.db.prepare(
      "SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC, id DESC",
    ).all(this.workspace.projectId) as Array<Record<string, unknown>>)
      .map((row) => {
        const id = String(row.id);
        return this.rowToRun(row, resources.get(id), provider.getAttemptByRunId(id));
      });
  }

  active(): RunRecord | null {
    const row = this.workspace.db.prepare(
      "SELECT * FROM runs WHERE project_id = ? AND state IN ('created','starting','running') LIMIT 1",
    ).get(this.workspace.projectId) as Record<string, unknown> | undefined;
    return row ? this.rowToRun(row) : null;
  }

  private hasActiveQueueJob(): boolean {
    if (!this.workspace.hasTable("run_queue_jobs")) return false;
    return Boolean(this.workspace.db.prepare(
      "SELECT 1 FROM run_queue_jobs WHERE project_id = ? AND state IN ('starting','running') LIMIT 1",
    ).get(this.workspace.projectId));
  }

  private hasUnacknowledgedQueueUnknown(): boolean {
    if (!this.workspace.hasTable("run_queue_jobs")) return false;
    return Boolean(this.workspace.db.prepare(
      "SELECT 1 FROM run_queue_jobs WHERE project_id = ? AND state = 'interrupted_unknown' AND acknowledged_request_id IS NULL LIMIT 1",
    ).get(this.workspace.projectId));
  }

  create(input: CreateRunInput): RunRecord {
    this.workspace.assertWritable("RunStore.create");
    if (input.backend !== BACKEND) throw new Error("unsupported run backend");
    if (!input.taskId || !input.roundId || !input.requestId) {
      throw new Error("task, round and request id are required");
    }
    const task = this.workspace.db.prepare("SELECT id FROM tasks WHERE id = ?").get(input.taskId);
    if (!task) throw new Error("task not found");
    const round = this.workspace.db.prepare("SELECT id FROM rounds WHERE id = ? AND task_id = ?")
      .get(input.roundId, input.taskId);
    if (!round) throw new Error("round does not belong to the task");
    const print = fingerprint({
      taskId: input.taskId, roundId: input.roundId, backend: input.backend,
      acknowledgeUnknownRunId: input.acknowledgeUnknownRunId ?? null,
    });
    const existing = this.workspace.db.prepare("SELECT * FROM runs WHERE request_id = ?")
      .get(input.requestId) as Record<string, unknown> | undefined;
    if (existing) {
      if (existing.request_fingerprint !== print) {
        throw new Error("request id reused with different content");
      }
      const existingRun = this.rowToRun(existing, this.readCleanedRunResourcesMap().get(String(existing.id)));
      this.ensureRunResourceMaterialized(existingRun.id, existingRun.taskId, existingRun.roundId);
      return existingRun;
    }
    if (this.active() || this.hasActiveQueueJob()) throw new Error("another run is active in this workspace");
    const unknownRuns = this.unresolvedUnknowns();
    if ((unknownRuns.length > 0 || this.hasUnacknowledgedQueueUnknown()) &&
        !unknownRuns.some((item) => item.id === input.acknowledgeUnknownRunId)) {
      throw new Error("unresolved unknown run requires explicit acknowledgement");
    }
    if (input.acknowledgeUnknownRunId) {
      const old = this.get(input.acknowledgeUnknownRunId);
      if (old.projectId !== this.workspace.projectId || old.state !== "interrupted_unknown") {
        throw new Error("acknowledged run is not an unknown run in this workspace");
      }
    }
    if (this.workspace.hasTable("run_queue_jobs")) {
      const unknownQueueJobs = this.workspace.db.prepare(
        "SELECT id, project_id, run_id, attempt, owner_token, session_id, owner_pid, stage, unknown_live_cleared " +
        "FROM run_queue_jobs WHERE project_id = ? AND state = 'interrupted_unknown'",
      ).all(this.workspace.projectId) as Array<Record<string, unknown>>;
      for (const qj of unknownQueueJobs) {
        if (qj.unknown_live_cleared !== 1) {
          throw new Error("unknown run owner or child process may still be active");
        }
        const live = inspectQueueJobLiveStatus(this.workspace.dataPath, qj, { ignoreSelfOwnerPid: true });
        if (live.ownerAlive || live.osChildOrDescendantLive) {
          throw new Error("unknown run owner or child process may still be active");
        }
      }
    }
    const id = randomUUID();
    const createdAt = now();
    const runDir = `runs/${id}`;
    const commandPath = `${runDir}/command.json`;
    const resultPath = `${runDir}/result.json`;
    const resource = this.persistRunAndRegister(id, input, print, createdAt, commandPath, resultPath);
    mkdirSync(join(this.workspace.dataPath, runDir), { recursive: true });
    new ResourceStore(this.workspace).markMaterialized(resource.resourceId);
    return this.get(id);
  }

  private persistRunAndRegister(
    id: string,
    input: CreateRunInput,
    print: string,
    createdAt: string,
    commandPath: string,
    resultPath: string,
  ) {
    const db = this.workspace.db as WorkspaceStore["db"] & { isTransaction?: boolean };
    const nested = Boolean(db.isTransaction);
    const sp = nested ? `pa_run_${id.replace(/-/g, "")}` : null;
    if (sp) {
      db.exec(`SAVEPOINT ${sp}`);
    } else {
      db.exec("BEGIN IMMEDIATE");
    }
    try {
      this.workspace.db.prepare(
        "INSERT INTO runs (id, project_id, task_id, round_id, backend, state, attempt, " +
        "request_id, request_fingerprint, acknowledge_unknown_run_id, created_at, command_path, result_path) " +
        "VALUES (?, ?, ?, ?, ?, 'created', 1, ?, ?, ?, ?, ?, ?)",
      ).run(id, this.workspace.projectId, input.taskId, input.roundId, input.backend,
        input.requestId, print, input.acknowledgeUnknownRunId ?? null, createdAt,
        commandPath, resultPath);
      if (input.acknowledgeUnknownRunId) {
        this.workspace.db.prepare(
          "UPDATE runs SET acknowledged_by_run_id = ? WHERE id = ? AND state = 'interrupted_unknown' " +
          "AND acknowledged_by_run_id IS NULL",
        ).run(id, input.acknowledgeUnknownRunId);
      }
      const resource = new ResourceStore(this.workspace).register({
        projectId: this.workspace.projectId,
        taskId: input.taskId,
        roundId: input.roundId,
        operationId: `run:${id}:register`,
        kind: "run",
        producerId: id,
        path: `.personal-agent/runs/${id}`,
        consumer: {
          consumerId: `run:${id}`,
          taskId: input.taskId,
          roundId: input.roundId,
          reason: "execution run artifacts retained for diagnostics and unknown-state safety",
          releaseCondition: "run reviewed and explicitly closed",
          nextTrigger: "on run audit or cleanup closure",
        },
      });
      if (sp) {
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } else {
        db.exec("COMMIT");
      }
      return resource;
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

  private ensureRunResourceMaterialized(runId: string, taskId: string, roundId: string): void {
    const existingRes = this.readCleanedRunResourcesMap().get(runId);
    if (existingRes) {
      if (isResourceClaimedByPendingCleanup(this.workspace, existingRes.resourceId, existingRes.path)) {
        throw new ResourceError("RESOURCE_BUSY", `run '${runId}' is currently claimed by cleanup`);
      }
      if (existingRes.cleanupState === "cleaned") {
        return;
      }
    }
    const store = new ResourceStore(this.workspace);
    const resource = store.register({
      projectId: this.workspace.projectId,
      taskId,
      roundId,
      operationId: `run:${runId}:register`,
      kind: "run",
      producerId: runId,
      path: `.personal-agent/runs/${runId}`,
      consumer: {
        consumerId: `run:${runId}`,
        taskId,
        roundId,
        reason: "execution run artifacts retained for diagnostics and unknown-state safety",
        releaseCondition: "run reviewed and explicitly closed",
        nextTrigger: "on run audit or cleanup closure",
      },
    });
    mkdirSync(join(this.workspace.dataPath, `runs/${runId}`), { recursive: true });
    store.markMaterialized(resource.resourceId);
  }

  update(id: string, fields: Partial<RunRecord>): void {
    this.workspace.assertWritable("RunStore.update");
    const current = this.get(id);
    if (TERMINAL.has(current.state)) throw new Error("run is already terminal");
    const next = { ...current, ...fields };
    this.workspace.db.prepare(
      "UPDATE runs SET state = ?, started_at = ?, ended_at = ?, exit_code = ?, end_reason = ?, " +
      "stdout_bytes = ?, stderr_bytes = ?, stdout_sha256 = ?, stderr_sha256 = ?, log_truncated = ? " +
      "WHERE id = ?",
    ).run(next.state, next.startedAt, next.endedAt, next.exitCode, next.endReason,
      next.stdoutBytes, next.stderrBytes,
      (next as RunRecord & { stdoutSha256?: string | null }).stdoutSha256 ?? null,
      (next as RunRecord & { stderrSha256?: string | null }).stderrSha256 ?? null,
      next.logTruncated ? 1 : 0, id);
  }

  finish(id: string, state: RunState, exitCode: number | null, reason: string,
         stdoutBytes: number, stderrBytes: number, truncated: boolean,
         stdoutSha: string | null, stderrSha: string | null): RunRecord {
    this.workspace.assertWritable("RunStore.finish");
    this.workspace.db.prepare(
      "UPDATE runs SET state = ?, ended_at = ?, exit_code = ?, end_reason = ?, " +
      "stdout_bytes = ?, stderr_bytes = ?, stdout_sha256 = ?, stderr_sha256 = ?, log_truncated = ? " +
      "WHERE id = ? AND state IN ('created','starting','running')",
    ).run(state, now(), exitCode, reason, stdoutBytes, stderrBytes, stdoutSha, stderrSha,
      truncated ? 1 : 0, id);
    return this.get(id);
  }

  log(id: string, stream: "stdout" | "stderr", offset: number): {
    bytes: Buffer; nextOffset: number; total: number; truncated: boolean;
    materialsCleaned?: true; cleanupNote?: string;
  } {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("offset must be a non-negative safe integer");
    }
    const run = this.get(id);
    if (run.materialsCleaned) {
      return {
        bytes: Buffer.alloc(0),
        nextOffset: offset,
        total: 0,
        truncated: run.logTruncated,
        materialsCleaned: true,
        cleanupNote: run.cleanupNote ?? "原运行材料已清理",
      };
    }
    const path = join(this.workspace.dataPath, "runs", run.id, `${stream}.bin`);
    if (!existsSync(path)) return { bytes: Buffer.alloc(0), nextOffset: offset, total: 0, truncated: false };
    const all = readFileSync(path);
    if (offset > all.length) throw new Error("offset exceeds log length");
    const bytes = all.subarray(offset);
    return { bytes, nextOffset: all.length, total: all.length, truncated: run.logTruncated };
  }

  unresolvedUnknowns(): RunRecord[] {
    return (this.workspace.db.prepare(
      "SELECT * FROM runs WHERE project_id = ? AND state = 'interrupted_unknown' " +
      "AND acknowledged_by_run_id IS NULL ORDER BY created_at",
    ).all(this.workspace.projectId) as Array<Record<string, unknown>>)
      .map((row) => this.rowToRun(row));
  }

  hasUnresolvedUnknown(): RunRecord | null {
    return this.unresolvedUnknowns()[0] ?? null;
  }

  private ownerAlive(row: Record<string, unknown>): boolean {
    if (pidAlive(row.owner_pid)) return true;
    const ownerPath = join(this.workspace.dataPath, "runs", String(row.id), "owner.json");
    if (!existsSync(ownerPath)) return false;
    try {
      const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { pid?: unknown };
      return pidAlive(owner.pid);
    } catch {
      return false;
    }
  }

  private resultMatches(row: Record<string, unknown>, result: Record<string, unknown>): boolean {
    if (result.runId !== row.id) return false;
    if (!["succeeded", "failed", "cancelled", "timed_out"].includes(String(result.state))) return false;
    if (result.exitCode !== null && !Number.isInteger(result.exitCode)) return false;
    if (result.state === "succeeded" && result.exitCode !== 0) return false;
    if (result.state === "failed" &&
        (!Number.isInteger(result.exitCode) || result.exitCode === 0)) return false;
    if (typeof result.endReason !== "string") return false;
    const ended = Date.parse(String(result.endedAt));
    if (!Number.isFinite(ended) || ended < Date.parse(String(row.created_at))) return false;
    const commandPath = join(this.workspace.dataPath, String(row.command_path));
    const command = JSON.parse(readFileSync(commandPath, "utf8")) as Record<string, unknown>;
    if (command.runId !== row.id || !Array.isArray(command.argv)) return false;
    if (command.backend !== row.backend || command.cwd !== this.workspace.root) return false;
    const diagnosticPath = join(import.meta.dirname, "diagnostic.ts");
    if (command.node_sha256 !== shaFile(process.execPath)) return false;
    if (command.diagnostic_sha256 !== shaFile(diagnosticPath)) return false;
    const argv = command.argv as unknown[];
    if (!argv.every((item) => typeof item === "string")) return false;
    const expected = [process.execPath, diagnosticPath, "--project-id", this.workspace.projectId,
      "--task-id", String(row.task_id), "--round-id", String(row.round_id)];
    if (argv.length !== expected.length) return false;
    for (let index = 0; index < expected.length; index += 1) {
      if (argv[index] !== expected[index]) return false;
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const bytes = result[`${stream}Bytes`];
      const digest = result[`${stream}Sha256`];
      const byteCount = typeof bytes === "number" ? bytes : -1;
      if (!Number.isInteger(byteCount) || byteCount < 0 || typeof digest !== "string") return false;
      const path = join(this.workspace.dataPath, "runs", String(row.id), `${stream}.bin`);
      if (!existsSync(path)) return false;
      const raw = readFileSync(path);
      if (raw.length !== byteCount) return false;
      if (createHash("sha256").update(raw).digest("hex") !== digest) return false;
    }
    if (typeof result.logTruncated !== "boolean") return false;
    return true;
  }

  recoverInterrupted(): void {
    this.workspace.assertWritable("RunStore.recoverInterrupted");
    const hasQueue = this.workspace.hasTable("run_queue_jobs");
    const rows = (
      hasQueue
        ? this.workspace.db.prepare(
            "SELECT * FROM runs WHERE project_id = ? AND state IN ('created','starting','running') " +
            "AND id NOT IN (SELECT run_id FROM run_queue_jobs WHERE run_id IS NOT NULL)",
          ).all(this.workspace.projectId)
        : this.workspace.db.prepare(
            "SELECT * FROM runs WHERE project_id = ? AND state IN ('created','starting','running')",
          ).all(this.workspace.projectId)
    ) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (this.ownerAlive(row)) continue;
      const resultPath = join(this.workspace.dataPath, String(row.result_path));
      if (existsSync(resultPath)) {
        try {
          const result = JSON.parse(readFileSync(resultPath, "utf8")) as Record<string, unknown>;
          if (this.resultMatches(row, result)) {
            this.workspace.db.prepare(
              "UPDATE runs SET state = ?, ended_at = ?, exit_code = ?, end_reason = ?, " +
              "stdout_bytes = ?, stderr_bytes = ?, stdout_sha256 = ?, stderr_sha256 = ?, log_truncated = ? WHERE id = ?",
            ).run(...[
              String(result.state), result.endedAt, result.exitCode ?? null,
              result.endReason, result.stdoutBytes, result.stderrBytes,
              result.stdoutSha256, result.stderrSha256,
              result.logTruncated ? 1 : 0, String(row.id),
            ] as (string | number | null)[]);
            continue;
          }
        } catch { /* fall through to unknown */ }
      }
      this.workspace.db.prepare(
        "UPDATE runs SET state = 'interrupted_unknown', ended_at = NULL, exit_code = NULL, " +
        "end_reason = 'service restart' WHERE id = ?",
      ).run(String(row.id));
    }
  }
}

export { BACKEND };
