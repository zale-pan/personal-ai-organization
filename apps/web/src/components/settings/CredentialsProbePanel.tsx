import { useEffect, useState } from "react";
import type {
  BackendCapabilityItem,
  BackendProbeResultItem,
  ModelApiCredentialSource,
  ModelApiCredentialView,
} from "../GroupSettings.tsx";
import { CheckIcon, CopyIcon, RefreshIcon } from "../Icons.tsx";

type ProviderStatusKind = "unchecked" | "ready" | "auth_required" | "not_installed" | "unconfigured" | "invalid_key" | "error";

interface ProviderSpec {
  id: "codex-app-server" | "agy" | "deepseek-harness" | "openai-api" | "deepseek-api";
  kind: "cli" | "api";
  defaultLabel: string;
  defaultUrlPlaceholder?: string;
}

const PROVIDER_SPECS: readonly ProviderSpec[] = [
  { id: "codex-app-server", kind: "cli", defaultLabel: "Codex" },
  { id: "agy", kind: "cli", defaultLabel: "Antigravity (AGY)" },
  { id: "deepseek-harness", kind: "cli", defaultLabel: "DeepSeek Harness" },
  {
    id: "openai-api",
    kind: "api",
    defaultLabel: "OpenAI API",
    defaultUrlPlaceholder: "https://api.openai.com/v1",
  },
  {
    id: "deepseek-api",
    kind: "api",
    defaultLabel: "DeepSeek API",
    defaultUrlPlaceholder: "https://api.deepseek.com",
  },
];

function statusPillLabel(kind: ProviderStatusKind): string {
  switch (kind) {
    case "unchecked": return "待探测";
    case "ready":
      return "已就绪";
    case "auth_required":
      return "需登录";
    case "unconfigured":
      return "未配置";
    case "not_installed":
      return "未安装";
    case "invalid_key":
      return "Key 无效";
    case "error":
      return "异常";
  }
}

function statusPillTone(kind: ProviderStatusKind): "ok" | "warn" | "muted" | "err" {
  switch (kind) {
    case "ready":
      return "ok";
    case "auth_required":
    case "unconfigured":
      return "warn";
    case "unchecked":
    case "not_installed":
      return "muted";
    case "invalid_key":
    case "error":
      return "err";
  }
}

function formatVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return /^[0-9]/.test(trimmed) ? `v${trimmed}` : trimmed;
}

function countCapabilityModels(cap?: BackendCapabilityItem): number {
  if (!cap) return 0;
  return cap.providers.reduce((sum, p) => sum + p.models.length, 0);
}

function resolveProviderStatus(
  spec: ProviderSpec,
  cap: BackendCapabilityItem | undefined,
  cred: ModelApiCredentialView | undefined,
  probe: BackendProbeResultItem | undefined,
): ProviderStatusKind {
  if (spec.id === "deepseek-harness" && cap?.statusKind) {
    return cap.statusKind === "auth_required" ? "invalid_key" : cap.statusKind;
  }
  if (probe) {
    if (probe.status === "ready") return "ready";
    if (probe.status === "unconfigured") return spec.kind === "cli" ? "not_installed" : "unconfigured";
    if (probe.status === "auth_error" || probe.httpStatus === 401 || probe.httpStatus === 403) {
      return spec.kind === "cli" ? "auth_required" : "invalid_key";
    }
    return "error";
  }
  if (cap?.statusKind) {
    return cap.statusKind;
  }
  if (spec.kind === "api") {
    return cred?.configured ? "ready" : "unconfigured";
  }
  return cap?.available ? "ready" : "not_installed";
}

function formatProbeErrorMessage(
  probe: BackendProbeResultItem | undefined,
  statusKind: ProviderStatusKind,
  isApi: boolean,
  devMode: boolean,
): string | null {
  if (!probe || probe.ok) return null;
  if (devMode) return probe.reason || null;
  if (statusKind === "unconfigured" || statusKind === "not_installed") return null;
  const raw = probe.reason ?? "";
  if (
    statusKind === "invalid_key" ||
    probe.status === "auth_error" ||
    probe.httpStatus === 401 ||
    probe.httpStatus === 403 ||
    /401|authentication fails|invalid.?api.?key|unauthorized/i.test(raw)
  ) {
    return isApi ? "API Key 无效" : "请先完成本地登录";
  }
  if (statusKind === "auth_required") {
    return "请先完成本地登录";
  }
  if (/timeout|timed out|abort/i.test(raw)) {
    return "连接超时，请检查网络";
  }
  if (/enotfound|econnrefused|network|fetch failed/i.test(raw)) {
    return "无法连接服务，请检查网络";
  }
  return "连接异常，请稍后重试";
}

export interface CredentialsProbePanelProps {
  devMode?: boolean;
  effectiveCapabilities: BackendCapabilityItem[];
  modelCredentials?: Record<"openai-api" | "deepseek-api", ModelApiCredentialView> | null;
  credentialsBusy?: boolean;
  credentialsMessage?: string;
  probeResults?: Record<string, BackendProbeResultItem>;
  probeBusy?: boolean;
  onSaveCredential?: (input: {
    backend: "openai-api" | "deepseek-api";
    apiKey?: string;
    baseUrl?: string | null;
  }) => Promise<boolean>;
  onClearCredential?: (backend: "openai-api" | "deepseek-api") => Promise<void>;
  onProbeBackends?: (
    backend?: "all" | "codex-app-server" | "deepseek-harness" | "agy" | "openai-api" | "deepseek-api",
  ) => Promise<void>;
}

export function CredentialsProbePanel({
  devMode = false,
  effectiveCapabilities,
  modelCredentials,
  credentialsBusy = false,
  credentialsMessage = "",
  probeResults,
  probeBusy = false,
  onSaveCredential,
  onClearCredential,
  onProbeBackends,
}: CredentialsProbePanelProps) {
  const [openAiKeyInput, setOpenAiKeyInput] = useState("");
  const [openAiBaseUrlInput, setOpenAiBaseUrlInput] = useState("");
  const [deepSeekKeyInput, setDeepSeekKeyInput] = useState("");
  const [deepSeekBaseUrlInput, setDeepSeekBaseUrlInput] = useState("");
  const [expandedUrlFor, setExpandedUrlFor] = useState<Record<string, boolean>>({});
  const [expandedHintFor, setExpandedHintFor] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmClearFor, setConfirmClearFor] = useState<string | null>(null);

  useEffect(() => {
    setOpenAiBaseUrlInput(modelCredentials?.["openai-api"]?.baseUrl ?? "");
    setDeepSeekBaseUrlInput(modelCredentials?.["deepseek-api"]?.baseUrl ?? "");
  }, [modelCredentials?.["openai-api"]?.baseUrl, modelCredentials?.["deepseek-api"]?.baseUrl]);

  const handleCopyCommand = (id: string, command: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(command).catch(() => {});
    }
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((prev) => (prev === id ? null : prev));
    }, 1800);
  };

  return (
    <section className="soft-card" aria-label="model-credentials-and-probe">
      <div className="row-between">
        <h3>模型与接入</h3>
        {onProbeBackends && (
          <button
            type="button"
            className="btn btn-soft btn-xs"
            aria-label="probe-all-backends"
            disabled={probeBusy}
            onClick={() => void onProbeBackends("all")}
          >
            <RefreshIcon size={12} />
            <span>{probeBusy ? "探测中…" : "全部探测"}</span>
          </button>
        )}
      </div>

      {credentialsMessage && (
        <div className="status-box" role="status" data-testid="credentials-status-message">
          {credentialsMessage}
        </div>
      )}

      <div className="provider-grid">
        {PROVIDER_SPECS.map((spec) => {
          const cap = effectiveCapabilities.find((item) => item.id === spec.id);
          const probe = probeResults?.[spec.id];
          const isApi = spec.kind === "api";
          const apiId = isApi ? (spec.id as "openai-api" | "deepseek-api") : null;
          const cred: ModelApiCredentialView | undefined = apiId
            ? modelCredentials?.[apiId] ?? {
                configured: false,
                source: "none" as ModelApiCredentialSource,
                maskedKey: null,
                baseUrl: null,
              }
            : undefined;

          const statusKind = resolveProviderStatus(spec, cap, cred, probe);
          const displayLabel = devMode ? (cap?.label || spec.defaultLabel) : spec.defaultLabel;
          const versionText = formatVersion(cap?.entryVersion);
          const modelCount = typeof probe?.modelsCount === "number" ? probe.modelsCount : countCapabilityModels(cap);

          const metaParts: string[] = [];
          if (devMode) {
            if (versionText) metaParts.push(versionText);
            if (isApi && cred?.configured && cred.maskedKey) metaParts.push(cred.maskedKey);
            if (modelCount > 0) metaParts.push(`${modelCount} 模型`);
            if (probe) metaParts.push(`${probe.latencyMs}ms`);
          }

          const keyValue = apiId === "openai-api" ? openAiKeyInput : deepSeekKeyInput;
          const setKeyValue = apiId === "openai-api" ? setOpenAiKeyInput : setDeepSeekKeyInput;
          const baseUrlValue = apiId === "openai-api" ? openAiBaseUrlInput : deepSeekBaseUrlInput;
          const setBaseUrlValue = apiId === "openai-api" ? setOpenAiBaseUrlInput : setDeepSeekBaseUrlInput;
          const hasCustomBaseUrl = Boolean(cred?.baseUrl?.trim());
          const showBaseUrlInput = Boolean(expandedUrlFor[spec.id] || hasCustomBaseUrl);

          const actionHint = !isApi && statusKind !== "ready" ? cap?.actionHint?.trim() || null : null;
          const showActionHint = Boolean(actionHint && (devMode || expandedHintFor[spec.id]));
          const errorLine = spec.id === "deepseek-harness"
            ? (statusKind === "ready" ? `${modelCount} 个模型 · 与 DeepSeek API 共用官方密钥` : cap?.reason)
            : formatProbeErrorMessage(probe, statusKind, isApi, devMode);

          return (
            <div
              key={spec.id}
              className={`provider-card${isApi ? " provider-card--api" : " provider-card--cli"}`}
              data-testid={isApi ? `credential-card-${spec.id}` : `provider-card-${spec.id}`}
            >
              <div className="provider-card-head">
                <div className="provider-card-title">
                  <strong>{displayLabel}</strong>
                  <span className={`tag ${statusPillTone(statusKind)}`} data-testid={`provider-status-${spec.id}`}>
                    {statusPillLabel(statusKind)}
                  </span>
                  {metaParts.length > 0 && (
                    <span className="provider-meta" data-testid={probe ? `probe-result-${spec.id}` : undefined}>
                      {metaParts.join(" · ")}
                    </span>
                  )}
                </div>

                {!isApi && (
                  <div className="provider-head-actions">
                    {actionHint && spec.id !== "deepseek-harness" && !devMode && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        aria-expanded={showActionHint}
                        onClick={() =>
                          setExpandedHintFor((prev) => ({
                            ...prev,
                            [spec.id]: !prev[spec.id],
                          }))
                        }
                      >
                        {showActionHint ? "收起" : statusKind === "auth_required" ? "登录方式" : "安装方式"}
                      </button>
                    )}
                    {onProbeBackends && (
                      <button
                        type="button"
                        className="btn btn-soft btn-xs"
                        aria-label={`probe-backend-${spec.id}`}
                        disabled={probeBusy}
                        onClick={() => void onProbeBackends(spec.id)}
                      >
                        <RefreshIcon size={12} />
                        <span>探测</span>
                      </button>
                    )}
                  </div>
                )}

                {isApi && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    aria-expanded={showBaseUrlInput}
                    onClick={() =>
                      setExpandedUrlFor((prev) => ({
                        ...prev,
                        [spec.id]: !showBaseUrlInput,
                      }))
                    }
                  >
                    {showBaseUrlInput ? "收起接口" : "自定义接口"}
                  </button>
                )}
              </div>

              {showActionHint && actionHint && (
                <div className="provider-cmd-chip" data-testid={`provider-hint-${spec.id}`}>
                  <code>{actionHint}</code>
                  <button
                    type="button"
                    className="provider-cmd-copy"
                    aria-label={`copy-hint-${spec.id}`}
                    title="复制命令"
                    onClick={() => handleCopyCommand(spec.id, actionHint)}
                  >
                    {copiedId === spec.id ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                  </button>
                </div>
              )}

              {isApi && apiId && cred && (
                <>
                  <div className="provider-api-row">
                    <input
                      type="password"
                      autoComplete="off"
                      className="ctrl"
                      aria-label={`${apiId}-api-key`}
                      disabled={credentialsBusy}
                      value={keyValue}
                      onChange={(e) => setKeyValue(e.target.value)}
                      placeholder={
                        cred.configured && cred.maskedKey
                          ? `已配置 (${cred.maskedKey})，输入新 Key 可更新`
                          : "粘贴 API Key (sk-...)"
                      }
                    />
                    {onSaveCredential && (() => {
                      const isDirty = Boolean(
                        keyValue.trim() || baseUrlValue.trim() !== (cred.baseUrl ?? ""),
                      );
                      return (
                        <button
                          type="button"
                          className={`btn ${isDirty ? "btn-primary" : "btn-soft"} btn-xs`}
                          aria-label={`save-credential-${apiId}`}
                          disabled={credentialsBusy || !isDirty}
                          onClick={() => {
                            const trimmedKey = keyValue.trim();
                            const trimmedUrl = baseUrlValue.trim();
                            void onSaveCredential({
                              backend: apiId,
                              ...(trimmedKey ? { apiKey: trimmedKey } : {}),
                              baseUrl: trimmedUrl || null,
                            }).then((ok) => {
                              if (ok) setKeyValue("");
                            });
                          }}
                        >
                          保存
                        </button>
                      );
                    })()}
                    {onProbeBackends && (
                      <button
                        type="button"
                        className="btn btn-soft btn-xs"
                        aria-label={`probe-backend-${apiId}`}
                        disabled={probeBusy}
                        onClick={() => void onProbeBackends(apiId)}
                      >
                        测试
                      </button>
                    )}
                    {onClearCredential && cred.configured && (
                      confirmClearFor === apiId ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-danger-soft btn-xs"
                            aria-label={`confirm-clear-credential-${apiId}`}
                            disabled={credentialsBusy}
                            onClick={() => {
                              void onClearCredential(apiId).finally(() => {
                                setConfirmClearFor((prev) => (prev === apiId ? null : prev));
                              });
                            }}
                          >
                            {credentialsBusy ? "清除中…" : "确认清除"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-soft btn-xs"
                            aria-label={`cancel-clear-credential-${apiId}`}
                            disabled={credentialsBusy}
                            onClick={() => setConfirmClearFor(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-soft btn-xs"
                          aria-label={`clear-credential-${apiId}`}
                          disabled={credentialsBusy}
                          onClick={() => setConfirmClearFor(apiId)}
                        >
                          清除
                        </button>
                      )
                    )}
                  </div>

                  {showBaseUrlInput && (
                    <div className="provider-url-row">
                      <input
                        type="url"
                        autoComplete="off"
                        className="ctrl"
                        aria-label={`${apiId}-base-url`}
                        disabled={credentialsBusy}
                        value={baseUrlValue}
                        onChange={(e) => setBaseUrlValue(e.target.value)}
                        placeholder={`自定义接口地址（默认 ${spec.defaultUrlPlaceholder}）`}
                      />
                    </div>
                  )}
                </>
              )}

              {errorLine && (
                <div className={statusKind === "ready" ? "provider-hint" : "provider-error-line"} role="status">
                  {errorLine}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
