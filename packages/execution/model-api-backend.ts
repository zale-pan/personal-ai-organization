import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { canonicalJson, sha256Hex } from "../collaboration/contracts.ts";
import { getCandidate } from "../workspace/candidates.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import {
  killProcessTree,
  QueueError,
  type Backend,
  type BackendContext,
  type BackendHandle,
  type BackendResult,
} from "./backend.ts";
import {
  buildDeepSeekChatRequest,
  buildOpenAiResponsesRequest,
  type ModelApiBackendId,
  parseDeepSeekChatPayload,
  parseOpenAiResponsesPayload,
  resolveModelApiEndpoint,
} from "./model-api-codecs.ts";
import {
  type ApprovedModelApiCommand,
  executeModelApiToolCall,
  type FrozenWriteSpec,
  getModelApiToolDefinitions,
} from "./model-api-tools.ts";
import { ProviderStore, type AgentRequestRecord } from "./provider-store.ts";
import { DEEPSEEK_API_PROVIDER, OPENAI_API_PROVIDER } from "./role-backends.ts";

export const MODEL_API_BACKEND_VERSION = "1.0.0";
export const DEFAULT_MODEL_API_TURN_TIMEOUT_MS = 180_000;
export const DEFAULT_MODEL_API_MAX_TOOL_STEPS = 8;
export const DEFAULT_MODEL_API_MAX_INPUT_TOKENS = 4096;
export const DEFAULT_MODEL_API_MAX_OUTPUT_TOKENS = 1024;
export const DEFAULT_MODEL_API_MAX_REQUESTS = 3;
export const DEFAULT_MODEL_API_MAX_COST_USD = 0.1;

export interface ModelApiPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

const MODEL_API_PRICING: Record<ModelApiBackendId, Record<string, ModelApiPricing>> = {
  "openai-api": {
    "gpt-5-mini-2025-08-07": { inputPerMillionUsd: 0.25, outputPerMillionUsd: 2.0 },
    "gpt-5-mini": { inputPerMillionUsd: 0.25, outputPerMillionUsd: 2.0 },
    "gpt-5-nano-2025-08-07": { inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.4 },
    "gpt-5-nano": { inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.4 },
    "gpt-5-2025-08-07": { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0 },
    "gpt-5": { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0 },
  },
  "deepseek-api": {
    "deepseek-flash": { inputPerMillionUsd: 0.3, outputPerMillionUsd: 1.2 },
    "deepseek-chat": { inputPerMillionUsd: 0.3, outputPerMillionUsd: 1.2 },
  },
};

export function resolveModelApiPricing(backendId: ModelApiBackendId, model: string): ModelApiPricing | null {
  const key = model.trim().toLowerCase();
  return MODEL_API_PRICING[backendId]?.[key] ?? null;
}

export function computeModelApiCostUsd(
  pricing: ModelApiPricing,
  inputTokens: number,
  outputTokens: number,
): number {
  return (inputTokens * pricing.inputPerMillionUsd + outputTokens * pricing.outputPerMillionUsd) / 1_000_000;
}

export interface ModelApiBackendOptions {
  backendId: ModelApiBackendId;
  apiKey?: string | null;
  baseUrl?: string | null;
  env?: NodeJS.ProcessEnv;
  maxToolSteps?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxRequests?: number;
  maxCostUsd?: number;
  authorizationId?: string;
  turnTimeoutMs?: number;
  allowedCommands?: ApprovedModelApiCommand[];
  allowedWriteSpecs?: FrozenWriteSpec[] | null;
  fetchImpl?: typeof fetch;
  onCheckpoint?: (
    stage: "after_tools_committed" | "after_send_start",
    info: { stepIndex: number; callRowId?: string },
  ) => void | Promise<void>;
}

export function resolveModelApiKey(
  backendId: ModelApiBackendId,
  options?: Pick<ModelApiBackendOptions, "apiKey" | "env">,
): string | null {
  if (typeof options?.apiKey === "string" && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  const env = options?.env ?? process.env;
  const envName = backendId === "openai-api" ? "OPENAI_API_KEY" : "DEEPSEEK_API_KEY";
  const val = env[envName];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

export function resolveModelApiBaseUrl(
  backendId: ModelApiBackendId,
  options?: Pick<ModelApiBackendOptions, "baseUrl" | "env">,
): string | null {
  // An explicit reset selected the official endpoint. Never pick up an
  // inherited custom destination for its newly supplied credential.
  if (options?.baseUrl === null) return null;
  if (typeof options?.baseUrl === "string" && options.baseUrl.trim()) {
    return options.baseUrl.trim();
  }
  const env = options?.env ?? process.env;
  const envName = backendId === "openai-api" ? "OPENAI_API_BASE_URL" : "DEEPSEEK_API_BASE_URL";
  const val = env[envName];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function sanitizeErrorText(raw: string, apiKey: string | null): string {
  let out = raw.slice(0, 512);
  if (apiKey) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  return out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
}

const READ_ONLY_CHAT = Symbol("read-only model discussion");

export class ModelApiBackend implements Backend {
  readonly id: ModelApiBackendId;
  readonly version = MODEL_API_BACKEND_VERSION;
  private readonly store: WorkspaceStore;
  private readonly options: ModelApiBackendOptions;
  private readonly activeCancels = new Map<string, () => Promise<{ confirmed: boolean }>>();

  constructor(store: WorkspaceStore, options: ModelApiBackendOptions) {
    this.store = store;
    this.id = options.backendId;
    this.options = options;
  }

  isCredentialConfigured(): boolean {
    return Boolean(resolveModelApiKey(this.id, this.options));
  }

  // Only the built-in transport and read tools may start without an OS
  // monitor. Never rely on a registry ID or on readOnly alone: a frozen
  // development manifest can also grant command execution.
  static readOnlyChatContext(backend: Backend, store: WorkspaceStore, context: BackendContext,
    request: AgentRequestRecord): BackendContext | undefined {
    if (!(backend instanceof ModelApiBackend) || !(#isReadOnlyChat in backend) ||
        Object.getPrototypeOf(backend) !== ModelApiBackend.prototype ||
        backend.start !== ModelApiBackend.prototype.start || backend.startTurn !== ModelApiBackend.prototype.startTurn ||
        backend.store !== store || !backend.#isReadOnlyChat(context, request) ||
        backend.#developmentRound(request.id, context.jobId)) return;
    return Object.assign({}, context, { [READ_ONLY_CHAT]: true });
  }

  #isReadOnlyChat(context: BackendContext, request: AgentRequestRecord): boolean {
    return request.id === context.agentRequestId && request.projectId === this.store.projectId &&
      request.taskId === context.taskId && request.roundId === context.roundId && request.backend === this.id &&
      request.purpose === "planning" && request.effectivePolicy.sandboxPolicyType === "readOnly" &&
      !this.options.allowedCommands?.length && !this.options.allowedWriteSpecs?.length &&
      !this.options.onCheckpoint && this.store.isSystemDiscussionTask(context.taskId);
  }

  #developmentRound(requestId: string, jobId: string) {
    return this.store.db.prepare(
      "SELECT id, project_id, task_id, round_id, candidate_id, manifest_hash, manifest_json, commands_json FROM development_rounds WHERE project_id = ? AND (agent_request_id = ? OR job_id = ? OR review_job_id = ?) LIMIT 1",
    ).get(this.store.projectId, requestId, jobId, jobId) as
      | {
          id: string;
          project_id: string;
          task_id: string;
          round_id: string;
          candidate_id: string;
          manifest_hash: string;
          manifest_json: string;
          commands_json: string;
        }
      | undefined;
  }

  start(context: BackendContext): Promise<BackendHandle> {
    return this.startTurn(context);
  }

  async startTurn(context: BackendContext): Promise<BackendHandle> {
    if (!context.agentRequestId) {
      throw new QueueError("INVALID_INPUT", `${this.id} backend requires agentRequestId`);
    }
    const providerStore = new ProviderStore(this.store);
    const request = providerStore.getAgentRequest(context.agentRequestId);
    if (!request || request.projectId !== this.store.projectId) {
      throw new QueueError("NOT_FOUND", `agent request '${context.agentRequestId}' not found`);
    }
    if (request.backend !== this.id) {
      throw new QueueError("IDENTITY_MISMATCH", `agent request backend '${request.backend}' != '${this.id}'`);
    }

    const existingSession = request.sessionId ? providerStore.getSession(request.sessionId) : null;
    if (request.sessionId && !existingSession) {
      throw new QueueError("NOT_FOUND", `agent session '${request.sessionId}' not found`);
    }
    if (existingSession) {
      if (
        existingSession.projectId !== this.store.projectId ||
        existingSession.roleId !== request.roleId ||
        existingSession.backend !== this.id
      ) {
        throw new QueueError("IDENTITY_MISMATCH", `${this.id} session project/role/backend mismatch`);
      }
    }

    const apiKey = resolveModelApiKey(this.id, this.options);
    if (!apiKey) {
      const envName = this.id === "openai-api" ? "OPENAI_API_KEY" : "DEEPSEEK_API_KEY";
      return {
        sessionId: existingSession?.id ?? `${this.id}-no-cred`,
        finished: Promise.resolve({
          state: "failed",
          exitCode: 1,
          endReason: `missing ${envName} credential; 0 outbound requests sent`,
        }),
        cancel: async () => ({ confirmed: true }),
        probe: async () => ({ running: false, identityConfirmed: true }),
      };
    }

    let endpoint: { url: string; origin: string };
    try {
      const resolvedBaseUrl = resolveModelApiBaseUrl(this.id, this.options);
      endpoint = resolveModelApiEndpoint(this.id, resolvedBaseUrl);
    } catch (err) {
      return {
        sessionId: existingSession?.id ?? `${this.id}-bad-url`,
        finished: Promise.resolve({
          state: "failed",
          exitCode: 1,
          endReason: err instanceof Error ? err.message : String(err),
        }),
        cancel: async () => ({ confirmed: true }),
        probe: async () => ({ running: false, identityConfirmed: true }),
      };
    }

    let candidateSourcePath: string;
    let candidateBaselinePath: string | null = null;
    try {
      const cand = await getCandidate(this.store, request.candidateId);
      if (!cand.sourcePath || !existsSync(cand.sourcePath)) {
        return {
          sessionId: existingSession?.id ?? `${this.id}-cand-missing`,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: `candidate '${request.candidateId}' source_path not found`,
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      candidateSourcePath = resolve(cand.sourcePath);
      candidateBaselinePath = cand.baselinePath ?? null;
    } catch (err) {
      return {
        sessionId: existingSession?.id ?? `${this.id}-cand-err`,
        finished: Promise.resolve({
          state: "failed",
          exitCode: 1,
          endReason: err instanceof Error ? err.message : String(err),
        }),
        cancel: async () => ({ confirmed: true }),
        probe: async () => ({ running: false, identityConfirmed: true }),
      };
    }

    const readOnlyChat = READ_ONLY_CHAT in context;
    const devRoundRow = this.#developmentRound(request.id, context.jobId);
    // Candidate lookup yields. Recheck before starting an attempt, then
    // keep an empty, private allowlist for the entire HTTP turn.
    if (readOnlyChat && (devRoundRow || !this.#isReadOnlyChat(context, request))) {
      return {
        sessionId: existingSession?.id ?? `${this.id}-permissions-changed`,
        finished: Promise.resolve({
          state: "failed",
          exitCode: 1,
          endReason: "讨论权限已变化，未发送请求。请检查成员设置后重试。",
        }),
        cancel: async () => ({ confirmed: true }),
        probe: async () => ({ running: false, identityConfirmed: true }),
      };
    }
    const cpSessionRow = !existingSession
      ? (this.store.db
          .prepare("SELECT session_id FROM model_api_checkpoints WHERE agent_request_id = ? AND project_id = ? AND backend = ?")
          .get(request.id, this.store.projectId, this.id) as { session_id?: string } | undefined)
      : undefined;
    const recoveredCpSession = cpSessionRow?.session_id ? providerStore.getSession(cpSessionRow.session_id) : null;
    if (
      recoveredCpSession &&
      (recoveredCpSession.projectId !== this.store.projectId ||
        recoveredCpSession.roleId !== request.roleId ||
        recoveredCpSession.backend !== this.id ||
        recoveredCpSession.candidateId !== request.candidateId)
    ) {
      throw new QueueError("IDENTITY_MISMATCH", `${this.id} checkpoint session project/role/backend/candidate mismatch`);
    }

    const activeSession =
      existingSession ??
      recoveredCpSession ??
      providerStore.createSession({
        roleId: request.roleId,
        taskId: request.taskId,
        roundId: request.roundId,
        candidateId: request.candidateId,
        backend: this.id,
        backendVersion: this.version,
        threadId: `${this.id}-${randomUUID()}`,
        provider: request.provider ?? (this.id === "openai-api" ? OPENAI_API_PROVIDER : DEEPSEEK_API_PROVIDER),
        model: request.model,
        effort: request.effort,
        memberConfigVersion: request.memberConfigVersion,
        memberConfigFingerprint: request.memberConfigFingerprint,
        purpose: request.purpose,
        visibility: request.visibility,
        effectivePolicy: {
          ...request.effectivePolicy,
          networkAccess: false,
        },
      });

    const turnId = `${this.id}-turn-${context.runId}`;
    providerStore.recordAttemptStart({
      jobId: context.jobId,
      runId: context.runId,
      attempt: context.attempt,
      agentRequestId: request.id,
      sessionId: activeSession.id,
      threadId: activeSession.threadId,
      mode: existingSession ? "resume" : "start",
    });
    providerStore.recordAttemptTurnId(context.jobId, context.attempt, turnId);

    const abortController = new AbortController();
    let activeChild: ChildProcess | null = null;
    let cancelRequested = false;
    let timedOut = false;
    let completed = false;
    const turnTimeoutMs = this.options.turnTimeoutMs ?? DEFAULT_MODEL_API_TURN_TIMEOUT_MS;
    const maxToolSteps = this.options.maxToolSteps ?? DEFAULT_MODEL_API_MAX_TOOL_STEPS;
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    const callbacks = readOnlyChat ? undefined : this.options;

    const doCancel = async (): Promise<{ confirmed: boolean }> => {
      cancelRequested = true;
      abortController.abort();
      if (activeChild?.pid) {
        await killProcessTree(activeChild.pid).catch(() => undefined);
      }
      return { confirmed: true };
    };
    this.activeCancels.set(context.runId, doCancel);

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      abortController.abort();
      if (activeChild?.pid) {
        void killProcessTree(activeChild.pid).catch(() => undefined);
      }
    }, turnTimeoutMs);
    timeoutTimer.unref?.();

    const baselineHashes = new Map<string, string>();
    let allowedReadRelPaths: string[] | null = null;
    let actualBaselineFileSha256: string | null = null;
    if (candidateBaselinePath && existsSync(candidateBaselinePath)) {
      try {
        const baselineBytes = readFileSync(candidateBaselinePath);
        actualBaselineFileSha256 = sha256Hex(baselineBytes);
        const baseRaw = JSON.parse(baselineBytes.toString("utf8")) as {
          entries?: Array<{ path?: string; sha256?: string }>;
          files?: Array<{ path?: string; sha256?: string }>;
        };
        const baseItems = Array.isArray(baseRaw.entries)
          ? baseRaw.entries
          : Array.isArray(baseRaw.files)
            ? baseRaw.files
            : null;
        if (baseItems) {
          allowedReadRelPaths = [];
          for (const f of baseItems) {
            if (typeof f.path === "string" && f.path.trim()) {
              const rel = f.path.replace(/\\/g, "/").replace(/^\.\//, "").trim();
              allowedReadRelPaths.push(rel);
              if (typeof f.sha256 === "string" && f.sha256.trim()) {
                baselineHashes.set(rel, f.sha256.trim().toLowerCase());
              }
            }
          }
        }
      } catch {
        /* ignore malformed baseline */
      }
    }

    let allowedCommands: ApprovedModelApiCommand[] = readOnlyChat ? [] : this.options.allowedCommands ?? [];
    let allowedWriteSpecs: FrozenWriteSpec[] | null = this.options.allowedWriteSpecs ?? null;
    let manifestBudgetMaxRequests: number | undefined;
    let manifestBudgetMaxCostUsd: number | undefined;
    const authorizationId =
      this.options.authorizationId ??
      (devRoundRow
        ? `dev-round:${devRoundRow.id}:${devRoundRow.manifest_hash}`
        : `round:${request.taskId}:${request.roundId}`);

    if (devRoundRow) {
      if (
        devRoundRow.project_id !== this.store.projectId ||
        devRoundRow.task_id !== request.taskId ||
        devRoundRow.round_id !== request.roundId ||
        devRoundRow.candidate_id !== request.candidateId
      ) {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "frozen dispatch binding mismatch (project/task/round/candidate)",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      let manifest: {
        projectId?: string;
        taskId?: string;
        roundId?: string;
        candidateId?: string;
        baselineSha256?: string;
        implementationRoleId?: string;
        reviewRoleId?: string;
        paths?: Array<{ path?: string; operation?: string; baseSha256?: string | null }>;
        inputs?: string[];
        commands?: Array<{
          executable?: string;
          args?: string[];
          argv?: string[];
          cwd?: string;
          timeoutMs?: number;
        }>;
        budget?: { maxRequests?: number; maxCostUsd?: number };
      };
      try {
        manifest = JSON.parse(devRoundRow.manifest_json) as typeof manifest;
      } catch {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "frozen manifest_json is malformed",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      const computedManifestHash = sha256Hex(canonicalJson(manifest));
      if (devRoundRow.manifest_hash && computedManifestHash !== devRoundRow.manifest_hash) {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "frozen manifest_hash mismatch",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      if (
        (manifest.projectId && manifest.projectId !== this.store.projectId) ||
        (manifest.taskId && manifest.taskId !== request.taskId) ||
        (manifest.roundId && manifest.roundId !== request.roundId) ||
        (manifest.candidateId && manifest.candidateId !== request.candidateId)
      ) {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "frozen manifest binding mismatch (project/task/round/candidate)",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      if (
        request.effectivePolicy.roleKind === "implementation" &&
        manifest.implementationRoleId &&
        manifest.implementationRoleId !== request.roleId
      ) {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: `frozen implementationRoleId mismatch ('${manifest.implementationRoleId}' != '${request.roleId}')`,
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      if (
        request.effectivePolicy.roleKind === "review" &&
        manifest.reviewRoleId &&
        manifest.reviewRoleId !== request.roleId
      ) {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: `frozen reviewRoleId mismatch ('${manifest.reviewRoleId}' != '${request.roleId}')`,
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      if (manifest.baselineSha256 && actualBaselineFileSha256 && manifest.baselineSha256 !== actualBaselineFileSha256) {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "candidate baseline.json sha256 mismatch against frozen manifest",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      if (typeof manifest.budget?.maxRequests === "number") {
        manifestBudgetMaxRequests = manifest.budget.maxRequests;
      }
      if (typeof manifest.budget?.maxCostUsd === "number") {
        manifestBudgetMaxCostUsd = manifest.budget.maxCostUsd;
      }
      if (Array.isArray(manifest.paths)) {
        allowedWriteSpecs = manifest.paths
          .filter((p) => typeof p.path === "string" && (p.operation === "add" || p.operation === "modify"))
          .map((p) => {
            const rel = String(p.path).replace(/\\/g, "/").replace(/^\.\//, "").trim();
            return {
              path: rel,
              operation: p.operation as "add" | "modify",
              baseSha256: p.baseSha256 ?? baselineHashes.get(rel) ?? null,
            };
          });
        if (allowedReadRelPaths) {
          for (const ws of allowedWriteSpecs) {
            if (!allowedReadRelPaths.includes(ws.path)) allowedReadRelPaths.push(ws.path);
          }
        }
      }
      let parsedCommandsJson: unknown;
      try {
        parsedCommandsJson = JSON.parse(devRoundRow.commands_json);
      } catch {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "frozen commands_json is malformed",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      const manifestCommands = Array.isArray(manifest.commands) ? manifest.commands : [];
      if (canonicalJson(parsedCommandsJson) !== canonicalJson(manifestCommands)) {
        return {
          sessionId: activeSession.id,
          finished: Promise.resolve({
            state: "failed",
            exitCode: 1,
            endReason: "frozen commands_json mismatch against manifest.commands",
          }),
          cancel: async () => ({ confirmed: true }),
          probe: async () => ({ running: false, identityConfirmed: true }),
        };
      }
      if (manifestCommands.length > 0 && allowedCommands.length === 0) {
        allowedCommands = manifestCommands
          .map((c): ApprovedModelApiCommand | null => {
            const rawArgv = Array.isArray(c.argv) ? c.argv : Array.isArray(c.args) ? c.args : null;
            if (!rawArgv || !rawArgv.every((a) => typeof a === "string")) return null;
            const hasExplicitExe = typeof c.executable === "string" && c.executable.trim().length > 0;
            const executable = hasExplicitExe ? c.executable!.trim() : (rawArgv[0] ?? "").trim();
            if (!executable) return null;
            const argv = hasExplicitExe ? rawArgv : rawArgv.slice(1);
            const resolvedCwd =
              typeof c.cwd === "string" && c.cwd.trim()
                ? isAbsolute(c.cwd)
                  ? c.cwd
                  : resolve(candidateSourcePath, c.cwd)
                : candidateSourcePath;
            return {
              executable,
              argv,
              cwd: resolvedCwd,
              timeoutMs: c.timeoutMs,
            };
          })
          .filter((c): c is ApprovedModelApiCommand => c !== null);
      }
    }

    const tools = getModelApiToolDefinitions(
      request.effectivePolicy.roleKind,
      request.effectivePolicy.sandboxPolicyType,
      allowedCommands.length > 0,
    );
    const writableRoot =
      request.effectivePolicy.roleKind === "implementation" &&
      request.effectivePolicy.sandboxPolicyType === "workspaceWrite"
        ? candidateSourcePath
        : null;

    const maxInputTokens = Math.max(1, Math.floor(this.options.maxInputTokens ?? DEFAULT_MODEL_API_MAX_INPUT_TOKENS));
    const maxOutputTokens = Math.min(
      Math.max(1, Math.floor(this.options.maxOutputTokens ?? DEFAULT_MODEL_API_MAX_OUTPUT_TOKENS)),
      DEFAULT_MODEL_API_MAX_OUTPUT_TOKENS,
    );
    const pricing = resolveModelApiPricing(this.id, request.model);
    if (!pricing) {
      return {
        sessionId: activeSession.id,
        finished: Promise.resolve({
          state: "failed",
          exitCode: 1,
          endReason: `unable to price model '${request.model}' for ${this.id}; 0 outbound requests sent`,
        }),
        cancel: async () => ({ confirmed: true }),
        probe: async () => ({ running: false, identityConfirmed: true }),
      };
    }
    const effectiveMaxRequests =
      manifestBudgetMaxRequests !== undefined
        ? Math.min(this.options.maxRequests ?? DEFAULT_MODEL_API_MAX_REQUESTS, manifestBudgetMaxRequests)
        : (this.options.maxRequests ?? DEFAULT_MODEL_API_MAX_REQUESTS);
    const effectiveMaxCostUsd =
      manifestBudgetMaxCostUsd !== undefined
        ? Math.min(this.options.maxCostUsd ?? DEFAULT_MODEL_API_MAX_COST_USD, manifestBudgetMaxCostUsd)
        : (this.options.maxCostUsd ?? DEFAULT_MODEL_API_MAX_COST_USD);
    if (!Number.isFinite(effectiveMaxRequests) || effectiveMaxRequests <= 0) {
      return {
        sessionId: activeSession.id,
        finished: Promise.resolve({
          state: "failed",
          exitCode: 1,
          endReason: `${this.id} missing or invalid maxRequests budget (${effectiveMaxRequests}); 0 outbound requests sent`,
        }),
        cancel: async () => ({ confirmed: true }),
        probe: async () => ({ running: false, identityConfirmed: true }),
      };
    }
    if (!Number.isFinite(effectiveMaxCostUsd) || effectiveMaxCostUsd <= 0) {
      return {
        sessionId: activeSession.id,
        finished: Promise.resolve({
          state: "failed",
          exitCode: 1,
          endReason: `${this.id} missing or invalid maxCostUsd budget (${effectiveMaxCostUsd}); 0 outbound requests sent`,
        }),
        cancel: async () => ({ confirmed: true }),
        probe: async () => ({ running: false, identityConfirmed: true }),
      };
    }
    const worstCaseCallCostUsd = computeModelApiCostUsd(pricing, maxInputTokens, maxOutputTokens);

    const callRecords: Array<Record<string, unknown>> = [];
    const toolEffects: Array<Record<string, unknown>> = [];
    let observedActualModel: string | null = null;
    let observedActualEffort: string | null = null;
    let finalAssistantText = "";

    const finished: Promise<BackendResult> = (async () => {
      let state: BackendResult["state"] = "failed";
      let endReason = "unknown error";

      let openAiInput: unknown[] = [{ role: "user", content: request.prompt }];
      let deepSeekMessages: unknown[] = [{ role: "user", content: request.prompt }];
      let startStepIndex = 0;

      const existingCp = this.store.db
        .prepare("SELECT * FROM model_api_checkpoints WHERE agent_request_id = ?")
        .get(request.id) as
        | {
            agent_request_id: string;
            project_id: string;
            session_id: string;
            backend: string;
            member_config_fingerprint: string | null;
            step_index: number;
            phase: "awaiting_dispatch" | "dispatching" | "tools_completed" | "completed";
            conversation_state_json: string;
            tool_call_ids_json: string;
            args_digests_json: string;
            outbound_call_id: string | null;
          }
        | undefined;

      if (existingCp) {
        const toolRows = providerStore.listModelApiToolCalls(request.id);
        const expectedIds = toolRows.map((r) => String(r.call_id));
        const expectedDigests = toolRows.map((r) => String(r.args_sha256));
        const identityOk =
          existingCp.project_id === this.store.projectId &&
          existingCp.session_id === activeSession.id &&
          existingCp.backend === this.id &&
          (existingCp.member_config_fingerprint ?? null) === (request.memberConfigFingerprint ?? null) &&
          existingCp.tool_call_ids_json === JSON.stringify(expectedIds) &&
          existingCp.args_digests_json === JSON.stringify(expectedDigests);

        if (!identityOk) {
          clearTimeout(timeoutTimer);
          completed = true;
          this.activeCancels.delete(context.runId);
          providerStore.recordAttemptTerminal({
            jobId: context.jobId,
            attempt: context.attempt,
            state: "interrupted_unknown",
            resultMessageId: null,
            lastItemId: null,
            unknownReason: "checkpoint identity/config/tool-digest mismatch on recovery",
            actualProvider: request.provider ?? (this.id === "openai-api" ? OPENAI_API_PROVIDER : DEEPSEEK_API_PROVIDER),
            actualModel: "unknown",
            actualEffort: request.effort ? "unknown" : null,
          });
          return {
            state: "interrupted_unknown",
            exitCode: 1,
            stdout: "",
            stderr: "checkpoint identity/config/tool-digest mismatch on recovery",
            endReason: "checkpoint identity/config/tool-digest mismatch on recovery",
          };
        }

        if (existingCp.phase === "dispatching") {
          if (existingCp.outbound_call_id) {
            this.store.db
              .prepare(
                "UPDATE model_api_calls SET status = 'unknown', error_message = COALESCE(error_message, 'ambiguous send at crash'), ended_at = COALESCE(ended_at, ?) WHERE id = ? AND status = 'started'",
              )
              .run(new Date().toISOString(), existingCp.outbound_call_id);
          }
          clearTimeout(timeoutTimer);
          completed = true;
          this.activeCancels.delete(context.runId);
          const reason = "ambiguous outbound request state at crash ('dispatching'); refusing duplicate send";
          providerStore.recordAttemptTerminal({
            jobId: context.jobId,
            attempt: context.attempt,
            state: "interrupted_unknown",
            resultMessageId: null,
            lastItemId: null,
            unknownReason: reason,
            actualProvider: request.provider ?? (this.id === "openai-api" ? OPENAI_API_PROVIDER : DEEPSEEK_API_PROVIDER),
            actualModel: "unknown",
            actualEffort: request.effort ? "unknown" : null,
          });
          return {
            state: "interrupted_unknown",
            exitCode: 1,
            stdout: "",
            stderr: reason,
            endReason: reason,
          };
        }

        const restoredState = JSON.parse(existingCp.conversation_state_json) as unknown[];
        if (this.id === "openai-api") {
          openAiInput = restoredState;
        } else {
          deepSeekMessages = restoredState;
        }
        startStepIndex = existingCp.step_index;
      } else {
        const initState = this.id === "openai-api" ? openAiInput : deepSeekMessages;
        this.store.db
          .prepare(
            "INSERT INTO model_api_checkpoints (agent_request_id, project_id, session_id, backend, member_config_fingerprint, step_index, phase, conversation_state_json, tool_call_ids_json, args_digests_json, outbound_call_id, updated_at) VALUES (?, ?, ?, ?, ?, 0, 'awaiting_dispatch', ?, '[]', '[]', NULL, ?)",
          )
          .run(
            request.id,
            this.store.projectId,
            activeSession.id,
            this.id,
            request.memberConfigFingerprint ?? null,
            JSON.stringify(initState),
            new Date().toISOString(),
          );
      }

      try {
        for (let stepIndex = startStepIndex; stepIndex <= maxToolSteps; stepIndex += 1) {
          if (cancelRequested) {
            state = "cancelled";
            endReason = "cancelled";
            break;
          }
          if (timedOut) {
            state = "timed_out";
            endReason = `${this.id} turn timed out after ${turnTimeoutMs}ms`;
            break;
          }

          const bodyObj =
            this.id === "openai-api"
              ? buildOpenAiResponsesRequest({
                  model: request.model,
                  effort: request.effort,
                  inputItems: openAiInput,
                  tools,
                  maxOutputTokens,
                })
              : buildDeepSeekChatRequest({
                  model: request.model,
                  messages: deepSeekMessages,
                  tools,
                  maxOutputTokens,
                });

          const bodyStr = JSON.stringify(bodyObj);
          const estimatedInputTokens = Buffer.byteLength(bodyStr, "utf8");
          if (estimatedInputTokens > maxInputTokens) {
            state = "failed";
            endReason = `${this.id} estimated input tokens (${estimatedInputTokens}) exceed per-request limit (${maxInputTokens})`;
            break;
          }

          const providerUsageRow = this.store.db
            .prepare("SELECT COUNT(*) AS cnt FROM model_api_calls WHERE project_id = ? AND authorization_id = ? AND backend = ?")
            .get(this.store.projectId, authorizationId, this.id) as { cnt: number };
          if (providerUsageRow.cnt >= effectiveMaxRequests) {
            state = "failed";
            endReason = `${this.id} request budget exhausted (${providerUsageRow.cnt}/${effectiveMaxRequests})`;
            break;
          }
          const projectCostRow = this.store.db
            .prepare("SELECT COALESCE(SUM(estimated_cost_usd), 0) AS total_cost FROM model_api_calls WHERE project_id = ? AND authorization_id = ?")
            .get(this.store.projectId, authorizationId) as { total_cost: number };
          if (projectCostRow.total_cost + worstCaseCallCostUsd > effectiveMaxCostUsd + 1e-12) {
            state = "failed";
            endReason = `${this.id} worst-case cost budget exceeded (${projectCostRow.total_cost.toFixed(6)} + ${worstCaseCallCostUsd.toFixed(6)} > ${effectiveMaxCostUsd.toFixed(6)})`;
            break;
          }

          const callRowId = randomUUID();
          const startedAt = new Date().toISOString();
          const defaultProvider = this.id === "openai-api" ? OPENAI_API_PROVIDER : DEEPSEEK_API_PROVIDER;
          this.store.db
            .prepare(
              "INSERT INTO model_api_calls (id, project_id, job_id, run_id, attempt, agent_request_id, authorization_id, session_id, backend, provider, requested_model, actual_model, step_index, provider_request_id, status, input_tokens, output_tokens, estimated_cost_usd, error_message, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, 'started', NULL, NULL, ?, NULL, ?, NULL)",
            )
            .run(
              callRowId,
              this.store.projectId,
              context.jobId,
              context.runId,
              context.attempt,
              request.id,
              authorizationId,
              activeSession.id,
              this.id,
              request.provider ?? defaultProvider,
              request.model,
              stepIndex,
              worstCaseCallCostUsd,
              startedAt,
            );

          this.store.db
            .prepare(
              "UPDATE model_api_checkpoints SET phase = 'dispatching', step_index = ?, outbound_call_id = ?, updated_at = ? WHERE agent_request_id = ?",
            )
            .run(stepIndex, callRowId, startedAt, request.id);
          await callbacks?.onCheckpoint?.("after_send_start", { stepIndex, callRowId });

          let httpRes: Response;
          try {
            httpRes = await fetchFn(endpoint.url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${apiKey}`,
              },
              body: bodyStr,
              signal: abortController.signal,
              redirect: "manual",
            });
          } catch (err) {
            const endedAt = new Date().toISOString();
            const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err), apiKey);
            const callStatus = cancelRequested ? "cancelled" : timedOut ? "unknown" : "failed";
            this.store.db
              .prepare("UPDATE model_api_calls SET status = ?, error_message = ?, ended_at = ? WHERE id = ?")
              .run(callStatus, msg, endedAt, callRowId);
            callRecords.push({ stepIndex, status: callStatus, startedAt, endedAt, error: msg });
            if (cancelRequested) {
              state = "cancelled";
              endReason = "cancelled";
            } else if (timedOut) {
              state = "timed_out";
              endReason = `${this.id} turn timed out after ${turnTimeoutMs}ms`;
            } else {
              state = "failed";
              endReason = `${this.id} request error: ${msg}`;
            }
            break;
          }

          // Reject late response if cancelled or timed out while awaiting headers/body
          if (cancelRequested) {
            const endedAt = new Date().toISOString();
            this.store.db
              .prepare("UPDATE model_api_calls SET status = 'cancelled', error_message = 'aborted/late response ignored', ended_at = ? WHERE id = ?")
              .run(endedAt, callRowId);
            state = "cancelled";
            endReason = "cancelled";
            break;
          }
          if (timedOut) {
            const endedAt = new Date().toISOString();
            this.store.db
              .prepare("UPDATE model_api_calls SET status = 'unknown', error_message = 'timed out', ended_at = ? WHERE id = ?")
              .run(endedAt, callRowId);
            state = "timed_out";
            endReason = `${this.id} turn timed out after ${turnTimeoutMs}ms`;
            break;
          }

          if (httpRes.status >= 300 && httpRes.status < 400) {
            const endedAt = new Date().toISOString();
            const msg = `disallowed HTTP redirect status ${httpRes.status}`;
            this.store.db
              .prepare("UPDATE model_api_calls SET status = 'failed', error_message = ?, ended_at = ? WHERE id = ?")
              .run(msg, endedAt, callRowId);
            callRecords.push({ stepIndex, status: "failed", httpStatus: httpRes.status, startedAt, endedAt, error: msg });
            state = "failed";
            endReason = msg;
            break;
          }

          if (!httpRes.ok) {
            const endedAt = new Date().toISOString();
            const rawErr = await httpRes.text().catch(() => "");
            const msg = sanitizeErrorText(`HTTP ${httpRes.status}: ${rawErr}`, apiKey);
            this.store.db
              .prepare("UPDATE model_api_calls SET status = 'failed', error_message = ?, ended_at = ? WHERE id = ?")
              .run(msg, endedAt, callRowId);
            callRecords.push({ stepIndex, status: "failed", httpStatus: httpRes.status, startedAt, endedAt, error: msg });
            state = "failed";
            endReason = `${this.id} provider returned ${msg}`;
            break;
          }

          let rawPayload: unknown;
          try {
            rawPayload = await httpRes.json();
          } catch (err) {
            const endedAt = new Date().toISOString();
            const msg = `malformed JSON response from ${this.id}`;
            this.store.db
              .prepare("UPDATE model_api_calls SET status = 'failed', error_message = ?, ended_at = ? WHERE id = ?")
              .run(msg, endedAt, callRowId);
            callRecords.push({ stepIndex, status: "failed", startedAt, endedAt, error: msg });
            state = "interrupted_unknown";
            endReason = msg;
            break;
          }

          let parsed;
          try {
            parsed =
              this.id === "openai-api"
                ? parseOpenAiResponsesPayload(rawPayload)
                : parseDeepSeekChatPayload(rawPayload);
          } catch (err) {
            const endedAt = new Date().toISOString();
            const msg = err instanceof Error ? err.message : String(err);
            this.store.db
              .prepare("UPDATE model_api_calls SET status = 'failed', error_message = ?, ended_at = ? WHERE id = ?")
              .run(msg, endedAt, callRowId);
            callRecords.push({ stepIndex, status: "failed", startedAt, endedAt, error: msg });
            state = "failed";
            endReason = msg;
            break;
          }

          if (parsed.actualModel) observedActualModel = parsed.actualModel;
          if (parsed.actualEffort) observedActualEffort = parsed.actualEffort;

          const endedAt = new Date().toISOString();
          this.store.db
            .prepare(
              "UPDATE model_api_calls SET status = 'succeeded', actual_model = ?, provider_request_id = ?, input_tokens = ?, output_tokens = ?, ended_at = ? WHERE id = ?",
            )
            .run(
              parsed.actualModel,
              parsed.providerRequestId,
              parsed.inputTokens,
              parsed.outputTokens,
              endedAt,
              callRowId,
            );
          callRecords.push({
            stepIndex,
            status: "succeeded",
            providerRequestId: parsed.providerRequestId,
            actualModel: parsed.actualModel,
            inputTokens: parsed.inputTokens,
            outputTokens: parsed.outputTokens,
            startedAt,
            endedAt,
          });

          if (cancelRequested) {
            state = "cancelled";
            endReason = "cancelled";
            break;
          }

          if (parsed.toolCalls.length === 0) {
            finalAssistantText = parsed.assistantText;
            this.store.db
              .prepare("UPDATE model_api_checkpoints SET phase = 'completed', outbound_call_id = NULL, updated_at = ? WHERE agent_request_id = ?")
              .run(new Date().toISOString(), request.id);
            state = "succeeded";
            endReason = "completed";
            break;
          }

          if (stepIndex >= maxToolSteps) {
            state = "failed";
            endReason = `${this.id} exceeded maxToolSteps (${maxToolSteps})`;
            break;
          }

          if (this.id === "openai-api") {
            for (const tc of parsed.toolCalls) {
              openAiInput.push(tc.rawItem);
            }
          } else {
            deepSeekMessages.push(parsed.assistantTurnItem);
          }

          let toolAbortState: BackendResult["state"] | null = null;
          let toolAbortReason = "";
          for (const tc of parsed.toolCalls) {
            if (cancelRequested) {
              toolAbortState = "cancelled";
              toolAbortReason = "cancelled";
              break;
            }
            const toolRes = await executeModelApiToolCall(
              {
                store: this.store,
                backend: this.id,
                agentRequestId: request.id,
                runId: context.runId,
                roleKind: request.effectivePolicy.roleKind,
                sandboxPolicyType: request.effectivePolicy.sandboxPolicyType,
                allowedReadRoots: [candidateSourcePath],
                allowedReadRelPaths,
                writableRoot,
                allowedWriteSpecs,
                allowedCommands,
                signal: abortController.signal,
                onActiveChild: (c) => {
                  activeChild = c;
                },
              },
              tc,
            );
            if (toolRes.effectSummary) {
              toolEffects.push({ callId: tc.callId, replayed: toolRes.replayed, ...toolRes.effectSummary });
            }
            if (toolRes.status === "rejected_mismatch") {
              toolAbortState = "failed";
              toolAbortReason = toolRes.error ?? "tool call_id reused with mismatched arguments";
              break;
            }
            if (toolRes.status === "unknown") {
              toolAbortState = cancelRequested ? "cancelled" : timedOut ? "timed_out" : "interrupted_unknown";
              toolAbortReason = toolRes.error ?? "tool execution state unknown";
              break;
            }
            if (this.id === "openai-api") {
              openAiInput.push({
                type: "function_call_output",
                call_id: tc.callId,
                output: toolRes.output,
              });
            } else {
              deepSeekMessages.push({
                role: "tool",
                tool_call_id: tc.callId,
                content: toolRes.output,
              });
            }
          }

          if (toolAbortState) {
            state = toolAbortState;
            endReason = toolAbortReason;
            break;
          }

          const toolRowsAfter = providerStore.listModelApiToolCalls(request.id);
          const nextState = this.id === "openai-api" ? openAiInput : deepSeekMessages;
          this.store.db
            .prepare(
              "UPDATE model_api_checkpoints SET phase = 'tools_completed', step_index = ?, conversation_state_json = ?, tool_call_ids_json = ?, args_digests_json = ?, outbound_call_id = NULL, updated_at = ? WHERE agent_request_id = ?",
            )
            .run(
              stepIndex + 1,
              JSON.stringify(nextState),
              JSON.stringify(toolRowsAfter.map((r) => String(r.call_id))),
              JSON.stringify(toolRowsAfter.map((r) => String(r.args_sha256))),
              new Date().toISOString(),
              request.id,
            );
          await callbacks?.onCheckpoint?.("after_tools_committed", { stepIndex: stepIndex + 1 });
        }
      } finally {
        clearTimeout(timeoutTimer);
        completed = true;
        this.activeCancels.delete(context.runId);
      }

      if (context.artifactRoot) {
        try {
          mkdirSync(context.artifactRoot, { recursive: true });
          writeFileSync(
            join(context.artifactRoot, "model-api-evidence.json"),
            JSON.stringify(
              {
                backend: this.id,
                sessionId: activeSession.id,
                agentRequestId: request.id,
                runId: context.runId,
                requestedModel: request.model,
                requestedEffort: request.effort,
                actualModel: observedActualModel ?? "unknown",
                actualEffort: request.effort ? (observedActualEffort ?? "unknown") : null,
                state,
                endReason,
                calls: callRecords,
                toolEffects,
                outputPreview: sanitizeErrorText(finalAssistantText, apiKey),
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

      let resultMessageId: string | null = null;
      if (state === "succeeded" && finalAssistantText.trim()) {
        const roleRow = this.store.db.prepare("SELECT name FROM roles WHERE id = ?").get(request.roleId) as
          | { name?: string }
          | undefined;
        const msg = providerStore.persistTurnAssistantMessage({
          roleId: request.roleId,
          author: roleRow?.name ?? request.roleId,
          body: finalAssistantText.trim(),
          audience: request.visibility,
          conversationId: request.conversationId ?? undefined,
          agentRequestId: request.id,
          sessionId: activeSession.id,
          turnId,
          itemId: `${this.id}-msg-${randomUUID()}`,
          attempt: context.attempt,
        });
        resultMessageId = msg.id;
      }

      const defaultProvider = this.id === "openai-api" ? OPENAI_API_PROVIDER : DEEPSEEK_API_PROVIDER;
      providerStore.recordAttemptTerminal({
        jobId: context.jobId,
        attempt: context.attempt,
        state,
        resultMessageId,
        lastItemId: resultMessageId,
        unknownReason: state === "interrupted_unknown" ? endReason : null,
        actualProvider: request.provider ?? defaultProvider,
        actualModel: observedActualModel ?? "unknown",
        actualEffort: request.effort ? (observedActualEffort ?? "unknown") : null,
      });

      return {
        state,
        exitCode: state === "succeeded" ? 0 : 1,
        stdout: finalAssistantText,
        stderr: state === "succeeded" ? "" : endReason,
        endReason,
      };
    })();

    return {
      sessionId: activeSession.id,
      finished,
      cancel: doCancel,
      probe: async () => ({ running: !completed, identityConfirmed: true }),
    };
  }

  async close(): Promise<void> {
    const cancels = Array.from(this.activeCancels.values());
    await Promise.all(cancels.map((fn) => fn().catch(() => undefined)));
    this.activeCancels.clear();
  }
}
