import type { BackendCapabilityItem, BackendProbeResultItem, ModelApiCredentialView } from "../GroupSettings.tsx";

export type ProviderStatusKind = NonNullable<BackendCapabilityItem["statusKind"]> | "invalid_key" | "configured" | "no_models";

export function providerStatusLabel(status: string): string {
  switch (status) {
    case "checking":
      return "检测中";
    case "unchecked":
      return "待检测";
    case "configured":
      return "已配置";
    case "unconfigured":
      return "未配置";
    case "auth_required":
      return "需登录";
    case "ready":
      return "可连接";
    case "running":
      return "运行中";
    case "error":
      return "故障";
    default:
      return "未连接";
  }
}

export function providerName(cap: BackendCapabilityItem): string {
  switch (cap.id) {
    case "codex-app-server": return "Codex";
    case "deepseek-harness": return "DeepSeek Harness";
    case "agy": return "Antigravity (AGY)";
    case "openai-api": return "OpenAI API";
    case "deepseek-api": return "DeepSeek API";
    default: return cap.label;
  }
}

export function connectionLabel(kind: ProviderStatusKind): string {
  switch (kind) {
    case "unchecked": return "未检测";
    case "configured": return "已配置，未检测";
    case "ready": return "可用";
    case "auth_required": return "需登录";
    case "unconfigured": return "未配置";
    case "not_installed": return "未安装";
    case "invalid_key": return "密钥无效";
    case "no_models": return "暂无可用模型";
    case "error": return "连接失败";
  }
}

// An API capability can be selectable before it has credentials. The current
// capability snapshot takes priority over probes of an older key or endpoint.
export function connectionStatus(
  cap?: BackendCapabilityItem,
  credential?: ModelApiCredentialView,
  probe?: BackendProbeResultItem,
): ProviderStatusKind {
  const api = cap?.id === "openai-api" || cap?.id === "deepseek-api" || Boolean(credential);
  const configured = cap?.credentialConfigured ?? credential?.configured;
  if (api && configured === false) return "unconfigured";
  const authError = api || cap?.id === "deepseek-harness" ? "invalid_key" : "auth_required";
  if (cap?.statusKind === "auth_required") return authError;
  if (cap?.statusKind === "unchecked") return api && configured ? "configured" : "unchecked";
  if (cap?.statusKind && cap.statusKind !== "ready") return cap.statusKind;
  if (!cap?.statusKind && probe && !probe.ok) {
    if (probe.status === "auth_error" || probe.httpStatus === 401 || probe.httpStatus === 403) return authError;
    if (probe.status === "unconfigured") return "unconfigured";
    return "error";
  }
  if (cap?.statusKind === "ready" || probe?.ok || (!api && cap?.available)) {
    if (cap && (!cap.available || !cap.providers[0]?.models.some(m => m.verified))) return "no_models";
    return "ready";
  }
  return api && configured ? "configured" : "unchecked";
}
