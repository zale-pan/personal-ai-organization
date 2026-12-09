import { useEffect, useState } from "react";
import type {
  BackendCapabilityItem,
  BackendProbeResultItem,
  ModelApiCredentialSource,
  ModelApiCredentialView,
} from "../GroupSettings.tsx";
import { CheckIcon, CopyIcon, RefreshIcon } from "../Icons.tsx";

type ProviderStatusKind = "ready" | "auth_required" | "not_installed" | "unconfigured" | "error";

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
    case "ready":
      return "已就绪";
    case "auth_required":
      return "需登录";
    case "unconfigured":
      return "未配置";
    case "not_installed":
      return "未安装";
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
    case "not_installed":
      return "muted";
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
  if (probe) {
    if (probe.status === "ready") return "ready";
    if (probe.status === "unconfigured") return spec.kind === "cli" ? "not_installed" : "unconfigured";
    if (probe.status === "auth_error") return spec.kind === "cli" ? "auth_required" : "error";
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

export interface CredentialsProbePanelProps {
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
  const [copiedId, setCopiedId] = useState<string | null>(null);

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

      <div className="provider-list">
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
          const displayLabel = cap?.label || spec.defaultLabel;
          const versionText = formatVersion(cap?.entryVersion);
          const modelCount = typeof probe?.modelsCount === "number" ? probe.modelsCount : countCapabilityModels(cap);

          const metaParts: string[] = [];
          if (versionText) metaParts.push(versionText);
          if (isApi && cred?.configured && cred.maskedKey) metaParts.push(cred.maskedKey);
          if (modelCount > 0) metaParts.push(`${modelCount} 模型`);
          if (probe) metaParts.push(`${probe.latencyMs}ms`);

          const keyValue = apiId === "openai-api" ? openAiKeyInput : deepSeekKeyInput;
          const setKeyValue = apiId === "openai-api" ? setOpenAiKeyInput : setDeepSeekKeyInput;
          const baseUrlValue = apiId === "openai-api" ? openAiBaseUrlInput : deepSeekBaseUrlInput;
          const setBaseUrlValue = apiId === "openai-api" ? setOpenAiBaseUrlInput : setDeepSeekBaseUrlInput;
          const hasCustomBaseUrl = Boolean(cred?.baseUrl?.trim());
          const showBaseUrlInput = Boolean(expandedUrlFor[spec.id] || hasCustomBaseUrl);

          const actionHint = !isApi && statusKind !== "ready" ? cap?.actionHint?.trim() || null : null;

          return (
            <div
              key={spec.id}
              className="provider-card"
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

                {!isApi && onProbeBackends && (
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

              {actionHint && (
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
                      placeholder="粘贴 API Key (sk-...)"
                    />
                    {onSaveCredential && (
                      <button
                        type="button"
                        className="btn btn-primary btn-xs"
                        aria-label={`save-credential-${apiId}`}
                        disabled={
                          credentialsBusy ||
                          (!keyValue.trim() && baseUrlValue.trim() === (cred.baseUrl ?? ""))
                        }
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
                    )}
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
                      <button
                        type="button"
                        className="btn btn-soft btn-xs"
                        aria-label={`clear-credential-${apiId}`}
                        disabled={credentialsBusy}
                        onClick={() => void onClearCredential(apiId)}
                      >
                        清除
                      </button>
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

              {probe && !probe.ok && probe.reason && (
                <div className="provider-error-line" role="status">
                  {probe.reason}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
