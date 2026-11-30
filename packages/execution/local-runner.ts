import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  buildSafeDiagnosticEnvironment,
  INTERNAL_PREPARE_COMMAND,
  killProcessTree,
  pidAlive,
  prepareOsCommandSpec,
  QueueError,
  startControlledProcess,
  type Backend,
  type BackendContext,
  type BackendHandle,
  type InternalCommandPreparableBackend,
  type PreparedCommandSpec,
  type ProcessBackendOptions,
} from "./backend.ts";
import type { RunRecord, RunState, RunStore } from "./run-store.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";

const MAX_STREAM = 1_048_576;
const TIMEOUT_MS = 30_000;

export function createProcessBackend(options: ProcessBackendOptions): InternalCommandPreparableBackend {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new QueueError("INVALID_INPUT", "process backend options must be an object");
  }
  if (typeof options.id !== "string" || !options.id.trim()) {
    throw new QueueError("INVALID_INPUT", "backend id is required");
  }
  if (typeof options.version !== "string" || !options.version.trim()) {
    throw new QueueError("INVALID_INPUT", "backend version is required");
  }
  if (typeof options.executable !== "string" || !options.executable.trim()) {
    throw new QueueError("INVALID_INPUT", "backend executable is required");
  }
  if (!Array.isArray(options.args) || !options.args.every((item) => typeof item === "string")) {
    throw new QueueError("INVALID_INPUT", "backend args must be an array of strings");
  }
  if (typeof options.cwd !== "string" || !options.cwd.trim()) {
    throw new QueueError("INVALID_INPUT", "backend cwd is required");
  }
  if (!options.env || typeof options.env !== "object" || Array.isArray(options.env)) {
    throw new QueueError("INVALID_INPUT", "backend env must be an object");
  }
  const envCopy: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.env)) {
    if (typeof v !== "string") {
      throw new QueueError("INVALID_INPUT", `backend env '${k}' must be a string`);
    }
    envCopy[k] = v;
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new QueueError("INVALID_INPUT", "backend timeoutMs must be positive");
  }
  const argsCopy = [...options.args];
  const frozenConfig = {
    id: options.id,
    version: options.version,
    executable: options.executable,
    args: argsCopy,
    cwd: options.cwd,
    env: envCopy,
    timeoutMs: options.timeoutMs,
  };
  return {
    id: frozenConfig.id,
    version: frozenConfig.version,
    [INTERNAL_PREPARE_COMMAND](_context: BackendContext): PreparedCommandSpec {
      return prepareOsCommandSpec({
        executable: frozenConfig.executable,
        args: frozenConfig.args,
        cwd: frozenConfig.cwd,
        env: frozenConfig.env,
      });
    },
    async start(context: BackendContext): Promise<BackendHandle> {
      return startControlledProcess({
        executable: frozenConfig.executable,
        args: frozenConfig.args,
        cwd: frozenConfig.cwd,
        env: frozenConfig.env,
        timeoutMs: frozenConfig.timeoutMs,
        artifactRoot: context.artifactRoot,
      });
    },
  };
}

interface ActiveRun {
  child: ChildProcess;
  cancelRequested: boolean;
  timedOut: boolean;
  stdoutFd: number;
  stderrFd: number;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutHash: ReturnType<typeof createHash>;
  stderrHash: ReturnType<typeof createHash>;
  truncated: boolean;
  startedAt: string;
  timer: NodeJS.Timeout;
  settled: Promise<void>;
  resolveSettled: () => void;
}

function shaFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function append(fd: number, chunk: Buffer, current: number): { bytes: number; keep: boolean } {
  const remaining = MAX_STREAM - current;
  if (remaining <= 0) return { bytes: current, keep: false };
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  writeSync(fd, slice);
  return { bytes: current + slice.length, keep: slice.length === chunk.length };
}

export class LocalRunner {
  readonly workspace: WorkspaceStore;
  readonly runs: RunStore;
  readonly diagnosticPath: string;
  private active = new Map<string, ActiveRun>();
  private extraEnv: Record<string, string>;
  private timeoutMs: number;

  constructor(workspace: WorkspaceStore, runs: RunStore,
              options: { extraEnv?: Record<string, string>; timeoutMs?: number } = {}) {
    this.workspace = workspace;
    this.runs = runs;
    this.diagnosticPath = resolve(import.meta.dirname, "diagnostic.ts");
    this.extraEnv = options.extraEnv ?? {};
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  start(run: RunRecord): RunRecord {
    this.workspace.assertWritable("LocalRunner.start");
    const current = this.runs.get(run.id);
    if (current.state !== "created") return current;
    if (!this.runs.claim(run.id)) return this.runs.get(run.id);
    const runDir = join(this.workspace.dataPath, "runs", run.id);
    mkdirSync(runDir, { recursive: true });
    if (existsSync(join(runDir, "command.json"))) {
      throw new Error("run already has a persisted command");
    }
    writeFileSync(join(runDir, "owner.json"), JSON.stringify({
      pid: process.pid, startedAt: new Date().toISOString(),
    }));
    const argv = [process.execPath, this.diagnosticPath,
      "--project-id", this.workspace.projectId, "--task-id", run.taskId,
      "--round-id", run.roundId];
    const env = this.environment();
    const startedAt = new Date().toISOString();
    const command = {
      runId: run.id, backend: run.backend, argv, cwd: this.workspace.root,
      environment: env, node_sha256: shaFile(process.execPath),
      diagnostic_sha256: shaFile(this.diagnosticPath), startedAt,
    };
    writeFileSync(join(runDir, "command.pending.json"), JSON.stringify(command, null, 2));
    renameSync(join(runDir, "command.pending.json"), join(runDir, "command.json"));
    const stdoutPath = join(runDir, "stdout.bin");
    const stderrPath = join(runDir, "stderr.bin");
    const stdoutFd = openSync(stdoutPath, "w");
    const stderrFd = openSync(stderrPath, "w");
    const child = spawn(argv[0], argv.slice(1), {
      cwd: this.workspace.root, env, shell: false, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let resolveSettled!: () => void;
    const settled = new Promise<void>((res) => {
      resolveSettled = res;
    });
    const active: ActiveRun = {
      child, cancelRequested: false, timedOut: false,
      stdoutFd, stderrFd, stdoutBytes: 0, stderrBytes: 0,
      stdoutHash: createHash("sha256"), stderrHash: createHash("sha256"),
      truncated: false, startedAt,
      timer: setTimeout(() => undefined, 0),
      settled,
      resolveSettled,
    };
    clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      active.timedOut = true;
      void killProcessTree(child.pid, 2_000).then((confirmed) => {
        if (!confirmed) {
          this.finish(run.id, "interrupted_unknown", null, "unconfirmed timeout termination");
        }
      });
    }, this.timeoutMs);    child.stdout?.on("data", (chunk: Buffer) => {
      active.stdoutHash.update(chunk);
      const written = append(active.stdoutFd, chunk, active.stdoutBytes);
      active.stdoutBytes = written.bytes;
      if (!written.keep) active.truncated = true;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      active.stderrHash.update(chunk);
      const written = append(active.stderrFd, chunk, active.stderrBytes);
      active.stderrBytes = written.bytes;
      if (!written.keep) active.truncated = true;
    });
    child.on("error", () => this.finish(run.id, "failed", null, "spawn error"));
    child.on("close", (code) => {
      if (active.cancelRequested || active.timedOut) {
        if (pidAlive(child.pid)) {
          this.finish(run.id, "interrupted_unknown", null, "unconfirmed process exit");
          return;
        }
      }
      const state: RunState = active.cancelRequested ? "cancelled" : active.timedOut
        ? "timed_out" : code === 0 ? "succeeded" : "failed";
      this.finish(run.id, state, code, active.cancelRequested ? "cancelled" :
        active.timedOut ? "timeout" : code === 0 ? "completed" : "non-zero exit");
    });
    this.active.set(run.id, active);
    this.runs.update(run.id, { state: "running" });
    return this.runs.get(run.id);
  }

  private environment(): Record<string, string> {
    return buildSafeDiagnosticEnvironment(this.extraEnv);
  }

  private finish(id: string, state: RunState, exitCode: number | null, reason: string): void {
    const active = this.active.get(id);
    if (!active) return;
    this.active.delete(id);
    clearTimeout(active.timer);
    closeSync(active.stdoutFd);
    closeSync(active.stderrFd);
    const endedAt = new Date().toISOString();
    const dir = join(this.workspace.dataPath, "runs", id);
    const result = {
      runId: id, state, endedAt, exitCode, endReason: reason,
      stdoutBytes: readFileSync(join(dir, "stdout.bin")).length,
      stderrBytes: readFileSync(join(dir, "stderr.bin")).length,
      stdoutSha256: createHash("sha256").update(readFileSync(join(dir, "stdout.bin"))).digest("hex"),
      stderrSha256: createHash("sha256").update(readFileSync(join(dir, "stderr.bin"))).digest("hex"),
      logTruncated: active.truncated,
    };
    writeFileSync(join(dir, "result.pending.json"), JSON.stringify(result, null, 2));
    renameSync(join(dir, "result.pending.json"), join(dir, "result.json"));
    this.runs.finish(id, state, exitCode, reason, active.stdoutBytes, active.stderrBytes,
      active.truncated, result.stdoutSha256, result.stderrSha256);
    active.resolveSettled();
  }

  cancel(id: string): boolean {
    this.workspace.assertWritable("LocalRunner.cancel");
    const active = this.active.get(id);
    if (!active) return false;
    active.cancelRequested = true;
    void killProcessTree(active.child.pid, 2_000);
    return true;
  }

  async close(timeoutMs = 5_000): Promise<void> {
    const entries = [...this.active.entries()];
    if (entries.length === 0) return;
    for (const [id, active] of entries) {
      active.cancelRequested = true;
      void killProcessTree(active.child.pid, Math.min(2_000, timeoutMs));
      void id;
    }
    const allSettled = Promise.all(entries.map(([, active]) => active.settled));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        allSettled,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const remaining = [...this.active.keys()];
            reject(
              new Error(
                `LocalRunner.close timed out after ${timeoutMs}ms with ${remaining.length} active run(s): ${remaining.join(", ")}`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  hasActive(id: string): boolean {
    return this.active.has(id);
  }
}
