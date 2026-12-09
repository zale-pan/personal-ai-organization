import { useEffect, useState } from "react";
import type {
  BackendCapabilityItem,
  BackendProbeResultItem,
  ModelApiCredentialSource,
  ModelApiCredentialView,
} from "../GroupSettings.tsx";

function credentialSourceLabel(source: ModelApiCredentialSource): string {
  switch (source) {
    case "desktop-encrypted":
      return "桌面端加密保存";
    case "runtime":
      return "本次会话";
    case "env":
      return "环境变量";
    default:
      return "未配置";
  }
}

function probeStatusLabel(status: BackendProbeResultItem["status"]): string {
  switch (status) {
    case "ready":
      return "可连接";
    case "auth_error":
      return "鉴权失败";
    case "unconfigured":
      return "未配置";
    default:
      return "连接失败";
  }
}

function probeStatusTone(status: BackendProbeResultItem["status"]): string {
  if (status === "ready") return "ok";
  if (status === "unconfigured") return "muted";
  return "err";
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

  useEffect(() => {
    setOpenAiBaseUrlInput(modelCredentials?.["openai-api"]?.baseUrl ?? "");
    setDeepSeekBaseUrlInput(modelCredentials?.["deepseek-api"]?.baseUrl ?? "");
  }, [modelCredentials?.["openai-api"]?.baseUrl, modelCredentials?.["deepseek-api"]?.baseUrl]);

  return (
    <section className="soft-card" aria-label="model-credentials-and-probe">
      <div className="row-between">
        <h3>模型凭据与后端探测</h3>
        {onProbeBackends && (
          <button
            type="button"
            className="btn btn-soft"
            aria-label="probe-all-backends"
            disabled={probeBusy}
            onClick={() => void onProbeBackends("all")}
          >
            {probeBusy ? "探测中…" : "一键探测全部后端"}
          </button>
        )}
      </div>
      {credentialsMessage && (
        <div className="status-box" role="status" data-testid="credentials-status-message">
          {credentialsMessage}
        </div>
      )}
      <div className="cred-list">
        {(
          [
            {
              id: "openai-api" as const,
              title: "OpenAI API",
              keyValue: openAiKeyInput,
              setKeyValue: setOpenAiKeyInput,
              baseUrlValue: openAiBaseUrlInput,
              setBaseUrlValue: setOpenAiBaseUrlInput,
              defaultUrlPlaceholder: "可选 Base URL（默认 https://api.openai.com/v1）",
            },
            {
              id: "deepseek-api" as const,
              title: "DeepSeek API",
              keyValue: deepSeekKeyInput,
              setKeyValue: setDeepSeekKeyInput,
              baseUrlValue: deepSeekBaseUrlInput,
              setBaseUrlValue: setDeepSeekBaseUrlInput,
              defaultUrlPlaceholder: "可选 Base URL（默认 https://api.deepseek.com）",
            },
          ]
        ).map((item) => {
          const cred = modelCredentials?.[item.id] ?? {
            configured: false,
            source: "none" as ModelApiCredentialSource,
            maskedKey: null,
            baseUrl: null,
          };
          const probe = probeResults?.[item.id];
          return (
            <div key={item.id} className="cred-item" data-testid={`credential-card-${item.id}`}>
              <div className="cred-head">
                <strong>{item.title}</strong>
                <div className="btn-row">
                  <span className={`tag ${cred.configured ? "ok" : "muted"}`}>
                    {cred.configured ? `已配置 (${cred.maskedKey ?? "***"})` : "未配置"}
                  </span>
                  <span className="tag info">{credentialSourceLabel(cred.source)}</span>
                </div>
              </div>
              <div className="cred-fields">
                <input
                  type="password"
                  autoComplete="off"
                  className="ctrl"
                  aria-label={`${item.id}-api-key`}
                  disabled={credentialsBusy}
                  value={item.keyValue}
                  onChange={(e) => item.setKeyValue(e.target.value)}
                  placeholder="输入 API Key（仅加密保存或用于当前会话，不回显明文）"
                />
                <input
                  type="url"
                  autoComplete="off"
                  className="ctrl"
                  aria-label={`${item.id}-base-url`}
                  disabled={credentialsBusy}
                  value={item.baseUrlValue}
                  onChange={(e) => item.setBaseUrlValue(e.target.value)}
                  placeholder={item.defaultUrlPlaceholder}
                />
              </div>
              <div className="btn-row">
                {onSaveCredential && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    aria-label={`save-credential-${item.id}`}
                    disabled={credentialsBusy || (!item.keyValue.trim() && item.baseUrlValue.trim() === (cred.baseUrl ?? ""))}
                    onClick={() => {
                      const trimmedKey = item.keyValue.trim();
                      const trimmedUrl = item.baseUrlValue.trim();
                      void onSaveCredential({
                        backend: item.id,
                        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
                        baseUrl: trimmedUrl || null,
                      }).then((ok) => {
                        if (ok) item.setKeyValue("");
                      });
                    }}
                  >
                    保存
                  </button>
                )}
                {onClearCredential && (
                  <button
                    type="button"
                    className="btn btn-soft"
                    aria-label={`clear-credential-${item.id}`}
                    disabled={credentialsBusy || !cred.configured}
                    onClick={() => void onClearCredential(item.id)}
                  >
                    清除
                  </button>
                )}
                {onProbeBackends && (
                  <button
                    type="button"
                    className="btn btn-soft"
                    aria-label={`probe-backend-${item.id}`}
                    disabled={probeBusy}
                    onClick={() => void onProbeBackends(item.id)}
                  >
                    测试连接
                  </button>
                )}
              </div>
              {probe && (
                <div className="probe-result-line" data-testid={`probe-result-${item.id}`}>
                  <span className={`tag ${probeStatusTone(probe.status)}`}>
                    {probeStatusLabel(probe.status)}
                  </span>
                  <span className="meta">
                    {probe.latencyMs}ms
                    {typeof probe.modelsCount === "number" ? ` · 发现 ${probe.modelsCount} 个模型` : ""}
                    {probe.reason ? ` · ${probe.reason}` : ""}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {probeResults && Object.keys(probeResults).length > 0 && (
        <div className="probe-summary-list" data-testid="backend-probe-summary">
          <div className="meta">最近一次探测结果：</div>
          {effectiveCapabilities.map((cap) => {
            const res = probeResults[cap.id];
            if (!res) return null;
            return (
              <div key={cap.id} className="probe-result-line">
                <strong>{cap.label}</strong>
                <span className={`tag ${probeStatusTone(res.status)}`}>{probeStatusLabel(res.status)}</span>
                <span className="meta">
                  {res.latencyMs}ms
                  {typeof res.modelsCount === "number" ? ` · ${res.modelsCount} 个模型` : ""}
                  {res.reason ? ` · ${res.reason}` : ""}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
