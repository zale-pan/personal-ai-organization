import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { buildProjection } from "../../packages/graph/projection.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { postMessage } from "../../packages/memory/messages.ts";
import { ResourceError, readAllStoredResources, type ResourceErrorCode } from "../../packages/memory/resource-store.ts";
import {
  RoundSummaryError,
  RoundSummaryStore,
  type RoundSummaryErrorCode,
} from "../../packages/memory/round-summary.ts";
import { inspectStorage, previewCleanup } from "../../packages/memory/storage-preview.ts";
import {
  SpaceManager,
  SpaceManagerError,
  type LifecycleProvider,
  type SpaceManagerErrorCode,
} from "../../packages/memory/space-manager.ts";
import {
  createBackup,
  recoverBackup,
  verifyBackup,
  WorkspaceBackupError,
  type WorkspaceBackupErrorCode,
} from "../../packages/memory/workspace-backup.ts";
import {
  recoverRestore,
  restoreBackup,
  WorkspaceRestoreError,
  type WorkspaceRestoreErrorCode,
} from "../../packages/memory/workspace-restore.ts";
import { ReadOnlyRestoreError, WorkspaceStore, type WorkspaceMode } from "../../packages/workspace/project-store.ts";
import {
  compareCandidate,
  createCandidate,
  getCandidate,
  WorkspaceError,
  type CandidateRequest,
  type WorkspaceErrorCode,
} from "../../packages/workspace/candidates.ts";
import {
  acquireWriteLease,
  readWriteLease,
  releaseWriteLease,
  type AcquireLeaseRequest,
  type ReleaseLeaseRequest,
} from "../../packages/workspace/write-lease.ts";
import { RunStore } from "../../packages/execution/run-store.ts";
import { LocalRunner } from "../../packages/execution/local-runner.ts";
import { QueueError, RunQueue, createLocalDiagnosticBackend, type QueueErrorCode } from "../../packages/execution/run-queue.ts";
import {
  createCodexBackend,
  resolveCodexConfigFromEnv,
  type CodexBackend,
  type CodexBackendOptions,
  type CodexStatus,
} from "../../packages/execution/codex-backend.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION, type CodexApprovalDecision } from "../../packages/execution/codex-protocol.ts";
import { ProviderStore } from "../../packages/execution/provider-store.ts";

export interface WorkspaceHost {
  store: WorkspaceStore | null;
  runs?: RunStore;
  runner?: LocalRunner;
  queue?: RunQueue;
  codex?: CodexBackend | null;
  codexConfig?: CodexBackendOptions | null;
  lifecycle?: LifecycleProvider;
}

export interface ServerOptions {
  token: string;
  origin?: string;
  staticDir?: string;
}

interface WorkspaceBinding {
  epoch: number;
  instanceId: string;
  projectId: string;
  root: string;
  workspaceMode: WorkspaceMode;
}

interface HostRuntimeState {
  epoch: number;
  instanceId: string;
  boundStore: WorkspaceStore | null;
  busyOperation: string | null;
}

const hostRuntimeMap = new WeakMap<WorkspaceHost, HostRuntimeState>();

function getHostRuntime(host: WorkspaceHost): HostRuntimeState {
  let state = hostRuntimeMap.get(host);
  if (!state) {
    state = {
      epoch: 1,
      instanceId: randomUUID(),
      boundStore: host.store,
      busyOperation: null,
    };
    hostRuntimeMap.set(host, state);
  } else if (state.boundStore !== host.store) {
    state.epoch += 1;
    state.instanceId = randomUUID();
    state.boundStore = host.store;
  }
  return state;
}

function getWorkspaceBinding(host: WorkspaceHost): WorkspaceBinding | null {
  const runtime = getHostRuntime(host);
  if (!host.store) return null;
  return {
    epoch: runtime.epoch,
    instanceId: runtime.instanceId,
    projectId: host.store.projectId,
    root: host.store.root,
    workspaceMode: host.store.workspaceMode,
  };
}

function bindingsEqual(expected: WorkspaceBinding | null, provided: unknown): boolean {
  if (!expected || !provided || typeof provided !== "object" || Array.isArray(provided)) {
    return false;
  }
  const b = provided as Record<string, unknown>;
  return (
    b.epoch === expected.epoch &&
    b.instanceId === expected.instanceId &&
    b.projectId === expected.projectId &&
    b.root === expected.root &&
    b.workspaceMode === expected.workspaceMode
  );
}

function buildCapabilities(store: WorkspaceStore) {
  const isRestored = store.workspaceMode === "restored-read-only";
  return {
    workspaceMode: store.workspaceMode,
    isRestoredReadOnly: isRestored,
    canSendMessage: !isRestored,
    canEditRoles: !isRestored,
    canEditTasks: !isRestored,
    canCreateCandidate: !isRestored,
    canAcquireLease: !isRestored,
    canReleaseLease: !isRestored,
    canRunDiagnostics: !isRestored,
    canCreateBackup: !isRestored,
    canVerifyBackup: true,
    canRecoverBackup: !isRestored,
    canCreateRestore: !isRestored,
    canRecoverRestore: !isRestored,
    canPreviewStorage: true,
    canManageSpace: !isRestored,
  };
}

function isNewCodexRoute(pathname: string): boolean {
  return (
    pathname === "/api/providers/codex" ||
    pathname === "/api/providers/codex/check" ||
    pathname === "/api/agent-requests" ||
    pathname === "/api/agent-sessions" ||
    pathname.startsWith("/api/agent-sessions/") ||
    pathname === "/api/agent-approvals" ||
    pathname.startsWith("/api/agent-approvals/")
  );
}

function unconfiguredCodexStatus(): CodexStatus {
  return {
    backend: CODEX_BACKEND_ID,
    backendVersion: CODEX_BACKEND_VERSION,
    cliVersion: null,
    model: null,
    executableConfigured: false,
    status: "unconfigured",
    checkedAt: null,
    reason: "Codex backend is not configured",
    running: false,
  };
}

export function configureHostBackends(host: WorkspaceHost): void {
  if (!host.store) return;
  ensureRuns(host);
  ensureQueue(host);
}

function isBackupOrRestoreRoute(pathname: string): boolean {
  return (
    pathname === "/api/backups/create" ||
    pathname === "/api/backups/verify" ||
    pathname === "/api/backups/recover" ||
    pathname === "/api/restores/create" ||
    pathname === "/api/restores/recover" ||
    pathname === "/api/storage/manage" ||
    pathname === "/api/storage/release" ||
    pathname === "/api/storage/plan" ||
    pathname === "/api/storage/execute" ||
    pathname === "/api/storage/recover" ||
    pathname.startsWith("/api/storage/operations/")
  );
}

function assertExactRequestFields(
  data: Record<string, unknown>,
  required: readonly string[],
  label: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const allowed = new Set(["workspaceBinding", ...required]);
  for (const key of Object.keys(data)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} contains unexpected field '${key}'`);
    }
  }
  for (const key of required) {
    if (!(key in data)) {
      throw new Error(`${label} is missing required field '${key}'`);
    }
    out[key] = data[key];
  }
  return out;
}

type AnyDomainErrorCode =
  | WorkspaceErrorCode
  | ResourceErrorCode
  | RoundSummaryErrorCode
  | SpaceManagerErrorCode
  | WorkspaceBackupErrorCode
  | WorkspaceRestoreErrorCode
  | QueueErrorCode
  | "READ_ONLY_RESTORE";

function statusForCode(code: AnyDomainErrorCode): number {
  if (code === "INVALID_INPUT" || code === "PATH_UNSAFE" || code === "UNSUPPORTED_BACKEND") return 400;
  if (code === "READ_ONLY_RESTORE") return 403;
  if (code === "NOT_FOUND") return 404;
  return 409;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  response.end(payload);
}

function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4_000_000) { reject(new Error("request body too large")); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body must be an object");
        resolveBody(value as Record<string, unknown>);
      } catch (error) { reject(error); }
    });
    request.on("error", reject);
  });
}

function authorized(request: IncomingMessage, options: ServerOptions): boolean {
  return request.headers["x-pa-token"] === options.token;
}

function sameOrigin(request: IncomingMessage, options: ServerOptions): boolean {
  const port = request.socket?.localPort;
  const expected = options.origin ?? (port ? `http://127.0.0.1:${port}` : "");
  if (!expected || request.headers.origin !== expected) return false;
  if (!options.origin && request.headers.host && request.headers.host !== `127.0.0.1:${port}`) {
    return false;
  }
  return true;
}

function serveStatic(path: string, response: ServerResponse): boolean {
  if (!existsSync(path) || !statSync(path).isFile()) return false;
  const type = ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css" } as Record<string, string>)[extname(path)] ?? "application/octet-stream";
  const raw = readFileSync(path);
  response.writeHead(200, { "content-type": `${type}; charset=utf-8`, "content-length": raw.length });
  response.end(raw);
  return true;
}

function attachmentBytes(value: unknown): Array<{ name: string; mime: string; bytes: Uint8Array }> {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (!item || typeof item !== "object") throw new Error("invalid attachment");
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.mime !== "string" ||
        typeof record.data !== "string") throw new Error("invalid attachment fields");
    return { name: record.name, mime: record.mime, data: record.data };
  }).map((item) => {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(item.data)) throw new Error("invalid attachment encoding");
    return { name: item.name, mime: item.mime, bytes: new Uint8Array(Buffer.from(item.data, "base64")) };
  });
}

function ensureRuns(host: WorkspaceHost): { runs: RunStore; runner?: LocalRunner } {
  if (!host.store) throw new Error("bind a workspace first");
  if (!host.runs || host.runs.workspace !== host.store) {
    host.runs = new RunStore(host.store);
    host.runner =
      host.store.workspaceMode === "restored-read-only"
        ? undefined
        : new LocalRunner(host.store, host.runs);
  }
  return { runs: host.runs, runner: host.runner };
}

function ensureCodex(host: WorkspaceHost): CodexBackend | null {
  if (!host.store) throw new Error("bind a workspace first");
  if (host.codex) return host.codex;
  const cfg = host.codexConfig ?? resolveCodexConfigFromEnv();
  if (!cfg) return null;
  host.codex = createCodexBackend(host.store, cfg);
  return host.codex;
}

function ensureQueue(host: WorkspaceHost): RunQueue {
  if (!host.store) throw new Error("bind a workspace first");
  const codex = ensureCodex(host);
  if (!host.queue || host.queue.workspace !== host.store) {
    const backends = [createLocalDiagnosticBackend(host.store.root), ...(codex ? [codex] : [])];
    host.queue = new RunQueue(host.store, { backends });
  }
  return host.queue;
}

function deriveCodexStatus(host: WorkspaceHost): CodexStatus {
  const codex = ensureCodex(host);
  if (!codex) {
    return unconfiguredCodexStatus();
  }
  return codex.getStatus();
}

function deriveRolesWithProviderStatus(host: WorkspaceHost) {
  if (!host.store) return [];
  const roles = host.store.listRoles();
  const codexStatus = deriveCodexStatus(host);
  const queue = ensureQueue(host);
  const activeJobs = queue.list().filter((j) => j.state === "starting" || j.state === "running");
  const activeRoleIds = new Set<string>();
  const provider = new ProviderStore(host.store);
  for (const job of activeJobs) {
    if (job.agentRequestId) {
      const req = provider.getAgentRequest(job.agentRequestId);
      if (req) activeRoleIds.add(req.roleId);
    }
  }
  return roles.map((role) => {
    if (role.agentConfig !== CODEX_BACKEND_ID && role.agentConfig !== "codex") {
      return role;
    }
    const providerStatus = !codexStatus.executableConfigured
      ? ("unconfigured" as const)
      : activeRoleIds.has(role.id)
        ? ("running" as const)
        : codexStatus.status;
    return {
      ...role,
      providerStatus,
    };
  });
}

function listWorkspaceCandidates(store: WorkspaceStore): Array<{
  candidateId: string;
  taskId: string;
  roundId: string;
  state: string;
  sourcePath: string;
  materialsCleaned?: true;
}> {
  const cleanedIds = new Set(
    readAllStoredResources(store)
      .filter((r) => r.kind === "candidate" && r.cleanupState === "cleaned")
      .map((r) => r.producerId),
  );
  const rows = store.db
    .prepare("SELECT result FROM requests WHERE key LIKE '__pa_internal__:candidate_id:%' ORDER BY key ASC")
    .all() as Array<{ result: string }>;
  const out: Array<{
    candidateId: string;
    taskId: string;
    roundId: string;
    state: string;
    sourcePath: string;
    materialsCleaned?: true;
  }> = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.result) as Record<string, unknown>;
      if (
        parsed.projectId === store.projectId &&
        typeof parsed.candidateId === "string" &&
        typeof parsed.taskId === "string" &&
        typeof parsed.roundId === "string" &&
        typeof parsed.state === "string"
      ) {
        out.push({
          candidateId: parsed.candidateId,
          taskId: parsed.taskId,
          roundId: parsed.roundId,
          state: parsed.state,
          sourcePath:
            typeof parsed.sourcePath === "string"
              ? parsed.sourcePath
              : join(store.dataPath, "workspaces", parsed.candidateId, "source"),
          ...(cleanedIds.has(parsed.candidateId) ? { materialsCleaned: true as const } : {}),
        });
      }
    } catch {
      /* ignore corrupt */
    }
  }
  return out;
}

function decodePathParam(raw: string, label: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded) throw new QueueError("INVALID_INPUT", `${label} is required`);
    return decoded;
  } catch (error) {
    if (error instanceof QueueError) throw error;
    throw new QueueError("INVALID_INPUT", `malformed ${label}`);
  }
}

async function handleQueuePost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  const isQueueRoute = pathname === "/api/queue" || pathname.startsWith("/api/queue/");
  if (!isQueueRoute || !host.store) return false;

  const expectedBinding = getWorkspaceBinding(host);
  if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
    json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
    return true;
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  const queue = ensureQueue(host);
  if (pathname === "/api/queue") {
    const allowed = new Set([
      "workspaceBinding",
      "taskId",
      "roundId",
      "backend",
      "backendVersion",
      "requestId",
      "agentRequestId",
    ]);
    for (const key of Object.keys(data)) {
      if (!allowed.has(key)) {
        throw new QueueError("INVALID_INPUT", `queue submit request contains unexpected field '${key}'`);
      }
    }
    for (const key of ["taskId", "roundId", "backend", "backendVersion", "requestId"] as const) {
      if (!(key in data)) {
        throw new QueueError("INVALID_INPUT", `queue submit request missing required field '${key}'`);
      }
    }
    let agentRequestId: string | null | undefined;
    if ("agentRequestId" in data) {
      if (data.agentRequestId !== null && typeof data.agentRequestId !== "string") {
        throw new QueueError("INVALID_INPUT", "agentRequestId must be a string or null");
      }
      agentRequestId = data.agentRequestId as string | null;
    }
    const { job, created } = queue.submitResult({
      taskId: data.taskId as string,
      roundId: data.roundId as string,
      backend: data.backend as string,
      backendVersion: data.backendVersion as string,
      requestId: data.requestId as string,
      ...(agentRequestId !== undefined ? { agentRequestId } : {}),
    });
    json(response, created ? 201 : 200, job);
    return true;
  }
  if (pathname === "/api/queue/start") {
    assertExactRequestFields(data, [], "queue start request");
    const started = await queue.startNext();
    json(response, 200, started);
    return true;
  }
  const cancelMatch = pathname.match(/^\/api\/queue\/([^/]+)\/cancel$/);
  if (cancelMatch) {
    assertExactRequestFields(data, [], "queue cancel request");
    const job = await queue.cancel(decodePathParam(cancelMatch[1], "job id"));
    json(response, 200, job);
    return true;
  }
  const recoverMatch = pathname.match(/^\/api\/queue\/([^/]+)\/recover$/);
  if (recoverMatch) {
    assertExactRequestFields(data, [], "queue recover request");
    const job = await queue.recover(decodePathParam(recoverMatch[1], "job id"));
    json(response, 200, job);
    return true;
  }
  const ackMatch = pathname.match(/^\/api\/queue\/([^/]+)\/acknowledge$/);
  if (ackMatch) {
    const req = assertExactRequestFields(
      data,
      ["requestId", "allowNewExecution"],
      "queue acknowledge request",
    );
    const job = queue.acknowledgeUnknown(decodePathParam(ackMatch[1], "job id"), {
      requestId: req.requestId as string,
      allowNewExecution: req.allowNewExecution as true,
    });
    json(response, 200, job);
    return true;
  }
  json(response, 404, { error: "not found" });
  return true;
}

function parseRunRequest(data: Record<string, unknown>): {
  taskId: string; roundId: string; backend: string; requestId: string;
  acknowledgeUnknownRunId?: string;
} {
  const allowed = new Set(["taskId", "roundId", "backend", "requestId", "acknowledgeUnknownRunId"]);
  for (const key of Object.keys(data)) {
    if (!allowed.has(key)) throw new Error(`unexpected run field: ${key}`);
  }
  for (const key of ["taskId", "roundId", "backend", "requestId"] as const) {
    if (typeof data[key] !== "string" || !(data[key] as string)) {
      throw new Error(`${key} must be a non-empty string`);
    }
  }
  if (data.acknowledgeUnknownRunId !== undefined &&
      (typeof data.acknowledgeUnknownRunId !== "string" || !data.acknowledgeUnknownRunId)) {
    throw new Error("acknowledgeUnknownRunId must be a non-empty string");
  }
  return {
    taskId: data.taskId as string, roundId: data.roundId as string,
    backend: data.backend as string, requestId: data.requestId as string,
    acknowledgeUnknownRunId: data.acknowledgeUnknownRunId as string | undefined,
  };
}

async function handleCodexPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (!isNewCodexRoute(pathname) || !host.store) return false;

  const expectedBinding = getWorkspaceBinding(host);
  if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
    json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
    return true;
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  if (pathname === "/api/providers/codex/check") {
    assertExactRequestFields(data, [], "codex check request");
    const codex = ensureCodex(host);
    const status = codex ? await codex.check() : unconfiguredCodexStatus();
    json(response, 200, status);
    return true;
  }

  if (pathname === "/api/agent-requests") {
    const req = assertExactRequestFields(
      data,
      ["requestId", "taskId", "roundId", "roleId", "candidateId", "sessionId", "prompt", "model"],
      "agent request submit",
    );
    if (req.sessionId !== null && typeof req.sessionId !== "string") {
      throw new QueueError("INVALID_INPUT", "sessionId must be null or a non-empty string");
    }
    const { request, created } = await new ProviderStore(host.store).createAgentRequest({
      requestId: req.requestId as string,
      taskId: req.taskId as string,
      roundId: req.roundId as string,
      roleId: req.roleId as string,
      candidateId: req.candidateId as string,
      sessionId: req.sessionId as string | null,
      prompt: req.prompt as string,
      model: req.model as string,
    });
    json(response, created ? 201 : 200, request);
    return true;
  }

  const closeSessionMatch = pathname.match(/^\/api\/agent-sessions\/([^/]+)\/close$/);
  if (closeSessionMatch) {
    assertExactRequestFields(data, [], "close agent session request");
    const sessionId = decodePathParam(closeSessionMatch[1], "session id");
    const closed = new ProviderStore(host.store).closeSession(sessionId);
    json(response, 200, closed);
    return true;
  }

  const approvalMatch = pathname.match(/^\/api\/agent-approvals\/([^/]+)\/decision$/);
  if (approvalMatch) {
    const req = assertExactRequestFields(
      data,
      ["requestId", "threadId", "turnId", "attempt", "decision"],
      "agent approval decision",
    );
    const approvalId = decodePathParam(approvalMatch[1], "approval id");
    const { approval, replay } = new ProviderStore(host.store).recordApprovalDecision(approvalId, {
      requestId: req.requestId as string,
      threadId: req.threadId as string,
      turnId: req.turnId as string,
      attempt: req.attempt as number,
      decision: req.decision as CodexApprovalDecision,
    });
    if (!replay) {
      const codex = ensureCodex(host);
      if (codex) {
        await codex.submitApprovalDecision(approval);
      }
    }
    json(response, 200, approval);
    return true;
  }

  json(response, 404, { error: "not found" });
  return true;
}

export function createApp(host: WorkspaceHost, options: ServerOptions) {
  const staticRoot = options.staticDir ?? resolve("apps/web/dist");
  return createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
        const target = normalize(join(staticRoot, url.pathname === "/" ? "index.html" : url.pathname.slice(1)));
        if (!target.startsWith(normalize(staticRoot)) || !serveStatic(target, response)) {
          json(response, 404, { error: "not found" });
        }
        return;
      }
      if (isNewCodexRoute(url.pathname)) {
        const providedToken = request.headers["x-pa-token"];
        if (providedToken === undefined || providedToken === "") {
          json(response, 403, { error: "missing local session token", code: "FORBIDDEN" });
          return;
        }
        if (providedToken !== options.token) {
          json(response, 401, { error: "invalid local session token", code: "UNAUTHORIZED" });
          return;
        }
        if (request.headers.origin !== undefined && !sameOrigin(request, options)) {
          json(response, 403, { error: "origin rejected", code: "FORBIDDEN" });
          return;
        }
      } else if (!authorized(request, options)) {
        const authStatus = isBackupOrRestoreRoute(url.pathname) ? 403 : 401;
        json(response, authStatus, { error: "missing or invalid local session token" });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/state") {
        if (!host.store) {
          json(response, 200, {
            bound: false,
            workspaceMode: null,
            restoreId: null,
            restoreInfo: null,
            capabilities: null,
            workspaceBinding: getWorkspaceBinding(host),
          });
          return;
        }
        const roleId = url.searchParams.get("roleId") ?? undefined;
        if (roleId && !host.store.hasRole(roleId)) {
          json(response, 403, { error: "unknown role" }); return;
        }
        const provider = new ProviderStore(host.store);
        const codexStatus = deriveCodexStatus(host);
        json(response, 200, {
          bound: true,
          workspace: host.store.info(),
          workspaceMode: host.store.workspaceMode,
          restoreId: host.store.restoreId,
          restoreInfo: host.store.restoreInfo,
          capabilities: buildCapabilities(host.store),
          workspaceBinding: getWorkspaceBinding(host),
          roles: deriveRolesWithProviderStatus(host),
          messages: host.store.listMessages(roleId),
          tasks: host.store.listTasks(),
          candidates: listWorkspaceCandidates(host.store),
          graph: buildProjection(host.store),
          runs: ensureRuns(host).runs.list(),
          queue: ensureQueue(host).list(),
          queueAcknowledgedIds: ensureQueue(host)
            .list()
            .filter((j) => j.state === "interrupted_unknown" && ensureQueue(host).isUnknownAcknowledged(j.id))
            .map((j) => j.id),
          codexStatus,
          agentRequests: provider.listAgentRequests(),
          agentSessions: provider.listSessions(),
          agentApprovals: provider.listApprovals(),
          spaceOperations: new SpaceManager(host.store, { lifecycle: host.lifecycle }).listOperations(),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/workspace/lease") {
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        json(response, 200, await readWriteLease(host.store));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/storage") {
        if (url.search.length > 0) {
          throw new ResourceError("INVALID_INPUT", "GET /api/storage does not accept query parameters");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        json(response, 200, inspectStorage(host.store));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/storage/manage") {
        if (url.search.length > 0) {
          throw new SpaceManagerError("INVALID_INPUT", "GET /api/storage/manage does not accept query parameters");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        const snapshot = await new SpaceManager(host.store, { lifecycle: host.lifecycle }).inspect();
        json(response, 200, {
          ...snapshot,
          workspaceBinding: getWorkspaceBinding(host),
        });
        return;
      }
      const storageOpMatch = url.pathname.match(/^\/api\/storage\/operations\/([^/]+)$/);
      if (request.method === "GET" && storageOpMatch) {
        if (url.search.length > 0) {
          throw new SpaceManagerError("INVALID_INPUT", "GET /api/storage/operations/:opId does not accept query parameters");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        let decodedOpId: string;
        try {
          decodedOpId = decodeURIComponent(storageOpMatch[1]);
        } catch {
          throw new SpaceManagerError("INVALID_INPUT", "malformed operationId");
        }
        json(response, 200, new SpaceManager(host.store, { lifecycle: host.lifecycle }).getOperation(decodedOpId));
        return;
      }
      const roundSummaryMatch = url.pathname.match(/^\/api\/rounds\/([^/]+)\/summary$/);
      if (request.method === "GET" && roundSummaryMatch) {
        if (url.search.length > 0) {
          throw new RoundSummaryError("INVALID_INPUT", "GET /api/rounds/:roundId/summary does not accept query parameters");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        let decodedRoundId: string;
        try {
          decodedRoundId = decodeURIComponent(roundSummaryMatch[1]);
        } catch {
          throw new RoundSummaryError("INVALID_INPUT", "malformed round id");
        }
        json(response, 200, new RoundSummaryStore(host.store).getSummary(decodedRoundId));
        return;
      }
      const candidateDiffMatch = url.pathname.match(/^\/api\/candidates\/([^/]+)\/diff$/);
      if (request.method === "GET" && candidateDiffMatch) {
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(candidateDiffMatch[1]);
        } catch {
          throw new WorkspaceError("INVALID_INPUT", "malformed candidate id");
        }
        json(response, 200, await compareCandidate(host.store, decodedId));
        return;
      }
      const candidateMatch = url.pathname.match(/^\/api\/candidates\/([^/]+)$/);
      if (request.method === "GET" && candidateMatch) {
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(candidateMatch[1]);
        } catch {
          throw new WorkspaceError("INVALID_INPUT", "malformed candidate id");
        }
        json(response, 200, await getCandidate(host.store, decodedId));
        return;
      }
      const objectMatch = url.pathname.match(/^\/api\/objects\/([0-9a-f]{64})$/);
      if (request.method === "GET" && objectMatch && host.store) {
        const roleId = url.searchParams.get("roleId");
        if (roleId && !host.store.hasRole(roleId)) {
          json(response, 403, { error: "unknown role" }); return;
        }
        if (roleId && !host.store.attachmentVisible(roleId, objectMatch[1])) {
          json(response, 403, { error: "attachment is not visible to this role" }); return;
        }
        const bytes = host.store.readAttachment(objectMatch[1]);
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length });
        response.end(bytes);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/runs" && host.store) {
        json(response, 200, ensureRuns(host).runs.list());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/queue") {
        if (url.search.length > 0) {
          throw new QueueError("INVALID_INPUT", "GET /api/queue does not accept query parameters");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        json(response, 200, ensureQueue(host).list());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/providers/codex") {
        if (url.search.length > 0) {
          throw new QueueError("INVALID_INPUT", "GET /api/providers/codex does not accept query parameters");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        json(response, 200, deriveCodexStatus(host));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/agent-sessions") {
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        const keys = [...url.searchParams.keys()];
        if (keys.some((k) => k !== "roleId")) {
          throw new QueueError("INVALID_INPUT", "GET /api/agent-sessions only supports optional roleId query");
        }
        let roleIdFilter: string | undefined;
        if (url.searchParams.has("roleId")) {
          const val = url.searchParams.get("roleId") ?? "";
          if (!val.trim()) {
            throw new QueueError("INVALID_INPUT", "roleId query parameter must be non-empty");
          }
          roleIdFilter = val;
        }
        json(response, 200, new ProviderStore(host.store).listSessions(roleIdFilter));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/agent-approvals") {
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        const keys = [...url.searchParams.keys()];
        if (keys.some((k) => k !== "state")) {
          throw new QueueError("INVALID_INPUT", "GET /api/agent-approvals only supports optional state query");
        }
        let stateFilter: "pending" | "decided" | "expired" | undefined;
        if (url.searchParams.has("state")) {
          const val = url.searchParams.get("state") ?? "";
          if (val !== "pending" && val !== "decided" && val !== "expired") {
            throw new QueueError("INVALID_INPUT", "state query parameter must be pending, decided, or expired");
          }
          stateFilter = val;
        }
        json(response, 200, new ProviderStore(host.store).listApprovals(stateFilter));
        return;
      }
      const runLogMatch = url.pathname.match(/^\/api\/runs\/([0-9a-f-]{36})\/logs$/);
      if (request.method === "GET" && runLogMatch && host.store) {
        const stream = url.searchParams.get("stream");
        if (stream !== "stdout" && stream !== "stderr") {
          json(response, 400, { error: "stream must be stdout or stderr" }); return;
        }
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const chunk = ensureRuns(host).runs.log(runLogMatch[1], stream, offset);
        json(response, 200, {
          bytes_base64: chunk.bytes.toString("base64"), next_offset: chunk.nextOffset,
          total: chunk.total, truncated: chunk.truncated,
          ...(chunk.materialsCleaned
            ? { materialsCleaned: true, cleanupNote: chunk.cleanupNote ?? "原运行材料已清理" }
            : {}),
        });
        return;
      }
      if (request.method !== "POST") { json(response, 405, { error: "read-only" }); return; }
      if (!sameOrigin(request, options)) { json(response, 403, { error: "origin rejected" }); return; }
      const data = await body(request);
      const runtimeState = getHostRuntime(host);
      if (url.pathname === "/api/workspace") {
        if (runtimeState.busyOperation) {
          json(response, 409, { error: `operation '${runtimeState.busyOperation}' is in progress`, code: "RESOURCE_BUSY" });
          return;
        }
        const root = typeof data.path === "string" ? data.path : "";
        if (!root) throw new Error("project path is required");
        if (host.store && resolve(host.store.root) !== resolve(root)) {
          if (
            ensureRuns(host).runs.active() ||
            ensureQueue(host).list().some((job) => job.state === "starting" || job.state === "running")
          ) {
            json(response, 409, { error: "an active run belongs to the current workspace", code: "ACTIVE_RUN" });
            return;
          }
          if (await readWriteLease(host.store)) {
            json(response, 409, { error: "a write lease is held in the current workspace", code: "LEASE_HELD" });
            return;
          }
        }
        const name = typeof data.name === "string" && data.name ? data.name : "Personal Agent 工作区";
        const prevStore = host.store;
        const nextStore = prevStore && resolve(prevStore.root) === resolve(root)
          ? prevStore
          : existsSync(join(resolve(root), ".personal-agent"))
            ? WorkspaceStore.open(root)
            : WorkspaceStore.initialize(root, name, [{ name: "Implementation", kind: "implementation" }]);
        if (prevStore && prevStore !== nextStore) {
          await host.queue?.close();
          await host.codex?.close();
          await host.runner?.close();
          prevStore.close();
          host.runs = undefined;
          host.runner = undefined;
          host.queue = undefined;
          host.codex = undefined;
        }
        host.store = nextStore;
        configureHostBackends(host);
        json(response, 201, {
          bound: true,
          workspace: host.store.info(),
          workspaceMode: host.store.workspaceMode,
          restoreId: host.store.restoreId,
          restoreInfo: host.store.restoreInfo,
          capabilities: buildCapabilities(host.store),
          workspaceBinding: getWorkspaceBinding(host),
        });
        return;
      }
      if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
      if (await handleQueuePost(host, url.pathname, data, response)) {
        return;
      }
      if (await handleCodexPost(host, url.pathname, data, response)) {
        return;
      }
      if (isBackupOrRestoreRoute(url.pathname)) {
        const expectedBinding = getWorkspaceBinding(host);
        if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
          json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
          return;
        }
        if (url.pathname === "/api/backups/verify") {
          const req = assertExactRequestFields(
            data,
            ["backupPath", "expectedProjectId", "expectedManifestHash"],
            "verifyBackup request",
          );
          const verified = verifyBackup({
            backupPath: req.backupPath as string,
            expectedProjectId: req.expectedProjectId as string,
            expectedManifestHash: req.expectedManifestHash as string,
          });
          json(response, 200, verified);
          return;
        }
        if (host.store.workspaceMode === "restored-read-only") {
          json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
          return;
        }
        if (runtimeState.busyOperation) {
          json(response, 409, { error: `operation '${runtimeState.busyOperation}' is in progress`, code: "RESOURCE_BUSY" });
          return;
        }
        runtimeState.busyOperation = url.pathname;
        try {
          if (url.pathname === "/api/backups/create") {
            const req = assertExactRequestFields(
              data,
              ["projectId", "operationId", "destinationRoot", "includeProjectPaths"],
              "createBackup request",
            );
            const created = await createBackup(host.store, {
              projectId: req.projectId as string,
              operationId: req.operationId as string,
              destinationRoot: req.destinationRoot as string,
              includeProjectPaths: req.includeProjectPaths as string[],
            });
            if (!bindingsEqual(getWorkspaceBinding(host), data.workspaceBinding)) {
              json(response, 409, { error: "bound workspace changed during backup", code: "WORKSPACE_CHANGED" });
              return;
            }
            json(response, 201, created);
            return;
          }
          if (url.pathname === "/api/backups/recover") {
            const req = assertExactRequestFields(
              data,
              ["projectId", "operationId", "destinationRoot"],
              "recoverBackup request",
            );
            const recovered = await recoverBackup(host.store, {
              projectId: req.projectId as string,
              operationId: req.operationId as string,
              destinationRoot: req.destinationRoot as string,
            });
            json(response, 200, recovered);
            return;
          }
          if (url.pathname === "/api/restores/create") {
            const req = assertExactRequestFields(
              data,
              ["operationId", "backupPath", "expectedProjectId", "expectedManifestHash", "targetRoot"],
              "restoreBackup request",
            );
            const restored = restoreBackup({
              operationId: req.operationId as string,
              backupPath: req.backupPath as string,
              expectedProjectId: req.expectedProjectId as string,
              expectedManifestHash: req.expectedManifestHash as string,
              targetRoot: req.targetRoot as string,
            });
            json(response, 201, restored);
            return;
          }
          if (url.pathname === "/api/restores/recover") {
            const req = assertExactRequestFields(
              data,
              ["operationId", "backupPath", "expectedProjectId", "expectedManifestHash", "targetRoot"],
              "recoverRestore request",
            );
            const recovered = recoverRestore({
              operationId: req.operationId as string,
              backupPath: req.backupPath as string,
              expectedProjectId: req.expectedProjectId as string,
              expectedManifestHash: req.expectedManifestHash as string,
              targetRoot: req.targetRoot as string,
            });
            json(response, 200, recovered);
            return;
          }
        } finally {
          runtimeState.busyOperation = null;
        }
      }
      if (url.pathname === "/api/storage/preview") {
        const preview = previewCleanup(host.store, data as { resourceIds: string[] });
        json(response, 200, preview);
        return;
      }
      if (host.store.workspaceMode === "restored-read-only") {
        json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
        return;
      }
      if (
        url.pathname === "/api/storage/release" ||
        url.pathname === "/api/storage/plan" ||
        url.pathname === "/api/storage/execute" ||
        url.pathname === "/api/storage/recover"
      ) {
        const expectedBinding = getWorkspaceBinding(host);
        if ("workspaceBinding" in data && !bindingsEqual(expectedBinding, data.workspaceBinding)) {
          json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
          return;
        }
        if (runtimeState.busyOperation) {
          json(response, 409, { error: `operation '${runtimeState.busyOperation}' is in progress`, code: "RESOURCE_BUSY" });
          return;
        }
        const manager = new SpaceManager(host.store, { lifecycle: host.lifecycle });
        runtimeState.busyOperation = url.pathname;
        try {
          if (url.pathname === "/api/storage/release") {
            const req = assertExactRequestFields(
              data,
              ["projectId", "operationId", "resourceId", "consumerId", "expectedLifecycleVersion"],
              "storage release request",
            );
            const updated = await manager.release({
              projectId: req.projectId as string,
              operationId: req.operationId as string,
              resourceId: req.resourceId as string,
              consumerId: req.consumerId as string,
              expectedLifecycleVersion: req.expectedLifecycleVersion as number,
            });
            if ("workspaceBinding" in data && !bindingsEqual(getWorkspaceBinding(host), data.workspaceBinding)) {
              json(response, 409, { error: "bound workspace changed during release", code: "WORKSPACE_CHANGED" });
              return;
            }
            json(response, 200, updated);
            return;
          }
          if (url.pathname === "/api/storage/plan") {
            const req = assertExactRequestFields(
              data,
              ["projectId", "operationId", "resourceIds"],
              "storage plan request",
            );
            const plan = await manager.plan({
              projectId: req.projectId as string,
              operationId: req.operationId as string,
              resourceIds: req.resourceIds as string[],
            });
            if ("workspaceBinding" in data && !bindingsEqual(getWorkspaceBinding(host), data.workspaceBinding)) {
              json(response, 409, { error: "bound workspace changed during planning", code: "WORKSPACE_CHANGED" });
              return;
            }
            json(response, 200, plan);
            return;
          }
          if (url.pathname === "/api/storage/execute") {
            const req = assertExactRequestFields(
              data,
              ["projectId", "operationId", "planId", "expectedPlanHash", "confirmed"],
              "storage execute request",
            );
            const result = await manager.execute({
              projectId: req.projectId as string,
              operationId: req.operationId as string,
              planId: req.planId as string,
              expectedPlanHash: req.expectedPlanHash as string,
              confirmed: req.confirmed as boolean,
            });
            if ("workspaceBinding" in data && !bindingsEqual(getWorkspaceBinding(host), data.workspaceBinding)) {
              json(response, 409, { error: "bound workspace changed during cleanup", code: "WORKSPACE_CHANGED" });
              return;
            }
            json(response, 200, result);
            return;
          }
          if (url.pathname === "/api/storage/recover") {
            const req = assertExactRequestFields(
              data,
              ["projectId", "operationId", "planId", "expectedPlanHash", "confirmed"],
              "storage recover request",
            );
            const result = await manager.recover({
              projectId: req.projectId as string,
              operationId: req.operationId as string,
              planId: req.planId as string,
              expectedPlanHash: req.expectedPlanHash as string,
              confirmed: req.confirmed as boolean,
            });
            if ("workspaceBinding" in data && !bindingsEqual(getWorkspaceBinding(host), data.workspaceBinding)) {
              json(response, 409, { error: "bound workspace changed during recovery", code: "WORKSPACE_CHANGED" });
              return;
            }
            json(response, 200, result);
            return;
          }
        } finally {
          runtimeState.busyOperation = null;
        }
      }
      if (url.pathname === "/api/candidates") {
        if ("beforeCommit" in data || "afterReadyMetadata" in data || "options" in data) {
          throw new WorkspaceError("INVALID_INPUT", "test hooks are not accepted over HTTP");
        }
        const candidate = await createCandidate(host.store, data as unknown as CandidateRequest);
        json(response, 201, candidate);
        return;
      }
      if (url.pathname === "/api/workspace/lease/acquire") {
        const lease = await acquireWriteLease(host.store, data as unknown as AcquireLeaseRequest);
        json(response, 201, lease);
        return;
      }
      if (url.pathname === "/api/workspace/lease/release") {
        const released = await releaseWriteLease(host.store, data as unknown as ReleaseLeaseRequest);
        json(response, 200, released);
        return;
      }
      if (url.pathname === "/api/roles") {
        json(response, 201, host.store.addRole({
          name: String(data.name ?? ""), kind: data.kind as "implementation" | "review" | "discussion",
          agentConfig: typeof data.agentConfig === "string" ? data.agentConfig : "none",
        }));
        return;
      }
      if (url.pathname === "/api/messages") {
        const attachments = attachmentBytes(data.attachments);
        const message = postMessage(host.store, {
          roleId: String(data.roleId ?? ""), author: String(data.author ?? ""),
          body: String(data.body ?? ""), audience: Array.isArray(data.audience) ? data.audience.map(String) : [],
          requestId: typeof data.requestId === "string" ? data.requestId : undefined,
          attachments,
        });
        json(response, 201, message);
        return;
      }
      if (url.pathname === "/api/tasks") {
        json(response, 201, draftTask(host.store, String(data.title ?? ""),
          typeof data.requestId === "string" ? data.requestId : undefined));
        return;
      }
      if (url.pathname === "/api/rounds") {
        json(response, 201, draftRound(host.store, String(data.taskId ?? ""), String(data.title ?? ""),
          typeof data.requestId === "string" ? data.requestId : undefined));
        return;
      }
      if (url.pathname === "/api/runs") {
      const runtime = ensureRuns(host);
      const runner = runtime.runner;
      const runRequest = parseRunRequest(data);
      const run = runtime.runs.create(runRequest);
      const started = run.state === "created" && runner ? runner.start(run) : run;
      json(response, 201, started);
      return;
    }
      const cancelMatch = url.pathname.match(/^\/api\/runs\/([0-9a-f-]{36})\/cancel$/);
      if (cancelMatch) {
        const runtime = ensureRuns(host);
        const run = runtime.runs.get(cancelMatch[1]);
        if (["succeeded", "failed", "cancelled", "timed_out"].includes(run.state)) {
          json(response, 200, run); return;
        }
        if (!runtime.runner || !runtime.runner.cancel(run.id)) {
          json(response, 409, { error: "run is not owned by this service instance" }); return;
        }
        json(response, 200, { ...run, state: "cancelled" });
        return;
      }
      json(response, 404, { error: "not found" });
    } catch (error) {
      if (
        error instanceof WorkspaceError ||
        error instanceof ResourceError ||
        error instanceof RoundSummaryError ||
        error instanceof SpaceManagerError ||
        error instanceof WorkspaceBackupError ||
        error instanceof WorkspaceRestoreError ||
        error instanceof QueueError ||
        error instanceof ReadOnlyRestoreError
      ) {
        json(response, statusForCode(error.code), { error: error.message, code: error.code });
        return;
      }
      json(response, 400, { error: error instanceof Error ? error.message : "request failed", code: "INVALID_INPUT" });
    }
  });
}

export function startServer(host: WorkspaceHost | WorkspaceStore, options: ServerOptions) {
  const effective: WorkspaceHost = host instanceof WorkspaceStore ? { store: host } : host;
  const server = createApp(effective, options);
  return new Promise<{ url: string; close: () => Promise<void> }>((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      resolveServer({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
