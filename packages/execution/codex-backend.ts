import { randomUUID } from "node:crypto";
import { ChildProcess, execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { isCodexWatchModel, resolveCodexWatchExecutable, runCodexWatch } from "./codex-watch-cli.ts";
import { acquireWriteLease, releaseWriteLease, type WriteLeaseRecord } from "../workspace/write-lease.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import {
  appendBounded,
  INTERNAL_PREPARE_COMMAND,
  killProcessTree,
  pidAlive,
  prepareOsCommandSpec,
  QueueError,
  type BackendContext,
  type BackendHandle,
  type BackendResult,
  type InternalCommandPreparableBackend,
  type PreparedCommandSpec,
} from "./backend.ts";
import {
  buildApprovalRpcResult,
  buildInitializeParams,
  buildThreadResumeParams,
  buildThreadStartParams,
  buildTurnStartParams,
  CODEX_BACKEND_ID,
  CODEX_BACKEND_VERSION,
  CODEX_INTERRUPT_WAIT_MS,
  DEFAULT_CODEX_REQUEST_TIMEOUT_MS,
  DEFAULT_CODEX_TURN_TIMEOUT_MS,
  extractThreadPathFromThreadReadResponse,
  extractTurnActualEfforts,
  isPlainObject,
  isTrustedOfficialThreadRecordPath,
  JsonRpcLineParser,
  mapTurnCompletionStatus,
  MAX_CODEX_REQUEST_TIMEOUT_MS,
  MAX_CODEX_TURN_TIMEOUT_MS,
  parseCliVersion,
  parseCodexRolloutTurnEffort,
  parseServerApprovalRequest,
  pathIsInsideOrEqual,
  type CodexDiscoveredModel,
  validateGetAccountResponse,
  validateInitializeResponse,
  validateModelListResponse,
  validateThreadPolicyResponse,
  validateTurnStartResponse,
  type ClassifiedRpcFrame,
  type CodexApprovalDecision,
  type JsonRpcId,
} from "./codex-protocol.ts";
import {
  ProviderStore,
  type AgentApprovalRecord,
  type AgentRequestRecord,
  type AgentSessionRecord,
} from "./provider-store.ts";
import { DEFAULT_CODEX_MODEL } from "./role-backends.ts";
import { recordRejectedResume, resumeFailure } from "./resume-receipt.ts";
import { codexSelectionIssue } from "./execution-preview.ts";

const execFileAsync = promisify(execFile);
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface CodexBackendOptions {
  executable: string;
  expectedVersion?: string | null;
  model?: string;
  requestTimeoutMs?: number;
  turnTimeoutMs?: number;
  appServerArgs?: string[];
  versionArgs?: string[];
}

export interface NormalizedCodexBackendOptions {
  executable: string;
  expectedVersion: string | null;
  model: string;
  requestTimeoutMs: number;
  turnTimeoutMs: number;
  appServerArgs: string[];
  versionArgs: string[];
}

export interface CodexStatus {
  backend: string;
  backendVersion: string;
  cliVersion: string | null;
  model: string | null;
  executableConfigured: boolean;
  status: "unconfigured" | "auth_required" | "ready" | "error";
  checkedAt: string | null;
  reason: string | null;
  running: boolean;
  discoveredModels?: CodexDiscoveredModel[];
}

export interface CodexWatchConnection {
  model: string;
  identity: string;
  run(input: Omit<Parameters<typeof runCodexWatch>[0], "executable" | "model">): ReturnType<typeof runCodexWatch>;
}

export interface CodexBackend extends InternalCommandPreparableBackend {
  readonly options: NormalizedCodexBackendOptions;
  check(): Promise<CodexStatus>;
  getStatus(): CodexStatus;
  // Internal only. Neither program paths nor account details belong in the HTTP status.
  getWatchConnection(): CodexWatchConnection | null;
  submitApprovalDecision(approval: AgentApprovalRecord): Promise<{ delivered: boolean; reason?: string }>;
  closeSession(sessionId: string): Promise<AgentSessionRecord>;
  close(): Promise<void>;
}

export function resolveCodexConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CodexBackendOptions | null {
  const executable = env.PA_CODEX_EXECUTABLE?.trim() ?? "";
  if (!executable || !isAbsolute(executable)) {
    return null;
  }
  const expectedVersionRaw = env.PA_CODEX_EXPECTED_VERSION?.trim() ?? "";
  const expectedVersion = expectedVersionRaw
    ? expectedVersionRaw.replace(/^codex-cli\s+/i, "").trim() || null
    : null;
  const model = env.PA_CODEX_MODEL?.trim() || DEFAULT_CODEX_MODEL;
  return {
    executable,
    expectedVersion,
    model,
  };
}

export function normalizeCodexOptions(options: CodexBackendOptions): NormalizedCodexBackendOptions {
  if (!isPlainObject(options)) {
    throw new QueueError("INVALID_INPUT", "codex backend options must be an object");
  }
  if (typeof options.executable !== "string" || !isAbsolute(options.executable)) {
    throw new QueueError("INVALID_INPUT", "codex executable must be a non-empty absolute path");
  }
  let expectedVersion: string | null = null;
  if (options.expectedVersion !== undefined && options.expectedVersion !== null) {
    if (typeof options.expectedVersion !== "string") {
      throw new QueueError("INVALID_INPUT", "codex expectedVersion must be a string or null");
    }
    const cleaned = options.expectedVersion.replace(/^codex-cli\s+/i, "").trim();
    expectedVersion = cleaned.length > 0 ? cleaned : null;
  }
  const rawModel = options.model === undefined ? DEFAULT_CODEX_MODEL : options.model;
  if (typeof rawModel !== "string" || rawModel.trim().length === 0 || rawModel.length > 128) {
    throw new QueueError("INVALID_INPUT", "codex model must be a non-empty string up to 128 chars");
  }

  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_CODEX_REQUEST_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(requestTimeoutMs) ||
    requestTimeoutMs <= 0 ||
    requestTimeoutMs > MAX_CODEX_REQUEST_TIMEOUT_MS
  ) {
    throw new QueueError(
      "INVALID_INPUT",
      `requestTimeoutMs must be a positive integer <= ${MAX_CODEX_REQUEST_TIMEOUT_MS}`,
    );
  }

  const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_CODEX_TURN_TIMEOUT_MS;
  if (!Number.isSafeInteger(turnTimeoutMs) || turnTimeoutMs <= 0 || turnTimeoutMs > MAX_CODEX_TURN_TIMEOUT_MS) {
    throw new QueueError(
      "INVALID_INPUT",
      `turnTimeoutMs must be a positive integer <= ${MAX_CODEX_TURN_TIMEOUT_MS}`,
    );
  }

  const appServerArgs = options.appServerArgs !== undefined
    ? [...options.appServerArgs]
    : ["app-server", "--listen", "stdio://"];
  if (!Array.isArray(appServerArgs) || appServerArgs.length === 0 || !appServerArgs.every((a) => typeof a === "string")) {
    throw new QueueError("INVALID_INPUT", "appServerArgs must be a non-empty string array");
  }

  const versionArgs = options.versionArgs !== undefined ? [...options.versionArgs] : ["--version"];
  if (!Array.isArray(versionArgs) || versionArgs.length === 0 || !versionArgs.every((a) => typeof a === "string")) {
    throw new QueueError("INVALID_INPUT", "versionArgs must be a non-empty string array");
  }

  return {
    executable: options.executable,
    expectedVersion,
    model: rawModel.trim(),
    requestTimeoutMs,
    turnTimeoutMs,
    appServerArgs,
    versionArgs,
  };
}

function buildProviderEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

async function verifyCliVersion(opts: NormalizedCodexBackendOptions, cwd: string): Promise<string> {
  if (!existsSync(opts.executable)) {
    throw new Error(`Codex executable not found: ${opts.executable}`);
  }
  const { stdout, stderr } = await execFileAsync(opts.executable, opts.versionArgs, {
    cwd,
    env: buildProviderEnv(),
    windowsHide: true,
    timeout: opts.requestTimeoutMs,
    encoding: "utf8",
  });
  const parsed = parseCliVersion(stdout || stderr || "");
  if (!parsed) {
    throw new Error("Codex CLI --version returned empty output");
  }
  if (opts.expectedVersion !== null && parsed !== opts.expectedVersion) {
    throw new Error(`Codex CLI version '${parsed}' does not match expected '${opts.expectedVersion}'`);
  }
  return parsed;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onSyncResult?: (value: unknown) => void;
}

class WorkspaceRoutingTimeout extends Error {}
class ThreadResumeRejected extends Error {}

class StdioRpcClient {
  readonly child: ChildProcess;
  private readonly parser = new JsonRpcLineParser();
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private closed = false;
  private closedInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private stdoutFd: number | null = null;
  private stderrFd: number | null = null;
  private stdoutBytes = 0;
  private stderrBytes = 0;
  private resolveClose!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  readonly closePromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private terminatePromise: Promise<boolean> | null = null;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onServerRequest?: (id: JsonRpcId, method: string, params: Record<string, unknown>) => void;
  onMalformed?: (reason: string) => void;

  constructor(
    executable: string,
    args: string[],
    cwd: string,
    artifactRoot?: string,
  ) {
    this.closePromise = new Promise((r) => {
      this.resolveClose = r;
    });
    if (artifactRoot) {
      mkdirSync(artifactRoot, { recursive: true });
      this.stdoutFd = openSync(join(artifactRoot, "stdout.bin"), "w");
      this.stderrFd = openSync(join(artifactRoot, "stderr.bin"), "w");
    }

    this.child = spawn(executable, args, {
      cwd,
      env: buildProviderEnv(),
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout?.on("data", (chunk: Buffer) => {
      if (this.stdoutFd !== null) {
        this.stdoutBytes = appendBounded(this.stdoutFd, chunk, this.stdoutBytes).bytes;
      }
      for (const item of this.parser.push(chunk)) {
        if (!item.ok) {
          this.onMalformed?.(item.reason);
          continue;
        }
        this.dispatchFrame(item.frame);
      }
    });

    this.child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderrFd !== null) {
        this.stderrBytes = appendBounded(this.stderrFd, chunk, this.stderrBytes).bytes;
      }
    });

    this.child.on("error", (err) => {
      this.handleExit(null, null, err);
    });

    this.child.on("close", (code, signal) => {
      for (const item of this.parser.flushRemainder()) {
        if (!item.ok) {
          this.onMalformed?.(item.reason);
        } else {
          this.dispatchFrame(item.frame);
        }
      }
      this.handleExit(code, signal, null);
    });
  }

  private closeFds(): void {
    if (this.stdoutFd !== null) {
      try { closeSync(this.stdoutFd); } catch { /* ignore */ }
      this.stdoutFd = null;
    }
    if (this.stderrFd !== null) {
      try { closeSync(this.stderrFd); } catch { /* ignore */ }
      this.stderrFd = null;
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, err: Error | null): void {
    if (this.closed) return;
    this.closed = true;
    this.closedInfo = { code, signal };
    this.closeFds();
    const exitErr = err ?? new Error(`app-server exited (code=${String(code)}, signal=${String(signal)})`);
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      this.pending.delete(id);
      req.reject(exitErr);
    }
    this.resolveClose(this.closedInfo);
  }

  private dispatchFrame(frame: ClassifiedRpcFrame): void {
    if (frame.kind === "response") {
      if (typeof frame.id === "number") {
        const req = this.pending.get(frame.id);
        if (!req) {
          // Unknown/late response id: do not fulfill or corrupt any other pending request.
          return;
        }
        this.pending.delete(frame.id);
        clearTimeout(req.timer);
        if (frame.error && req.method === "account/read" && frame.error.code === -32603 &&
            frame.error.message === "workspace routing discovery timed out") {
          req.reject(new WorkspaceRoutingTimeout("Codex 连接工作区超时。尚未发送任务，请检查网络后重试。"));
        } else if (frame.error && req.method === "thread/resume") {
          req.reject(new ThreadResumeRejected("thread/resume RPC error (" + frame.error.code + "): " + frame.error.message));
        } else if (frame.error) {
          req.reject(new Error(`${req.method} RPC error (${frame.error.code}): ${frame.error.message}`));
        } else {
          req.onSyncResult?.(frame.result);
          req.resolve(frame.result);
        }
      } else if (frame.id === null && frame.error) {
        this.onMalformed?.(`server reported invalid JSON-RPC (${frame.error.code}): ${frame.error.message}`);
      }
      return;
    }
    if (frame.kind === "notification") {
      this.onNotification?.(frame.method, frame.params);
      return;
    }
    if (frame.kind === "request") {
      this.onServerRequest?.(frame.id, frame.method, frame.params);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  sendNotification(method: string, params?: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin?.writable || this.child.stdin.destroyed) return;
    const msg = params === undefined ? { method } : { method, params };
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  sendReply(id: JsonRpcId, result: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin?.writable || this.child.stdin.destroyed) {
      throw new Error("cannot reply to server request: process is closed");
    }
    this.child.stdin.write(`${JSON.stringify({ id, result })}\n`);
  }

  sendErrorReply(id: JsonRpcId, code: number, message: string): void {
    if (this.closed || !this.child.stdin?.writable || this.child.stdin.destroyed) return;
    this.child.stdin.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    onSyncResult?: (value: unknown) => void,
  ): Promise<unknown> {
    if (this.terminatePromise || this.closed || !this.child.stdin?.writable || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`cannot send '${method}': app-server process closed`));
    }
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          rejectReq(new Error(method === "account/read"
            ? `Codex 账户检查超时（${timeoutMs}ms）。尚未发送任务，请检查网络后重试。`
            : `RPC request '${method}' timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { method, resolve: resolveReq, reject: rejectReq, timer, onSyncResult });
      try {
        this.child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  terminateAndConfirm(graceMs = 200): Promise<boolean> {
    if (!this.terminatePromise) {
      this.terminatePromise = (async () => {
        try {
          this.child.stdin?.end();
        } catch {
          /* ignore */
        }
        if (this.closed && !pidAlive(this.child.pid)) {
          return true;
        }
        await Promise.race([this.closePromise, delay(graceMs)]);
        if (this.closed && !pidAlive(this.child.pid)) {
          return true;
        }
        const killed = await killProcessTree(this.child.pid, 4_000);
        if (!this.closed) {
          await Promise.race([this.closePromise, delay(1_500)]);
        }
        return killed && this.closed && !pidAlive(this.child.pid);
      })();
    }
    return this.terminatePromise;
  }
}

interface ActiveTurnController {
  runId: string;
  jobId: string;
  attempt: number;
  sessionId: string;
  client: StdioRpcClient;
  approvalResponders: Map<string, (decision: CodexApprovalDecision) => void>;
}

function newThreadName(workspace: WorkspaceStore, request: AgentRequestRecord, role: string): string {
  const task = workspace.db.prepare("SELECT title FROM tasks WHERE id = ?").get(request.taskId);
  const trigger = workspace.db.prepare(
    "SELECT m.body, p.title AS plan_title FROM collaboration_steps s " +
    "JOIN collaboration_discussions d ON d.id = s.discussion_id " +
    "JOIN messages m ON m.id = d.trigger_message_id " +
    "LEFT JOIN collaboration_plans p ON p.review_discussion_id = d.id " +
    "WHERE s.agent_request_id = ? AND s.project_id = ?",
  ).get(request.id, workspace.projectId);
  const stage = request.requestId.startsWith("direct-build-req:") ? "快速修改"
    : request.purpose === "execute" ? "实施"
    : request.prompt.startsWith("[Independent Read-Only Verification Review]") ? "验收"
    : trigger?.plan_title ? "方案评审" : "讨论";
  const project = basename(workspace.root);
  let subject = String(trigger?.plan_title ?? trigger?.body ?? task?.title ?? "")
    .replace(/^Direct Build:\s*/i, "").replace(/^@\S+\s+/, "").split(/\r?\n/)[0].trim();
  if (subject.startsWith(project)) subject = subject.slice(project.length).replace(/^[ ·—-]+/, "");
  subject = Array.from(subject.replace(/\s+/g, " ")).slice(0, 30).join("");
  const ordinal = workspace.db.prepare(
    "SELECT COUNT(*) AS n FROM agent_sessions WHERE project_id = ? AND role_id = ? AND purpose = ?",
  ).get(workspace.projectId, request.roleId, request.purpose)?.n;
  return [subject, `${stage} ${ordinal}`, role, project].filter(Boolean).join(" · ");
}

// The isolated CLI uses low reasoning effort. Never offer a hidden model,
// a saved project default or a model that cannot run with those settings.
export function selectWatchModel(accountType: string | null, models: CodexDiscoveredModel[]) {
  if (accountType !== "chatgpt") return;
  const eligible = models.filter(m => !m.hidden && isCodexWatchModel(m.id) &&
    (!m.efforts.length || m.efforts.includes("low")));
  return (eligible.find(m => m.isDefault) ?? eligible[0])?.id;
}

// A member may use a wrapper or a test server. Never reuse those for an
// unattended assistant, or execute a replacement from the project itself.
function watchProgram(options: NormalizedCodexBackendOptions, root: string) {
  const { appServerArgs, versionArgs } = options;
  if (JSON.stringify(appServerArgs) !== '["app-server","--listen","stdio://"]' ||
      JSON.stringify(versionArgs) !== '["--version"]') return;
  try {
    const executable = resolveCodexWatchExecutable(options.executable);
    if (!executable || pathIsInsideOrEqual(executable, realpathSync.native(root))) return;
    const file = statSync(executable, { bigint: true });
    if (!file.isFile()) return;
    return { executable, identity: [executable, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("|") };
  } catch { return; }
}

export function createCodexBackend(
  workspace: WorkspaceStore,
  rawOptions: CodexBackendOptions,
): CodexBackend {
  const options = normalizeCodexOptions(rawOptions);
  const providerStore = new ProviderStore(workspace);
  const activeClients = new Set<StdioRpcClient>();
  const activeTurnsByRunId = new Map<string, ActiveTurnController>();
  const explicitTimeout = rawOptions.requestTimeoutMs != null;

  // The CLI's own workspace discovery can take 15s before returning an RPC
  // error. Allow that response to arrive. Only a definitive routing failure
  // permits one more read on the same connection, never a replay of a turn.
  const handshake = async (client: StdioRpcClient, ensureActive?: () => void) => {
    const init = await client.request("initialize", buildInitializeParams(), options.requestTimeoutMs);
    validateInitializeResponse(init);
    client.sendNotification("initialized");
    const deadline = performance.now() + 45_000;
    const readAccount = async (timeoutMs: number) => {
      ensureActive?.();
      return validateGetAccountResponse(await client.request("account/read", { refreshToken: false }, timeoutMs));
    };
    try {
      return await readAccount(explicitTimeout ? options.requestTimeoutMs : MAX_CODEX_REQUEST_TIMEOUT_MS);
    } catch (err) {
      const remaining = Math.floor(deadline - performance.now());
      if (explicitTimeout || !(err instanceof WorkspaceRoutingTimeout) || remaining <= 0) throw err;
      return readAccount(Math.min(remaining, MAX_CODEX_REQUEST_TIMEOUT_MS));
    }
  };

  let lastStatus: CodexStatus = {
    backend: CODEX_BACKEND_ID,
    backendVersion: CODEX_BACKEND_VERSION,
    cliVersion: null,
    model: null,
    executableConfigured: true,
    status: "error",
    checkedAt: null,
    reason: "Codex connection has not been checked yet",
    running: false,
  };

  let watchConnection: CodexWatchConnection | null = null;
  const hasActiveCodexJob = (): boolean => {
    if (activeTurnsByRunId.size > 0) return true;
    try {
      if (!workspace.db.isOpen || !workspace.hasTable("run_queue_jobs")) return false;
      const row = workspace.db
        .prepare(
          "SELECT 1 FROM run_queue_jobs WHERE project_id = ? AND backend = ? AND state IN ('starting','running') LIMIT 1",
        )
        .get(workspace.projectId, CODEX_BACKEND_ID);
      return Boolean(row);
    } catch {
      return false;
    }
  };

  return {
    id: CODEX_BACKEND_ID,
    version: CODEX_BACKEND_VERSION,
    options,

    [INTERNAL_PREPARE_COMMAND](context: BackendContext): PreparedCommandSpec {
      const req = context.agentRequestId ? providerStore.getAgentRequest(context.agentRequestId) : null;
      const cwd = req?.effectivePolicy.writableRoot ?? workspace.root;
      return prepareOsCommandSpec({
        executable: options.executable,
        args: options.appServerArgs,
        cwd,
        env: buildProviderEnv(),
      });
    },

    getStatus(): CodexStatus {
      return {
        ...lastStatus,
        running: hasActiveCodexJob(),
      };
    },

    getWatchConnection() {
      if (lastStatus.status !== "ready" || !watchConnection ||
          watchConnection.identity !== watchProgram(options, workspace.root)?.identity) return null;
      return { ...watchConnection };
    },

    async check(): Promise<CodexStatus> {
      workspace.assertWritable("CodexBackend.check");
      const checkedAt = new Date().toISOString();
      let client: StdioRpcClient | null = null;
      try {
        const program = watchProgram(options, workspace.root);
        const cliVersion = await verifyCliVersion(options, workspace.root);
        client = new StdioRpcClient(options.executable, options.appServerArgs, workspace.root);
        activeClients.add(client);

        const account = await handshake(client);

        let discoveredModels: CodexDiscoveredModel[] = [];
        if (account.authenticated) {
          // A partial list must never be used to reject a saved model.
          const deadline = performance.now() + options.requestTimeoutMs;
          const cursors = new Set<string>();
          let cursor: string | undefined;
          do {
            const left = Math.ceil(deadline - performance.now());
            if (left <= 0) throw new Error("读取 Codex 模型列表超时。");
            const page = await client.request("model/list", cursor ? { cursor } : {}, left);
            discoveredModels.push(...validateModelListResponse(page));
            const next = isPlainObject(page) ? page.nextCursor : null;
            if (next == null || next === "") break;
            if (typeof next !== "string" || cursors.has(next) || cursors.size >= 15) {
              throw new Error("未能取得完整的 Codex 模型列表。");
            }
            cursors.add(next);
            cursor = next;
          } while (cursor);
          if (!discoveredModels.length) throw new Error("Codex 账号没有返回可用的模型，请重新探测。");
          // The preferred model is not necessarily on the first page.
          // Present it first for new selections without rewriting saved roles.
          const preferred = discoveredModels.findIndex(m => m.isDefault && !m.hidden);
          if (preferred > 0) discoveredModels.unshift(...discoveredModels.splice(preferred, 1));
        }

        await client.terminateAndConfirm(100);
        lastStatus = {
          backend: CODEX_BACKEND_ID,
          backendVersion: CODEX_BACKEND_VERSION,
          cliVersion,
          model: discoveredModels[0]?.id ?? null,
          executableConfigured: true,
          status: account.authenticated ? "ready" : "auth_required",
          checkedAt,
          reason: account.authenticated ? null : "Codex account authentication required",
          running: hasActiveCodexJob(),
          discoveredModels,
        };
        const model = selectWatchModel(account.accountType, discoveredModels);
        watchConnection = program && model &&
          /^\d+\.\d+\.\d+/.test(cliVersion) && watchProgram(options, workspace.root)?.identity === program.identity
          ? { model, identity: program.identity,
            run: input => runCodexWatch({ ...input, executable: program.executable, model }) } : null;
        return this.getStatus();
      } catch (err) {
        watchConnection = null;
        if (client) {
          await client.terminateAndConfirm(100).catch(() => undefined);
        }
        lastStatus = {
          backend: CODEX_BACKEND_ID,
          backendVersion: CODEX_BACKEND_VERSION,
          cliVersion: null,
          model: null,
          executableConfigured: true,
          status: "error",
          checkedAt,
          reason: err instanceof Error ? err.message : String(err),
          running: hasActiveCodexJob(),
          discoveredModels: [],
        };
        return this.getStatus();
      } finally {
        if (client) {
          activeClients.delete(client);
        }
      }
    },

    async submitApprovalDecision(approval: AgentApprovalRecord): Promise<{ delivered: boolean; reason?: string }> {
      const controller = activeTurnsByRunId.get(approval.runId);
      if (
        !controller ||
        controller.attempt !== approval.attempt ||
        controller.jobId !== approval.jobId ||
        controller.sessionId !== approval.sessionId
      ) {
        return { delivered: false, reason: "backing turn is no longer active or identity mismatched" };
      }
      const responder = controller.approvalResponders.get(approval.id);
      if (!responder || !approval.decision) {
        return { delivered: false, reason: "pending approval waiter not found" };
      }
      controller.approvalResponders.delete(approval.id);
      try {
        responder(approval.decision);
        return { delivered: true };
      } catch (err) {
        return { delivered: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },

    async closeSession(sessionId: string): Promise<AgentSessionRecord> {
      return providerStore.closeSession(sessionId);
    },

    async close(): Promise<void> {
      watchConnection = null;
      const clients = [...activeClients.values()];
      for (const client of clients) {
        await client.terminateAndConfirm(150).catch(() => undefined);
      }
      activeClients.clear();
      activeTurnsByRunId.clear();
    },

    async start(context: BackendContext): Promise<BackendHandle> {
      if (!context.agentRequestId) {
        return {
          sessionId: "missing-agent-request",
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "agentRequestId is required for codex-app-server",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }

      let verified: Awaited<ReturnType<ProviderStore["verifyAgentRequestForExecution"]>>;
      try {
        verified = await providerStore.verifyAgentRequestForExecution(context.agentRequestId);
      } catch (err) {
        return {
          sessionId: "pre-start-invalid",
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: err instanceof Error ? err.message : String(err),
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }

      const { request, roleKind, candidateSourcePath, session: existingSession } = verified;
      const mismatch = lastStatus.status === "ready" && codexSelectionIssue({
        backend: CODEX_BACKEND_ID, model: request.model, effort: request.effort,
      }, lastStatus.discoveredModels);
      if (mismatch) {
        return {
          sessionId: existingSession?.id ?? "model-mismatch",
          finished: Promise.resolve({ state: "failed", exitCode: 1, endReason: mismatch }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      const role = workspace.getRole(request.roleId);
      const roleAuthor = role ? role.name : request.roleId;

      let heldLease: WriteLeaseRecord | null = null;
      const releaseLeaseSafe = async () => {
        if (!heldLease) return;
        const leaseToRelease = heldLease;
        heldLease = null;
        await releaseWriteLease(workspace, leaseToRelease).catch(() => undefined);
      };

      if (request.effectivePolicy.sandboxPolicyType === "workspaceWrite") {
        try {
          heldLease = await acquireWriteLease(workspace, {
            candidateId: request.candidateId,
            ownerId: `run:${context.runId}`,
            operationId: `lease:${context.runId}:${context.attempt}`,
          });
        } catch (err) {
          return {
            sessionId: existingSession?.id ?? "lease-rejected",
            finished: Promise.resolve({
              state: "failed",
              exitCode: 1,
              endReason: `write lease acquisition failed: ${err instanceof Error ? err.message : String(err)}`,
            }),
            cancel: async () => ({ confirmed: true }),
            probe: async () => ({ running: false, identityConfirmed: true }),
          };
        }
      }

      try {
        await verifyCliVersion(options, workspace.root);
      } catch (err) {
        await releaseLeaseSafe();
        return {
          sessionId: existingSession?.id ?? "version-mismatch",
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: err instanceof Error ? err.message : String(err),
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }

      let client: StdioRpcClient;
      try {
        client = new StdioRpcClient(
          options.executable,
          options.appServerArgs,
          candidateSourcePath,
          context.artifactRoot,
        );
      } catch (err) {
        await releaseLeaseSafe();
        return {
          sessionId: existingSession?.id ?? "spawn-failed",
          finished: Promise.resolve({
            state: "failed",
            exitCode: null,
            endReason: `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: false }),
        };
      }
      activeClients.add(client);

      const failPreTurn = async (reason: string, sessionId = existingSession?.id ?? "handshake-failed"): Promise<BackendHandle> => {
        await client.terminateAndConfirm(100).catch(() => undefined);
        activeClients.delete(client);
        await releaseLeaseSafe();
        return {
          sessionId,
          pid: client.child.pid,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: reason,
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      };

      // Until start() returns its handle the queue can only signal cancellation
      // through the job row. Don't wait out a slow account read or send a prompt
      // for a job that is no longer ours.
      const ensureStarting = () => {
        if (!workspace.db.isOpen || !workspace.db.prepare(
          "SELECT 1 FROM run_queue_jobs WHERE id = ? AND run_id = ? AND attempt = ? AND owner_token = ? AND state = 'starting'",
        ).get(context.jobId, context.runId, context.attempt, context.ownerToken)) {
          throw new Error("任务已停止，未发送给 Codex。");
        }
      };
      const cancellation = setInterval(() => {
        try { ensureStarting(); } catch {
          clearInterval(cancellation);
          void client.terminateAndConfirm(100).catch(() => undefined);
        }
      }, 500);
      cancellation.unref();
      try {
        const acct = await handshake(client, ensureStarting);
        ensureStarting();
        if (!acct.authenticated) {
          lastStatus = {
            ...lastStatus,
            status: "auth_required",
            checkedAt: new Date().toISOString(),
            reason: "Codex account authentication required",
          };
          return await failPreTurn("Codex account authentication required");
        }
      } catch (err) {
        return await failPreTurn(`Codex handshake failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        clearInterval(cancellation);
      }

      let threadResultRaw: unknown;
      try {
        if (existingSession) {
          threadResultRaw = await client.request(
            "thread/resume",
            buildThreadResumeParams({
              threadId: existingSession.threadId,
              cwd: candidateSourcePath,
              model: request.model,
              policy: request.effectivePolicy,
            }),
            options.requestTimeoutMs,
          );
        } else {
          threadResultRaw = await client.request(
            "thread/start",
            buildThreadStartParams({
              cwd: candidateSourcePath,
              model: request.model,
              policy: request.effectivePolicy,
            }),
            options.requestTimeoutMs,
          );
        }
      } catch (err) {
        if (existingSession) {
          const cause = err instanceof ThreadResumeRejected ? resumeFailure(err.message) : "unavailable";
          if (cause === "occupied") {
            // Retire our local binding only. Never touch the native writer,
            // remove its lock or automatically submit a second turn.
            try { providerStore.closeSession(existingSession.id); }
            catch { return await failPreTurn("原会话被占用，无法安全结束本地连接。尚未发送消息。"); }
          } else {
            providerStore.markSessionUnavailable(existingSession.id);
          }
          if (request.purpose === "planning") recordRejectedResume(workspace, context, cause);
          if (cause === "occupied") return await failPreTurn("原会话被占用，尚未发送消息。" + (err as Error).message);
        }
        return await failPreTurn(
          existingSession
            ? `native thread unavailable for resume (${err instanceof Error ? err.message : String(err)}); start a new session`
            : `thread/start failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      let boundThreadId: string;
      let resolvedModel: string;
      let boundThreadPath: string | null = null;
      try {
        ensureStarting();
        const validatedThread = validateThreadPolicyResponse(threadResultRaw, {
          cwd: candidateSourcePath,
          model: request.model,
          policy: request.effectivePolicy,
          expectedThreadId: existingSession?.threadId,
        });
        boundThreadId = validatedThread.threadId;
        resolvedModel = validatedThread.model;
        boundThreadPath = validatedThread.threadPath ?? null;
      } catch (err) {
        return await failPreTurn(`provider policy check rejected: ${err instanceof Error ? err.message : String(err)}`);
      }

      const activeSession = existingSession
        ? existingSession
        : providerStore.createSession({
            roleId: request.roleId,
            taskId: request.taskId,
            roundId: request.roundId,
            candidateId: request.candidateId,
            backend: CODEX_BACKEND_ID,
            backendVersion: CODEX_BACKEND_VERSION,
            threadId: boundThreadId,
            provider: request.provider,
            model: resolvedModel,
            effort: request.effort,
            memberConfigVersion: request.memberConfigVersion,
            memberConfigFingerprint: request.memberConfigFingerprint,
            purpose: request.purpose,
            visibility: request.visibility,
            effectivePolicy: request.effectivePolicy,
          });

      providerStore.recordAttemptStart({
        jobId: context.jobId,
        runId: context.runId,
        attempt: context.attempt,
        agentRequestId: request.id,
        sessionId: activeSession.id,
        threadId: boundThreadId,
        mode: existingSession ? "resume" : "start",
      });
      providerStore.retainCandidateForTurn(context.runId, request.candidateId, request.taskId, request.roundId);

      let boundTurnId: string | null = null;
      let turnStartSent = false;
      let turnStartReceiptReceived = false;
      let cancelRequested = false;
      let timedOut = false;
      let malformedReason: string | null = null;
      let unsupportedServerReqReason: string | null = null;
      let turnCompletedResult: { state: "succeeded" | "failed" | "cancelled" | "interrupted_unknown"; errorMessage: string | null } | null = null;
      let lastMessageId: string | null = null;
      let lastItemId: string | null = null;

      const deltaBuffers = new Map<string, string>();
      const persistedItems = new Map<string, { messageId: string; text: string }>();
      const phases = new Map<string, unknown>();
      const completedMessages = new Set<string>();
      let conflictingAnswer = false;
      const fileChangeItems = new Map<string, unknown[]>();
      const approvalResponders = new Map<string, (decision: CodexApprovalDecision) => void>();

      const controller: ActiveTurnController = {
        runId: context.runId,
        jobId: context.jobId,
        attempt: context.attempt,
        sessionId: activeSession.id,
        client,
        approvalResponders,
      };
      activeTurnsByRunId.set(context.runId, controller);

      let wakeSignal!: () => void;
      const wakePromise = new Promise<void>((r) => {
        wakeSignal = r;
      });
      let signalDone = false;
      const triggerWake = () => {
        if (!signalDone) {
          signalDone = true;
          wakeSignal();
        }
      };

      const persistAgentMessage = (itemId: string, text: string) => {
        if (!boundTurnId || !text.trim() || persistedItems.has(itemId)) return;
        const msg = providerStore.persistTurnAssistantMessage({
          roleId: request.roleId,
          author: roleAuthor,
          body: text,
          audience: request.visibility,
          conversationId: request.conversationId ?? undefined,
          agentRequestId: request.id,
          sessionId: activeSession.id,
          turnId: boundTurnId,
          itemId,
          attempt: context.attempt,
        });
        persistedItems.set(itemId, { messageId: msg.id, text });
      };

      // Progress and incomplete deltas are visible history, never a decision.
      // A terminal item may also be repeated in turn/completed.turn.items.
      const observeAssistant = (item: unknown, complete: boolean) => {
        if (!isPlainObject(item) || item.type !== "agentMessage" || typeof item.id !== "string" || !item.id) return;
        const id = item.id;
        if (item.phase != null) {
          if (phases.has(id) && phases.get(id) !== item.phase) conflictingAnswer = true;
          phases.set(id, item.phase);
        }
        if (!complete || typeof item.text !== "string") return;
        if (persistedItems.has(id) && persistedItems.get(id)!.text !== item.text) conflictingAnswer = true;
        persistAgentMessage(id, item.text);
        completedMessages.add(id);
      };

      client.onMalformed = (reason) => {
        malformedReason = reason;
        triggerWake();
      };

      let turnTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let cancelInterruptPromise: Promise<{ confirmed: boolean }> | null = null;
      let turnStarted = false;
      let resolveTurnStarted!: () => void;
      const turnStartedPromise = new Promise<void>((r) => {
        resolveTurnStarted = r;
      });
      const markTurnStarted = () => {
        if (!turnStarted) {
          turnStarted = true;
          resolveTurnStarted();
        }
      };

      const discoveredModelEntry = lastStatus.discoveredModels?.find((m) => m.id === resolvedModel);
      const allowedModelEfforts =
        discoveredModelEntry && discoveredModelEntry.efforts.length > 0
          ? new Set(discoveredModelEntry.efforts)
          : undefined;
      const observedTurnEfforts = new Set<string>();
      let sawInvalidRpcEffort = false;
      const recordTurnEffort = (payload: unknown) => {
        const res = extractTurnActualEfforts(payload, allowedModelEfforts);
        for (const eff of res.efforts) {
          observedTurnEfforts.add(eff);
        }
        if (res.invalid) {
          sawInvalidRpcEffort = true;
        }
      };

      const originalOnNotification = (method: string, params: Record<string, unknown>) => {
        if (turnCompletedResult || params.threadId !== boundThreadId) {
          // Reject cross-thread / foreign notifications strictly.
          return;
        }
        if (method === "turn/started") {
          const eventTurnId =
            isPlainObject(params.turn) && typeof params.turn.id === "string"
              ? params.turn.id
              : typeof params.turnId === "string"
                ? params.turnId
                : "";
          if (boundTurnId && (!eventTurnId || eventTurnId === boundTurnId)) {
            markTurnStarted();
            if (eventTurnId && eventTurnId === boundTurnId) {
              recordTurnEffort(params);
            }
          }
          return;
        }
        if (method === "item/started") {
          const tId = typeof params.turnId === "string" ? params.turnId : "";
          if (boundTurnId && tId === boundTurnId) {
            markTurnStarted();
            observeAssistant(params.item, false);
            if (
              isPlainObject(params.item) &&
              params.item.type === "fileChange" &&
              typeof params.item.id === "string" &&
              Array.isArray(params.item.changes)
            ) {
              fileChangeItems.set(params.item.id, params.item.changes);
            }
          }
          return;
        }
        if (method === "item/agentMessage/delta") {
          const tId = typeof params.turnId === "string" ? params.turnId : "";
          const iId = typeof params.itemId === "string" ? params.itemId : "";
          const delta = typeof params.delta === "string" ? params.delta : "";
          if (!boundTurnId || tId !== boundTurnId || !iId) return;
          markTurnStarted();
          deltaBuffers.set(iId, `${deltaBuffers.get(iId) ?? ""}${delta}`);
          return;
        }
        if (method === "item/completed") {
          const tId = typeof params.turnId === "string" ? params.turnId : "";
          if (!boundTurnId || tId !== boundTurnId || !isPlainObject(params.item)) return;
          markTurnStarted();
          observeAssistant(params.item, true);
          return;
        }
        if (method === "turn/completed" && boundTurnId) {
          const mapped = mapTurnCompletionStatus(params, boundThreadId, boundTurnId);
          if (mapped.matched) {
            markTurnStarted();
            recordTurnEffort(params);
            if (isPlainObject(params.turn) && Array.isArray(params.turn.items)) {
              for (const item of params.turn.items) observeAssistant(item, true);
            }
            turnCompletedResult = { state: mapped.state, errorMessage: mapped.errorMessage };
            triggerWake();
          }
        }
      };
      client.onNotification = originalOnNotification;

      client.onServerRequest = (reqId, method, params) => {
        let parsed: ReturnType<typeof parseServerApprovalRequest>;
        try {
          parsed = parseServerApprovalRequest(method, params);
        } catch (err) {
          client.sendErrorReply(reqId, -32602, err instanceof Error ? err.message : String(err));
          return;
        }
        if (!parsed) {
          client.sendErrorReply(reqId, -32601, `unsupported server request method '${method}'`);
          unsupportedServerReqReason = `unsupported server request '${method}'`;
          triggerWake();
          return;
        }
        if (parsed.threadId !== boundThreadId || !boundTurnId || parsed.turnId !== boundTurnId) {
          client.sendErrorReply(reqId, -32602, "approval request thread/turn identity mismatch");
          return;
        }
        markTurnStarted();
        let detail = parsed.detail;
        if (parsed.kind === "file" && !Array.isArray(detail.changes) && fileChangeItems.has(parsed.itemId)) {
          detail = { ...detail, itemChanges: fileChangeItems.get(parsed.itemId) };
        }
        const approval = providerStore.createApproval({
          roleId: request.roleId,
          sessionId: activeSession.id,
          threadId: boundThreadId,
          turnId: boundTurnId,
          itemId: parsed.itemId,
          attempt: context.attempt,
          jobId: context.jobId,
          runId: context.runId,
          providerRequestId: reqId,
          kind: parsed.kind,
          payload: detail,
        });
        approvalResponders.set(approval.id, (decision) => {
          const reply = buildApprovalRpcResult(parsed!.kind, decision);
          client.sendReply(reqId, reply);
        });
      };

      const executeTurn = async (): Promise<BackendResult> => {
        // Yield a microtask so RunQueue records after_spawn before fast fake responses resolve.
        await Promise.resolve();
        try {
          if (cancelRequested) {
            await client.terminateAndConfirm(100);
            return { state: "cancelled", exitCode: null, endReason: "cancelled before turn/start" };
          }

          turnStartSent = true;
          const turnStartRaw = await client.request(
            "turn/start",
            buildTurnStartParams({
              threadId: boundThreadId,
              prompt: request.prompt,
              cwd: candidateSourcePath,
              model: request.model,
              effort: request.effort,
              policy: request.effectivePolicy,
            }),
            options.requestTimeoutMs,
            (syncRaw) => {
              try {
                const syncTurn = validateTurnStartResponse(syncRaw);
                turnStartReceiptReceived = true;
                boundTurnId = syncTurn.turnId;
                recordTurnEffort(syncRaw);
                providerStore.recordAttemptTurnId(context.jobId, context.attempt, boundTurnId);
              } catch {
                /* validated after await */
              }
            },
          );
          const startedTurn = validateTurnStartResponse(turnStartRaw);
          recordTurnEffort(turnStartRaw);
          // Name only freshly materialized threads. Older servers may not support this optional RPC.
          if (!existingSession) {
            try {
              const name = newThreadName(workspace, request, roleAuthor);
              await client.request("thread/name/set", { threadId: boundThreadId, name }, Math.min(options.requestTimeoutMs, 1500));
            } catch { /* A cosmetic RPC must never turn an accepted turn into a retry. */ }
          }
          if (!turnStartReceiptReceived) {
            turnStartReceiptReceived = true;
            boundTurnId = startedTurn.turnId;
            providerStore.recordAttemptTurnId(context.jobId, context.attempt, boundTurnId);
          }

          if (!turnCompletedResult && !malformedReason && !unsupportedServerReqReason && !cancelRequested) {
            turnTimeoutTimer = setTimeout(() => {
              timedOut = true;
              triggerWake();
            }, options.turnTimeoutMs);
            turnTimeoutTimer.unref?.();

            await Promise.race([wakePromise, client.closePromise]);
          }

          if (turnTimeoutTimer) {
            clearTimeout(turnTimeoutTimer);
            turnTimeoutTimer = null;
          }

          if (malformedReason) {
            await client.terminateAndConfirm(100);
            return {
              state: "interrupted_unknown",
              exitCode: null,
              endReason: malformedReason,
            };
          }

          if (unsupportedServerReqReason) {
            await client.terminateAndConfirm(100);
            return {
              state: "failed",
              exitCode: 1,
              endReason: unsupportedServerReqReason,
            };
          }

          if (cancelRequested) {
            const confirmed = cancelInterruptPromise ? (await cancelInterruptPromise).confirmed : false;
            return confirmed
              ? { state: "cancelled", exitCode: null, endReason: "cancelled" }
              : {
                  state: "interrupted_unknown",
                  exitCode: null,
                  endReason: "cancellation not confirmed by turn/completed and process exit",
                };
          }

          if (timedOut && !turnCompletedResult) {
            if (boundTurnId && !client.isClosed) {
              await client
                .request("turn/interrupt", { threadId: boundThreadId, turnId: boundTurnId }, Math.min(2_000, options.requestTimeoutMs))
                .catch(() => undefined);
            }
            const killed = await client.terminateAndConfirm(150);
            return killed
              ? { state: "timed_out", exitCode: null, endReason: `turn timed out after ${options.turnTimeoutMs}ms` }
              : { state: "interrupted_unknown", exitCode: null, endReason: "turn timeout cleanup unconfirmed" };
          }

          if (!turnCompletedResult) {
            await client.terminateAndConfirm(100);
            return {
              state: "interrupted_unknown",
              exitCode: null,
              endReason: "transport closed before turn/completed notification",
            };
          }

          // Legacy models can omit phase (or send null). Only use their last
          // complete message when this turn has no declared phases whatsoever.
          const finals = [...completedMessages].filter(id => phases.get(id) === "final_answer");
          const answer = phases.size === 0 ? [...completedMessages].at(-1) : finals.length === 1 ? finals[0] : undefined;
          if (!conflictingAnswer && answer && persistedItems.has(answer)) {
            lastMessageId = persistedItems.get(answer)!.messageId;
            lastItemId = answer;
          }
          // Flush any accumulated streamed delta items that arrived without item/completed
          for (const [iId, text] of deltaBuffers.entries()) {
            if (text && !persistedItems.has(iId)) {
              persistAgentMessage(iId, text);
            }
          }

          if (!boundThreadPath && observedTurnEfforts.size === 0 && boundTurnId && !client.isClosed) {
            try {
              const readRaw = await client.request(
                "thread/read",
                { threadId: boundThreadId, includeTurns: false },
                Math.min(2_000, options.requestTimeoutMs),
              );
              boundThreadPath = extractThreadPathFromThreadReadResponse(readRaw, boundThreadId);
            } catch {
              /* optional read-only fallback */
            }
          }

          const closedCleanly = await client.terminateAndConfirm(200);
          if (turnCompletedResult.state === "succeeded" && request.purpose === "planning" && !lastMessageId) {
            return { state: "failed", exitCode: 1, endReason: "未收到明确的最终答复，请核对成员输出后重试。" };
          }
          if (turnCompletedResult.state === "cancelled" && !closedCleanly) {
            return {
              state: "interrupted_unknown",
              exitCode: null,
              endReason: "turn interrupted but child process exit unconfirmed",
            };
          }
          const exitCode = turnCompletedResult.state === "succeeded" ? 0 : turnCompletedResult.state === "failed" ? 1 : null;
          return {
            state: turnCompletedResult.state,
            exitCode,
            endReason:
              turnCompletedResult.errorMessage ??
              (turnCompletedResult.state === "succeeded" ? "completed" : turnCompletedResult.state),
          };
        } catch (err) {
          if (turnTimeoutTimer) {
            clearTimeout(turnTimeoutTimer);
            turnTimeoutTimer = null;
          }
          await client.terminateAndConfirm(100).catch(() => undefined);
          if (turnStartSent && !turnStartReceiptReceived) {
            return {
              state: "interrupted_unknown",
              exitCode: null,
              endReason: `turn/start receipt lost: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          return {
            state: "interrupted_unknown",
            exitCode: null,
            endReason: `codex execution interrupted: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      };

      const resolveTurnActualEffort = (turnCompleted: boolean): {
        actualEffort: string | null;
        source: string;
        evidenceLevel: string;
        status: string;
        trustedRolloutPath: string | null;
        reason: string | null;
      } => {
        if (!request.effort || !request.effort.trim()) {
          return {
            actualEffort: null,
            source: "none",
            evidenceLevel: "none",
            status: "no_effort_requested",
            trustedRolloutPath: null,
            reason: "no effort requested",
          };
        }

        if (sawInvalidRpcEffort || observedTurnEfforts.size > 1) {
          return {
            actualEffort: "unknown",
            source: "rpc_turn_receipt",
            evidenceLevel: "none",
            status: sawInvalidRpcEffort ? "invalid" : "conflict",
            trustedRolloutPath: null,
            reason: sawInvalidRpcEffort
              ? "invalid effort value in RPC turn receipt"
              : "conflicting effort values in RPC turn receipts",
          };
        }

        const rpcEffort = observedTurnEfforts.size === 1 ? Array.from(observedTurnEfforts)[0]! : null;
        let rolloutResult: ReturnType<typeof parseCodexRolloutTurnEffort> | null = null;
        let trustedRolloutPath: string | null = null;
        let rolloutReadError: string | null = null;

        if (turnCompleted && boundTurnId && boundThreadPath) {
          const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
          if (!isTrustedOfficialThreadRecordPath(boundThreadPath, codexHome)) {
            rolloutReadError = "untrusted_thread_record_path";
          } else {
            try {
              const realHome = realpathSync(codexHome);
              const realTarget = realpathSync(boundThreadPath);
              if (!pathIsInsideOrEqual(realTarget, realHome)) {
                rolloutReadError = "untrusted_thread_record_symlink";
              } else {
                trustedRolloutPath = realTarget;
                const content = readFileSync(realTarget, "utf8");
                rolloutResult = parseCodexRolloutTurnEffort(content, {
                  threadId: boundThreadId,
                  turnId: boundTurnId,
                  model: resolvedModel,
                  cwd: candidateSourcePath,
                  allowedEfforts: allowedModelEfforts,
                });
              }
            } catch (err) {
              rolloutReadError = err instanceof Error ? err.message : String(err);
            }
          }
        }

        if (rolloutResult?.status === "conflict") {
          return {
            actualEffort: request.effort ? "unknown" : null,
            source: "codex_local_runtime_rollout",
            evidenceLevel: "none",
            status: "conflict",
            trustedRolloutPath,
            reason: rolloutResult.reason,
          };
        }

        if (rpcEffort) {
          if (rolloutResult?.status === "matched" && rolloutResult.effort !== rpcEffort) {
            return {
              actualEffort: request.effort ? "unknown" : null,
              source: "rpc_and_rollout",
              evidenceLevel: "none",
              status: "conflict",
              trustedRolloutPath,
              reason: `RPC effort '${rpcEffort}' conflicts with rollout effort '${rolloutResult.effort}'`,
            };
          }
          return {
            actualEffort: rpcEffort,
            source: "rpc_turn_receipt",
            evidenceLevel: "rpc_turn_receipt",
            status: "matched",
            trustedRolloutPath,
            reason: null,
          };
        }

        if (rolloutResult?.status === "matched") {
          return {
            actualEffort: rolloutResult.effort,
            source: "codex_local_runtime_rollout",
            evidenceLevel: "local_runtime_effective",
            status: "matched",
            trustedRolloutPath,
            reason: null,
          };
        }

        return {
          actualEffort: request.effort ? "unknown" : null,
          source: boundThreadPath ? "codex_local_runtime_rollout" : "none",
          evidenceLevel: "none",
          status: rolloutResult?.status ?? (rolloutReadError ? "unreadable_or_untrusted" : "missing"),
          trustedRolloutPath,
          reason: rolloutResult?.reason ?? rolloutReadError ?? "no verified effort evidence for bound turn",
        };
      };

      const finished: Promise<BackendResult> = executeTurn().then(async (res) => {
        activeTurnsByRunId.delete(context.runId);
        activeClients.delete(client);
        approvalResponders.clear();
        const effortResolution = resolveTurnActualEffort(turnCompletedResult !== null);
        if (context.artifactRoot) {
          try {
            mkdirSync(context.artifactRoot, { recursive: true });
            writeFileSync(
              join(context.artifactRoot, "effort-evidence.json"),
              JSON.stringify(
                {
                  threadId: boundThreadId,
                  turnId: boundTurnId,
                  requestedEffort: request.effort ?? null,
                  actualEffort: effortResolution.actualEffort,
                  evidenceLevel: effortResolution.evidenceLevel,
                  source: effortResolution.source,
                  status: effortResolution.status,
                  rolloutPath: effortResolution.trustedRolloutPath,
                  reason: effortResolution.reason,
                },
                null,
                2,
              ),
              "utf8",
            );
          } catch {
            /* non-fatal artifact write */
          }
        }
        providerStore.recordAttemptTerminal({
          jobId: context.jobId,
          attempt: context.attempt,
          state: res.state,
          resultMessageId: lastMessageId,
          lastItemId,
          unknownReason: res.state === "interrupted_unknown" ? res.endReason : null,
          actualProvider: request.provider ?? "openai",
          actualModel: resolvedModel || "unknown",
          actualEffort: effortResolution.actualEffort,
        });
        if (res.state !== "interrupted_unknown") {
          await releaseLeaseSafe();
          providerStore.releaseCandidateForTurn(context.runId, request.candidateId, res.state);
        } else {
          // If process has already exited (confirmed !pidAlive), release lease; RunQueue keeps unknown protection until recover() clears OS occupancy
          if (!pidAlive(client.child.pid)) {
            await releaseLeaseSafe();
          }
        }
        return res;
      });

      const runCancel = (): Promise<{ confirmed: boolean }> => {
        if (!cancelInterruptPromise) {
          cancelInterruptPromise = (async () => {
            cancelRequested = true;
            if (turnTimeoutTimer) {
              clearTimeout(turnTimeoutTimer);
              turnTimeoutTimer = null;
            }
            const waitLimit = Math.min(CODEX_INTERRUPT_WAIT_MS, options.requestTimeoutMs);
            const interruptDeadline = Date.now() + waitLimit;
            if (boundTurnId && !client.isClosed) {
              let firstInterruptError = "";
              try {
                await client.request("turn/interrupt", { threadId: boundThreadId, turnId: boundTurnId }, waitLimit);
              } catch (err) {
                firstInterruptError = err instanceof Error ? err.message : String(err);
              }

              const noActiveTurn = /no active turn to interrupt/i.test(firstInterruptError);
              if (noActiveTurn && !turnStarted && !turnCompletedResult && !client.isClosed) {
                const remBeforeStart = interruptDeadline - Date.now();
                if (remBeforeStart > 0) {
                  await Promise.race([turnStartedPromise, wakePromise, client.closePromise, delay(remBeforeStart)]);
                }
              }

              if (noActiveTurn && turnStarted && !turnCompletedResult && !client.isClosed) {
                const remForFollowup = interruptDeadline - Date.now();
                if (remForFollowup > 0) {
                  await client
                    .request("turn/interrupt", { threadId: boundThreadId, turnId: boundTurnId }, remForFollowup)
                    .catch(() => undefined);
                }
              }

              if (!turnCompletedResult && !client.isClosed && (turnStarted || !noActiveTurn)) {
                const remForTerminal = interruptDeadline - Date.now();
                if (remForTerminal > 0) {
                  await Promise.race([wakePromise, client.closePromise, delay(remForTerminal)]);
                }
              }
            }
            const gotInterruptedTerminal = Boolean(
              turnCompletedResult && (turnCompletedResult.state === "cancelled" || turnCompletedResult.state === "failed" || turnCompletedResult.state === "succeeded"),
            );
            const procExited = await client.terminateAndConfirm(200);
            triggerWake();
            if (turnStartSent && !turnStartReceiptReceived) {
              return { confirmed: false };
            }
            const confirmed = Boolean(gotInterruptedTerminal && procExited);
            return { confirmed };
          })();
        }
        return cancelInterruptPromise;
      };

      return {
        sessionId: activeSession.id,
        pid: client.child.pid,
        finished,
        cancel: async () => {
          const res = await runCancel();
          if (res.confirmed) {
            await Promise.race([finished, delay(500)]);
          }
          return res;
        },
        probe: async () => {
          const pid = client.child.pid;
          if (typeof pid !== "number" || pid <= 0) {
            return { running: false, identityConfirmed: false };
          }
          return {
            running: !client.isClosed && pidAlive(pid),
            identityConfirmed: true,
          };
        },
      };
    },
  };
}
