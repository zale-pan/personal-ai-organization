import type { AssistantBackend, DelegationProvider } from "../../../../../packages/contracts/delegation.ts";

export const providerName: Record<AssistantBackend, string> = {
  "codex-cli": "本机 Codex",
  "openai-api": "OpenAI",
  "deepseek-api": "DeepSeek",
};

export function modelLabel(provider: DelegationProvider) {
  const usage = provider.available && provider.backendId === "codex-cli" ? "（使用登录账号额度）" : "";
  return providerName[provider.backendId] + " · " + (provider.available ? provider.model : "未配置") + usage;
}

/** Keep a choice pinned even if a refresh reorders providers or changes the advertised model. */
export function availableChoice(providers: DelegationProvider[], choice?: DelegationProvider) {
  return providers.find(p => p.available && p.backendId === choice?.backendId && p.model === choice.model);
}

export function assistantTarget({ backendId, model }: DelegationProvider) {
  return backendId === "codex-cli" ? { backendId, model } : { backendId };
}
