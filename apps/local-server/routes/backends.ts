import { DshAccess } from "../../../packages/execution/dsh-access.ts";
import { execFile } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { AGY_BACKEND_ID, AgyBackend, type AgyStatus } from "../../../packages/execution/agy-backend.ts";
import {
  maskApiKey,
  probeModelApiBackend,
  validateBaseUrl,
  type ModelApiProbeResult,
} from "../../../packages/execution/backend-probe.ts";
import { discoverInstalledCli } from "../../../packages/execution/cli-discovery.ts";
import {
  createCodexBackend,
  resolveCodexConfigFromEnv,
  type CodexBackend,
  type CodexStatus,
} from "../../../packages/execution/codex-backend.ts";
import {
  CODEX_BACKEND_ID,
  CODEX_BACKEND_VERSION,
  parseCliVersion,
  type CodexApprovalDecision,
} from "../../../packages/execution/codex-protocol.ts";
import { DSH_BACKEND_ID, DshBackend } from "../../../packages/execution/dsh-backend.ts";
import {
  DEFAULT_MODEL_API_MAX_COST_USD,
  DEFAULT_MODEL_API_MAX_REQUESTS,
  ModelApiBackend,
  resolveModelApiBaseUrl,
  resolveModelApiKey,
} from "../../../packages/execution/model-api-backend.ts";
import type { ModelApiBackendId } from "../../../packages/execution/model-api-codecs.ts";
import { ProviderStore } from "../../../packages/execution/provider-store.ts";
import {
  DEEPSEEK_API_BACKEND_ID,
  DEFAULT_CODEX_MODEL,
  getBackendCapabilities,
  OPENAI_API_BACKEND_ID,
  type BackendCapabilityStatusKind,
} from "../../../packages/execution/role-backends.ts";
import { QueueError } from "../../../packages/execution/run-queue.ts";
import {
  assertExactRequestFields,
  bindingsEqual,
  checkOriginAndHost,
  decodePathParam,
  isNewCodexRoute,
  json,
  sameOrigin,
  type ServerOptions,
  type WorkspaceBinding,
  type WorkspaceHost,
} from "../http-utils.ts";

const execFileAsync = promisify(execFile);

// Opening an existing project can trigger discovery, a model picker and more
// than one preflight concurrently. Share only the current backend's live probe.
const checkingCodex = new WeakMap<CodexBackend, Promise<CodexStatus>>();
function checkCodex(codex: CodexBackend): Promise<CodexStatus> {
  const pending = checkingCodex.get(codex);
  if (pending) return pending;
  const checking = codex.check().finally(() => checkingCodex.delete(codex));
  checkingCodex.set(codex, checking);
  return checking;
}

// Only the latest probe of the current credentials counts. No URL, key, or
// response body is retained, and replacing credentials retires in-flight probes.
const apiProbes = new WeakMap<WorkspaceHost, Map<ModelApiBackendId, { status: BackendCapabilityStatusKind }>>();

export interface ModelApiCredentialSummary {
  configured: boolean;
  source: "runtime" | "env" | "none";
  maskedKey: string | null;
  baseUrl: string | null;
}

export function unconfiguredCodexStatus(): CodexStatus {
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

export function isAutoDiscoveryEnabled(host: WorkspaceHost): boolean {
  if (process.env.PA_DISABLE_AUTO_DISCOVERY === "1" || process.env.PA_AUTO_DISCOVER_BACKENDS === "0") {
    return false;
  }
  if (typeof host.autoDiscoverEnabled === "boolean") {
    return host.autoDiscoverEnabled;
  }
  return process.env.PA_AUTO_DISCOVER_BACKENDS === "1" || typeof process.send === "function";
}

export function syncHostBackendsToRuntime(host: WorkspaceHost): void {
  if (!host.store) return;
  if (host.codex) {
    if (host.queue && host.queue.workspace === host.store) {
      host.queue.registerBackend(host.codex);
    }
    if (host.orchestrator && host.orchestrator.store === host.store) {
      host.orchestrator.codexBackend = host.codex;
    }
    if (host.developmentLoop && host.developmentLoop.store === host.store) {
      host.developmentLoop.codexBackend = host.codex;
    }
  }
  if (host.agy) {
    if (host.queue && host.queue.workspace === host.store) {
      host.queue.registerBackend(host.agy);
    }
    if (host.orchestrator && host.orchestrator.store === host.store) {
      host.orchestrator.agyBackend = host.agy;
    }
    if (host.developmentLoop && host.developmentLoop.store === host.store) {
      host.developmentLoop.agyBackend = host.agy;
    }
  }
  if (host.dsh) {
    if (host.orchestrator && host.orchestrator.store === host.store) {
      host.orchestrator.dshBackend = host.dsh;
    }
    if (host.developmentLoop && host.developmentLoop.store === host.store) {
      host.developmentLoop.dshBackend = host.dsh;
    }
  }
}

export function ensureCodex(host: WorkspaceHost): CodexBackend | null {
  if (!host.store) throw new Error("bind a workspace first");
  if (host.codex) return host.codex;
  const cfg = host.codexConfig ?? resolveCodexConfigFromEnv();
  if (!cfg) return null;
  host.codex = createCodexBackend(host.store, cfg);
  syncHostBackendsToRuntime(host);
  return host.codex;
}

const dshAccess = new WeakMap<WorkspaceHost, DshAccess>();

function createDsh(host: WorkspaceHost): DshBackend {
  let access = dshAccess.get(host);
  if (!access) {
    access = new DshAccess();
    dshAccess.set(host, access);
  }
  return new DshBackend({
    access,
    ...(host.store ? { dshHomeRoot: join(host.store.dataPath, "dsh-homes") } : {}),
    ...(!host.dshConfig?.dshArgs?.length ? { connection: () => {
      const cfg = host.deepSeekApiConfig ?? { env: host.dshConfig?.env };
      return {
        apiKey: resolveModelApiKey(DEEPSEEK_API_BACKEND_ID, cfg),
        baseUrl: resolveModelApiBaseUrl(DEEPSEEK_API_BACKEND_ID, cfg)
          ?? (cfg.apiKey?.trim() ? null : (cfg.env ?? process.env).DEEPSEEK_BASE_URL),
        fetchImpl: cfg.fetchImpl,
      };
    } } : {}),
    ...host.dshConfig,
  });
}

export function ensureDsh(host: WorkspaceHost): DshBackend {
  if (!host.store) throw new Error("bind a workspace first");
  if (host.dsh) return host.dsh;
  host.dsh = createDsh(host);
  syncHostBackendsToRuntime(host);
  return host.dsh;
}

export function ensureAgy(host: WorkspaceHost): AgyBackend {
  if (host.agy) {
    const boundStore = (host.agy as unknown as { store?: unknown }).store ?? null;
    if (!host.store || boundStore === host.store) {
      return host.agy;
    }
  }
  host.agy = new AgyBackend(host.store, host.agyConfig ?? {});
  syncHostBackendsToRuntime(host);
  return host.agy;
}

export function deriveCodexStatus(host: WorkspaceHost): CodexStatus {
  if (!host.store) {
    return unconfiguredCodexStatus();
  }
  const codex = ensureCodex(host);
  if (!codex) {
    return unconfiguredCodexStatus();
  }
  return codex.getStatus();
}

export function deriveAgyStatus(host: WorkspaceHost): AgyStatus {
  const agy = ensureAgy(host);
  return agy.getStatus();
}

export function ensureOpenAiApi(host: WorkspaceHost): ModelApiBackend | null {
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

export function ensureDeepSeekApi(host: WorkspaceHost): ModelApiBackend | null {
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

export function getModelApiCredentialSummary(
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

export function getHostModelApiCredentials(
  host: WorkspaceHost,
): Record<ModelApiBackendId, ModelApiCredentialSummary> {
  return {
    "openai-api": getModelApiCredentialSummary(host, OPENAI_API_BACKEND_ID),
    "deepseek-api": getModelApiCredentialSummary(host, DEEPSEEK_API_BACKEND_ID),
  };
}

export function refreshModelApiBackend(host: WorkspaceHost, backendId: ModelApiBackendId): void {
  apiProbes.get(host)?.delete(backendId);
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

async function probeExecutableVersion(executable: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(executable, ["--version"], {
      windowsHide: true,
      timeout: 3_000,
      encoding: "utf8",
    });
    return parseCliVersion(stdout || stderr || "");
  } catch {
    return null;
  }
}

export async function autoDiscoverAndProbeHostBackends(
  host: WorkspaceHost,
  onChanged?: () => void,
): Promise<void> {
  try {
    // 1. Codex CLI auto-discovery
    if (host.codexConfig === undefined) {
      const envConfig = resolveCodexConfigFromEnv();
      if (envConfig) {
        host.codexConfig = envConfig;
      } else {
        const discovered = discoverInstalledCli("codex");
        if (discovered.found && discovered.executable) {
          host.codexConfig = {
            executable: discovered.executable,
            expectedVersion: null,
            model: process.env.PA_CODEX_MODEL?.trim() || DEFAULT_CODEX_MODEL,
          };
        }
      }
    }

    if (host.codexConfig) {
      if (host.store && host.store.workspaceMode !== "restored-read-only") {
        const codex = ensureCodex(host);
        if (codex) {
          syncHostBackendsToRuntime(host);
          await checkCodex(codex).catch(() => undefined);
        }
      } else {
        await probeExecutableVersion(host.codexConfig.executable);
      }
    }

    // 2. AGY CLI auto-discovery
    if (host.agyConfig === undefined) {
      const discovered = discoverInstalledCli("agy");
      if (discovered.found && discovered.executable) {
        host.agyConfig = { executable: discovered.executable };
        if (host.agy) {
          host.agy.setExecutable(discovered.executable);
        }
      }
    }

    if (host.agyConfig?.executable) {
      await ensureAgy(host).check(true).catch(() => undefined);
    }
  } catch {
    /* discovery must never crash host startup */
  } finally {
    try {
      onChanged?.();
    } catch {
      /* ignore callback errors */
    }
  }
}

export async function probeSingleBackend(
  host: WorkspaceHost,
  backendId: "codex-app-server" | "deepseek-harness" | "agy" | "openai-api" | "deepseek-api",
): Promise<ModelApiProbeResult> {
  const startedAt = Date.now();
  if (backendId === OPENAI_API_BACKEND_ID || backendId === DEEPSEEK_API_BACKEND_ID) {
    const cfg = backendId === OPENAI_API_BACKEND_ID ? host.openAiApiConfig : host.deepSeekApiConfig;
    const apiKey = resolveModelApiKey(backendId, cfg ?? undefined);
    const baseUrl = resolveModelApiBaseUrl(backendId, cfg ?? undefined);
    const probes = apiProbes.get(host) ?? new Map();
    apiProbes.set(host, probes);
    const probe: { status: BackendCapabilityStatusKind } = { status: "unchecked" };
    probes.set(backendId, probe);
    const result = await probeModelApiBackend({
      backendId,
      apiKey,
      baseUrl,
      fetchImpl: cfg?.fetchImpl,
    });
    probe.status = result.status === "auth_error" ? "auth_required" : result.status;
    return result;
  }
  if (backendId === DSH_BACKEND_ID) {
    return (host.store ? ensureDsh(host) : createDsh(host)).check(true);
  }
  if (backendId === AGY_BACKEND_ID) {
    try {
      if (host.agyConfig === undefined && !process.env.PA_AGY_EXECUTABLE) {
        const discovered = discoverInstalledCli("agy");
        if (discovered.found && discovered.executable) {
          host.agyConfig = { executable: discovered.executable };
          if (host.agy) {
            host.agy.setExecutable(discovered.executable);
          }
        }
      }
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
      const discovered = discoverInstalledCli("codex");
      if (!discovered.found || !discovered.executable) {
        return {
          ok: false,
          status: "unconfigured",
          latencyMs: Math.max(0, Date.now() - startedAt),
          reason: "未检测到 Codex CLI，可运行 npm i -g @openai/codex 安装",
        };
      }
      host.codexConfig = {
        executable: discovered.executable,
        expectedVersion: null,
        model: process.env.PA_CODEX_MODEL?.trim() || DEFAULT_CODEX_MODEL,
      };
      codex = ensureCodex(host);
      if (codex && host.queue && host.queue.workspace === host.store) {
        host.queue.registerBackend(codex);
      }
    }
    if (!codex) {
      return {
        ok: false,
        status: "unconfigured",
        latencyMs: Math.max(0, Date.now() - startedAt),
        reason: "Codex 后端未配置",
      };
    }
    const st = await checkCodex(codex);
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
    const discovered = host.codexConfig === undefined ? discoverInstalledCli("codex") : null;
    if (discovered?.found && discovered.executable) {
      host.codexConfig = {
        executable: discovered.executable,
        expectedVersion: null,
        model: process.env.PA_CODEX_MODEL?.trim() || DEFAULT_CODEX_MODEL,
      };
      const version = await probeExecutableVersion(discovered.executable);
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: false,
        status: "error",
        latencyMs,
        reason: `已发现 Codex CLI（${discovered.executable}${version ? ` v${version}` : ""}），绑定可写工作区后可完成连接校验`,
      };
    }
    return {
      ok: false,
      status: "unconfigured",
      latencyMs: Math.max(0, Date.now() - startedAt),
      reason: "未配置 Codex CLI",
    };
  }
  return {
    ok: false,
    status: "error",
    latencyMs: Math.max(0, Date.now() - startedAt),
    reason:
      host.store?.workspaceMode === "restored-read-only"
        ? "只读恢复副本不支持 Codex 探测"
        : "请先绑定工作区后再探测 Codex",
  };
}

export function hostCapabilities(host: WorkspaceHost) {
  const codexStatus = deriveCodexStatus(host);
  const dshStatus = host.store ? ensureDsh(host).getStatus() : createDsh(host).getStatus();
  const agyStatus = deriveAgyStatus(host);
  const discoveredCodexModels =
    codexStatus.status === "ready" ? (codexStatus.discoveredModels ?? []) : [];
  const openaiCred = Boolean(resolveModelApiKey(OPENAI_API_BACKEND_ID, host.openAiApiConfig ?? undefined));
  const deepseekCred = Boolean(resolveModelApiKey(DEEPSEEK_API_BACKEND_ID, host.deepSeekApiConfig ?? undefined));

  const codexDetectedPath =
    host.codex?.options.executable ??
    host.codexConfig?.executable ??
    resolveCodexConfigFromEnv()?.executable ??
    null;
  let codexStatusKind: BackendCapabilityStatusKind;
  let codexActionHint: string | null = null;
  let codexReason: string | null = null;
  if (codexStatus.executableConfigured && codexStatus.status === "ready" && discoveredCodexModels.length) {
    codexStatusKind = "ready";
  } else if (codexStatus.executableConfigured && !codexStatus.checkedAt) {
    codexStatusKind = "unchecked";
    codexReason = "请在成员设置中探测 Codex 账号和模型。";
  } else if (codexStatus.status === "auth_required") {
    codexStatusKind = "auth_required";
    codexReason = "请先登录 Codex，再到成员设置中重新探测。";
    codexActionHint = "codex login";
  } else if (!codexStatus.executableConfigured) {
    codexStatusKind = codexDetectedPath ? "unconfigured" : "not_installed";
    codexReason = "请在成员设置中检查 Codex 是否已安装并连接。";
    codexActionHint = codexDetectedPath ? null : "npm i -g @openai/codex";
  } else {
    codexStatusKind = "error";
    codexReason = "暂未取得 Codex 模型列表，请在成员设置中重新探测。";
    codexActionHint = "重新探测 Codex";
  }

  const dshStatusKind: BackendCapabilityStatusKind = dshStatus.available ? "ready"
    : !dshStatus.runtimeAvailable ? "not_installed"
    : !dshStatus.access ? "unchecked"
    : dshStatus.access.status === "auth_error" ? "auth_required"
    : dshStatus.access.status === "unconfigured" ? "unconfigured" : "error";
  const dshDetectedPath = host.dshConfig?.dshBin ?? null;
  const dshActionHint = dshStatus.available ? null : dshStatus.reason ?? "探测 DeepSeek Harness";

  const agyDetectedPath = agyStatus.executablePath;
  let agyStatusKind: BackendCapabilityStatusKind;
  let agyActionHint: string | null = null;
  if (agyStatus.available) {
    agyStatusKind = "ready";
  } else if (!agyDetectedPath) {
    agyStatusKind = "not_installed";
    agyActionHint = "安装 Antigravity CLI 或在设置中指定 agy 路径";
  } else if (agyStatus.reason && /auth|login|登录|鉴权/i.test(agyStatus.reason)) {
    agyStatusKind = "auth_required";
    agyActionHint = "agy login";
  } else {
    agyStatusKind = "error";
    agyActionHint = "在设置中检查 agy 路径并重新探测";
  }

  return getBackendCapabilities({
    codexVersion: codexStatus.cliVersion ?? codexStatus.backendVersion,
    codexAvailable: codexStatusKind === "ready",
    codexReason,
    codexStatusKind,
    codexDetectedPath,
    codexActionHint,
    codexDiscoveredModels: discoveredCodexModels,
    dshVersion: dshStatus.version,
    dshModels: dshStatus.access?.sampleModels ?? [],
    dshAvailable: dshStatus.available,
    dshReason: dshStatus.available ? null : (dshStatus.reason ?? null),
    dshStatusKind,
    dshDetectedPath,
    dshActionHint,
    agyVersion: agyStatus.cliVersion,
    agyAvailable: agyStatus.available,
    agyReason: agyStatus.reason,
    agyStatusKind,
    agyDetectedPath,
    agyActionHint,
    agyProvider: agyStatus.provider,
    agyModels: agyStatus.models,
    openaiApiCredentialConfigured: openaiCred,
    openaiApiStatusKind: openaiCred ? apiProbes.get(host)?.get(OPENAI_API_BACKEND_ID)?.status ?? "unchecked" : "unconfigured",
    openaiApiActionHint: openaiCred ? null : "在设置中配置 OPENAI_API_KEY",
    deepseekApiCredentialConfigured: deepseekCred,
    deepseekApiStatusKind: deepseekCred ? apiProbes.get(host)?.get(DEEPSEEK_API_BACKEND_ID)?.status ?? "unchecked" : "unconfigured",
    deepseekApiActionHint: deepseekCred ? null : "在设置中配置 DEEPSEEK_API_KEY",
  });
}

export async function ensureBackendsReadyForIds(
  host: WorkspaceHost,
  backendIds: Iterable<string>,
): Promise<void> {
  if (!host.store || host.store.workspaceMode === "restored-read-only") return;
  const needed = new Set(backendIds);
  const canAutoDiscover = isAutoDiscoveryEnabled(host);

  if (needed.has(CODEX_BACKEND_ID) || needed.has("codex")) {
    if (!host.codex && host.codexConfig === undefined && canAutoDiscover) {
      const envConfig = resolveCodexConfigFromEnv();
      if (envConfig) {
        host.codexConfig = envConfig;
      } else {
        const discovered = discoverInstalledCli("codex");
        if (discovered.found && discovered.executable) {
          host.codexConfig = {
            executable: discovered.executable,
            expectedVersion: null,
            model: process.env.PA_CODEX_MODEL?.trim() || DEFAULT_CODEX_MODEL,
          };
        }
      }
    }
    const codex = ensureCodex(host);
    if (codex) {
      syncHostBackendsToRuntime(host);
      if (codex.getStatus().checkedAt === null) {
        await checkCodex(codex).catch(() => undefined);
      }
    }
  }

  if (needed.has(AGY_BACKEND_ID)) {
    if (!host.agy && host.agyConfig === undefined && !process.env.PA_AGY_EXECUTABLE && canAutoDiscover) {
      const discovered = discoverInstalledCli("agy");
      if (discovered.found && discovered.executable) {
        host.agyConfig = { executable: discovered.executable };
      }
    }
    const agy = ensureAgy(host);
    syncHostBackendsToRuntime(host);
    if ((host.agyConfig?.executable || process.env.PA_AGY_EXECUTABLE) && agy.getStatus().checkedAt === null) {
      await agy.check(true).catch(() => undefined);
    }
  }

  if (needed.has(DSH_BACKEND_ID)) {
    await ensureDsh(host).check();
    syncHostBackendsToRuntime(host);
  }
}

export async function ensureCodexCapabilitiesDiscovered(host: WorkspaceHost): Promise<void> {
  await ensureBackendsReadyForIds(host, [CODEX_BACKEND_ID]);
}

export async function ensureAgyCapabilitiesDiscovered(host: WorkspaceHost): Promise<void> {
  if (!host.store || host.store.workspaceMode === "restored-read-only") return;
  if (!host.agyConfig?.executable && !process.env.PA_AGY_EXECUTABLE) return;
  const agy = ensureAgy(host);
  if (agy.getStatus().checkedAt === null) {
    await agy.check().catch(() => undefined);
  }
}

export async function handleBackendsGet(
  host: WorkspaceHost,
  request: IncomingMessage,
  url: URL,
  options: ServerOptions,
  response: ServerResponse,
): Promise<boolean> {
  if (url.pathname === "/api/backends/capabilities") {
    await ensureCodexCapabilitiesDiscovered(host);
    await ensureAgyCapabilitiesDiscovered(host);
    json(response, 200, { backends: hostCapabilities(host) });
    return true;
  }

  if (url.pathname === "/api/backends/credentials") {
    if (!checkOriginAndHost(request, options, response)) {
      return true;
    }
    json(response, 200, { credentials: getHostModelApiCredentials(host) });
    return true;
  }

  if (url.pathname === "/api/providers/codex") {
    if (url.search.length > 0) {
      throw new QueueError("INVALID_INPUT", "GET /api/providers/codex does not accept query parameters");
    }
    if (!host.store) {
      json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
      return true;
    }
    json(response, 200, deriveCodexStatus(host));
    return true;
  }

  if (url.pathname === "/api/providers/agy") {
    if (url.search.length > 0) {
      throw new QueueError("INVALID_INPUT", "GET /api/providers/agy does not accept query parameters");
    }
    if (!host.store) {
      json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
      return true;
    }
    await ensureAgyCapabilitiesDiscovered(host);
    json(response, 200, deriveAgyStatus(host));
    return true;
  }

  if (url.pathname === "/api/agent-sessions") {
    if (!host.store) {
      json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
      return true;
    }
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
    return true;
  }

  if (url.pathname === "/api/agent-approvals") {
    if (!host.store) {
      json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
      return true;
    }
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
    return true;
  }

  return false;
}

export async function handleBackendsDelete(
  host: WorkspaceHost,
  request: IncomingMessage,
  url: URL,
  options: ServerOptions,
  response: ServerResponse,
): Promise<boolean> {
  const deleteCredMatch = url.pathname.match(/^\/api\/backends\/credentials\/([^/]+)$/);
  if (!deleteCredMatch) return false;

  if (!sameOrigin(request, options)) {
    json(response, 403, { error: "origin rejected", code: "FORBIDDEN" });
    return true;
  }
  const targetBackend = decodePathParam(deleteCredMatch[1], "backend");
  if (targetBackend !== OPENAI_API_BACKEND_ID && targetBackend !== DEEPSEEK_API_BACKEND_ID) {
    json(response, 400, { error: `unsupported credential backend '${targetBackend}'`, code: "INVALID_INPUT" });
    return true;
  }
  host.delegations?.credentialChanged(targetBackend);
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
  return true;
}

export async function handleUnboundBackendsPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (pathname === "/api/backends/credentials") {
    const rawBackend = typeof data.backend === "string" ? data.backend.trim() : "";
    if (rawBackend !== OPENAI_API_BACKEND_ID && rawBackend !== DEEPSEEK_API_BACKEND_ID) {
      json(response, 400, { error: "backend must be 'openai-api' or 'deepseek-api'", code: "INVALID_INPUT" });
      return true;
    }
    const hasApiKey = "apiKey" in data && data.apiKey !== undefined;
    const hasBaseUrl = "baseUrl" in data && data.baseUrl !== undefined;
    if (!hasApiKey && !hasBaseUrl) {
      json(response, 400, { error: "apiKey or baseUrl must be provided", code: "INVALID_INPUT" });
      return true;
    }
    let nextApiKey: string | undefined;
    if (hasApiKey) {
      if (typeof data.apiKey !== "string") {
        json(response, 400, { error: "apiKey must be a string", code: "INVALID_INPUT" });
        return true;
      }
      const trimmedKey = data.apiKey.trim();
      if (!trimmedKey && !hasBaseUrl) {
        json(response, 400, { error: "apiKey cannot be empty", code: "INVALID_INPUT" });
        return true;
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
        return true;
      }
      validatedBaseUrl = check.value;
    }
    const existingCfg =
      rawBackend === OPENAI_API_BACKEND_ID
        ? { ...(host.openAiApiConfig ?? {}) }
        : { ...(host.deepSeekApiConfig ?? {}) };
    // Changing destination must not silently forward a saved official key,
    // or adopt an environment credential, for the new endpoint.
    if (hasBaseUrl && !nextApiKey) {
      const previous = resolveModelApiBaseUrl(rawBackend, existingCfg);
      if (previous !== validatedBaseUrl || !resolveModelApiKey(rawBackend, existingCfg)) {
        json(response, 400, { error: "更换模型地址时，请同时填写与新地址配对的 API Key。", code: "INVALID_INPUT" });
        return true;
      }
    }
    if (nextApiKey !== undefined) {
      existingCfg.apiKey = nextApiKey;
    }
    if (hasBaseUrl) {
      existingCfg.baseUrl = validatedBaseUrl;
    } else if (nextApiKey && existingCfg.baseUrl === undefined) {
      existingCfg.baseUrl = null;
    }
    host.delegations?.credentialChanged(rawBackend);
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
    return true;
  }

  if (pathname === "/api/backends/probe") {
    const rawTarget =
      data.backend === undefined ? "all" : typeof data.backend === "string" ? data.backend.trim() : "";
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
      return true;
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
    return true;
  }

  return false;
}

export async function handleCodexPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
  getWorkspaceBinding: (host: WorkspaceHost) => WorkspaceBinding | null,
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
    const status = codex ? await checkCodex(codex) : unconfiguredCodexStatus();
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

export async function handleAgyPost(
  host: WorkspaceHost,
  pathname: string,
  data: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (pathname === "/api/providers/agy/check") {
    assertExactRequestFields(data, [], "agy check request");
    const agyStatus = await ensureAgy(host).check(true);
    json(response, 200, { agyStatus, backends: hostCapabilities(host) });
    return true;
  }

  if (pathname === "/api/providers/agy/config") {
    assertExactRequestFields(data, ["executable"], "agy config request");
    const execVal =
      data.executable === null
        ? null
        : typeof data.executable === "string"
          ? data.executable.trim() || null
          : undefined;
    if (execVal === undefined) {
      json(response, 400, { error: "executable must be a string or null" });
      return true;
    }
    host.agyConfig = { ...(host.agyConfig ?? {}), executable: execVal };
    const agyStatus = ensureAgy(host).setExecutable(execVal);
    json(response, 200, { agyStatus, backends: hostCapabilities(host) });
    return true;
  }

  return false;
}
