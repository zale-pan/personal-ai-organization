import { createHash } from "node:crypto";

export type RoleBackendId =
  | "codex-app-server"
  | "deepseek-harness"
  | "agy"
  | "openai-api"
  | "deepseek-api"
  | "none";

export interface RoleBackendConfig {
  backend: RoleBackendId;
  provider: string | null;
  model: string | null;
  effort: string | null;
  configVersion: number;
}

export interface BackendModelCapability {
  id: string;
  efforts: string[];
  defaultEffort: string | null;
  verified: boolean;
}

export interface BackendProviderCapability {
  id: string;
  models: BackendModelCapability[];
}

export type BackendCapabilityStatusKind =
  | "unchecked"
  | "ready"
  | "auth_required"
  | "not_installed"
  | "unconfigured"
  | "error";

export interface BackendCapabilityEntry {
  id: string;
  label: string;
  available: boolean;
  entryVersion: string | null;
  credentialConfigured?: boolean;
  reason?: string;
  statusKind?: BackendCapabilityStatusKind;
  detectedPath?: string | null;
  actionHint?: string | null;
  providers: BackendProviderCapability[];
}

export const DEFAULT_CODEX_PROVIDER = "openai";
export const DEFAULT_CODEX_MODEL = "gpt-5.3-codex";
export const DEFAULT_CODEX_EFFORT = "medium";

export const DEFAULT_DSH_PROVIDER = "deepseek-official";
export const DEFAULT_DSH_MODEL = "deepseek-flash";
export const DEFAULT_DSH_EFFORT = "low";

export const AGY_DEFAULT_PROVIDER = "antigravity-local";

export const OPENAI_API_BACKEND_ID = "openai-api";
export const OPENAI_API_PROVIDER = "openai-official";
export const OPENAI_API_DEFAULT_MODEL = "gpt-5-mini-2025-08-07";
export const OPENAI_API_DEFAULT_EFFORT = "low";
export const OPENAI_API_SUPPORTED_EFFORTS = ["low", "medium", "high"] as const;

export const DEEPSEEK_API_BACKEND_ID = "deepseek-api";
export const DEEPSEEK_API_PROVIDER = "deepseek-official";
export const DEEPSEEK_API_DEFAULT_MODEL = "deepseek-flash";

export const CODEX_SUPPORTED_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export const DSH_SUPPORTED_EFFORTS = ["off", "low", "high", "max"] as const;

export function getBackendCapabilities(options?: {
  codexVersion?: string | null;
  codexAvailable?: boolean;
  codexReason?: string | null;
  codexStatusKind?: BackendCapabilityStatusKind;
  codexDetectedPath?: string | null;
  codexActionHint?: string | null;
  codexModels?: string[];
  codexDiscoveredModels?: Array<{ id: string; efforts: string[]; defaultEffort: string | null }>;
  dshVersion?: string | null;
  dshAvailable?: boolean;
  dshReason?: string | null;
  dshStatusKind?: BackendCapabilityStatusKind;
  dshDetectedPath?: string | null;
  dshActionHint?: string | null;
  dshModels?: string[];
  agyVersion?: string | null;
  agyAvailable?: boolean;
  agyReason?: string | null;
  agyStatusKind?: BackendCapabilityStatusKind;
  agyDetectedPath?: string | null;
  agyActionHint?: string | null;
  agyProvider?: string;
  agyModels?: BackendModelCapability[];
  openaiApiAvailable?: boolean;
  openaiApiCredentialConfigured?: boolean;
  openaiApiVersion?: string | null;
  openaiApiStatusKind?: BackendCapabilityStatusKind;
  openaiApiActionHint?: string | null;
  openaiApiModels?: string[];
  deepseekApiAvailable?: boolean;
  deepseekApiCredentialConfigured?: boolean;
  deepseekApiVersion?: string | null;
  deepseekApiStatusKind?: BackendCapabilityStatusKind;
  deepseekApiActionHint?: string | null;
  deepseekApiModels?: string[];
}): BackendCapabilityEntry[] {
  const codexModels: BackendModelCapability[] =
    options?.codexDiscoveredModels !== undefined
      ? options.codexDiscoveredModels.map((m) => ({
          id: m.id,
          efforts: [...m.efforts],
          defaultEffort: m.defaultEffort,
          verified: true,
        }))
      : (options?.codexModels?.length ? options.codexModels : [DEFAULT_CODEX_MODEL]).map((m) => ({
          id: m,
          efforts: [...CODEX_SUPPORTED_EFFORTS],
          defaultEffort: DEFAULT_CODEX_EFFORT,
          verified: true,
        }));
  const dshModels = (options?.dshModels ?? []).map((m) => ({
    id: m,
    efforts: [...DSH_SUPPORTED_EFFORTS],
    defaultEffort: DEFAULT_DSH_EFFORT,
    verified: options?.dshModels?.includes(m) ?? false,
  }));

  return [
    {
      id: "codex-app-server",
      label: "Codex App Server",
      available: options?.codexAvailable ?? true,
      entryVersion: options?.codexVersion ?? "0.169.0-alpha.11.1",
      ...(options?.codexReason ? { reason: options.codexReason } : {}),
      ...(options?.codexStatusKind !== undefined ? { statusKind: options.codexStatusKind } : {}),
      ...(options?.codexDetectedPath !== undefined ? { detectedPath: options.codexDetectedPath } : {}),
      ...(options?.codexActionHint !== undefined ? { actionHint: options.codexActionHint } : {}),
      providers: [
        {
          id: DEFAULT_CODEX_PROVIDER,
          models: codexModels,
        },
      ],
    },
    {
      id: "deepseek-harness",
      label: "DeepSeek Harness（副本写入）",
      available: options?.dshAvailable ?? false,
      entryVersion: options?.dshVersion ?? "0.2.2-rc.5",
      ...(options?.dshReason ? { reason: options.dshReason } : {}),
      ...(options?.dshStatusKind !== undefined ? { statusKind: options.dshStatusKind } : {}),
      ...(options?.dshDetectedPath !== undefined ? { detectedPath: options.dshDetectedPath } : {}),
      ...(options?.dshActionHint !== undefined ? { actionHint: options.dshActionHint } : {}),
      providers: [
        {
          id: DEFAULT_DSH_PROVIDER,
          models: dshModels,
        },
      ],
    },
    {
      id: "agy",
      label: "Antigravity (AGY)",
      available: options?.agyAvailable ?? false,
      entryVersion: options?.agyVersion ?? null,
      ...(options?.agyAvailable
        ? {}
        : {
            reason:
              options?.agyReason ??
              "未在宿主 PATH 中发现日常安装的 agy.exe；请在群设置中手动指定 agy.exe 绝对路径",
          }),
      ...(options?.agyStatusKind !== undefined ? { statusKind: options.agyStatusKind } : {}),
      ...(options?.agyDetectedPath !== undefined ? { detectedPath: options.agyDetectedPath } : {}),
      ...(options?.agyActionHint !== undefined ? { actionHint: options.agyActionHint } : {}),
      providers:
        options?.agyAvailable && options.agyModels && options.agyModels.length > 0
          ? [
              {
                id: options.agyProvider ?? AGY_DEFAULT_PROVIDER,
                models: options.agyModels.map((m) => ({
                  id: m.id,
                  efforts: [...m.efforts],
                  defaultEffort: m.defaultEffort,
                  verified: m.verified,
                })),
              },
            ]
          : [],
    },
    {
      id: OPENAI_API_BACKEND_ID,
      label: "OpenAI API (Responses)",
      available: options?.openaiApiAvailable ?? true,
      entryVersion: options?.openaiApiVersion ?? "responses-v1",
      credentialConfigured: options?.openaiApiCredentialConfigured ?? false,
      ...(options?.openaiApiCredentialConfigured === false
        ? { reason: "宿主未注入 OPENAI_API_KEY 凭据，执行时将阻止外发请求" }
        : {}),
      ...(options?.openaiApiStatusKind !== undefined ? { statusKind: options.openaiApiStatusKind } : {}),
      ...(options?.openaiApiActionHint !== undefined ? { actionHint: options.openaiApiActionHint } : {}),
      providers: [
        {
          id: OPENAI_API_PROVIDER,
          models: (options?.openaiApiModels?.length ? options.openaiApiModels : [OPENAI_API_DEFAULT_MODEL]).map(
            (m) => ({
              id: m,
              efforts: [...OPENAI_API_SUPPORTED_EFFORTS],
              defaultEffort: OPENAI_API_DEFAULT_EFFORT,
              verified: true,
            }),
          ),
        },
      ],
    },
    {
      id: DEEPSEEK_API_BACKEND_ID,
      label: "DeepSeek API (Chat Completions)",
      available: options?.deepseekApiAvailable ?? true,
      entryVersion: options?.deepseekApiVersion ?? "chat-v1",
      credentialConfigured: options?.deepseekApiCredentialConfigured ?? false,
      ...(options?.deepseekApiCredentialConfigured === false
        ? { reason: "宿主未注入 DEEPSEEK_API_KEY 凭据，执行时将阻止外发请求" }
        : {}),
      ...(options?.deepseekApiStatusKind !== undefined ? { statusKind: options.deepseekApiStatusKind } : {}),
      ...(options?.deepseekApiActionHint !== undefined ? { actionHint: options.deepseekApiActionHint } : {}),
      providers: [
        {
          id: DEEPSEEK_API_PROVIDER,
          models: (options?.deepseekApiModels?.length
            ? options.deepseekApiModels
            : [DEEPSEEK_API_DEFAULT_MODEL, "deepseek-chat"]
          ).map((m) => ({
            id: m,
            efforts: [],
            defaultEffort: null,
            verified: true,
          })),
        },
      ],
    },
  ];
}

export function normalizeLegacyRoleBackendConfig(agentConfig: string): RoleBackendConfig {
  if (agentConfig === "deepseek-harness") {
    return {
      backend: "deepseek-harness",
      provider: DEFAULT_DSH_PROVIDER,
      model: DEFAULT_DSH_MODEL,
      effort: DEFAULT_DSH_EFFORT,
      configVersion: 1,
    };
  }
  if (agentConfig === "codex-app-server") {
    return {
      backend: "codex-app-server",
      provider: DEFAULT_CODEX_PROVIDER,
      model: DEFAULT_CODEX_MODEL,
      effort: DEFAULT_CODEX_EFFORT,
      configVersion: 1,
    };
  }
  return {
    backend: "none",
    provider: null,
    model: null,
    effort: null,
    configVersion: 1,
  };
}

export function validateRoleBackendConfig(
  input: {
    backend?: string | null;
    agentConfig?: string | null;
    provider?: string | null;
    model?: string | null;
    effort?: string | null;
    configVersion?: number;
  },
  capabilities: BackendCapabilityEntry[] = getBackendCapabilities(),
): RoleBackendConfig {
  const rawBackend = (input.backend ?? input.agentConfig ?? "none").trim();
  if (!rawBackend || rawBackend === "none") {
    return {
      backend: "none",
      provider: null,
      model: null,
      effort: null,
      configVersion: Number.isInteger(input.configVersion) && (input.configVersion ?? 0) > 0 ? input.configVersion! : 1,
    };
  }

  const cap = capabilities.find((c) => c.id === rawBackend);
  if (!cap) {
    throw new Error(`unsupported backend '${rawBackend}'`);
  }
  if (!cap.available) {
    throw new Error(cap.reason ?? `backend '${rawBackend}' is unavailable`);
  }

  const defaultProvider = cap.providers[0];
  const providerId = (input.provider ?? defaultProvider?.id ?? "").trim();
  const providerCap = cap.providers.find((p) => p.id === providerId);
  if (!providerCap) {
    throw new Error(`unsupported provider '${providerId}' for backend '${rawBackend}'`);
  }

  const defaultModel = providerCap.models[0];
  const modelId = (input.model ?? defaultModel?.id ?? "").trim();
  const modelCap = providerCap.models.find((m) => m.id === modelId);
  if (!modelCap) {
    if (rawBackend === "deepseek-harness") throw new Error(`unsupported model: 账号未列出 ${modelId}，请重新选择 DeepSeek 模型`);
    throw new Error(`unsupported model '${modelId}' for backend '${rawBackend}' and provider '${providerId}'`);
  }
  if (!modelCap.verified) {
    throw new Error(`unverified model '${modelId}' cannot be selected for backend '${rawBackend}'`);
  }

  const rawEffort = input.effort === undefined ? modelCap.defaultEffort : input.effort;
  const effort = rawEffort === null || rawEffort === "" ? null : String(rawEffort).trim();
  if (effort !== null && !modelCap.efforts.includes(effort)) {
    throw new Error(`unsupported effort '${effort}' for backend '${rawBackend}' and model '${modelId}'`);
  }

  return {
    backend: rawBackend as RoleBackendId,
    provider: providerCap.id,
    model: modelCap.id,
    effort,
    configVersion: Number.isInteger(input.configVersion) && (input.configVersion ?? 0) > 0 ? input.configVersion! : 1,
  };
}

export function isRoleBackendConfigValid(
  input: {
    backend?: string | null;
    agentConfig?: string | null;
    provider?: string | null;
    model?: string | null;
    effort?: string | null;
    configVersion?: number;
  },
  capabilities: BackendCapabilityEntry[] = getBackendCapabilities(),
): { valid: boolean; reason?: string } {
  try {
    validateRoleBackendConfig(input, capabilities);
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function computeMemberConfigFingerprint(config: RoleBackendConfig): string {
  const canonical = JSON.stringify({
    backend: config.backend,
    provider: config.provider,
    model: config.model,
    effort: config.effort,
    configVersion: config.configVersion,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
