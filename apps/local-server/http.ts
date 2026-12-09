import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import {
  buildProjection,
  clearObservedSummaryFailure,
  isRoundVisibleToViewer,
  persistObservedSummaryFailure,
  readSummaryLocatorMetadata,
  type ObservedSummaryFailure,
} from "../../packages/graph/projection.ts";
import { CollaborationStore, validateAllowedJsonBody } from "../../packages/collaboration/collaboration-store.ts";
import { CollaborationError, type CollaborationOptions } from "../../packages/collaboration/contracts.ts";
import { DevelopmentLoopController } from "../../packages/collaboration/development-loop.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { CollaborationOrchestrator } from "../../packages/collaboration/orchestrator.ts";
import {
  ensureProjectDiscussionScope,
  getActiveProjectDiscussionScope,
  getMemberRuntimeSnapshot,
  onMemberConfigOrRoleChanged,
  prepareProjectMembers,
  rebuildMemberSession,
  type BackendProbeResult,
} from "../../packages/collaboration/member-sessions.ts";
import {
  AGY_BACKEND_ID,
  AgyBackend,
  type AgyBackendOptions,
  type AgyStatus,
} from "../../packages/execution/agy-backend.ts";
import {
  createDshQueueBackend,
  DSH_BACKEND_ID,
  DshBackend,
  type DshBackendOptions,
} from "../../packages/execution/dsh-backend.ts";
import {
  DEFAULT_MODEL_API_MAX_COST_USD,
  DEFAULT_MODEL_API_MAX_REQUESTS,
  MODEL_API_BACKEND_VERSION,
  ModelApiBackend,
  type ModelApiBackendOptions,
  resolveModelApiBaseUrl,
  resolveModelApiKey,
} from "../../packages/execution/model-api-backend.ts";
import {
  discoverCodexExecutableOnPath,
  maskApiKey,
  probeModelApiBackend,
  validateBaseUrl,
  type ModelApiProbeResult,
} from "../../packages/execution/backend-probe.ts";
import type { ModelApiBackendId } from "../../packages/execution/model-api-codecs.ts";
import {
  computeMemberConfigFingerprint,
  DEEPSEEK_API_BACKEND_ID,
  getBackendCapabilities,
  isRoleBackendConfigValid,
  OPENAI_API_BACKEND_ID,
  validateRoleBackendConfig,
} from "../../packages/execution/role-backends.ts";
import {
  buildOrReuseContextSnapshot,
  confirmKnowledge,
  createKnowledge,
  getContextDelivery,
  invalidateKnowledge,
  listContextDeliveries,
  listKnowledge,
  normalizeContextCursorQuery,
} from "../../packages/memory/context.ts";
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
  createCandidate,
  getCandidate,
  WorkspaceError,
  type CandidateRequest,
  type WorkspaceErrorCode,
} from "../../packages/workspace/candidates.ts";
import { buildCandidateDiffPreview } from "../../packages/workspace/candidate-diff.ts";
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
import type { HostLifecycle } from "./lifecycle.ts";
import { SseHub, type SseStateSnapshot } from "./sse.ts";

export interface WorkspaceHost {
  store: WorkspaceStore | null;
  hostLifecycle?: HostLifecycle;
  runs?: RunStore;
  runner?: LocalRunner;
  queue?: RunQueue;
  codex?: CodexBackend | null;
  codexConfig?: CodexBackendOptions | null;
  lifecycle?: LifecycleProvider;
  orchestrator?: CollaborationOrchestrator;
  developmentLoop?: DevelopmentLoopController;
  collaborationOptions?: CollaborationOptions;
  dsh?: DshBackend;
  dshConfig?: DshBackendOptions;
  agy?: AgyBackend | null;
  agyConfig?: AgyBackendOptions | null;
  openAiApi?: ModelApiBackend | null;
  openAiApiConfig?: Omit<ModelApiBackendOptions, "backendId"> | null;
  deepSeekApi?: ModelApiBackend | null;
  deepSeekApiConfig?: Omit<ModelApiBackendOptions, "backendId"> | null;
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
  summaryVerificationFailures: Map<string, ObservedSummaryFailure>;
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
      summaryVerificationFailures: new Map(),
    };
    hostRuntimeMap.set(host, state);
    if (host.store) {
      configureHostBackends(host);
    }
  } else if (state.boundStore !== host.store) {
    state.epoch += 1;
    state.instanceId = randomUUID();
    state.boundStore = host.store;
    state.summaryVerificationFailures.clear();
    if (host.store) {
      configureHostBackends(host);
    }
  }
  return state;
}

function resolveLifecycleProvider(host: WorkspaceHost): LifecycleProvider {
  if (host.lifecycle) return host.lifecycle;
  return ensureDevelopmentLoop(host).createLifecycleProvider();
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
  new CollaborationStore(host.store).reconcileOnOpen();
  try {
    ensureRuns(host);
    ensureQueue(host);
    ensureOrchestrator(host);
    ensureDevelopmentLoop(host);
  } catch {
    /* defer provider config errors to request handlers */
  }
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

function ensureDsh(host: WorkspaceHost): DshBackend {
  if (!host.store) throw new Error("bind a workspace first");
  if (host.dsh) return host.dsh;
  host.dsh = new DshBackend({
    dshHomeRoot: join(host.store.dataPath, "dsh-homes"),
    ...host.dshConfig,
  });
  return host.dsh;
}

function ensureAgy(host: WorkspaceHost): AgyBackend {
  if (host.agy) return host.agy;
  host.agy = new AgyBackend(host.store, host.agyConfig ?? {});
  return host.agy;
}

function deriveAgyStatus(host: WorkspaceHost): AgyStatus {
  const agy = ensureAgy(host);
  return agy.getStatus();
}

function ensureOpenAiApi(host: WorkspaceHost): ModelApiBackend | null {
  if (!host.store) return null;
  if (host.openAiApi) return host.openAiApi;
  host.openAiApi = new ModelApiBackend(host.store, {
    maxRequests: DEFAULT_MODEL_API_MAX_REQUESTS,
    maxCostUsd: DEFAULT_MODEL_API_MAX_COST_USD,
    ...(host.openAiApiConfig ?? {}),
    backendId: OPENAI_API_BACKEND_ID,
  });
  return host.openAiApi;
}

function ensureDeepSeekApi(host: WorkspaceHost): ModelApiBackend | null {
  if (!host.store) return null;
  if (host.deepSeekApi) return host.deepSeekApi;
  host.deepSeekApi = new ModelApiBackend(host.store, {
    maxRequests: DEFAULT_MODEL_API_MAX_REQUESTS,
    maxCostUsd: DEFAULT_MODEL_API_MAX_COST_USD,
    ...(host.deepSeekApiConfig ?? {}),
    backendId: DEEPSEEK_API_BACKEND_ID,
  });
  return host.deepSeekApi;
}

interface ModelApiCredentialSummary {
  configured: boolean;
  source: "runtime" | "env" | "none";
  maskedKey: string | null;
  baseUrl: string | null;
}

function getModelApiCredentialSummary(
  host: WorkspaceHost,
  backendId: ModelApiBackendId,
): ModelApiCredentialSummary {
  const cfg = backendId === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
  const runtimeKey = typeof cfg?.apiKey === "string" && cfg.apiKey.trim() ? cfg.apiKey.trim() : null;
  const env = cfg?.env ?? process.env;
  const envName = backendId === OPENAI_API_BACKEND_ID ? "OPENAI_API_KEY" : "DEEPSEEK_API_KEY";
  const envVal = typeof env[envName] === "string" && env[envName]!.trim() ? env[envName]!.trim() : null;
  const baseUrl = resolveModelApiBaseUrl(backendId, cfg ?? undefined);

  if (runtimeKey) {
    return {
      configured: true,
      source: "runtime",
      maskedKey: maskApiKey(runtimeKey),
      baseUrl,
    };
  }
  if (envVal) {
    return {
      configured: true,
      source: "env",
      maskedKey: maskApiKey(envVal),
      baseUrl,
    };
  }
  return {
    configured: false,
    source: "none",
    maskedKey: null,
    baseUrl,
  };
}

function getHostModelApiCredentials(host: WorkspaceHost): Record<ModelApiBackendId, ModelApiCredentialSummary> {
  return {
    "openai-api": getModelApiCredentialSummary(host, OPENAI_API_BACKEND_ID),
    "deepseek-api": getModelApiCredentialSummary(host, DEEPSEEK_API_BACKEND_ID),
  };
}

function refreshModelApiBackend(host: WorkspaceHost, backendId: ModelApiBackendId): void {
  if (backendId === OPENAI_API_BACKEND_ID) {
    host.openAiApi = null;
  } else {
    host.deepSeekApi = null;
  }
  if (!host.store) return;
  const nextBackend = backendId === OPENAI_API_BACKEND_ID ? ensureOpenAiApi(host) : ensureDeepSeekApi(host);
  if (!nextBackend) return;
  if (host.queue && host.queue.workspace === host.store) {
    host.queue.registerBackend(nextBackend);
  }
  if (host.developmentLoop && host.developmentLoop.store === host.store) {
    if (backendId === OPENAI_API_BACKEND_ID) {
      host.developmentLoop.openAiApiBackend = nextBackend;
    } else {
      host.developmentLoop.deepSeekApiBackend = nextBackend;
    }
  }
}

async function probeSingleBackend(
  host: WorkspaceHost,
  backendId: "codex-app-server" | "deepseek-harness" | "agy" | "openai-api" | "deepseek-api",
): Promise<ModelApiProbeResult> {
  const startedAt = Date.now();
  if (backendId === OPENAI_API_BACKEND_ID || backendId === DEEPSEEK_API_BACKEND_ID) {
    const cfg = backendId === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
    const apiKey = resolveModelApiKey(backendId, cfg ?? undefined);
    const baseUrl = resolveModelApiBaseUrl(backendId, cfg ?? undefined);
    return await probeModelApiBackend({
      backendId,
      apiKey,
      baseUrl,
      fetchImpl: cfg?.fetchImpl,
    });
  }
  if (backendId === DSH_BACKEND_ID) {
    const dshStatus = host.store ? ensureDsh(host).getStatus() : new DshBackend(host.dshConfig).getStatus();
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      ok: dshStatus.available,
      status: dshStatus.available ? "ready" : "unconfigured",
      latencyMs,
      ...(dshStatus.available ? { modelsCount: 1, sampleModels: ["deepseek-v4-flash"] } : {}),
      ...(dshStatus.available ? {} : { reason: dshStatus.reason ?? "DeepSeek Harness 不可用" }),
    };
  }
  if (backendId === AGY_BACKEND_ID) {
    try {
      const agyStatus = await ensureAgy(host).check(true);
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const modelIds = (agyStatus.models ?? []).map((m) => m.id);
      return {
        ok: agyStatus.available,
        status: agyStatus.available ? "ready" : "unconfigured",
        latencyMs,
        ...(agyStatus.available ? { modelsCount: modelIds.length, sampleModels: modelIds.slice(0, 8) } : {}),
        ...(agyStatus.available ? {} : { reason: agyStatus.reason ?? "AGY CLI 不可用" }),
      };
    } catch (err) {
      return {
        ok: false,
        status: "error",
        latencyMs: Math.max(0, Date.now() - startedAt),
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
  // codex-app-server
  if (host.store && host.store.workspaceMode !== "restored-read-only") {
    let codex = ensureCodex(host);
    if (!codex && host.codexConfig === undefined && !process.env.PA_CODEX_EXECUTABLE) {
      const discovered = await discoverCodexExecutableOnPath();
      if (!discovered) {
        return {
          ok: false,
          status: "unconfigured",
          latencyMs: Math.max(0, Date.now() - startedAt),
          reason: "未配置 Codex CLI，且未在 PATH 中发现 codex",
        };
      }
      if (!discovered.version) {
        return {
          ok: false,
          status: "error",
          latencyMs: Math.max(0, Date.now() - startedAt),
          reason: `发现 Codex CLI（${discovered.executable}），但无法读取版本号`,
        };
      }
      host.codex = createCodexBackend(host.store, {
        executable: discovered.executable,
        expectedVersion: discovered.version,
        model: process.env.PA_CODEX_MODEL?.trim() || "gpt-5.3-codex",
      });
      codex = host.codex;
    }
    if (!codex) {
      return {
        ok: false,
        status: "unconfigured",
        latencyMs: Math.max(0, Date.now() - startedAt),
        reason: "Codex 后端未配置",
      };
    }
    const st = await codex.check();
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const modelIds = (st.discoveredModels ?? []).map((m) => m.id);
    return {
      ok: st.status === "ready",
      status: st.status === "auth_required" ? "auth_error" : st.status,
      latencyMs,
      ...(st.status === "ready" ? { modelsCount: modelIds.length, sampleModels: modelIds.slice(0, 8) } : {}),
      ...(st.reason ? { reason: st.reason } : {}),
    };
  }
  const cfg = host.codexConfig ?? resolveCodexConfigFromEnv();
  if (!cfg) {
    const discovered = host.codexConfig === undefined ? await discoverCodexExecutableOnPath() : null;
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (discovered) {
      return {
        ok: false,
        status: "error",
        latencyMs,
        reason: `已在 PATH 中发现 Codex CLI（${discovered.executable}${discovered.version ? ` v${discovered.version}` : ""}），绑定可写工作区后可完成连接校验`,
      };
    }
    return {
      ok: false,
      status: "unconfigured",
      latencyMs,
      reason: "未配置 Codex CLI",
    };
  }
  return {
    ok: false,
    status: "error",
    latencyMs: Math.max(0, Date.now() - startedAt),
    reason: host.store?.workspaceMode === "restored-read-only" ? "只读恢复副本不支持 Codex 探测" : "请先绑定工作区后再探测 Codex",
  };
}

function hostCapabilities(host: WorkspaceHost) {
  const codexStatus = deriveCodexStatus(host);
  const dshStatus = host.store ? ensureDsh(host).getStatus() : new DshBackend(host.dshConfig).getStatus();
  const agyStatus = deriveAgyStatus(host);
  const discoveredCodexModels =
    codexStatus.status === "ready" ? (codexStatus.discoveredModels ?? []) : [];
  const openaiCred = Boolean(resolveModelApiKey(OPENAI_API_BACKEND_ID, host.openAiApiConfig ?? undefined));
  const deepseekCred = Boolean(resolveModelApiKey(DEEPSEEK_API_BACKEND_ID, host.deepSeekApiConfig ?? undefined));
  return getBackendCapabilities({
    codexVersion: codexStatus.cliVersion ?? codexStatus.backendVersion,
    codexAvailable: codexStatus.executableConfigured && codexStatus.status === "ready",
    codexDiscoveredModels: discoveredCodexModels,
    dshVersion: dshStatus.version,
    dshAvailable: dshStatus.available,
    agyVersion: agyStatus.cliVersion,
    agyAvailable: agyStatus.available,
    agyReason: agyStatus.reason,
    agyProvider: agyStatus.provider,
    agyModels: agyStatus.models,
    openaiApiCredentialConfigured: openaiCred,
    deepseekApiCredentialConfigured: deepseekCred,
  });
}

async function ensureCodexCapabilitiesDiscovered(host: WorkspaceHost): Promise<void> {
  if (!host.store || host.store.workspaceMode === "restored-read-only") return;
  const codex = ensureCodex(host);
  if (!codex) return;
  if (codex.getStatus().checkedAt === null) {
    await codex.check().catch(() => undefined);
  }
}

async function ensureAgyCapabilitiesDiscovered(host: WorkspaceHost): Promise<void> {
  if (!host.store || host.store.workspaceMode === "restored-read-only") return;
  if (!host.agyConfig?.executable && !process.env.PA_AGY_EXECUTABLE) return;
  const agy = ensureAgy(host);
  if (agy.getStatus().checkedAt === null) {
    await agy.check().catch(() => undefined);
  }
}

function ensureQueue(host: WorkspaceHost): RunQueue {
  if (!host.store) throw new Error("bind a workspace first");
  const codex = ensureCodex(host);
  const dsh = ensureDsh(host);
  const agy = ensureAgy(host);
  const openAiApi = ensureOpenAiApi(host);
  const deepSeekApi = ensureDeepSeekApi(host);
  const dshQueueBackend = createDshQueueBackend(host.store, dsh);
  if (!host.queue || host.queue.workspace !== host.store) {
    const backends = [
      createLocalDiagnosticBackend(host.store.root),
      dshQueueBackend,
      ...(codex ? [codex] : []),
      agy,
      ...(openAiApi ? [openAiApi] : []),
      ...(deepSeekApi ? [deepSeekApi] : []),
    ];
    host.queue = new RunQueue(host.store, { backends });
  }
  return host.queue;
}

function ensureOrchestrator(host: WorkspaceHost): CollaborationOrchestrator {
  if (!host.store) throw new Error("bind a workspace first");
  if (!host.orchestrator || host.orchestrator.store !== host.store) {
    if (host.orchestrator && host.orchestrator.store !== host.store) {
      void host.orchestrator.close().catch(() => undefined);
    }
    const queue = ensureQueue(host);
    const codex = ensureCodex(host);
    const dsh = ensureDsh(host);
    const agy = ensureAgy(host);
    host.orchestrator = new CollaborationOrchestrator(
      host.store,
      new CollaborationStore(host.store),
      queue,
      new ProviderStore(host.store),
      codex,
      host.collaborationOptions,
      dsh,
      agy,
    );
  }
  return host.orchestrator;
}

function ensureDevelopmentLoop(host: WorkspaceHost): DevelopmentLoopController {
  if (!host.store) throw new Error("bind a workspace first");
  if (!host.developmentLoop || host.developmentLoop.store !== host.store) {
    if (host.developmentLoop && host.developmentLoop.store !== host.store) {
      void host.developmentLoop.close().catch(() => undefined);
    }
    const queue = ensureQueue(host);
    const codex = ensureCodex(host);
    const dsh = ensureDsh(host);
    const agy = ensureAgy(host);
    const openAiApi = ensureOpenAiApi(host);
    const deepSeekApi = ensureDeepSeekApi(host);
    host.developmentLoop = new DevelopmentLoopController(
      host.store,
      new CollaborationStore(host.store),
      queue,
      new ProviderStore(host.store),
      codex,
      host.collaborationOptions,
      dsh,
      agy,
      openAiApi,
      deepSeekApi,
    );
  }
  return host.developmentLoop;
}

function parseOptionalViewerRoleId(host: WorkspaceHost, url: URL): string | undefined {
  const roleId = url.searchParams.get("roleId");
  if (roleId === null) return undefined;
  if (!roleId.trim() || !host.store?.hasRole(roleId)) {
    throw new CollaborationError("forbidden", "unknown role");
  }
  return roleId;
}

function parseJsonStringArrayQuery(raw: string | null, field: string): string[] | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CollaborationError("invalid_input", `${field} query parameter must be valid JSON array`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new CollaborationError("invalid_input", `${field} must be a JSON array of non-empty strings`);
  }
  return parsed.map((item) => String(item).trim());
}

async function handleCollaborationGet(
  host: WorkspaceHost,
  url: URL,
  response: ServerResponse,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/collaboration")) return false;
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }
  const collabStore = new CollaborationStore(host.store);

  if (url.pathname === "/api/collaboration/config") {
    json(response, 200, collabStore.getConfig());
    return true;
  }
  if (url.pathname === "/api/collaboration/members/runtime") {
    const bindingParam = url.searchParams.get("workspaceBinding");
    if (bindingParam !== null) {
      let parsedBinding: unknown;
      try {
        parsedBinding = JSON.parse(bindingParam);
      } catch {
        throw new CollaborationError("invalid_input", "workspaceBinding query parameter must be valid JSON");
      }
      if (!bindingsEqual(getWorkspaceBinding(host), parsedBinding)) {
        json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
        return true;
      }
    }
    json(response, 200, getMemberRuntimeSnapshot(host.store));
    return true;
  }
  if (url.pathname === "/api/collaboration/discussions") {
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    json(response, 200, collabStore.listDiscussions(viewerRoleId));
    return true;
  }
  const discMatch = url.pathname.match(/^\/api\/collaboration\/discussions\/([^/]+)$/);
  if (discMatch) {
    const id = decodePathParam(discMatch[1], "discussionId");
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    json(response, 200, collabStore.getDiscussion(id, viewerRoleId));
    return true;
  }
  if (url.pathname === "/api/collaboration/plans") {
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    json(response, 200, collabStore.listPlans(viewerRoleId));
    return true;
  }
  const handoffMatch = url.pathname.match(/^\/api\/collaboration\/plans\/([^/]+)\/handoff$/);
  if (handoffMatch) {
    const planId = decodePathParam(handoffMatch[1], "planId");
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    const versionParam = url.searchParams.get("version");
    const version = versionParam !== null ? Number(versionParam) : undefined;
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new CollaborationError("invalid_input", "version query parameter must be a positive integer");
    }
    json(response, 200, collabStore.getPlanHandoff(planId, version, viewerRoleId));
    return true;
  }
  const planMatch = url.pathname.match(/^\/api\/collaboration\/plans\/([^/]+)$/);
  if (planMatch) {
    const planId = decodePathParam(planMatch[1], "planId");
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    const versionParam = url.searchParams.get("version");
    const version = versionParam !== null ? Number(versionParam) : undefined;
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw new CollaborationError("invalid_input", "version query parameter must be a positive integer");
    }
    json(response, 200, collabStore.getPlan(planId, version, viewerRoleId));
    return true;
  }
  if (url.pathname === "/api/collaboration/context") {
    const roleId = url.searchParams.get("roleId") ?? "";
    const taskId = url.searchParams.get("taskId") ?? "";
    const roundId = url.searchParams.get("roundId") ?? "";
    const sourceIds = parseJsonStringArrayQuery(url.searchParams.get("sourceIds"), "sourceIds");
    const cursor = normalizeContextCursorQuery(url.searchParams.get("cursor"));
    const maxBytesRaw = url.searchParams.get("maxBytes");
    const maxBytes = maxBytesRaw !== null ? Number(maxBytesRaw) : undefined;
    if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 256)) {
      throw new CollaborationError("invalid_input", "maxBytes must be an integer >= 256");
    }
    const snapshot = buildOrReuseContextSnapshot(host.store, {
      roleId,
      taskId,
      roundId,
      sourceIds,
      cursor,
      maxBytes,
    });
    json(response, 200, snapshot);
    return true;
  }
  if (url.pathname === "/api/collaboration/context-deliveries") {
    const bindingParam = url.searchParams.get("workspaceBinding");
    if (bindingParam !== null && bindingParam.trim().length > 0) {
      let parsedBinding: unknown;
      try {
        parsedBinding = JSON.parse(bindingParam);
      } catch {
        throw new CollaborationError("invalid_input", "workspaceBinding query parameter must be valid JSON");
      }
      if (!bindingsEqual(getWorkspaceBinding(host), parsedBinding)) {
        json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
        return true;
      }
    }
    const roleIdRaw = url.searchParams.get("roleId");
    const roleId = roleIdRaw !== null && roleIdRaw.trim().length > 0 ? roleIdRaw.trim() : undefined;
    const taskIdRaw = url.searchParams.get("taskId");
    const taskId = taskIdRaw !== null && taskIdRaw.trim().length > 0 ? taskIdRaw.trim() : undefined;
    const roundIdRaw = url.searchParams.get("roundId");
    const roundId = roundIdRaw !== null && roundIdRaw.trim().length > 0 ? roundIdRaw.trim() : undefined;
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw !== null && limitRaw.trim().length > 0 ? Number(limitRaw) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new CollaborationError("invalid_input", "limit must be an integer between 1 and 50");
    }
    const result = listContextDeliveries(host.store, { roleId, taskId, roundId, limit });
    json(response, 200, {
      available: result.available,
      items: result.items,
      workspaceBinding: getWorkspaceBinding(host),
    });
    return true;
  }
  const deliveryMatch = url.pathname.match(/^\/api\/collaboration\/context-deliveries\/([^/]+)$/);
  if (deliveryMatch) {
    const bindingParam = url.searchParams.get("workspaceBinding");
    if (bindingParam !== null && bindingParam.trim().length > 0) {
      let parsedBinding: unknown;
      try {
        parsedBinding = JSON.parse(bindingParam);
      } catch {
        throw new CollaborationError("invalid_input", "workspaceBinding query parameter must be valid JSON");
      }
      if (!bindingsEqual(getWorkspaceBinding(host), parsedBinding)) {
        json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
        return true;
      }
    }
    const deliveryId = decodePathParam(deliveryMatch[1], "deliveryId");
    const roleIdRaw = url.searchParams.get("roleId") ?? url.searchParams.get("viewerRoleId");
    const viewerRoleId = roleIdRaw !== null && roleIdRaw.trim().length > 0 ? roleIdRaw.trim() : undefined;
    json(response, 200, getContextDelivery(host.store, deliveryId, viewerRoleId));
    return true;
  }
  if (url.pathname === "/api/collaboration/knowledge") {
    const viewerRoleId = parseOptionalViewerRoleId(host, url);
    json(response, 200, listKnowledge(host.store, viewerRoleId));
    return true;
  }
  return false;
}

async function handleCollaborationPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (!pathname.startsWith("/api/collaboration")) return false;
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }

  const bindingRequired =
    pathname === "/api/collaboration/config" ||
    pathname === "/api/collaboration/discussions" ||
    pathname === "/api/collaboration/plans" ||
    pathname.endsWith("/versions") ||
    pathname.endsWith("/review") ||
    pathname.endsWith("/decision");
  if ("workspaceBinding" in data || bindingRequired) {
    const expectedBinding = getWorkspaceBinding(host);
    if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
      json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
      return true;
    }
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  const collabStore = new CollaborationStore(host.store);

  if (pathname === "/api/collaboration/config") {
    const body = validateAllowedJsonBody(
      data,
      [
        "workspaceBinding",
        "expectedRevision",
        "requestId",
        "implementationRoleId",
        "reviewRoleId",
        "discussionRoleId",
        "backendConfigVersion",
      ],
      "collaboration config",
    );
    const saved = collabStore.setConfig({
      expectedRevision: body.expectedRevision as number,
      requestId: body.requestId as string,
      implementationRoleId: body.implementationRoleId as string | null,
      reviewRoleId: body.reviewRoleId as string | null,
      discussionRoleId: body.discussionRoleId as string | null | undefined,
      backendConfigVersion: body.backendConfigVersion as string | undefined,
    });
    json(response, 200, saved);
    return true;
  }

  if (pathname === "/api/collaboration/members/prepare") {
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision"],
      "prepare project members",
    );
    const probeBackend = async (backend: string): Promise<BackendProbeResult> => {
      if (backend === CODEX_BACKEND_ID) {
        await ensureCodexCapabilitiesDiscovered(host);
        const st = deriveCodexStatus(host);
        return st.executableConfigured
          ? { available: true }
          : { available: false, reason: "codex-app-server executable is not configured" };
      }
      if (backend === DSH_BACKEND_ID) {
        const st = ensureDsh(host).getStatus();
        return st.available
          ? { available: true }
          : { available: false, reason: "deepseek-harness is unavailable" };
      }
      if (backend === AGY_BACKEND_ID) {
        await ensureAgyCapabilitiesDiscovered(host);
        const st = deriveAgyStatus(host);
        return st.available
          ? { available: true }
          : { available: false, reason: st.reason ?? "agy is unavailable" };
      }
      if (backend === OPENAI_API_BACKEND_ID || backend === DEEPSEEK_API_BACKEND_ID) {
        const cfg = backend === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
        return resolveModelApiKey(backend, cfg ?? undefined)
          ? { available: true }
          : { available: false, reason: `missing API key credential for ${backend}` };
      }
      return { available: false, reason: `unsupported backend '${backend}'` };
    };
    const snapshot = await prepareProjectMembers(host.store, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      capabilities: () => hostCapabilities(host),
      probeBackend,
    });
    json(response, 200, snapshot);
    return true;
  }

  const memberRebuildMatch = pathname.match(/^\/api\/collaboration\/members\/([^/]+)\/rebuild$/);
  if (memberRebuildMatch) {
    const targetRoleId = decodePathParam(memberRebuildMatch[1], "roleId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedGeneration", "expectedConfigVersion"],
      "rebuild member session",
    );
    const probeBackend = async (backend: string): Promise<BackendProbeResult> => {
      if (backend === CODEX_BACKEND_ID) {
        await ensureCodexCapabilitiesDiscovered(host);
        const st = deriveCodexStatus(host);
        return st.executableConfigured
          ? { available: true }
          : { available: false, reason: "codex-app-server executable is not configured" };
      }
      if (backend === DSH_BACKEND_ID) {
        const st = ensureDsh(host).getStatus();
        return st.available
          ? { available: true }
          : { available: false, reason: "deepseek-harness is unavailable" };
      }
      if (backend === AGY_BACKEND_ID) {
        await ensureAgyCapabilitiesDiscovered(host);
        const st = deriveAgyStatus(host);
        return st.available
          ? { available: true }
          : { available: false, reason: st.reason ?? "agy is unavailable" };
      }
      if (backend === OPENAI_API_BACKEND_ID || backend === DEEPSEEK_API_BACKEND_ID) {
        const cfg = backend === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
        return resolveModelApiKey(backend, cfg ?? undefined)
          ? { available: true }
          : { available: false, reason: `missing API key credential for ${backend}` };
      }
      return { available: false, reason: `unsupported backend '${backend}'` };
    };
    const result = await rebuildMemberSession(host.store, {
      roleId: targetRoleId,
      requestId: body.requestId as string,
      expectedGeneration: body.expectedGeneration as number,
      expectedConfigVersion: body.expectedConfigVersion as number,
      capabilities: () => hostCapabilities(host),
      probeBackend,
    });
    json(response, 200, result);
    return true;
  }

  if (pathname === "/api/collaboration/discussions") {
    const body = validateAllowedJsonBody(
      data,
      [
        "workspaceBinding",
        "requestId",
        "messageId",
        "taskId",
        "roundId",
        "candidateId",
        "participantRoleIds",
        "visibility",
        "maxTurns",
        "timeoutMs",
        "totalTimeMs",
      ],
      "create discussion",
    );
    const created = await collabStore.createDiscussion({
      requestId: body.requestId as string,
      messageId: body.messageId as string,
      taskId: body.taskId as string,
      roundId: body.roundId as string,
      candidateId: body.candidateId as string,
      participantRoleIds: body.participantRoleIds as string[],
      visibility: body.visibility as string[] | undefined,
      maxTurns: body.maxTurns as number | undefined,
      timeoutMs: body.timeoutMs as number | undefined,
      totalTimeMs: body.totalTimeMs as number | undefined,
    });
    json(response, 201, created);
    return true;
  }

  const discStartMatch = pathname.match(/^\/api\/collaboration\/discussions\/([^/]+)\/start$/);
  if (discStartMatch) {
    const id = decodePathParam(discStartMatch[1], "discussionId");
    const body = validateAllowedJsonBody(data, ["workspaceBinding", "expectedRevision", "requestId"], "start discussion");
    const orchestrator = ensureOrchestrator(host);
    json(
      response,
      200,
      orchestrator.startDiscussion(id, {
        expectedRevision: body.expectedRevision as number,
        requestId: body.requestId as string,
      }),
    );
    return true;
  }

  const discResumeMatch = pathname.match(/^\/api\/collaboration\/discussions\/([^/]+)\/resume$/);
  if (discResumeMatch) {
    const id = decodePathParam(discResumeMatch[1], "discussionId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "expectedRevision", "requestId", "rebuildSession"],
      "resume discussion",
    );
    const orchestrator = ensureOrchestrator(host);
    json(
      response,
      200,
      orchestrator.resumeDiscussion(id, {
        expectedRevision: body.expectedRevision as number,
        requestId: body.requestId as string,
        rebuildSession: Boolean(body.rebuildSession),
      }),
    );
    return true;
  }

  const discCancelMatch = pathname.match(/^\/api\/collaboration\/discussions\/([^/]+)\/cancel$/);
  if (discCancelMatch) {
    const id = decodePathParam(discCancelMatch[1], "discussionId");
    const body = validateAllowedJsonBody(data, ["workspaceBinding", "expectedRevision", "requestId"], "cancel discussion");
    const orchestrator = ensureOrchestrator(host);
    json(
      response,
      200,
      await orchestrator.cancelDiscussion(id, {
        expectedRevision: body.expectedRevision as number,
        requestId: body.requestId as string,
      }),
    );
    return true;
  }

  if (pathname === "/api/collaboration/plans") {
    const body = validateAllowedJsonBody(
      data,
      [
        "workspaceBinding",
        "requestId",
        "taskId",
        "roundId",
        "candidateId",
        "title",
        "body",
        "paths",
        "inputs",
        "acceptance",
        "budget",
        "visibility",
      ],
      "create plan",
    );
    const created = await collabStore.createPlan({
      requestId: body.requestId as string,
      taskId: body.taskId as string,
      roundId: body.roundId as string,
      candidateId: body.candidateId as string,
      title: body.title as string,
      body: body.body as string,
      paths: body.paths as string[],
      inputs: body.inputs as string[] | undefined,
      acceptance: body.acceptance as string[],
      budget: body.budget,
      visibility: body.visibility as string[] | undefined,
    });
    json(response, 201, created);
    return true;
  }

  const planVerMatch = pathname.match(/^\/api\/collaboration\/plans\/([^/]+)\/versions$/);
  if (planVerMatch) {
    const planId = decodePathParam(planVerMatch[1], "planId");
    const body = validateAllowedJsonBody(
      data,
      [
        "workspaceBinding",
        "expectedVersion",
        "requestId",
        "taskId",
        "roundId",
        "candidateId",
        "title",
        "body",
        "paths",
        "inputs",
        "acceptance",
        "budget",
        "visibility",
      ],
      "create plan version",
    );
    const created = await collabStore.createPlanVersion(planId, {
      expectedVersion: body.expectedVersion as number,
      requestId: body.requestId as string,
      taskId: body.taskId as string,
      roundId: body.roundId as string,
      candidateId: body.candidateId as string,
      title: body.title as string,
      body: body.body as string,
      paths: body.paths as string[],
      inputs: body.inputs as string[] | undefined,
      acceptance: body.acceptance as string[],
      budget: body.budget,
      visibility: body.visibility as string[] | undefined,
    });
    json(response, 201, created);
    return true;
  }

  const planReviewMatch = pathname.match(/^\/api\/collaboration\/plans\/([^/]+)\/review$/);
  if (planReviewMatch) {
    const planId = decodePathParam(planReviewMatch[1], "planId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "version", "fingerprint", "maxTurns", "timeoutMs", "totalTimeMs"],
      "review plan",
    );
    const orchestrator = ensureOrchestrator(host);
    const updated = await orchestrator.reviewPlan(planId, {
      requestId: body.requestId as string,
      version: body.version as number,
      fingerprint: body.fingerprint as string,
      maxTurns: body.maxTurns as number | undefined,
      timeoutMs: body.timeoutMs as number | undefined,
      totalTimeMs: body.totalTimeMs as number | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  const planDecisionMatch = pathname.match(/^\/api\/collaboration\/plans\/([^/]+)\/decision$/);
  if (planDecisionMatch) {
    const planId = decodePathParam(planDecisionMatch[1], "planId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "version", "fingerprint", "expectedRevision", "decision", "reason", "viewerRoleId"],
      "decide plan",
    );
    const updated = collabStore.decidePlan(planId, {
      requestId: body.requestId as string,
      version: body.version as number,
      fingerprint: body.fingerprint as string,
      expectedRevision: body.expectedRevision as number,
      decision: body.decision as "approve" | "reject",
      reason: body.reason as string | null | undefined,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  if (pathname === "/api/collaboration/knowledge") {
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "text", "sourceRefs", "visibility", "requestId"],
      "create knowledge",
    );
    const created = createKnowledge(host.store, {
      text: body.text as string,
      sourceRefs: body.sourceRefs as never,
      visibility: body.visibility as string[] | undefined,
      requestId: body.requestId as string,
    });
    json(response, 201, created);
    return true;
  }

  const knConfirmMatch = pathname.match(/^\/api\/collaboration\/knowledge\/([^/]+)\/confirm$/);
  if (knConfirmMatch) {
    const id = decodePathParam(knConfirmMatch[1], "knowledgeId");
    const body = validateAllowedJsonBody(data, ["workspaceBinding", "expectedVersion", "requestId"], "confirm knowledge");
    json(
      response,
      200,
      confirmKnowledge(host.store, id, {
        expectedVersion: body.expectedVersion as number,
        requestId: body.requestId as string,
      }),
    );
    return true;
  }

  const knInvalidateMatch = pathname.match(/^\/api\/collaboration\/knowledge\/([^/]+)\/invalidate$/);
  if (knInvalidateMatch) {
    const id = decodePathParam(knInvalidateMatch[1], "knowledgeId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "expectedVersion", "requestId", "reason"],
      "invalidate knowledge",
    );
    json(
      response,
      200,
      invalidateKnowledge(host.store, id, {
        expectedVersion: body.expectedVersion as number,
        requestId: body.requestId as string,
        reason: body.reason as string,
      }),
    );
    return true;
  }

  return false;
}

async function handleDevelopmentGet(
  host: WorkspaceHost,
  url: URL,
  response: ServerResponse,
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/development")) return false;
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }
  const devLoop = ensureDevelopmentLoop(host);
  await devLoop.waitForShortMutations();
  const viewerRoleId = parseOptionalViewerRoleId(host, url);

  if (url.pathname === "/api/development/rounds") {
    json(response, 200, devLoop.listRounds(viewerRoleId));
    return true;
  }
  const roundMatch = url.pathname.match(/^\/api\/development\/rounds\/([^/]+)$/);
  if (roundMatch) {
    const id = decodePathParam(roundMatch[1], "developmentRoundId");
    json(response, 200, devLoop.getRound(id, viewerRoleId));
    return true;
  }
  return false;
}

async function handleDevelopmentPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (!pathname.startsWith("/api/development")) return false;
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }

  const expectedBinding = getWorkspaceBinding(host);
  if (!bindingsEqual(expectedBinding, data.workspaceBinding)) {
    json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
    return true;
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  const devLoop = ensureDevelopmentLoop(host);

  if (pathname === "/api/development/rounds") {
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "planId", "version", "fingerprint", "commands", "viewerRoleId"],
      "freeze development round",
    );
    const { round, created } = await devLoop.freezeRound({
      requestId: body.requestId as string,
      planId: body.planId as string,
      version: body.version as number,
      fingerprint: body.fingerprint as string,
      commands: body.commands,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, created ? 201 : 200, round);
    return true;
  }

  const dispatchMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/dispatch$/);
  if (dispatchMatch) {
    const id = decodePathParam(dispatchMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "viewerRoleId"],
      "dispatch development round",
    );
    const updated = await devLoop.dispatchRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  const submitMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/submit$/);
  if (submitMatch) {
    const id = decodePathParam(submitMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "report", "viewerRoleId"],
      "submit development round",
    );
    const updated = await devLoop.submitRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      report: body.report,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  const verifyMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/verify$/);
  if (verifyMatch) {
    const id = decodePathParam(verifyMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "viewerRoleId"],
      "verify development round",
    );
    const updated = await devLoop.verifyRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, updated);
    return true;
  }

  const retryMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/retry$/);
  if (retryMatch) {
    const id = decodePathParam(retryMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "viewerRoleId"],
      "retry development round",
    );
    const created = await devLoop.retryRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, created);
    return true;
  }

  const applyMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/apply$/);
  if (applyMatch) {
    const id = decodePathParam(applyMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "confirmed", "viewerRoleId"],
      "apply development round",
    );
    const applied = await devLoop.applyRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      confirmed: body.confirmed,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, applied);
    return true;
  }

  const closeMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/close$/);
  if (closeMatch) {
    const id = decodePathParam(closeMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "confirmed", "viewerRoleId"],
      "close development round",
    );
    const closed = await devLoop.closeRound(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      confirmed: body.confirmed,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, closed);
    return true;
  }

  const recoverCloseMatch = pathname.match(/^\/api\/development\/rounds\/([^/]+)\/close\/recover$/);
  if (recoverCloseMatch) {
    const id = decodePathParam(recoverCloseMatch[1], "developmentRoundId");
    const body = validateAllowedJsonBody(
      data,
      ["workspaceBinding", "requestId", "expectedRevision", "manifestHash", "confirmed", "viewerRoleId"],
      "recover development round closure",
    );
    const recovered = await devLoop.recoverRoundClosure(id, {
      requestId: body.requestId as string,
      expectedRevision: body.expectedRevision as number,
      manifestHash: body.manifestHash as string,
      confirmed: body.confirmed,
      viewerRoleId: body.viewerRoleId as string | undefined,
    });
    json(response, 200, recovered);
    return true;
  }

  return false;
}

function deriveCodexStatus(host: WorkspaceHost): CodexStatus {
  if (!host.store) {
    return unconfiguredCodexStatus();
  }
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
  const dshStatus = ensureDsh(host).getStatus();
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
  const capabilities = hostCapabilities(host);
  return roles.map((role) => {
    const configCheck = isRoleBackendConfigValid(role, capabilities);
    const configFields = {
      configValid: configCheck.valid,
      configReason: configCheck.reason ?? null,
    };
    if (role.backend === DSH_BACKEND_ID || role.agentConfig === DSH_BACKEND_ID) {
      const providerStatus = !dshStatus.available
        ? ("unconfigured" as const)
        : activeRoleIds.has(role.id)
          ? ("running" as const)
          : ("ready" as const);
      return { ...role, ...configFields, providerStatus };
    }
    if (role.agentConfig !== CODEX_BACKEND_ID && role.agentConfig !== "codex" && role.backend !== CODEX_BACKEND_ID) {
      return { ...role, ...configFields };
    }
    const providerStatus = !codexStatus.executableConfigured
      ? ("unconfigured" as const)
      : activeRoleIds.has(role.id)
        ? ("running" as const)
        : codexStatus.status;
    return {
      ...role,
      ...configFields,
      providerStatus,
    };
  });
}

async function dispatchChatMentions(
  host: WorkspaceHost,
  message: { id: string; audience?: string[]; mentions: string[]; requestId?: string | null },
): Promise<Record<string, unknown>> {
  if (!host.store) {
    return { status: "blocked", code: "UNBOUND_WORKSPACE", reason: "bind a workspace first" };
  }
  const persisted = host.store.db
    .prepare("SELECT * FROM message_dispatches WHERE message_id = ? AND project_id = ?")
    .get(message.id, host.store.projectId) as Record<string, unknown> | undefined;
  if (persisted) {
    return {
      status: String(persisted.status),
      ...(persisted.mode ? { mode: String(persisted.mode) } : {}),
      ...(persisted.code ? { code: String(persisted.code) } : {}),
      ...(persisted.reason ? { reason: String(persisted.reason) } : {}),
      messageId: String(persisted.message_id),
      ...(persisted.discussion_id ? { discussionId: String(persisted.discussion_id) } : {}),
      ...(persisted.candidate_id ? { candidateId: String(persisted.candidate_id) } : {}),
      targets: JSON.parse(String(persisted.targets_json ?? "[]")) as unknown[],
    };
  }
  const uniqueMentions = Array.from(new Set(message.mentions));
  if (uniqueMentions.length > 2) {
    return {
      status: "blocked",
      code: "TOO_MANY_MENTIONS",
      reason: "bounded chat dispatch supports at most 2 @mentions per message",
    };
  }

  await ensureCodexCapabilitiesDiscovered(host);
  await ensureAgyCapabilitiesDiscovered(host);
  const rolesById = new Map(host.store.listRoles().map((r) => [r.id, r]));
  const capabilities = hostCapabilities(host);
  const codexStatus = deriveCodexStatus(host);
  const dshStatus = ensureDsh(host).getStatus();
  const agyStatus = deriveAgyStatus(host);

  const targets: Array<{
    roleId: string;
    backend: string;
    provider: string | null;
    model: string | null;
    effort: string | null;
    configVersion: number;
    memberConfigFingerprint: string;
    memberGeneration?: number;
  }> = [];

  for (const targetRoleId of uniqueMentions) {
    const role = rolesById.get(targetRoleId);
    if (!role) {
      return {
        status: "blocked",
        code: "UNKNOWN_ROLE",
        reason: `mentioned role '${targetRoleId}' does not exist`,
      };
    }
    const effectiveBackend = role.backend || role.agentConfig || "none";
    if (effectiveBackend === "none") {
      return {
        status: "blocked",
        code: "PREREQUISITE_MISSING",
        reason: `role '${role.id}' has no execution backend configured`,
      };
    }
    const cfgCheck = isRoleBackendConfigValid(role, capabilities);
    if (!cfgCheck.valid) {
      return {
        status: "blocked",
        code: "INVALID_ROLE_CONFIG",
        reason: `role '${role.id}' has invalid backend config: ${cfgCheck.reason ?? "invalid"}`,
      };
    }
    if (effectiveBackend === CODEX_BACKEND_ID && !codexStatus.executableConfigured) {
      return {
        status: "blocked",
        code: "BACKEND_UNAVAILABLE",
        reason: `codex-app-server executable is not configured for role '${role.id}'`,
      };
    }
    if (effectiveBackend === DSH_BACKEND_ID && !dshStatus.available) {
      return {
        status: "blocked",
        code: "BACKEND_UNAVAILABLE",
        reason: `deepseek-harness is unavailable for role '${role.id}'`,
      };
    }
    if (effectiveBackend === AGY_BACKEND_ID && !agyStatus.available) {
      return {
        status: "blocked",
        code: "BACKEND_UNAVAILABLE",
        reason: agyStatus.reason ?? `agy is unavailable for role '${role.id}'`,
      };
    }

    const normalizedCfg = validateRoleBackendConfig(role, capabilities);
    const memberRuntime = getMemberRuntimeSnapshot(host.store).members.find((m) => m.roleId === role.id);
    targets.push({
      roleId: role.id,
      backend: normalizedCfg.backend,
      provider: normalizedCfg.provider,
      model: normalizedCfg.model,
      effort: normalizedCfg.effort,
      configVersion: normalizedCfg.configVersion,
      memberConfigFingerprint: computeMemberConfigFingerprint(normalizedCfg),
      memberGeneration: memberRuntime && memberRuntime.generation > 0 ? memberRuntime.generation : 1,
    });
  }

  const isModelApiTarget = targets.some(
    (t) => t.backend === OPENAI_API_BACKEND_ID || t.backend === DEEPSEEK_API_BACKEND_ID,
  );
  if (isModelApiTarget) {
    const readyCandidates = listWorkspaceCandidates(host.store).filter((c) => c.state === "ready" && !c.materialsCleaned);
    const candidate = readyCandidates.at(-1);
    if (!candidate) {
      return {
        status: "blocked",
        code: "MISSING_CANDIDATE",
        reason: "no ready candidate in workspace; create a task, round, and candidate before dispatching @mentions",
      };
    }
    for (const target of targets) {
      if (target.backend === OPENAI_API_BACKEND_ID || target.backend === DEEPSEEK_API_BACKEND_ID) {
        const cfg = target.backend === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
        if (!resolveModelApiKey(target.backend, cfg ?? undefined)) {
          return {
            status: "blocked",
            code: "BACKEND_UNAVAILABLE",
            reason: `missing API key credential for ${target.backend} (role '${target.roleId}'); 0 outbound requests sent`,
          };
        }
      }
    }
    const queue = ensureQueue(host);
    const providerStore = new ProviderStore(host.store);
    const msgRow = host.store.db.prepare("SELECT body FROM messages WHERE id = ?").get(message.id) as
      | { body?: string }
      | undefined;
    const promptBody = msgRow?.body ?? "";
    const jobs: string[] = [];
    for (const target of targets) {
      const { request } = await providerStore.createAgentRequest({
        requestId: `chat-mention-req:${message.id}:${target.roleId}`,
        taskId: candidate.taskId,
        roundId: candidate.roundId,
        roleId: target.roleId,
        candidateId: candidate.candidateId,
        sessionId: null,
        prompt: promptBody,
        backend: target.backend,
        provider: target.provider,
        model: target.model ?? "unknown",
        effort: target.effort,
        memberConfigVersion: target.configVersion,
        memberConfigFingerprint: target.memberConfigFingerprint,
        purpose: "execute",
        visibility: Array.from(new Set([...uniqueMentions, ...(message.audience ?? [])])),
      });
      const job = queue.submit({
        taskId: candidate.taskId,
        roundId: candidate.roundId,
        backend: target.backend,
        backendVersion: MODEL_API_BACKEND_VERSION,
        requestId: `chat-mention-job:${message.id}:${target.roleId}`,
        agentRequestId: request.id,
      });
      jobs.push(job.id);
      void queue.startNext().catch(() => undefined);
    }
    const mode = uniqueMentions.length === 1 ? "single_mention" : "bounded_discussion";
    host.store.db.prepare(
      "INSERT OR IGNORE INTO message_dispatches (" +
      "message_id, project_id, request_id, status, mode, code, reason, discussion_id, candidate_id, targets_json, created_at" +
      ") VALUES (?, ?, ?, 'dispatched', ?, NULL, NULL, NULL, ?, ?, ?)",
    ).run(
      message.id,
      host.store.projectId,
      message.requestId ?? null,
      mode,
      candidate.candidateId,
      JSON.stringify(targets),
      new Date().toISOString(),
    );
    return {
      status: "dispatched",
      mode,
      candidateId: candidate.candidateId,
      jobIds: jobs,
      targets,
    };
  }

  // P3-T04: Route normal project group chat @mentions through the dedicated read-only system_project_discussion scope
  // instead of implicitly picking the last ready development candidate.
  const discussionScope =
    getActiveProjectDiscussionScope(host.store) ?? (await ensureProjectDiscussionScope(host.store));
  const candidate = {
    taskId: discussionScope.taskId,
    roundId: discussionScope.roundId,
    candidateId: discussionScope.candidateId,
  };

  try {
    const orch = ensureOrchestrator(host);
    const discussion = await orch.collabStore.createDiscussion({
      requestId: `chat-mention-disc:${message.id}`,
      messageId: message.id,
      taskId: candidate.taskId,
      roundId: candidate.roundId,
      candidateId: candidate.candidateId,
      participantRoleIds: uniqueMentions,
      participantConfigs: targets,
      visibility: Array.from(new Set([...uniqueMentions, ...(message.audience ?? [])])),
      maxTurns: uniqueMentions.length,
    });

    if (discussion.state === "prepared") {
      orch.startDiscussion(discussion.id, {
        expectedRevision: discussion.revision,
        requestId: `chat-mention-start:${message.id}`,
      });
    }

    const mode = uniqueMentions.length === 1 ? "single_mention" : "bounded_discussion";
    host.store.db.prepare(
      "INSERT OR IGNORE INTO message_dispatches (" +
      "message_id, project_id, request_id, status, mode, code, reason, discussion_id, candidate_id, targets_json, created_at" +
      ") VALUES (?, ?, ?, 'dispatched', ?, NULL, NULL, ?, ?, ?, ?)",
    ).run(
      message.id,
      host.store.projectId,
      message.requestId ?? null,
      mode,
      discussion.id,
      candidate.candidateId,
      JSON.stringify(targets),
      new Date().toISOString(),
    );

    return {
      status: "dispatched",
      mode,
      messageId: message.id,
      discussionId: discussion.id,
      candidateId: candidate.candidateId,
      targets,
    };
  } catch (err) {
    return {
      status: "blocked",
      code: "DISPATCH_PREREQUISITE_ERROR",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function listWorkspaceCandidates(store: WorkspaceStore): Array<{
  candidateId: string;
  taskId: string;
  roundId: string;
  state: string;
  sourcePath: string;
  inputHashes?: Array<{ path: string; hash: string }>;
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
    inputHashes?: Array<{ path: string; hash: string }>;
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
        let inputHashes: Array<{ path: string; hash: string }> | undefined;
        if (!cleanedIds.has(parsed.candidateId)) {
          const basePath = join(store.dataPath, "workspaces", parsed.candidateId, "baseline.json");
          if (existsSync(basePath)) {
            const baseJson = JSON.parse(readFileSync(basePath, "utf8")) as {
              entries?: Array<{ path?: string; sha256?: string }>;
            };
            if (Array.isArray(baseJson.entries)) {
              inputHashes = baseJson.entries
                .filter((e): e is { path: string; sha256: string } => typeof e.path === "string" && typeof e.sha256 === "string")
                .map((e) => ({ path: e.path, hash: e.sha256 }));
            }
          }
        }
        out.push({
          candidateId: parsed.candidateId,
          taskId: parsed.taskId,
          roundId: parsed.roundId,
          state: parsed.state,
          sourcePath:
            typeof parsed.sourcePath === "string"
              ? parsed.sourcePath
              : join(store.dataPath, "workspaces", parsed.candidateId, "source"),
          ...(inputHashes ? { inputHashes } : {}),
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

const serverSseHubMap = new WeakMap<ReturnType<typeof createHttpServer>, SseHub>();

function readSseStateSnapshot(host: WorkspaceHost): SseStateSnapshot | null {
  const store = host.store;
  if (!store) return null;
  const pid = store.projectId;
  const row = store.db.prepare(`
    SELECT
      (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') || ':' || COALESCE(SUM(last_sequence), 0) || ':' || COALESCE(SUM(CASE WHEN state IN ('starting','running') THEN 1 ELSE 0 END), 0) FROM run_queue_jobs WHERE project_id = ?) AS q_jobs,
      (SELECT COALESCE(SUM(CASE WHEN state IN ('starting','running') THEN 1 ELSE 0 END), 0) FROM run_queue_jobs WHERE project_id = ?) AS active_jobs,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(COALESCE(decided_at, expired_at, created_at)), '') FROM agent_approvals WHERE project_id = ?) AS approvals,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(COALESCE(closed_at, created_at)), '') FROM agent_sessions WHERE project_id = ?) AS sessions,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(COALESCE(ended_at, started_at, created_at)), '') || ':' || COALESCE(SUM(CASE WHEN state IN ('created','starting','running') THEN 1 ELSE 0 END), 0) FROM runs WHERE project_id = ?) AS runs,
      (SELECT COALESCE(SUM(CASE WHEN state IN ('created','starting','running') THEN 1 ELSE 0 END), 0) FROM runs WHERE project_id = ?) AS active_runs,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(created_at), '') FROM messages WHERE project_id = ?) AS msgs,
      (SELECT COUNT(*) || ':' || COALESCE(SUM(revision), 0) || ':' || COALESCE(MAX(updated_at), '') FROM collaboration_discussions WHERE project_id = ?) AS discs,
      (SELECT COALESCE(SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END), 0) FROM collaboration_discussions WHERE project_id = ?) AS active_discs,
      (SELECT COUNT(*) || ':' || COALESCE(SUM(revision), 0) || ':' || COALESCE(MAX(updated_at), '') FROM collaboration_plans WHERE project_id = ?) AS plans,
      (SELECT COALESCE(SUM(CASE WHEN state = 'review_pending' THEN 1 ELSE 0 END), 0) FROM collaboration_plans WHERE project_id = ?) AS active_plans,
      (SELECT COUNT(*) || ':' || COALESCE(SUM(revision), 0) || ':' || COALESCE(MAX(updated_at), '') FROM development_rounds WHERE project_id = ?) AS dev_rounds,
      (SELECT COALESCE(SUM(CASE WHEN state IN ('dispatched','running','verifying','applying') THEN 1 ELSE 0 END), 0) FROM development_rounds WHERE project_id = ?) AS active_dev,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), '') FROM collaboration_steps WHERE project_id = ?) AS steps
  `).get(pid, pid, pid, pid, pid, pid, pid, pid, pid, pid, pid, pid, pid, pid) as Record<string, unknown> | undefined;
  if (!row) return null;
  const hasActiveWork =
    Number(row.active_jobs ?? 0) > 0 ||
    Number(row.active_runs ?? 0) > 0 ||
    Number(row.active_discs ?? 0) > 0 ||
    Number(row.active_plans ?? 0) > 0 ||
    Number(row.active_dev ?? 0) > 0;
  const queueFingerprint = `${String(row.q_jobs ?? "")}|${String(row.approvals ?? "")}|${String(row.sessions ?? "")}`;
  const stateFingerprint = `${queueFingerprint}|${String(row.runs ?? "")}|${String(row.msgs ?? "")}|${String(row.discs ?? "")}|${String(row.plans ?? "")}|${String(row.dev_rounds ?? "")}|${String(row.steps ?? "")}`;
  return { hasActiveWork, queueFingerprint, stateFingerprint };
}

export function createApp(host: WorkspaceHost, options: ServerOptions) {
  configureHostBackends(host);
  const staticRoot = options.staticDir ?? resolve("apps/web/dist");
  const sseHub = new SseHub({
    getSnapshot: () => readSseStateSnapshot(host),
  });
  const server = createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
        const target = normalize(join(staticRoot, url.pathname === "/" ? "index.html" : url.pathname.slice(1)));
        if (!target.startsWith(normalize(staticRoot)) || !serveStatic(target, response)) {
          json(response, 404, { error: "not found" });
        }
        return;
      }
      if (
        isNewCodexRoute(url.pathname) ||
        url.pathname.startsWith("/api/collaboration") ||
        url.pathname.startsWith("/api/development")
      ) {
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
      if (request.method === "GET" && url.pathname === "/api/events") {
        if (request.headers.origin !== undefined && !sameOrigin(request, options)) {
          json(response, 403, { error: "origin rejected", code: "FORBIDDEN" });
          return;
        }
        const localPort = request.socket?.localPort;
        if (!options.origin && localPort && request.headers.host && request.headers.host !== `127.0.0.1:${localPort}`) {
          json(response, 403, { error: "host rejected", code: "FORBIDDEN" });
          return;
        }
        if (host.hostLifecycle?.isStoppingOrStopped()) {
          json(response, 503, { error: "service is shutting down", code: "SERVICE_STOPPING" });
          return;
        }
        sseHub.addClient(request, response);
        return;
      }
      if (
        request.method === "POST" ||
        request.method === "PUT" ||
        request.method === "PATCH" ||
        request.method === "DELETE"
      ) {
        response.on("finish", () => {
          if (response.statusCode >= 200 && response.statusCode < 300) {
            if (url.pathname === "/api/storage/preview" || url.pathname === "/api/backups/verify") {
              return;
            }
            if (
              url.pathname === "/api/queue" ||
              url.pathname.startsWith("/api/queue/") ||
              url.pathname.startsWith("/api/agent-approvals") ||
              url.pathname.startsWith("/api/agent-sessions")
            ) {
              sseHub.emitQueueChanged(url.pathname);
            }
            sseHub.emitStateChanged(url.pathname);
          }
        });
      }
      if (request.method === "GET" && url.pathname === "/api/lifecycle") {
        json(
          response,
          200,
          host.hostLifecycle?.getState() ?? { phase: "running", error: null, activity: { busy: false, reasons: [] } },
        );
        return;
      }
      if (request.method !== "GET" && host.hostLifecycle?.isStoppingOrStopped()) {
        json(response, 503, { error: "service is shutting down", code: "SERVICE_STOPPING" });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/backends/capabilities") {
        await ensureCodexCapabilitiesDiscovered(host);
        await ensureAgyCapabilitiesDiscovered(host);
        json(response, 200, { backends: hostCapabilities(host) });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/backends/credentials") {
        if (request.headers.origin !== undefined && !sameOrigin(request, options)) {
          json(response, 403, { error: "origin rejected", code: "FORBIDDEN" });
          return;
        }
        const localPort = request.socket?.localPort;
        if (!options.origin && localPort && request.headers.host && request.headers.host !== `127.0.0.1:${localPort}`) {
          json(response, 403, { error: "host rejected", code: "FORBIDDEN" });
          return;
        }
        json(response, 200, { credentials: getHostModelApiCredentials(host) });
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
            hostLifecycle: host.hostLifecycle?.getState() ?? null,
          });
          return;
        }
        const roleId = url.searchParams.get("roleId") ?? undefined;
        if (roleId && !host.store.hasRole(roleId)) {
          json(response, 403, { error: "unknown role" }); return;
        }
        await ensureDevelopmentLoop(host).waitForShortMutations();
        const provider = new ProviderStore(host.store);
        const collabStore = new CollaborationStore(host.store);
        const codexStatus = deriveCodexStatus(host);
        const visibleAgentRequests = provider.listAgentRequests(roleId);
        const visibleReqIds = new Set(visibleAgentRequests.map((r) => r.id));
        const allQueueJobs = ensureQueue(host).list();
        const hiddenRunIds = new Set<string>();
        const visibleQueueJobs = roleId
          ? allQueueJobs.filter((j) => {
              if (j.agentRequestId && !visibleReqIds.has(j.agentRequestId)) {
                if (j.runId) hiddenRunIds.add(j.runId);
                return false;
              }
              return true;
            })
          : allQueueJobs;
        const visibleRuns = roleId
          ? ensureRuns(host).runs.list().filter((r) => !hiddenRunIds.has(r.id))
          : ensureRuns(host).runs.list();
        const runtimeState = getHostRuntime(host);
        const observedSummaryFailures = new Map<string, ObservedSummaryFailure>();
        for (const [key, failure] of runtimeState.summaryVerificationFailures.entries()) {
          if (failure.projectId !== host.store.projectId) continue;
          const currentMeta = readSummaryLocatorMetadata(host.store, failure.roundId);
          if (
            currentMeta &&
            currentMeta.version === failure.locatorVersion &&
            currentMeta.contentHash === failure.locatorContentHash
          ) {
            observedSummaryFailures.set(failure.roundId, failure);
          } else {
            runtimeState.summaryVerificationFailures.delete(key);
          }
        }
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
          graph: buildProjection(host.store, { viewerRoleId: roleId, observedSummaryFailures }),
          runs: visibleRuns,
          queue: visibleQueueJobs,
          queueAcknowledgedIds: visibleQueueJobs
            .filter((j) => j.state === "interrupted_unknown" && ensureQueue(host).isUnknownAcknowledged(j.id))
            .map((j) => j.id),
          codexStatus,
          agyStatus: deriveAgyStatus(host),
          agentRequests: visibleAgentRequests,
          agentSessions: provider.listSessions(undefined, roleId),
          agentApprovals: provider.listApprovals(undefined, roleId),
          collaboration: {
            config: collabStore.getConfig(),
            discussions: collabStore.listDiscussions(roleId),
            plans: collabStore.listPlans(roleId),
            knowledge: listKnowledge(host.store, roleId),
            developmentRounds: ensureDevelopmentLoop(host).listRounds(roleId),
          },
          developmentRounds: ensureDevelopmentLoop(host).listRounds(roleId),
          spaceOperations: new SpaceManager(host.store, { lifecycle: resolveLifecycleProvider(host) }).listOperations(),
          hostLifecycle: host.hostLifecycle?.getState() ?? null,
        });
        return;
      }
      if (request.method === "GET" && (await handleCollaborationGet(host, url, response))) {
        return;
      }
      if (request.method === "GET" && (await handleDevelopmentGet(host, url, response))) {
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
        const snapshot = await new SpaceManager(host.store, { lifecycle: resolveLifecycleProvider(host) }).inspect();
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
        json(response, 200, new SpaceManager(host.store, { lifecycle: resolveLifecycleProvider(host) }).getOperation(decodedOpId));
        return;
      }
      const roundSummaryMatch = url.pathname.match(/^\/api\/rounds\/([^/]+)\/summary$/);
      if (request.method === "GET" && roundSummaryMatch) {
        const searchKeys = Array.from(url.searchParams.keys());
        if (searchKeys.some((k) => k !== "roleId")) {
          throw new RoundSummaryError("INVALID_INPUT", "GET /api/rounds/:roundId/summary only accepts optional roleId query parameter");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        const roleId = url.searchParams.get("roleId") ?? undefined;
        if (roleId && !host.store.hasRole(roleId)) {
          json(response, 403, { error: "unknown role" }); return;
        }
        let decodedRoundId: string;
        try {
          decodedRoundId = decodeURIComponent(roundSummaryMatch[1]);
        } catch {
          throw new RoundSummaryError("INVALID_INPUT", "malformed round id");
        }
        if (!isRoundVisibleToViewer(host.store, decodedRoundId, roleId)) {
          json(response, 403, { error: "round summary is not visible to this role", code: "FORBIDDEN" });
          return;
        }
        const runtimeState = getHostRuntime(host);
        const failureKey = `${host.store.projectId}:${decodedRoundId}`;
        let summaryRes;
        try {
          summaryRes = new RoundSummaryStore(host.store).getSummary(decodedRoundId);
          runtimeState.summaryVerificationFailures.delete(failureKey);
          clearObservedSummaryFailure(host.store, decodedRoundId);
        } catch (err) {
          if (err instanceof RoundSummaryError) {
            const shouldRecordFailure =
              err.code !== "RECOVERY_REQUIRED" &&
              err.code !== "RESOURCE_BUSY" &&
              err.code !== "INVALID_INPUT";
            const failureStatus: ObservedSummaryFailure["status"] =
              err.code === "NOT_FOUND" || /file is missing/i.test(err.message)
                ? "missing"
                : /content\s*hash mismatch/i.test(err.message)
                  ? "tampered"
                  : "identity_mismatch";
            let failurePersisted = false;
            if (shouldRecordFailure) {
              const locatorMeta = readSummaryLocatorMetadata(host.store, decodedRoundId);
              if (locatorMeta) {
                const failureRecord: ObservedSummaryFailure = {
                  projectId: host.store.projectId,
                  roundId: decodedRoundId,
                  locatorVersion: locatorMeta.version,
                  locatorContentHash: locatorMeta.contentHash,
                  status: failureStatus,
                  reason: err.message,
                };
                runtimeState.summaryVerificationFailures.set(failureKey, failureRecord);
                failurePersisted = persistObservedSummaryFailure(host.store, failureRecord);
              }
            }
            json(response, statusForCode(err.code), {
              error: err.message,
              code: err.code,
              summaryStatus: failureStatus,
              failurePersisted,
            });
            return;
          }
          throw err;
        }
        if (roleId) {
          json(response, 200, {
            locator: {
              projectId: summaryRes.locator.projectId,
              taskId: summaryRes.locator.taskId,
              roundId: summaryRes.locator.roundId,
              version: summaryRes.locator.version,
              contentHash: summaryRes.locator.contentHash,
              result: summaryRes.locator.result,
              lastOperationId: summaryRes.locator.lastOperationId,
              requestFingerprint: summaryRes.locator.requestFingerprint,
            },
            markdown: summaryRes.markdown,
          });
          return;
        }
        json(response, 200, summaryRes);
        return;
      }
      const candidateDiffMatch = url.pathname.match(/^\/api\/candidates\/([^/]+)\/diff$/);
      if (request.method === "GET" && candidateDiffMatch) {
        if (request.headers.origin !== undefined && !sameOrigin(request, options)) {
          json(response, 403, { error: "origin rejected", code: "FORBIDDEN" });
          return;
        }
        const localPort = request.socket?.localPort;
        if (!options.origin && localPort && request.headers.host && request.headers.host !== `127.0.0.1:${localPort}`) {
          json(response, 403, { error: "host rejected", code: "FORBIDDEN" });
          return;
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        let decodedId: string;
        try {
          decodedId = decodeURIComponent(candidateDiffMatch[1]);
        } catch {
          throw new WorkspaceError("INVALID_INPUT", "malformed candidate id");
        }
        json(response, 200, await buildCandidateDiffPreview(host.store, decodedId));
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
      if (request.method === "GET" && url.pathname === "/api/providers/agy") {
        if (url.search.length > 0) {
          throw new QueueError("INVALID_INPUT", "GET /api/providers/agy does not accept query parameters");
        }
        if (!host.store) { json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" }); return; }
        await ensureAgyCapabilitiesDiscovered(host);
        json(response, 200, deriveAgyStatus(host));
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
      const deleteCredMatch = url.pathname.match(/^\/api\/backends\/credentials\/([^/]+)$/);
      if (request.method === "DELETE" && deleteCredMatch) {
        if (!sameOrigin(request, options)) {
          json(response, 403, { error: "origin rejected", code: "FORBIDDEN" });
          return;
        }
        const targetBackend = decodePathParam(deleteCredMatch[1], "backend");
        if (targetBackend !== OPENAI_API_BACKEND_ID && targetBackend !== DEEPSEEK_API_BACKEND_ID) {
          json(response, 400, { error: `unsupported credential backend '${targetBackend}'`, code: "INVALID_INPUT" });
          return;
        }
        if (targetBackend === OPENAI_API_BACKEND_ID) {
          const prev = { ...(host.openAiApiConfig ?? {}) };
          delete prev.apiKey;
          delete prev.baseUrl;
          host.openAiApiConfig = prev;
        } else {
          const prev = { ...(host.deepSeekApiConfig ?? {}) };
          delete prev.apiKey;
          delete prev.baseUrl;
          host.deepSeekApiConfig = prev;
        }
        refreshModelApiBackend(host, targetBackend);
        json(response, 200, {
          credentials: getHostModelApiCredentials(host),
          backends: hostCapabilities(host),
        });
        return;
      }
      if (request.method !== "POST") { json(response, 405, { error: "read-only" }); return; }
      if (
        !url.pathname.startsWith("/api/collaboration") &&
        !url.pathname.startsWith("/api/development") &&
        !sameOrigin(request, options)
      ) {
        json(response, 403, { error: "origin rejected" });
        return;
      }
      const data = await body(request);
      if (url.pathname === "/api/backends/credentials") {
        const rawBackend = typeof data.backend === "string" ? data.backend.trim() : "";
        if (rawBackend !== OPENAI_API_BACKEND_ID && rawBackend !== DEEPSEEK_API_BACKEND_ID) {
          json(response, 400, { error: "backend must be 'openai-api' or 'deepseek-api'", code: "INVALID_INPUT" });
          return;
        }
        const hasApiKey = "apiKey" in data && data.apiKey !== undefined;
        const hasBaseUrl = "baseUrl" in data && data.baseUrl !== undefined;
        if (!hasApiKey && !hasBaseUrl) {
          json(response, 400, { error: "apiKey or baseUrl must be provided", code: "INVALID_INPUT" });
          return;
        }
        let nextApiKey: string | undefined;
        if (hasApiKey) {
          if (typeof data.apiKey !== "string") {
            json(response, 400, { error: "apiKey must be a string", code: "INVALID_INPUT" });
            return;
          }
          const trimmedKey = data.apiKey.trim();
          if (!trimmedKey && !hasBaseUrl) {
            json(response, 400, { error: "apiKey cannot be empty", code: "INVALID_INPUT" });
            return;
          }
          if (trimmedKey) {
            nextApiKey = trimmedKey;
          }
        }
        let validatedBaseUrl: string | null | undefined;
        if (hasBaseUrl) {
          const check = validateBaseUrl(data.baseUrl as string | null | undefined);
          if (!check.ok) {
            json(response, 400, { error: check.reason ?? "invalid baseUrl", code: "INVALID_INPUT" });
            return;
          }
          validatedBaseUrl = check.value;
        }
        const existingCfg =
          rawBackend === OPENAI_API_BACKEND_ID
            ? { ...(host.openAiApiConfig ?? {}) }
            : { ...(host.deepSeekApiConfig ?? {}) };
        if (nextApiKey !== undefined) {
          existingCfg.apiKey = nextApiKey;
        }
        if (hasBaseUrl) {
          if (validatedBaseUrl === null) {
            delete existingCfg.baseUrl;
          } else {
            existingCfg.baseUrl = validatedBaseUrl;
          }
        }
        if (rawBackend === OPENAI_API_BACKEND_ID) {
          host.openAiApiConfig = existingCfg;
        } else {
          host.deepSeekApiConfig = existingCfg;
        }
        refreshModelApiBackend(host, rawBackend);
        json(response, 200, {
          credentials: getHostModelApiCredentials(host),
          backends: hostCapabilities(host),
        });
        return;
      }
      if (url.pathname === "/api/backends/probe") {
        const rawTarget = data.backend === undefined ? "all" : typeof data.backend === "string" ? data.backend.trim() : "";
        const allTargets = [
          CODEX_BACKEND_ID,
          DSH_BACKEND_ID,
          AGY_BACKEND_ID,
          OPENAI_API_BACKEND_ID,
          DEEPSEEK_API_BACKEND_ID,
        ] as const;
        type ProbeTarget = (typeof allTargets)[number];
        let targets: readonly ProbeTarget[];
        if (rawTarget === "all") {
          targets = allTargets;
        } else if ((allTargets as readonly string[]).includes(rawTarget)) {
          targets = [rawTarget as ProbeTarget];
        } else {
          json(response, 400, { error: `unsupported probe backend '${rawTarget}'`, code: "INVALID_INPUT" });
          return;
        }
        const entries = await Promise.all(
          targets.map(async (id) => [id, await probeSingleBackend(host, id)] as const),
        );
        const results: Record<string, ModelApiProbeResult> = {};
        for (const [id, result] of entries) {
          results[id] = result;
        }
        json(response, 200, {
          results,
          backends: hostCapabilities(host),
        });
        return;
      }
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
          await host.developmentLoop?.close();
          await host.orchestrator?.close();
          await host.queue?.close();
          await host.codex?.close();
          await host.agy?.close();
          await host.runner?.close();
          prevStore.close();
          host.developmentLoop = undefined;
          host.orchestrator = undefined;
          host.runs = undefined;
          host.runner = undefined;
          host.queue = undefined;
          host.codex = undefined;
          host.agy = undefined;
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
      if (await handleCollaborationPost(host, url.pathname, data, response)) {
        return;
      }
      if (await handleDevelopmentPost(host, url.pathname, data, response)) {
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
        const manager = new SpaceManager(host.store, { lifecycle: resolveLifecycleProvider(host) });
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
      if (url.pathname === "/api/providers/agy/check") {
        assertExactRequestFields(data, [], "agy check request");
        const agyStatus = await ensureAgy(host).check(true);
        json(response, 200, { agyStatus, backends: hostCapabilities(host) });
        return;
      }
      if (url.pathname === "/api/providers/agy/config") {
        assertExactRequestFields(data, ["executable"], "agy config request");
        const execVal = data.executable === null ? null : typeof data.executable === "string" ? data.executable.trim() || null : undefined;
        if (execVal === undefined) {
          json(response, 400, { error: "executable must be a string or null" });
          return;
        }
        host.agyConfig = { ...(host.agyConfig ?? {}), executable: execVal };
        const agyStatus = ensureAgy(host).setExecutable(execVal);
        json(response, 200, { agyStatus, backends: hostCapabilities(host) });
        return;
      }
      if (url.pathname === "/api/roles") {
        if ((data.backend ?? data.agentConfig) === CODEX_BACKEND_ID) {
          await ensureCodexCapabilitiesDiscovered(host);
        } else if ((data.backend ?? data.agentConfig) === AGY_BACKEND_ID) {
          await ensureAgyCapabilitiesDiscovered(host);
        }
        let validated: ReturnType<typeof validateRoleBackendConfig>;
        try {
          validated = validateRoleBackendConfig(
            {
              backend: typeof data.backend === "string" ? data.backend : undefined,
              agentConfig: typeof data.agentConfig === "string" ? data.agentConfig : undefined,
              provider: typeof data.provider === "string" || data.provider === null ? data.provider : undefined,
              model: typeof data.model === "string" || data.model === null ? data.model : undefined,
              effort: typeof data.effort === "string" || data.effort === null ? data.effort : undefined,
            },
            hostCapabilities(host),
          );
        } catch (err) {
          json(response, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
        json(response, 201, host.store.addRole({
          name: String(data.name ?? ""),
          kind: data.kind as "implementation" | "review" | "discussion",
          agentConfig: validated.backend === "none" ? "none" : validated.backend,
          backend: validated.backend,
          provider: validated.provider,
          model: validated.model,
          effort: validated.effort,
          configVersion: validated.configVersion,
        }));
        return;
      }
      const roleConfigMatch = url.pathname.match(/^\/api\/roles\/([^/]+)\/config$/);
      if (roleConfigMatch) {
        const targetRoleId = decodePathParam(roleConfigMatch[1], "roleId");
        if ((data.backend ?? data.agentConfig) === CODEX_BACKEND_ID) {
          await ensureCodexCapabilitiesDiscovered(host);
        } else if ((data.backend ?? data.agentConfig) === AGY_BACKEND_ID) {
          await ensureAgyCapabilitiesDiscovered(host);
        }
        let validated: ReturnType<typeof validateRoleBackendConfig>;
        try {
          validated = validateRoleBackendConfig(
            {
              backend: typeof data.backend === "string" ? data.backend : undefined,
              agentConfig: typeof data.agentConfig === "string" ? data.agentConfig : undefined,
              provider: typeof data.provider === "string" || data.provider === null ? data.provider : undefined,
              model: typeof data.model === "string" || data.model === null ? data.model : undefined,
              effort: typeof data.effort === "string" || data.effort === null ? data.effort : undefined,
            },
            hostCapabilities(host),
          );
        } catch (err) {
          json(response, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
        const updated = host.store.updateRoleConfig(targetRoleId, {
          name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : undefined,
          backend: validated.backend,
          provider: validated.provider,
          model: validated.model,
          effort: validated.effort,
        });
        onMemberConfigOrRoleChanged(host.store, targetRoleId, "updated");
        json(response, 200, updated);
        return;
      }
      if (url.pathname === "/api/messages") {
        const attachments = attachmentBytes(data.attachments);
        const author = String(data.author ?? "");
        const message = postMessage(host.store, {
          roleId: String(data.roleId ?? ""),
          author,
          body: String(data.body ?? ""),
          audience: Array.isArray(data.audience) ? data.audience.map(String) : [],
          mentions: data.mentions as string[] | undefined,
          requestId: typeof data.requestId === "string" ? data.requestId : undefined,
          attachments,
        });
        if (author.trim().toLowerCase() === "user" && message.mentions.length > 0) {
          const dispatch = await dispatchChatMentions(host, message);
          json(response, 201, { ...message, dispatch });
          return;
        }
        json(response, 201, message);
        return;
      }
      if (url.pathname === "/api/tasks") {
        const dependsOnTaskIds =
          data.dependsOnTaskIds === undefined
            ? undefined
            : Array.isArray(data.dependsOnTaskIds)
              ? (data.dependsOnTaskIds as string[])
              : (() => {
                  throw new WorkspaceError("INVALID_INPUT", "dependsOnTaskIds must be an array of task IDs");
                })();
        json(
          response,
          201,
          draftTask(
            host.store,
            String(data.title ?? ""),
            typeof data.requestId === "string" ? data.requestId : undefined,
            dependsOnTaskIds,
          ),
        );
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
      if (error instanceof CollaborationError) {
        json(response, error.status, { error: error.message, code: error.code });
        return;
      }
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
  serverSseHubMap.set(server, sseHub);
  server.on("close", () => {
    sseHub.close();
  });
  return server;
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
        close: async () => {
          serverSseHubMap.get(server)?.close();
          await effective.developmentLoop?.close();
          effective.developmentLoop = undefined;
          await effective.orchestrator?.close();
          effective.orchestrator = undefined;
          await effective.queue?.close();
          await new Promise<void>((done) => {
            server.close(() => done());
            server.closeIdleConnections?.();
          });
        },
      });
    });
  });
}
