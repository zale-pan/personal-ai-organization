import { useState, type RefObject } from "react";
import type {
  BackendCapabilityItem,
  BackendProbeResultItem,
  ModelApiCredentialView,
} from "../GroupSettings.tsx";
import { CheckIcon, ChevronDownIcon, CopyIcon, RefreshIcon } from "../Icons.tsx";

import { connectionLabel, connectionStatus, type ProviderStatusKind } from "./providerStatus.ts";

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

function statusPillTone(kind: ProviderStatusKind): "ok" | "warn" | "muted" | "err" {
  switch (kind) {
    case "ready":
      return "ok";
    case "auth_required":
    case "no_models":
      return "warn";
    case "unconfigured":
    case "configured":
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

function formatProbeErrorMessage(
  probe: BackendProbeResultItem | undefined,
  statusKind: ProviderStatusKind,
  isApi: boolean,
  devMode: boolean,
): string | null {
  if (!probe || probe.ok || statusKind === "ready" || statusKind === "configured" || statusKind === "unchecked") return null;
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
  disclosureRef?: RefObject<HTMLDetailsElement | null>;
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
  disclosureRef,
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
  const [draftUrls, setDraftUrls] = useState<Partial<Record<string, string>>>({});
  const [deepSeekKeyInput, setDeepSeekKeyInput] = useState("");
  const [expandedUrlFor, setExpandedUrlFor] = useState<Record<string, boolean>>({});
  const [expandedHintFor, setExpandedHintFor] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmClearFor, setConfirmClearFor] = useState<string | null>(null);

  const busy = credentialsBusy || probeBusy;
  const providers = PROVIDER_SPECS.map(spec => {
    const cap = effectiveCapabilities.find(item => item.id === spec.id);
    const apiId = spec.id === "openai-api" || spec.id === "deepseek-api" ? spec.id : null;
    const cred = apiId ? modelCredentials?.[apiId] : undefined;
    const probe = probeResults?.[spec.id];
    const statusKind = connectionStatus(cap, cred, probe);
    return { spec, cap, apiId, cred, probe, statusKind };
  });
  const problems = providers.filter(({ statusKind }) =>
    statusKind === "error" || statusKind === "invalid_key" || statusKind === "auth_required" || statusKind === "no_models");
  const available = providers.filter(({ statusKind }) => statusKind === "ready");
  const unsaved = Boolean(openAiKeyInput || deepSeekKeyInput || providers.some(({ apiId, cred }) =>
    apiId && draftUrls[apiId] != null && draftUrls[apiId] !== (cred?.baseUrl ?? "")));
  const summary = problems.length
    ? problems.map(({ spec, statusKind }) => spec.defaultLabel + " " + connectionLabel(statusKind)).join(" · ")
    : available.length ? available.map(({ spec }) => spec.defaultLabel).join("、") + " 可用" : "检测服务或配置 API 密钥";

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
    <section className="member-connections" aria-label="model-credentials-and-probe">
      <details className="member-disclosure" ref={disclosureRef} open={disclosureRef ? undefined : true}>
        <summary>
          <strong>模型连接与密钥</strong>
          <span className={problems.length ? "status-warn" : ""}>
            {probeBusy ? "正在检测…" : summary}{unsaved ? " · 未保存" : ""}
          </span>
          <ChevronDownIcon />
        </summary>
        <div className="member-disclosure-body">
          <div className="row-between">
            <h4>服务状态</h4>
            {onProbeBackends && (
              <button
                type="button"
                className="btn btn-soft btn-xs"
                aria-label="probe-all-backends"
                disabled={busy || unsaved}
                title={unsaved ? "请先保存修改" : "检测全部已配置的服务"}
                onClick={() => void onProbeBackends("all")}
              >
                <RefreshIcon size={12} />
                <span>{probeBusy ? "探测中…" : "全部探测"}</span>
              </button>
            )}
          </div>

          <div className="provider-grid">
            {providers.map(({ spec, cap, probe, statusKind, apiId, cred }) => {
              const isApi = spec.kind === "api";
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
              const baseUrlValue = draftUrls[spec.id] ?? cred?.baseUrl ?? "";
              const showBaseUrlInput = expandedUrlFor[spec.id] ?? Boolean(cred?.baseUrl?.trim());
              const dirty = Boolean(keyValue.trim() || baseUrlValue.trim() !== (cred?.baseUrl ?? ""));
              const optionalDsh = spec.id === "deepseek-harness" && statusKind === "not_installed";
              const actionHint = optionalDsh
                ? "npm ci --prefix .\\resources\\server\\packages\\execution\\dsh-runtime --omit=optional --ignore-scripts --no-fund --no-audit"
                : !isApi && statusKind !== "ready" ? cap?.actionHint?.trim() || null : null;
              const showActionHint = Boolean(actionHint && (devMode || expandedHintFor[spec.id]));
              const errorLine = formatProbeErrorMessage(probe, statusKind, isApi || spec.id === "deepseek-harness", devMode);
              const detail = spec.id === "deepseek-harness" && statusKind === "unconfigured"
                ? "使用下方的 DeepSeek API 密钥。"
                : errorLine || (statusKind === "error" ? cap?.reason || "请检查连接后重试。" : null);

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
                        {optionalDsh ? "未安装（可选）" : connectionLabel(statusKind)}
                      </span>
                      {metaParts.length > 0 && (
                        <span className="provider-meta" data-testid={probe ? `probe-result-${spec.id}` : undefined}>
                          {metaParts.join(" · ")}
                        </span>
                      )}
                    </div>

                    {!isApi && (
                      <div className="provider-head-actions">
                        {actionHint && (statusKind === "auth_required" || statusKind === "not_installed") && !devMode && (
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
                            disabled={busy}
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

                  {showActionHint && optionalDsh && (
                    <div className="member-note">
                      {cap?.reason} 桌面版请在程序目录用 Node.js 24 和 npm 运行下方命令。
                      从源码启动时，在仓库根目录运行 <code>npm run dsh:install</code>。完成后重新探测。
                    </div>
                  )}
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
                          disabled={busy}
                          value={keyValue}
                          onChange={(e) => setKeyValue(e.target.value)}
                          placeholder={
                            cred.configured && cred.maskedKey
                              ? `已配置 (${cred.maskedKey})，输入新 Key 可更新`
                              : "粘贴 API Key (sk-...)"
                          }
                        />
                        {onSaveCredential && (() => {
                          return (
                            <button
                              type="button"
                              className={`btn ${dirty ? "btn-primary" : "btn-soft"} btn-xs`}
                              aria-label={`save-credential-${apiId}`}
                              disabled={busy || !dirty}
                              onClick={() => {
                                const trimmedKey = keyValue.trim();
                                const trimmedUrl = baseUrlValue.trim();
                                void onSaveCredential({
                                  backend: apiId,
                                  ...(trimmedKey ? { apiKey: trimmedKey } : {}),
                                  baseUrl: trimmedUrl || null,
                                }).then((ok) => {
                                  if (!ok) return;
                                  setKeyValue("");
                                  setDraftUrls(prev => ({ ...prev, [apiId]: undefined }));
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
                            disabled={busy || dirty || !cred.configured}
                            title={dirty ? "请先保存修改" : "测试已保存的连接"}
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
                                disabled={busy || dirty}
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
                                disabled={busy}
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
                              disabled={busy || dirty}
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
                            disabled={busy}
                            value={baseUrlValue}
                            onChange={(e) => {
                              const value = e.target.value;
                              setDraftUrls(prev => ({ ...prev, [apiId]: value }));
                            }}
                            placeholder={`自定义接口地址（默认 ${spec.defaultUrlPlaceholder}）`}
                          />
                        </div>
                      )}
                    </>
                  )}

                  {isApi && !cred && <span className="member-note">尚未读取密钥配置。</span>}
                  {detail && (
                    <div className={statusKind === "unconfigured" ? "member-note" : "provider-error-line"} role="status">
                      {detail}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </details>
      {credentialsMessage && (
        <div className="status-box" role="status" data-testid="credentials-status-message">
          {credentialsMessage}
        </div>
      )}
    </section>
  );
}
